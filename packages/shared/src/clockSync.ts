export interface ClockSample {
  rttMs: number;
  offsetMs: number;
  receivedAtMonotonicMs: number;
}

export interface ClockSyncOptions {
  windowSize?: number;
  maxValidRttMs?: number;
  sleepJumpThresholdMs?: number;
}

/**
 * Cristian / NTP-style clock offset estimator using a monotonic clock for elapsed deltas.
 * Retains the last N valid samples and selects the lowest-RTT sample to filter out network jitter.
 *
 * Usage:
 *   - Client sends ping { t0: performance.now() }.
 *   - Server replies pong { t0, serverTime: Date.now() }.
 *   - Client calls addSample(t0, serverTime, performance.now()).
 *   - Client converts any monotonic timestamp to estimated server epoch time via serverNow(performance.now()).
 */
export class ClockSyncEstimator {
  private readonly windowSize: number;
  private readonly maxValidRttMs: number;
  private readonly sleepJumpThresholdMs: number;
  private samples: ClockSample[] = [];
  private lastWallCheck: { wallMs: number; monotonicMs: number } | null = null;

  constructor(options: ClockSyncOptions = {}) {
    this.windowSize = options.windowSize ?? 8;
    this.maxValidRttMs = options.maxValidRttMs ?? 10_000;
    this.sleepJumpThresholdMs = options.sleepJumpThresholdMs ?? 5_000;
  }

  public reset(): void {
    this.samples = [];
    this.lastWallCheck = null;
  }

  public addSample(t0MonotonicMs: number, serverTimeMs: number, t1MonotonicMs: number): boolean {
    if (
      !Number.isFinite(t0MonotonicMs) ||
      !Number.isFinite(serverTimeMs) ||
      !Number.isFinite(t1MonotonicMs)
    ) {
      return false;
    }
    const rttMs = t1MonotonicMs - t0MonotonicMs;
    if (rttMs < 0 || rttMs > this.maxValidRttMs) {
      return false;
    }

    // Offset such that: serverTime ≈ t1MonotonicMs + offsetMs
    const offsetMs = serverTimeMs + rttMs / 2 - t1MonotonicMs;
    if (!Number.isFinite(offsetMs)) {
      return false;
    }

    this.samples.push({ rttMs, offsetMs, receivedAtMonotonicMs: t1MonotonicMs });
    if (this.samples.length > this.windowSize) {
      this.samples.shift();
    }
    return true;
  }

  /**
   * Detects PC sleep/wake or sudden OS wall-clock changes by comparing wall-clock delta vs monotonic delta.
   * Returns true if a jump occurred and samples were cleared (caller should re-sync).
   */
  public checkForClockJump(wallNowMs: number, monotonicNowMs: number): boolean {
    if (this.lastWallCheck === null) {
      this.lastWallCheck = { wallMs: wallNowMs, monotonicMs: monotonicNowMs };
      return false;
    }
    const wallDelta = wallNowMs - this.lastWallCheck.wallMs;
    const monoDelta = monotonicNowMs - this.lastWallCheck.monotonicMs;
    this.lastWallCheck = { wallMs: wallNowMs, monotonicMs: monotonicNowMs };

    if (Math.abs(wallDelta - monoDelta) > this.sleepJumpThresholdMs) {
      this.samples = [];
      return true;
    }
    return false;
  }

  public getBestSample(): ClockSample | null {
    if (this.samples.length === 0) return null;
    let best = this.samples[0]!;
    for (let i = 1; i < this.samples.length; i += 1) {
      const candidate = this.samples[i]!;
      if (candidate.rttMs < best.rttMs) {
        best = candidate;
      }
    }
    return best;
  }

  public hasEstimate(): boolean {
    return this.samples.length > 0;
  }

  public getRttMs(): number | null {
    return this.getBestSample()?.rttMs ?? null;
  }

  public getOffsetMs(): number | null {
    return this.getBestSample()?.offsetMs ?? null;
  }

  public getSampleCount(): number {
    return this.samples.length;
  }

  /**
   * Returns estimated server epoch time (ms).
   * Falls back to fallbackWallMs if no pong sample has arrived yet.
   */
  public serverNow(monotonicNowMs: number, fallbackWallMs: number): number {
    const best = this.getBestSample();
    if (!best) return fallbackWallMs;
    return monotonicNowMs + best.offsetMs;
  }
}
