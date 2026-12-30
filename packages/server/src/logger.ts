export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export class ServerLogger {
  public log(level: LogLevel, event: string, meta?: Record<string, unknown>): void {
    const entry = {
      ts: new Date().toISOString(),
      level,
      event,
      ...(meta ? { meta } : {}),
    };
    const line = JSON.stringify(entry);
    if (level === 'error' || level === 'warn') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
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
}
