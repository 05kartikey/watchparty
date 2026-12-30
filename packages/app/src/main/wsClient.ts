import { performance } from 'node:perf_hooks';
import { WebSocket } from 'ws';
import {
  ClientMessage,
  ClockSyncEstimator,
  PROTOCOL_VERSION,
  ServerMessage,
  ServerMessageSchema,
  validateServerUrl,
} from '@watchparty/shared';
import { AppLogger } from './logger';

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface SessionCredentials {
  passkey: string;
  memberId: string;
  resumeToken: string;
}

export interface WsClientCallbacks {
  onConnectionState: (state: ConnectionState, info?: string) => void;
  onMessage: (msg: ServerMessage) => void;
  onClockUpdated: (rttMs: number | null) => void;
}

/**
 * Resilient WebSocket room client featuring:
 * - Strict wss:// validation for non-loopback hosts.
 * - Automatic reconnect with exponential backoff + jitter.
 * - Transparent session resume (preserving identity & Author role on brief drops).
 * - Cristian/NTP clock offset sync with lowest-RTT window filtering & sleep detection.
 * - Optional fake latency injection for side-by-side local Windows testing.
 */
export class ResilientWsClient {
  public readonly clock = new ClockSyncEstimator({ windowSize: 8 });
  private ws: WebSocket | null = null;
  private url: string | null = null;
  private desiredOpen = false;
  private attempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingInterval: NodeJS.Timeout | null = null;
  private burstTimers: NodeJS.Timeout[] = [];
  private credentials: SessionCredentials | null = null;
  private state: ConnectionState = 'disconnected';
  private pendingInitialAction: ClientMessage | null = null;

  constructor(
    private readonly callbacks: WsClientCallbacks,
    private readonly logger: AppLogger,
    private readonly fakeLatencyMs = 0,
  ) {}

  public getState(): ConnectionState {
    return this.state;
  }

  public getCredentials(): SessionCredentials | null {
    return this.credentials;
  }

  public setCredentials(creds: SessionCredentials | null): void {
    this.credentials = creds;
  }

  public hasClockEstimate(): boolean {
    return this.clock.hasEstimate();
  }

  public serverNowMs(): number {
    return this.clock.serverNow(performance.now(), Date.now());
  }

  public connectAndSend(rawUrl: string, initialAction: ClientMessage): { ok: true } | { ok: false; error: string } {
    const valid = validateServerUrl(rawUrl);
    if (!valid.ok) {
      return valid;
    }

    this.disconnect();
    this.url = valid.url;
    this.desiredOpen = true;
    this.pendingInitialAction = initialAction;
    this.attempt = 0;
    this.clock.reset();
    this.openSocket();
    return { ok: true };
  }

  public send(msg: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const payload = JSON.stringify(msg);
    const sendNow = () => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(payload);
      }
    };
    if (this.fakeLatencyMs > 0) {
      setTimeout(sendNow, this.fakeLatencyMs);
    } else {
      sendNow();
    }
    return true;
  }

  /**
   * Bypasses simulated latency delay so teardown messages (like `leave_room`)
   * are flushed before closing the socket.
   */
  public sendImmediate(msg: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  public disconnect(): void {
    this.desiredOpen = false;
    this.pendingInitialAction = null;
    this.credentials = null;
    this.clearTimers();
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      sock.removeAllListeners();
      try {
        sock.close(1000, 'Client disconnected');
      } catch {
        sock.terminate();
      }
    }
    this.setState('disconnected');
  }

  private openSocket(): void {
    if (!this.desiredOpen || !this.url) return;
    this.clearTimers();
    this.setState(this.attempt === 0 ? 'connecting' : 'reconnecting');

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url, {
        handshakeTimeout: 8000,
        perMessageDeflate: false,
      });
    } catch (err) {
      this.logger.warn('ws_construct_error', { error: String(err) });
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;

    ws.on('open', () => {
      if (this.ws !== ws) return;
      this.attempt = 0;
      this.setState('connected');
      this.logger.info('ws_connected', { url: this.url });
      this.startClockPings();

      if (this.pendingInitialAction) {
        const msg = this.pendingInitialAction;
        this.pendingInitialAction = null;
        this.send(msg);
      } else if (this.credentials) {
        this.send({
          type: 'resume_session',
          protocolVersion: PROTOCOL_VERSION,
          passkey: this.credentials.passkey,
          memberId: this.credentials.memberId,
          resumeToken: this.credentials.resumeToken,
        });
      }
    });

    ws.on('message', (data) => {
      if (this.ws !== ws) return;
      const handle = () => {
        if (this.ws !== ws) return;
        this.handleRawMessage(data);
      };
      if (this.fakeLatencyMs > 0) {
        setTimeout(handle, this.fakeLatencyMs);
      } else {
        handle();
      }
    });

    ws.on('close', (code, reason) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearTimers();
      this.logger.info('ws_closed', { code, reason: reason.toString('utf8') });
      if (this.desiredOpen && this.credentials) {
        this.scheduleReconnect();
      } else if (this.desiredOpen && this.pendingInitialAction) {
        this.setState('disconnected', 'Could not reach room server');
        this.desiredOpen = false;
      } else {
        this.setState('disconnected');
      }
    });

    ws.on('error', (err) => {
      this.logger.warn('ws_error', { error: err.message });
    });
  }

  private handleRawMessage(data: Buffer | ArrayBuffer | Buffer[]): void {
    let text: string;
    if (Buffer.isBuffer(data)) {
      text = data.toString('utf8');
    } else if (Array.isArray(data)) {
      text = Buffer.concat(data).toString('utf8');
    } else {
      text = Buffer.from(data).toString('utf8');
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.logger.warn('ws_invalid_json');
      return;
    }

    const parsed = ServerMessageSchema.safeParse(json);
    if (!parsed.success) {
      this.logger.warn('ws_invalid_schema');
      return;
    }

    const msg = parsed.data;
    if (msg.type === 'pong') {
      const t1 = performance.now();
      this.clock.addSample(msg.t0, msg.serverTime, t1);
      this.callbacks.onClockUpdated(this.clock.getRttMs());
      return;
    }

    this.callbacks.onMessage(msg);
  }

  private startClockPings(): void {
    const sendPing = () => {
      const jumped = this.clock.checkForClockJump(Date.now(), performance.now());
      if (jumped) {
        this.logger.info('clock_jump_detected_resyncing');
        this.burstClockPings();
      }
      this.send({ type: 'ping', t0: performance.now() });
    };

    this.burstClockPings();
    this.pingInterval = setInterval(sendPing, 10_000);
  }

  private burstClockPings(): void {
    for (const t of this.burstTimers) clearTimeout(t);
    this.burstTimers = [];
    for (let i = 0; i < 4; i += 1) {
      const timer = setTimeout(() => {
        this.send({ type: 'ping', t0: performance.now() });
      }, i * 200);
      this.burstTimers.push(timer);
    }
  }

  private scheduleReconnect(): void {
    this.attempt += 1;
    const base = Math.min(10_000, 500 * 1.6 ** Math.min(this.attempt, 8));
    const jitter = base * (Math.random() * 0.5 - 0.25);
    const delayMs = Math.max(300, Math.round(base + jitter));
    this.setState('reconnecting', `Reconnecting in ${(delayMs / 1000).toFixed(1)}s...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delayMs);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    for (const t of this.burstTimers) clearTimeout(t);
    this.burstTimers = [];
  }

  private setState(next: ConnectionState, info?: string): void {
    this.state = next;
    this.callbacks.onConnectionState(next, info);
  }
}
