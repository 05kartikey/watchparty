import { computeTargetMediaTime, ControlMode, PlaybackState, SyncStatus } from './protocol';
import { VlcStatusSnapshot } from './vlcJson';

export type VlcCommand =
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'seek'; value: number }
  | { type: 'rate'; value: number };

export type OutgoingRoomEvent =
  | { type: 'play'; mediaTime: number }
  | { type: 'pause'; mediaTime: number }
  | { type: 'seek'; mediaTime: number; isPlaying: boolean };

export interface SyncEngineConfig {
  /** Deadband where playback stays locked at 1.0x (ms). */
  deadbandMs: number;
  /** Drift threshold above which a hard seek replaces smooth rate slewing (ms). */
  hardSeekThresholdMs: number;
  /** Maximum rate deviation during gentle slewing (< 0.8s drift, e.g. 0.05 => [0.95, 1.05]). */
  maxRateDelta: number;
  /** Faster catch-up rate deviation for larger drift (0.8s - 2.0s, e.g. 0.08 => [0.92, 1.08]). */
  maxCatchupRateDelta: number;
  /** Proportional gain mapping drift seconds to rate adjustment. */
  rateGain: number;
  /** Duration of echo-suppression (`ignoringOnTheFly`) window after issuing remote commands (ms). */
  suppressionMs: number;
  /** Minimum jump delta to classify as a user-initiated seek (sec). */
  userSeekThresholdSec: number;
  /** Debounce window while a user drags the VLC scrubber (ms). */
  seekDebounceMs: number;
  /** Tolerance for keyframe landing offset right after a hard seek (sec). */
  keyframeToleranceSec: number;
  /** Cooldown window preventing infinite re-seek loops onto the same keyframe (ms). */
  hardSeekCooldownMs: number;
  /** Drift threshold above which the Author refreshes the room anchor (sec). */
  authorAnchorRefreshSec: number;
}

export const DEFAULT_SYNC_CONFIG: SyncEngineConfig = {
  // VLC 3.x reports `position` in ~250ms steps, so a 220ms deadband keeps rate rock-steady at 1.0x when synced.
  deadbandMs: 220,
  hardSeekThresholdMs: 2000,
  maxRateDelta: 0.05,
  maxCatchupRateDelta: 0.08,
  rateGain: 0.08,
  suppressionMs: 1100,
  userSeekThresholdSec: 1.8,
  seekDebounceMs: 250,
  keyframeToleranceSec: 4.5,
  hardSeekCooldownMs: 5000,
  authorAnchorRefreshSec: 2.5,
};

export interface SyncTickInput {
  vlc: VlcStatusSnapshot;
  roomPlayback: PlaybackState;
  controlMode: ControlMode;
  isAuthor: boolean;
  fileCanSync: boolean;
  serverNowMs: number;
  localNowMs: number;
}

export interface SyncTickOutput {
  vlcCommands: VlcCommand[];
  roomEvents: OutgoingRoomEvent[];
  syncStatus: SyncStatus;
  syncReason: string | null;
  driftMs: number;
  targetTimeSec: number;
}

interface PreviousSample {
  state: VlcStatusSnapshot['state'];
  mediaTimeSec: number;
  rate: number;
  atMs: number;
}

interface PendingSeek {
  targetSec: number;
  isPlaying: boolean;
  firstSeenMs: number;
  lastSeenMs: number;
}

/**
 * Pure, deterministic synchronization engine for VLC Media Player.
 *
 * Design guarantees:
 * - No echo loops (`ignoringOnTheFly` suppression + expected state settling).
 * - No keyframe seek storms (landing tolerance + hard-seek cooldown falling back to soft slew).
 * - No stuck playback rate (always resets to 1.0x on pause, seek, deadband, unsynced, or reset).
 * - No bogus seek-to-0 at EOF.
 * - Non-intrusive `unsynced` mode for non-authors in `author` control mode:
 *   manual pause/play/seek locally flips them to Red `Unsynced` without fighting them
 *   or disrupting the room, until they click `Sync` (`requestResync()`).
 */
