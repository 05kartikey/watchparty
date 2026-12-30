import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import {
  ClientMessage,
  ClientMessageSchema,
  ErrorCode,
  MAX_MESSAGE_BYTES,
  NotificationKind,
  PROTOCOL_VERSION,
  RoomSnapshot,
  ServerMessage,
} from '@watchparty/shared';
import { ServerConfig } from './config';
import { ServerLogger } from './logger';
import { SlidingWindowRateLimiter } from './rateLimiter';
import { RoomStore } from './roomStore';

interface ClientContext {
  ws: WebSocket;
  ip: string;
  isAlive: boolean;
  passkeyKey: string | null;
  memberId: string | null;
}

export interface WatchPartyServerInstance {
  start: () => Promise<{ host: string; port: number }>;
  stop: () => Promise<void>;
  getPort: () => number;
  store: RoomStore;
}

export function createWatchPartyServer(
  config: ServerConfig,
  logger: ServerLogger = new ServerLogger(),
): WatchPartyServerInstance {
  const clients = new Set<ClientContext>();
  const membersByRoom = new Map<string, Set<ClientContext>>();
  const lastAuthorProbeAt = new Map<string, number>();
  const roomActionLimiter = new SlidingWindowRateLimiter(config.roomActionLimitPerMin, 60_000);
  const msgLimiters = new WeakMap<WebSocket, SlidingWindowRateLimiter>();
  const startedAt = Date.now();

  const store = new RoomStore(
    {
      maxRooms: config.maxRooms,
      maxMembersPerRoom: config.maxMembersPerRoom,
      disconnectGraceMs: config.disconnectGraceMs,
      emptyRoomTtlMs: config.emptyRoomTtlMs,
    },
    {
      onBroadcastState: (passkeyKey: string, snapshot: RoomSnapshot) => {
        broadcast(passkeyKey, { type: 'room_state', room: snapshot });
      },
      onBroadcastNotification: (
        passkeyKey: string,
        kind: NotificationKind,
        message: string,
        memberId?: string,
      ) => {
        broadcast(passkeyKey, {
          type: 'notification',
          kind,
          message,
          ...(memberId ? { memberId } : {}),
          serverTime: Date.now(),
        });
      },
    },
  );

  function broadcast(passkeyKey: string, msg: ServerMessage): void {
    const group = membersByRoom.get(passkeyKey);
    if (!group) return;
    const payload = JSON.stringify(msg);
    for (const ctx of group) {
      if (ctx.ws.readyState === WebSocket.OPEN) {
        ctx.ws.send(payload);
      }
    }
  }

  function sendToMember(passkeyKey: string, memberId: string, msg: ServerMessage): void {
    const group = membersByRoom.get(passkeyKey);
    if (!group) return;
    const payload = JSON.stringify(msg);
    for (const ctx of group) {
      if (ctx.memberId === memberId && ctx.ws.readyState === WebSocket.OPEN) {
        ctx.ws.send(payload);
        return;
      }
    }
  }

  function probeAuthorForLiveSync(passkeyKey: string, excludeMemberId?: string): void {
    const now = Date.now();
    const last = lastAuthorProbeAt.get(passkeyKey) ?? 0;
    if (now - last < 1000) return;
    const authorId = store.getAuthorId(passkeyKey);
    if (!authorId || authorId === excludeMemberId) return;
    lastAuthorProbeAt.set(passkeyKey, now);
    sendToMember(passkeyKey, authorId, { type: 'author_sync_probe' });
  }

  function send(ws: WebSocket, msg: ServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  function sendError(ws: WebSocket, code: ErrorCode, message: string): void {
    send(ws, { type: 'error', code, message });
  }

  function detachContextFromRoom(ctx: ClientContext): void {
    if (!ctx.passkeyKey) return;
    const group = membersByRoom.get(ctx.passkeyKey);
    if (group) {
      group.delete(ctx);
      if (group.size === 0) {
        membersByRoom.delete(ctx.passkeyKey);
      }
    }
    ctx.passkeyKey = null;
    ctx.memberId = null;
  }

  function attachContextToRoom(ctx: ClientContext, passkeyKey: string, memberId: string): void {
    detachContextFromRoom(ctx);
    // Evict any stale open socket holding the same memberId (e.g. fast reconnect before close frame)
    const group = membersByRoom.get(passkeyKey) ?? new Set<ClientContext>();
    for (const existing of Array.from(group)) {
      if (existing !== ctx && existing.memberId === memberId) {
        group.delete(existing);
        existing.passkeyKey = null;
        existing.memberId = null;
        try {
          existing.ws.close(4001, 'Replaced by resumed session');
        } catch {
          // ignore
        }
      }
    }
    ctx.passkeyKey = passkeyKey;
    ctx.memberId = memberId;
    group.add(ctx);
    membersByRoom.set(passkeyKey, group);
  }

  function extractIp(req: http.IncomingMessage): string {
    if (config.trustProxy) {
      const forwarded = req.headers['x-forwarded-for'];
      if (typeof forwarded === 'string' && forwarded.trim().length > 0) {
        return forwarded.split(',')[0]!.trim();
      }
    }
    return req.socket.remoteAddress ?? 'unknown';
  }

  function checkProtocolVersion(version: number, ws: WebSocket): boolean {
    if (version !== PROTOCOL_VERSION) {
      sendError(
        ws,
        'PROTOCOL_MISMATCH',
        `App version mismatch (server expects protocol v${PROTOCOL_VERSION}, got v${version}). Please update WatchParty.`,
      );
      return false;
    }
    return true;
  }

  function handleMessage(ctx: ClientContext, raw: Buffer | ArrayBuffer | Buffer[]): void {
    const limiter = msgLimiters.get(ctx.ws);
    if (limiter && !limiter.allow('msg')) {
      sendError(ctx.ws, 'RATE_LIMITED', 'Too many messages sent — slow down slightly');
      return;
    }

    let text: string;
    if (Buffer.isBuffer(raw)) {
      text = raw.toString('utf8');
    } else if (Array.isArray(raw)) {
      text = Buffer.concat(raw).toString('utf8');
    } else {
      text = Buffer.from(raw).toString('utf8');
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      sendError(ctx.ws, 'INVALID_MESSAGE', 'Malformed JSON payload');
      return;
    }

    const parsed = ClientMessageSchema.safeParse(parsedJson);
    if (!parsed.success) {
      sendError(ctx.ws, 'INVALID_MESSAGE', 'Invalid message payload');
      return;
    }

    const msg: ClientMessage = parsed.data;
    switch (msg.type) {
      case 'ping': {
        send(ctx.ws, { type: 'pong', t0: msg.t0, serverTime: Date.now() });
        return;
      }

      case 'create_room': {
        if (!checkProtocolVersion(msg.protocolVersion, ctx.ws)) return;
        if (!roomActionLimiter.allow(ctx.ip)) {
          sendError(ctx.ws, 'RATE_LIMITED', 'Too many room requests — please wait a moment');
          return;
        }
        if (ctx.passkeyKey && ctx.memberId) {
          const oldKey = ctx.passkeyKey;
          const oldMember = ctx.memberId;
          detachContextFromRoom(ctx);
          store.leaveRoom(oldKey, oldMember);
        }
        const res = store.createRoom(msg.name);
        if (!res.ok) {
          sendError(ctx.ws, res.code, res.message);
          return;
        }
        attachContextToRoom(ctx, res.passkeyKey, res.memberId);
        logger.info('room_created', { passkey: res.snapshot.passkey, memberId: res.memberId });
        send(ctx.ws, {
          type: 'session_joined',
          protocolVersion: PROTOCOL_VERSION,
          memberId: res.memberId,
          resumeToken: res.resumeToken,
          room: res.snapshot,
        });
        // Ask the connected owner for their exact live VLC timestamp so mid-movie joiners snap accurately
        probeAuthorForLiveSync(res.passkeyKey, res.memberId);
        return;
      }

      case 'join_room': {
        if (!checkProtocolVersion(msg.protocolVersion, ctx.ws)) return;
        if (!roomActionLimiter.allow(ctx.ip)) {
          sendError(ctx.ws, 'RATE_LIMITED', 'Too many room attempts — please wait a moment');
          return;
        }
        if (ctx.passkeyKey && ctx.memberId) {
          const oldKey = ctx.passkeyKey;
          const oldMember = ctx.memberId;
          detachContextFromRoom(ctx);
          store.leaveRoom(oldKey, oldMember);
        }
        const res = store.joinRoom(msg.passkey, msg.name);
        if (!res.ok) {
          sendError(ctx.ws, res.code, res.message);
          return;
        }
        attachContextToRoom(ctx, res.passkeyKey, res.memberId);
        logger.info('member_joined', { passkey: res.snapshot.passkey, memberId: res.memberId });
        send(ctx.ws, {
          type: 'session_joined',
          protocolVersion: PROTOCOL_VERSION,
          memberId: res.memberId,
          resumeToken: res.resumeToken,
          room: res.snapshot,
        });
        // Ask the connected owner for their exact live VLC timestamp so mid-movie joiners snap accurately
        probeAuthorForLiveSync(res.passkeyKey, res.memberId);
        return;
      }

      case 'resume_session': {
        if (!checkProtocolVersion(msg.protocolVersion, ctx.ws)) return;
        if (!roomActionLimiter.allow(ctx.ip)) {
          sendError(ctx.ws, 'RATE_LIMITED', 'Too many reconnect attempts — please wait a moment');
          return;
        }
        const res = store.resumeSession(msg.passkey, msg.memberId, msg.resumeToken);
        if (!res.ok) {
          sendError(ctx.ws, res.code, res.message);
          return;
        }
        attachContextToRoom(ctx, res.passkeyKey, res.memberId);
        logger.info('session_resumed', { passkey: res.snapshot.passkey, memberId: res.memberId });
        send(ctx.ws, {
          type: 'session_joined',
          protocolVersion: PROTOCOL_VERSION,
          memberId: res.memberId,
          resumeToken: res.resumeToken,
          room: res.snapshot,
        });
        // Ask the connected owner for their exact live VLC timestamp so mid-movie joiners snap accurately
        probeAuthorForLiveSync(res.passkeyKey, res.memberId);
        return;
      }

      case 'leave_room': {
        if (ctx.passkeyKey && ctx.memberId) {
          const oldKey = ctx.passkeyKey;
          const oldMember = ctx.memberId;
          detachContextFromRoom(ctx);
          store.leaveRoom(oldKey, oldMember);
        }
        return;
      }

      case 'set_file': {
        if (!ctx.passkeyKey || !ctx.memberId) {
          sendError(ctx.ws, 'NOT_IN_ROOM', 'Join a room first');
          return;
        }
        const res = store.setFile(
          ctx.passkeyKey,
          ctx.memberId,
          msg.file,
          msg.overrideDurationMatch ?? false,
        );
        if (!res.ok) sendError(ctx.ws, res.code, res.message);
        return;
      }

      case 'set_control_mode': {
        if (!ctx.passkeyKey || !ctx.memberId) {
          sendError(ctx.ws, 'NOT_IN_ROOM', 'Join a room first');
          return;
        }
        const res = store.setControlMode(ctx.passkeyKey, ctx.memberId, msg.mode);
        if (!res.ok) sendError(ctx.ws, res.code, res.message);
        return;
      }

      case 'transfer_ownership': {
        if (!ctx.passkeyKey || !ctx.memberId) {
          sendError(ctx.ws, 'NOT_IN_ROOM', 'Join a room first');
          return;
        }
        const res = store.transferOwnership(
          ctx.passkeyKey,
          ctx.memberId,
          msg.targetMemberId,
        );
        if (!res.ok) {
          sendError(ctx.ws, res.code, res.message);
        } else {
          logger.info('ownership_transferred', {
            passkey: res.snapshot.passkey,
            from: ctx.memberId,
            to: msg.targetMemberId,
          });
          probeAuthorForLiveSync(res.passkeyKey);
        }
        return;
      }

      case 'playback_action': {
        if (!ctx.passkeyKey || !ctx.memberId) {
          sendError(ctx.ws, 'NOT_IN_ROOM', 'Join a room first');
          return;
        }
        const res = store.applyPlaybackAction(
          ctx.passkeyKey,
          ctx.memberId,
          msg.action,
          msg.mediaTime,
          msg.isPlaying,
        );
        if (!res.ok) sendError(ctx.ws, res.code, res.message);
        return;
      }

      case 'sync_status': {
        if (!ctx.passkeyKey || !ctx.memberId) {
          sendError(ctx.ws, 'NOT_IN_ROOM', 'Join a room first');
          return;
        }
        const res = store.setSyncStatus(
          ctx.passkeyKey,
          ctx.memberId,
          msg.status,
          msg.reason ?? null,
        );
        if (!res.ok) sendError(ctx.ws, res.code, res.message);
        return;
      }

      case 'request_resync': {
        if (!ctx.passkeyKey) {
          sendError(ctx.ws, 'NOT_IN_ROOM', 'Join a room first');
          return;
        }
        const snapshot = store.getSnapshot(ctx.passkeyKey);
        if (snapshot) {
          send(ctx.ws, { type: 'room_state', room: snapshot });
          probeAuthorForLiveSync(ctx.passkeyKey, ctx.memberId ?? undefined);
        } else {
          sendError(ctx.ws, 'ROOM_NOT_FOUND', 'Room no longer exists');
        }
        return;
      }
    }
  }

  const httpServer = http.createServer((req, res) => {
    const reqUrl = req.url ?? '/';
    if (req.method === 'GET' && (reqUrl === '/healthz' || reqUrl === '/')) {
      const body = JSON.stringify({
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        rooms: store.getRoomCount(),
        connections: clients.size,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  });

  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false, // Prevents zip-bomb memory/CPU amplification
  });

  wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
    const ctx: ClientContext = {
      ws,
      ip: extractIp(req),
      isAlive: true,
      passkeyKey: null,
      memberId: null,
    };
    clients.add(ctx);
    msgLimiters.set(ws, new SlidingWindowRateLimiter(config.socketMsgLimitPer5s, 5000));

    ws.on('pong', () => {
      ctx.isAlive = true;
    });

    ws.on('message', (data) => {
      try {
        handleMessage(ctx, data);
      } catch (err) {
        logger.error('message_handler_error', {
          error: err instanceof Error ? err.message : String(err),
        });
        sendError(ws, 'INVALID_MESSAGE', 'Internal error processing message');
      }
    });

    ws.on('close', () => {
      clients.delete(ctx);
      if (ctx.passkeyKey && ctx.memberId) {
        const key = ctx.passkeyKey;
        const memberId = ctx.memberId;
        detachContextFromRoom(ctx);
        store.handleDisconnect(key, memberId);
      }
    });

    ws.on('error', (err) => {
      logger.warn('socket_error', { ip: ctx.ip, error: err.message });
    });
  });

  const heartbeatTimer = setInterval(() => {
    for (const ctx of clients) {
      if (!ctx.isAlive) {
        ctx.ws.terminate();
        continue;
      }
      ctx.isAlive = false;
      try {
        ctx.ws.ping();
      } catch {
        ctx.ws.terminate();
      }
    }
    // Also prune stale probe timestamp if room was deleted
    for (const key of lastAuthorProbeAt.keys()) {
      if (store.getSnapshot(key) === null) {
        lastAuthorProbeAt.delete(key);
      }
    }
    roomActionLimiter.prune();
  }, config.heartbeatIntervalMs);
  heartbeatTimer.unref();

  let actualPort = config.port;

  return {
    store,
    getPort: () => actualPort,
    start: () =>
      new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(config.port, config.host, () => {
          httpServer.off('error', reject);
          const addr = httpServer.address();
          if (addr && typeof addr === 'object') {
            actualPort = addr.port;
          }
          logger.info('server_started', { host: config.host, port: actualPort });
          resolve({ host: config.host, port: actualPort });
        });
      }),
    stop: async () => {
      clearInterval(heartbeatTimer);
      for (const ctx of clients) {
        try {
          ctx.ws.close(1001, 'Server shutting down');
        } catch {
          ctx.ws.terminate();
        }
      }
      clients.clear();
      membersByRoom.clear();
      store.dispose();
      roomActionLimiter.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      logger.info('server_stopped');
    },
  };
}
