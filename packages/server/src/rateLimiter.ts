export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxEvents: number,
    private readonly windowMs: number,
  ) {}

  public allow(key: string, nowMs: number = Date.now()): boolean {
    const cutoff = nowMs - this.windowMs;
    const list = this.hits.get(key);
    if (!list) {
      this.hits.set(key, [nowMs]);
      return true;
    }
    while (list.length > 0 && list[0]! <= cutoff) {
      list.shift();
    }
    if (list.length >= this.maxEvents) {
      return false;
    }
    list.push(nowMs);
    return true;
  }

  public delete(key: string): void {
    this.hits.delete(key);
  }

  public prune(nowMs: number = Date.now()): void {
    const cutoff = nowMs - this.windowMs;
    for (const [key, list] of this.hits.entries()) {
      while (list.length > 0 && list[0]! <= cutoff) {
        list.shift();
      }
      if (list.length === 0) {
        this.hits.delete(key);
      }
    }
  }

  public clear(): void {
    this.hits.clear();
  }
}