export class SyncEngine {
  private readonly cfg: SyncEngineConfig;
  private hasInitialSynced = false;
  private lastAppliedVersion = -1;
  private suppressionUntilMs = 0;
  private expectedState: 'playing' | 'paused' | null = null;
  private expectedTimeSec: number | null = null;
  private lastHardSeekTargetSec: number | null = null;
  private lastHardSeekAtMs = -Infinity;
  private currentCommandedRate = 1;
  private previousSample: PreviousSample | null = null;
  private pendingSeek: PendingSeek | null = null;
  private isUnsynced = false;
  private unsyncedReason: string | null = null;
  private eofActive = false;

  constructor(config: Partial<SyncEngineConfig> = {}) {
    this.cfg = { ...DEFAULT_SYNC_CONFIG, ...config };
  }

  public reset(): void {
    this.hasInitialSynced = false;
    this.lastAppliedVersion = -1;
    this.suppressionUntilMs = 0;
    this.expectedState = null;
    this.expectedTimeSec = null;
    this.lastHardSeekTargetSec = null;
    this.lastHardSeekAtMs = -Infinity;
    this.currentCommandedRate = 1;
    this.previousSample = null;
    this.pendingSeek = null;
    this.isUnsynced = false;
    this.unsyncedReason = null;
    this.eofActive = false;
  }

  public isLocallyUnsynced(): boolean {
    return this.isUnsynced;
  }

  /**
   * Called when a member clicks the `Sync` button to snap back to the room owner's live position.
   */
  public requestResync(): void {
    this.isUnsynced = false;
    this.unsyncedReason = null;
    this.hasInitialSynced = false;
    this.pendingSeek = null;
    this.eofActive = false;
    this.lastHardSeekAtMs = -Infinity;
    this.lastHardSeekTargetSec = null;
    this.suppressionUntilMs = 0;
    this.expectedState = null;
    this.expectedTimeSec = null;
  }

  /**
   * Called when switching control mode, changing files, or marking unsynced due to an external event (e.g. file swap).
   */
  public markUnsynced(reason: string): VlcCommand[] {
    this.isUnsynced = true;
    this.unsyncedReason = reason;
    this.pendingSeek = null;
    return this.ensureRateReset();
  }

  /**
   * Marks the next tick after a fresh authoritative room snapshot arrives from the server.
   */
  public notifyAuthoritativeActionApplied(version: number, localNowMs: number): void {
    this.lastAppliedVersion = version;
    this.suppressionUntilMs = Math.max(this.suppressionUntilMs, localNowMs + this.cfg.suppressionMs);
  }

  /**
   * Suppresses echo detection when the companion app's own mini-bar triggers a VLC command directly.
   */
  public prepareLocalControl(
    localNowMs: number,
    expectedState: 'playing' | 'paused',
    expectedTimeSec: number,
    isSeek: boolean,
  ): void {
    this.isUnsynced = false;
    this.unsyncedReason = null;
    this.pendingSeek = null;
    this.expectedState = expectedState;
    this.expectedTimeSec = expectedTimeSec;
    this.suppressionUntilMs = localNowMs + this.cfg.suppressionMs;
    if (isSeek) {
      this.lastHardSeekTargetSec = expectedTimeSec;
      this.lastHardSeekAtMs = localNowMs;
    }
    if (Math.abs(this.currentCommandedRate - 1) >= 0.005) {
      this.currentCommandedRate = 1;
    }
  }

