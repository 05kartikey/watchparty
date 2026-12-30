import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { ChildProcess, spawn } from 'node:child_process';
import {
  extractCurrentPlaylistFilePath,
  parseVlcStatusJson,
  VlcCommand,
  VlcStatusSnapshot,
} from '@watchparty/shared';
import { AppLogger } from './logger';

function findFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr !== 'object') {
        server.close(() => reject(new Error('Could not allocate local port')));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

export interface VlcLaunchOptions {
  vlcPath: string;
  filePath: string;
  onExit: (code: number | null) => void;
}

/**
 * Manages a single native VLC Media Player instance controlled strictly over
 * localhost (127.0.0.1) HTTP with a random per-session password.
 *
 * Security & reliability guarantees:
 * - Never embeds VLC; launches the user's real native VLC window.
 * - Uses argument array spawning (zero shell injection / special-char breakage).
 * - Sets LC_ALL=C / LC_NUMERIC=C to avoid VLC's locale decimal-comma JSON bug.
 * - Uses `--no-one-instance` so multiple VLC windows work cleanly side-by-side.
 * - Uses idempotent `pl_forcepause` / `pl_forceresume` and absolute `seek`.
 * - Enforces strict HTTP timeouts so VLC stalls can never freeze the companion app.
 */
export class VlcController {
  private proc: ChildProcess | null = null;
  private port: number | null = null;
  private authHeader: string | null = null;
  private activeFilePath: string | null = null;
  private launchId = 0;

  constructor(private readonly logger: AppLogger) {}

  public isRunning(): boolean {
    return this.proc !== null && this.port !== null;
  }

  public getActiveFilePath(): string | null {
    return this.activeFilePath;
  }

  public getPort(): number | null {
    return this.port;
  }

  public async launch(options: VlcLaunchOptions): Promise<void> {
    // Cleanly detach any previous instance (reset its rate first if alive)
    await this.detach(true);

    const myLaunchId = ++this.launchId;
    const port = await findFreeLocalPort();
    const password = crypto.randomBytes(18).toString('base64url');
    const authHeader = `Basic ${Buffer.from(`:${password}`, 'utf8').toString('base64')}`;

    const args = [
      '--no-one-instance',
      '--no-one-instance-when-started-from-file',
      '--extraintf=http',
      '--http-host=127.0.0.1',
      `--http-port=${port}`,
      `--http-password=${password}`,
      '--no-qt-privacy-ask',
      '--no-metadata-network-access',
      '--start-paused',
      options.filePath,
    ];

    this.logger.info('vlc_launching', { port, file: options.filePath });

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LC_ALL: 'C',
      LC_NUMERIC: 'C',
    };

    const child = spawn(options.vlcPath, args, {
      env,
      stdio: 'ignore',
      detached: false,
      windowsHide: false,
    });

    this.proc = child;
    this.port = port;
    this.authHeader = authHeader;
    this.activeFilePath = options.filePath;

    child.once('error', (err) => {
      this.logger.error('vlc_spawn_error', { error: err.message });
      if (this.launchId === myLaunchId) {
        this.clearState();
        options.onExit(-1);
      }
    });

    child.once('exit', (code) => {
      this.logger.info('vlc_exited', { code });
      if (this.launchId === myLaunchId) {
        this.clearState();
        options.onExit(code);
      }
    });

    await this.waitUntilReady(myLaunchId, 12_000);
    this.logger.info('vlc_http_ready', { port });
  }

  public async getStatus(): Promise<VlcStatusSnapshot> {
    const raw = await this.httpGet('/requests/status.json', 1200);
    return parseVlcStatusJson(raw);
  }

  /**
   * Queries `/requests/playlist.json` to get the exact local disk path of whatever file
   * VLC is currently playing (used for automatic file re-matching if user opens another file in VLC).
   */
  public async getCurrentMediaPath(): Promise<string | null> {
    try {
      const raw = await this.httpGet('/requests/playlist.json', 1200);
      return extractCurrentPlaylistFilePath(raw);
    } catch {
      return null;
    }
  }

  public async sendCommand(cmd: VlcCommand): Promise<void> {
    let query: string;
    switch (cmd.type) {
      case 'pause':
        query = '/requests/status.json?command=pl_forcepause';
        break;
      case 'resume':
        query = '/requests/status.json?command=pl_forceresume';
        break;
      case 'seek': {
        // CRITICAL: VLC 3.0.24 Lua HTTP parses decimals like "120.500" as 500 seconds!
        // Always send non-negative INTEGER seconds; smooth rate slewing closes the sub-second remainder.
        const safeSeconds = Number.isFinite(cmd.value) ? Math.max(0, Math.round(cmd.value)) : 0;
        query = `/requests/status.json?command=seek&val=${safeSeconds}`;
        break;
      }
      case 'rate': {
        const safeRate = Number.isFinite(cmd.value)
          ? Math.max(0.5, Math.min(2.0, cmd.value))
          : 1;
        query = `/requests/status.json?command=rate&val=${encodeURIComponent(safeRate.toFixed(3))}`;
        break;
      }
    }
    await this.httpGet(query, 1500);
  }

  /**
   * Resets playback speed back to 1.0x and optionally closes the spawned VLC process.
   */
  public async detach(killProcess: boolean): Promise<void> {
    this.launchId += 1;
    const oldProc = this.proc;
    const oldPort = this.port;
    const oldAuth = this.authHeader;

    if (oldPort !== null && oldAuth !== null) {
      try {
        await this.rawHttpGet(
          oldPort,
          oldAuth,
          '/requests/status.json?command=rate&val=1',
          600,
        );
      } catch {
        // VLC may already be closed
      }
    }

    this.clearState();

    if (killProcess && oldProc && !oldProc.killed) {
      try {
        oldProc.kill();
      } catch {
        // ignore
      }
    }
  }

  private clearState(): void {
    this.proc = null;
    this.port = null;
    this.authHeader = null;
    this.activeFilePath = null;
  }

  private async waitUntilReady(myLaunchId: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lengthReadyAt: number | null = null;
    while (Date.now() < deadline) {
      if (this.launchId !== myLaunchId || !this.isRunning()) {
        throw new Error('VLC closed before becoming ready');
      }
      try {
        const status = await this.getStatus();
        // Wait until VLC has BOTH parsed duration AND honored `--start-paused`
        // (VLC 3.x briefly reports `state: 'playing'` for ~300ms right after launch!).
        if (status.lengthSec > 0) {
          if (status.state === 'paused') {
            return;
          }
          if (lengthReadyAt === null) {
            lengthReadyAt = Date.now();
          } else if (Date.now() - lengthReadyAt >= 1200) {
            await this.sendCommand({ type: 'pause' });
            await sleep(250);
            return;
          }
        }
      } catch {
        // VLC HTTP not listening yet
      }
      await sleep(200);
    }
    throw new Error('Timed out waiting for VLC control interface to respond');
  }

  private httpGet(reqPath: string, timeoutMs: number): Promise<string> {
    if (this.port === null || this.authHeader === null) {
      return Promise.reject(new Error('VLC is not running'));
    }
    return this.rawHttpGet(this.port, this.authHeader, reqPath, timeoutMs);
  }

  private rawHttpGet(
    port: number,
    authHeader: string,
    reqPath: string,
    timeoutMs: number,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: reqPath,
          method: 'GET',
          agent: false, // VLC Lua HTTP handles fresh short-lived requests most reliably on Windows
          headers: {
            Authorization: authHeader,
            Connection: 'close',
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              resolve(Buffer.concat(chunks).toString('utf8'));
            } else {
              reject(new Error(`VLC HTTP status ${res.statusCode ?? 'unknown'}`));
            }
          });
        },
      );
      req.on('timeout', () => {
        req.destroy(new Error('VLC HTTP request timed out'));
      });
      req.on('error', reject);
      req.end();
    });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
