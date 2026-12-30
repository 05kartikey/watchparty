import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const MAX_LOG_BYTES = 1024 * 1024; // 1 MB per file

/**
 * Simple structured rotating file logger stored in app userData/logs.
 * Fails silently on disk errors so logging can never crash playback syncing.
 */
export class AppLogger {
  private readonly logPath: string;
  private readonly backupPath: string;

  constructor(logDir: string) {
    this.logPath = path.join(logDir, 'watchparty.log');
    this.backupPath = path.join(logDir, 'watchparty.log.1');
    try {
      fs.mkdirSync(logDir, { recursive: true });
    } catch {
      // ignore
    }
  }

  public getLogPath(): string {
    return this.logPath;
  }

  public log(level: LogLevel, event: string, meta?: Record<string, unknown>): void {
    const line =
      JSON.stringify({
        ts: new Date().toISOString(),
        level,
        event,
        ...(meta ? { meta } : {}),
      }) + '\n';

    try {
      this.rotateIfNeeded();
      fs.appendFileSync(this.logPath, line, 'utf8');
    } catch {
      // ignore disk errors
    }
  }

  public info(event: string, meta?: Record<string, unknown>): void {
    this.log('info', event, meta);
  }
  public warn(event: string, meta?: Record<string, unknown>): void {
    this.log('warn', event, meta);
  }
  public error(event: string, meta?: Record<string, unknown>): void {
    this.log('error', event, meta);
  }

  private rotateIfNeeded(): void {
    try {
      const stat = fs.statSync(this.logPath);
      if (stat.size >= MAX_LOG_BYTES) {
        if (fs.existsSync(this.backupPath)) {
          fs.unlinkSync(this.backupPath);
        }
        fs.renameSync(this.logPath, this.backupPath);
      }
    } catch {
      // File may not exist yet
    }
  }
}