  public tick(input: SyncTickInput): SyncTickOutput {
    const { vlc, roomPlayback, controlMode, isAuthor, fileCanSync, serverNowMs, localNowMs } = input;
    const rawTarget = computeTargetMediaTime(roomPlayback, serverNowMs);
    const targetTimeSec = vlc.lengthSec > 0 ? Math.min(rawTarget, vlc.lengthSec) : rawTarget;
    const vlcCommands: VlcCommand[] = [];
    const roomEvents: OutgoingRoomEvent[] = [];

    // Guard: file not verified or VLC has not loaded media yet
    if (!fileCanSync) {
      this.pendingSeek = null;
      this.previousSample = null;
      vlcCommands.push(...this.ensureRateReset());
      return {
        vlcCommands,
        roomEvents,
        syncStatus: 'waiting',
        syncReason: 'File not matched yet',
        driftMs: 0,
        targetTimeSec,
      };
    }

    if (!vlc.hasMedia || vlc.lengthSec <= 0 || vlc.state === 'unknown') {
      this.pendingSeek = null;
      vlcCommands.push(...this.ensureRateReset());
      return {
        vlcCommands,
        roomEvents,
        syncStatus: this.isUnsynced ? 'unsynced' : 'waiting',
        syncReason: this.isUnsynced ? this.unsyncedReason : 'Waiting for VLC media',
        driftMs: 0,
        targetTimeSec,
      };
    }

    // Guard: EOF (avoid broadcasting bogus seek-to-0 when movie finishes)
    if (vlc.isEof) {
      this.eofActive = true;
      this.pendingSeek = null;
      vlcCommands.push(...this.ensureRateReset());
      this.recordSample(vlc, localNowMs);
      return {
        vlcCommands,
        roomEvents,
        syncStatus: this.isUnsynced ? 'unsynced' : 'synced',
        syncReason: this.isUnsynced ? this.unsyncedReason : 'Playback ended',
        driftMs: 0,
        targetTimeSec,
      };
    }
    if (this.eofActive && vlc.state !== 'stopped') {
      this.eofActive = false;
    }

    const canControlRoom = isAuthor || controlMode === 'everyone';
    const isRemoteVersionNew = roomPlayback.version > this.lastAppliedVersion;
    const inSuppression = localNowMs < this.suppressionUntilMs;

    // 1. Initial sync upon opening VLC / clicking Sync button (when not intentionally unsynced)
    if (!this.hasInitialSynced && !this.isUnsynced) {
      this.hasInitialSynced = true;
      this.lastAppliedVersion = roomPlayback.version;
      this.applyTargetToVlc(vlc, roomPlayback.isPlaying, targetTimeSec, localNowMs, vlcCommands, true);
      // Guarantee VLC's actual playback rate returns to 1.0x on explicit Sync / initial open
      if (Math.abs(vlc.rate - 1) >= 0.02 && !vlcCommands.some((c) => c.type === 'rate')) {
        this.currentCommandedRate = 1;
        vlcCommands.unshift({ type: 'rate', value: 1 });
      }
      this.recordSample(vlc, localNowMs);
      return {
        vlcCommands,
        roomEvents,
        syncStatus: 'synced',
        syncReason: null,
        driftMs: Math.round((targetTimeSec - vlc.mediaTimeSec) * 1000),
        targetTimeSec,
      };
    }

    // 2. Apply new authoritative room state arriving from the server (unless locally unsynced!)
    if (isRemoteVersionNew) {
      this.lastAppliedVersion = roomPlayback.version;
      if (!this.isUnsynced) {
        this.pendingSeek = null;
        this.applyTargetToVlc(vlc, roomPlayback.isPlaying, targetTimeSec, localNowMs, vlcCommands, false);
        this.recordSample(vlc, localNowMs);
        return {
          vlcCommands,
          roomEvents,
          syncStatus: 'synced',
          syncReason: null,
          driftMs: Math.round((targetTimeSec - vlc.mediaTimeSec) * 1000),
          targetTimeSec,
        };
      }
    }

    // 3. If locally unsynced, never interfere with VLC — wait for user to click `Sync`.
    if (this.isUnsynced) {
      this.pendingSeek = null;
      vlcCommands.push(...this.ensureRateReset());
      this.recordSample(vlc, localNowMs);
      return {
        vlcCommands,
        roomEvents,
        syncStatus: 'unsynced',
        syncReason: this.unsyncedReason,
        driftMs: Math.round((targetTimeSec - vlc.mediaTimeSec) * 1000),
        targetTimeSec,
      };
    }

    // 4. Clear suppression once VLC settles on our expected state/position
    if (inSuppression) {
      const stateSettled =
        this.expectedState === null ||
        (this.expectedState === 'playing' && vlc.state === 'playing') ||
        (this.expectedState === 'paused' && vlc.state === 'paused');
      const timeSettled =
        this.expectedTimeSec === null ||
        Math.abs(vlc.mediaTimeSec - this.expectedTimeSec) <= this.cfg.keyframeToleranceSec;

      if (stateSettled && timeSettled) {
        this.suppressionUntilMs = 0;
        this.expectedState = null;
        this.expectedTimeSec = null;
        // Return cleanly after recording the settled sample so the transition itself
        // is never misinterpreted as a user-initiated echo on this tick.
        this.recordSample(vlc, localNowMs);
        return {
          vlcCommands,
          roomEvents,
          syncStatus: 'synced',
          syncReason: null,
          driftMs: Math.round((targetTimeSec - vlc.mediaTimeSec) * 1000),
          targetTimeSec,
        };
      } else {
        // Still settling — do NOT detect echo as user input
        this.recordSample(vlc, localNowMs);
        return {
          vlcCommands,
          roomEvents,
          syncStatus: 'synced',
          syncReason: null,
          driftMs: Math.round((targetTimeSec - vlc.mediaTimeSec) * 1000),
          targetTimeSec,
        };
      }
    } else {
      this.expectedState = null;
      this.expectedTimeSec = null;
    }

    // 5. Detect manual VLC speed change by a non-author (e.g. pressing `]` / `[` -> 1.5x)
    //    Flip them to Red `Unsynced` without fighting or overwriting their chosen speed.
    if (
      !canControlRoom &&
      this.previousSample !== null &&
      Math.abs(vlc.rate - this.currentCommandedRate) >= 0.12
    ) {
      this.pendingSeek = null;
      this.isUnsynced = true;
      this.unsyncedReason = `Changed speed locally (${vlc.rate.toFixed(2)}x)`;
      // Clear tracked commanded rate WITHOUT sending rate=1 so we don't stomp on the user's speed
      this.currentCommandedRate = 1;
      this.recordSample(vlc, localNowMs);
      return {
        vlcCommands,
        roomEvents,
        syncStatus: 'unsynced',
        syncReason: this.unsyncedReason,
        driftMs: Math.round((targetTimeSec - vlc.mediaTimeSec) * 1000),
        targetTimeSec,
      };
    }

    // 5b. Detect genuine user-initiated local VLC changes (play/pause toggle or scrubber seek)
    const userChange = this.detectUserChange(vlc, localNowMs);

    if (userChange !== null) {
      if (canControlRoom) {
        if (userChange.type === 'play') {
          this.pendingSeek = null;
          roomEvents.push({ type: 'play', mediaTime: userChange.mediaTime });
          vlcCommands.push(...this.ensureRateReset());
          this.suppressionUntilMs = localNowMs + this.cfg.suppressionMs;
          this.expectedState = 'playing';
          this.expectedTimeSec = userChange.mediaTime;
        } else if (userChange.type === 'pause') {
          this.pendingSeek = null;
          roomEvents.push({ type: 'pause', mediaTime: userChange.mediaTime });
          vlcCommands.push(...this.ensureRateReset());
          this.suppressionUntilMs = localNowMs + this.cfg.suppressionMs;
          this.expectedState = 'paused';
          this.expectedTimeSec = userChange.mediaTime;
        } else if (userChange.type === 'seek_detected') {
          // Debounce scrubber drags before broadcasting a single clean seek
          this.pendingSeek = {
            targetSec: userChange.mediaTime,
            isPlaying: vlc.state === 'playing',
            firstSeenMs: this.pendingSeek?.firstSeenMs ?? localNowMs,
            lastSeenMs: localNowMs,
          };
          vlcCommands.push(...this.ensureRateReset());
        }
        this.recordSample(vlc, localNowMs);
        return {
          vlcCommands,
          roomEvents,
          syncStatus: 'synced',
          syncReason: null,
          driftMs: 0,
          targetTimeSec: userChange.mediaTime,
        };
      } else {
        // Non-author in Author-only mode: DO NOT broadcast, DO NOT fight them!
        // Mark Red `Unsynced` and let them click `Sync` when ready.
        this.pendingSeek = null;
        this.isUnsynced = true;
        this.unsyncedReason =
          userChange.type === 'pause'
            ? 'Paused locally'
            : userChange.type === 'play'
              ? 'Played locally'
              : 'Seeked locally';
        vlcCommands.push(...this.ensureRateReset());
        this.recordSample(vlc, localNowMs);
        return {
          vlcCommands,
          roomEvents,
          syncStatus: 'unsynced',
          syncReason: this.unsyncedReason,
          driftMs: Math.round((targetTimeSec - vlc.mediaTimeSec) * 1000),
          targetTimeSec,
        };
      }
    }

    // 6. Flush debounced user seek once scrubber stops moving
    if (this.pendingSeek !== null) {
      if (canControlRoom && localNowMs - this.pendingSeek.lastSeenMs >= this.cfg.seekDebounceMs) {
        const finalTarget = vlc.mediaTimeSec;
        const isPlaying = vlc.state === 'playing';
        this.pendingSeek = null;
        roomEvents.push({ type: 'seek', mediaTime: finalTarget, isPlaying });
        vlcCommands.push(...this.ensureRateReset());
        this.suppressionUntilMs = localNowMs + this.cfg.suppressionMs;
        this.expectedState = isPlaying ? 'playing' : 'paused';
        this.expectedTimeSec = finalTarget;
        this.recordSample(vlc, localNowMs);
        return {
          vlcCommands,
          roomEvents,
          syncStatus: 'synced',
          syncReason: null,
          driftMs: 0,
          targetTimeSec: finalTarget,
        };
      }
      // Keep waiting while user is still dragging
      if (canControlRoom) {
        this.recordSample(vlc, localNowMs);
        return {
          vlcCommands,
          roomEvents,
          syncStatus: 'synced',
          syncReason: null,
          driftMs: 0,
          targetTimeSec: vlc.mediaTimeSec,
        };
      }
    }

    // 7. Continuous drift handling
    const driftSec = targetTimeSec - vlc.mediaTimeSec;
    const driftMs = Math.round(driftSec * 1000);
    const absDriftMs = Math.abs(driftMs);

    // Author is the reference timeline in author-only mode: never slew/seek the Author;
    // instead refresh the room anchor if the Author's own VLC stalled/shifted significantly.
    if (isAuthor && controlMode === 'author') {
      vlcCommands.push(...this.ensureRateReset());
      if (roomPlayback.isPlaying && vlc.state === 'playing' && Math.abs(driftSec) >= this.cfg.authorAnchorRefreshSec) {
        roomEvents.push({ type: 'seek', mediaTime: vlc.mediaTimeSec, isPlaying: true });
        this.suppressionUntilMs = localNowMs + this.cfg.suppressionMs;
        this.expectedState = 'playing';
        this.expectedTimeSec = vlc.mediaTimeSec;
      }
      this.recordSample(vlc, localNowMs);
      return {
        vlcCommands,
        roomEvents,
        syncStatus: 'synced',
        syncReason: null,
        driftMs: 0,
        targetTimeSec: vlc.mediaTimeSec,
      };
    }

    // Follower continuous lock
    if (!roomPlayback.isPlaying) {
      // Paused room: keep paused and rate=1.0; snap only if noticeably off outside keyframe cooldown
      vlcCommands.push(...this.ensureRateReset());
      if (vlc.state === 'playing') {
        vlcCommands.push({ type: 'pause' });
        this.expectedState = 'paused';
        this.suppressionUntilMs = localNowMs + this.cfg.suppressionMs;
      }
      if (
        absDriftMs > 400 &&
        !this.isWithinKeyframeCooldown(vlc.mediaTimeSec, targetTimeSec, localNowMs)
      ) {
        this.issueHardSeek(targetTimeSec, localNowMs, vlcCommands, 'paused');
      }
      this.recordSample(vlc, localNowMs);
      return {
        vlcCommands,
        roomEvents,
        syncStatus: 'synced',
        syncReason: null,
        driftMs,
        targetTimeSec,
      };
    }

    // Playing room: make sure follower is playing
    if (vlc.state !== 'playing') {
      vlcCommands.push({ type: 'resume' });
      this.expectedState = 'playing';
      this.suppressionUntilMs = localNowMs + this.cfg.suppressionMs;
    }

    if (absDriftMs <= this.cfg.deadbandMs) {
      vlcCommands.push(...this.ensureRateReset());
    } else if (
      absDriftMs > this.cfg.hardSeekThresholdMs &&
      !this.isWithinKeyframeCooldown(vlc.mediaTimeSec, targetTimeSec, localNowMs)
    ) {
      this.issueHardSeek(targetTimeSec, localNowMs, vlcCommands, 'playing');
    } else {
      // Two-stage smooth playback rate slewing:
      // - Larger drift (>= 0.8s): faster catch-up up to ±maxCatchupRateDelta (e.g. [0.92, 1.08])
      // - Smaller drift (< 0.8s): gentle proportional taper within ±maxRateDelta (e.g. [0.95, 1.05])
      const activeCap =
        absDriftMs >= 800 ? this.cfg.maxCatchupRateDelta : this.cfg.maxRateDelta;
      const delta = clamp(
        driftSec * (absDriftMs >= 800 ? this.cfg.rateGain * 1.15 : this.cfg.rateGain),
        -activeCap,
        activeCap,
      );
      const desiredRate = roundTo(1 + delta, 3);
      if (Math.abs(desiredRate - this.currentCommandedRate) >= 0.005) {
        this.currentCommandedRate = desiredRate;
        vlcCommands.push({ type: 'rate', value: desiredRate });
      }
    }

    this.recordSample(vlc, localNowMs);
    return {
      vlcCommands,
      roomEvents,
      syncStatus: 'synced',
      syncReason: null,
      driftMs,
      targetTimeSec,
    };
  }

  private applyTargetToVlc(
    vlc: VlcStatusSnapshot,
    shouldPlay: boolean,
    targetTimeSec: number,
    localNowMs: number,
    vlcCommands: VlcCommand[],
    forceSeek: boolean,
  ): void {
    const absDriftMs = Math.abs(targetTimeSec - vlc.mediaTimeSec) * 1000;
    vlcCommands.push(...this.ensureRateReset());

    // VLC HTTP seeks in integer seconds, so avoid needless seeks for sub-0.6s differences
    // (smooth rate slewing closes any tiny remainder during playback without jumping).
    const needsSeek = forceSeek ? absDriftMs > 600 : absDriftMs > 700;
    let stateChanged = false;
    if (needsSeek) {
      this.issueHardSeek(targetTimeSec, localNowMs, vlcCommands, shouldPlay ? 'playing' : 'paused');
    }

    if (shouldPlay && vlc.state !== 'playing') {
      vlcCommands.push({ type: 'resume' });
      stateChanged = true;
    } else if (!shouldPlay && vlc.state === 'playing') {
      vlcCommands.push({ type: 'pause' });
      stateChanged = true;
    }

    if (needsSeek || stateChanged) {
      this.expectedState = shouldPlay ? 'playing' : 'paused';
      this.expectedTimeSec = needsSeek ? targetTimeSec : vlc.mediaTimeSec;
      this.suppressionUntilMs = localNowMs + this.cfg.suppressionMs;
    } else {
      // VLC already matches the target — no settling suppression needed
      this.expectedState = null;
      this.expectedTimeSec = null;
      this.suppressionUntilMs = 0;
    }
  }

  private issueHardSeek(
    targetTimeSec: number,
    localNowMs: number,
    vlcCommands: VlcCommand[],
    expectedState: 'playing' | 'paused',
  ): void {
    // Hard seek commands to VLC are rounded to integer seconds so VLC 3.x never misparses decimals.
    const clampedTarget = Math.max(0, Math.round(targetTimeSec));
    vlcCommands.push({ type: 'seek', value: clampedTarget });
    this.lastHardSeekTargetSec = clampedTarget;
    this.lastHardSeekAtMs = localNowMs;
    this.expectedState = expectedState;
    this.expectedTimeSec = clampedTarget;
    this.suppressionUntilMs = localNowMs + this.cfg.suppressionMs;
  }

  private isWithinKeyframeCooldown(
    actualSec: number,
    targetSec: number,
    localNowMs: number,
  ): boolean {
    if (this.lastHardSeekTargetSec === null) return false;
    if (localNowMs - this.lastHardSeekAtMs > this.cfg.hardSeekCooldownMs) return false;
    // Prevent re-seeking to the same keyframe-snapped spot
    const nearPreviousSeekTarget =
      Math.abs(targetSec - this.lastHardSeekTargetSec) <= this.cfg.keyframeToleranceSec;
    const landedNearKeyFrame =
      Math.abs(actualSec - this.lastHardSeekTargetSec) <= this.cfg.keyframeToleranceSec;
    return nearPreviousSeekTarget && landedNearKeyFrame;
  }

  private detectUserChange(
    vlc: VlcStatusSnapshot,
    localNowMs: number,
  ):
    | { type: 'play'; mediaTime: number }
    | { type: 'pause'; mediaTime: number }
    | { type: 'seek_detected'; mediaTime: number }
    | null {
    const prev = this.previousSample;
    if (!prev) return null;

    // Play/pause transition
    if (prev.state === 'playing' && vlc.state === 'paused') {
      return { type: 'pause', mediaTime: vlc.mediaTimeSec };
    }
    if (prev.state === 'paused' && vlc.state === 'playing') {
      return { type: 'play', mediaTime: vlc.mediaTimeSec };
    }

    // Unexpected position jump (user scrubbed or used arrow keys)
    const dtSec = Math.max(0, (localNowMs - prev.atMs) / 1000);
    const predictedSec =
      prev.state === 'playing' ? prev.mediaTimeSec + dtSec * prev.rate : prev.mediaTimeSec;
    const jumpSec = Math.abs(vlc.mediaTimeSec - predictedSec);

    if (jumpSec >= this.cfg.userSeekThresholdSec) {
      // Ignore temporary playback stall where media time didn't actually move (let drift correction catch up)
      if (
        prev.state === 'playing' &&
        vlc.state === 'playing' &&
        Math.abs(vlc.mediaTimeSec - prev.mediaTimeSec) < 0.1
      ) {
        return null;
      }
      // Ignore a post-seek keyframe landing bounce if it's within keyframe tolerance of our last hard seek
      if (
        this.lastHardSeekTargetSec !== null &&
        localNowMs - this.lastHardSeekAtMs <= this.cfg.hardSeekCooldownMs &&
        Math.abs(vlc.mediaTimeSec - this.lastHardSeekTargetSec) <= this.cfg.keyframeToleranceSec
      ) {
        return null;
      }
      return { type: 'seek_detected', mediaTime: vlc.mediaTimeSec };
    }

    return null;
  }

  private ensureRateReset(): VlcCommand[] {
    if (Math.abs(this.currentCommandedRate - 1) >= 0.005) {
      this.currentCommandedRate = 1;
      return [{ type: 'rate', value: 1 }];
    }
    return [];
  }

  private recordSample(vlc: VlcStatusSnapshot, localNowMs: number): void {
    this.previousSample = {
      state: vlc.state,
      mediaTimeSec: vlc.mediaTimeSec,
      rate: vlc.rate,
      atMs: localNowMs,
    };
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
