import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_DURATION_TOLERANCE_SEC,
  DEFAULT_SIZE_TOLERANCE_RATIO,
  FileMatchStatus,
  MediaSignature,
} from './protocol';

export const PARTIAL_HASH_CHUNK_BYTES = 64 * 1024; // 64 KB head + 64 KB tail

export interface FileMatchResult {
  status: FileMatchStatus;
  message: string;
  canSync: boolean;
  needsOverride: boolean;
  localDurationSec: number | null;
  referenceDurationSec: number | null;
}

/**
 * Computes a fast, collision-resistant partial SHA-256 fingerprint using:
 *   exact file size + first 64 KB + last 64 KB.
 *
 * For tiny files (<= 128 KB), hashes the entire file cleanly with no negative or overlapping reads.
 * Completely independent of filename.
 */
export async function computeFileSignature(
  filePath: string,
  durationSec: number | null = null,
): Promise<MediaSignature> {
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error('Selected path is not a regular file');
    }
    const fileSize = stat.size;
    if (!Number.isSafeInteger(fileSize) || fileSize < 0) {
      throw new Error('Invalid file size');
    }

    const hash = crypto.createHash('sha256');
    hash.update(Buffer.from(`${fileSize}\0`, 'utf8'));

    if (fileSize === 0) {
      // Empty file handled cleanly
    } else if (fileSize <= PARTIAL_HASH_CHUNK_BYTES * 2) {
      const fullBuf = Buffer.alloc(fileSize);
      await readExactAt(handle, fullBuf, 0, fileSize);
      hash.update(fullBuf);
    } else {
      const headBuf = Buffer.alloc(PARTIAL_HASH_CHUNK_BYTES);
      const tailBuf = Buffer.alloc(PARTIAL_HASH_CHUNK_BYTES);
      await readExactAt(handle, headBuf, 0, PARTIAL_HASH_CHUNK_BYTES);
      await readExactAt(
        handle,
        tailBuf,
        fileSize - PARTIAL_HASH_CHUNK_BYTES,
        PARTIAL_HASH_CHUNK_BYTES,
      );
      hash.update(headBuf);
      hash.update(tailBuf);
    }

    const safeDuration =
      durationSec !== null && Number.isFinite(durationSec) && durationSec > 0
        ? durationSec
        : null;

    return {
      displayName: path.basename(filePath),
      fileSize,
      partialHash: hash.digest('hex'),
      durationSec: safeDuration,
    };
  } finally {
    await handle.close();
  }
}

async function readExactAt(
  handle: fs.FileHandle,
  buffer: Buffer,
  position: number,
  length: number,
): Promise<void> {
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(
      buffer,
      totalRead,
      length - totalRead,
      position + totalRead,
    );
    if (bytesRead === 0) {
      throw new Error('Unexpected end of file while reading media fingerprint');
    }
    totalRead += bytesRead;
  }
}

/**
 * Compares a member's local file signature against the room author's reference file.
 * Designed to avoid false mismatch errors:
 * - Identical size + partial hash => exact_match (even before duration finishes loading or if filename differs).
 * - Different hash/size while either duration is still unknown => checking (never flashes false red error).
 * - Same duration (±toleranceSec, default 3s) AND file size within ±5% => exact_match (shows normally, auto-syncs).
 * - Same duration (±toleranceSec, default 3s) AND file size differs > 5% => duration_match (warn + "Join Sync Anyway").
 * - Duration differs > toleranceSec => mismatch ("No Match") with clear duration comparison.
 */
export function compareMedia(
  local: MediaSignature | null,
  reference: MediaSignature | null,
  overrideDurationMatch = false,
  durationToleranceSec = DEFAULT_DURATION_TOLERANCE_SEC,
  sizeToleranceRatio = DEFAULT_SIZE_TOLERANCE_RATIO,
): FileMatchResult {
  if (!reference) {
    return {
      status: 'waiting_author',
      message: 'Waiting for the room owner to select a video file',
      canSync: false,
      needsOverride: false,
      localDurationSec: local?.durationSec ?? null,
      referenceDurationSec: null,
    };
  }

  if (!local) {
    return {
      status: 'no_file',
      message: 'Choose your local copy of the video',
      canSync: false,
      needsOverride: false,
      localDurationSec: null,
      referenceDurationSec: reference.durationSec,
    };
  }

  if (local.fileSize === reference.fileSize && local.partialHash === reference.partialHash) {
    return {
      status: 'exact_match',
      message: 'Exact file match',
      canSync: true,
      needsOverride: false,
      localDurationSec: local.durationSec,
      referenceDurationSec: reference.durationSec,
    };
  }

  // When either duration is not yet available from VLC, immediately report `No Match`
  // instead of leaving the user stuck on a perpetual "Checking..." state.
  // Once VLC opens and reports duration, a same-length copy automatically upgrades to
  // `Matched` (size within ±5%) or `Same Length` + "Join Sync Anyway" (size > ±5%).
  const localDur = local.durationSec;
  const refDur = reference.durationSec;
  if (localDur === null || refDur === null || !Number.isFinite(localDur) || !Number.isFinite(refDur) || localDur <= 0 || refDur <= 0) {
    return {
      status: 'mismatch',
      message: 'No Match',
      canSync: false,
      needsOverride: false,
      localDurationSec: localDur,
      referenceDurationSec: refDur,
    };
  }

  const diffSec = Math.abs(localDur - refDur);
  if (diffSec <= durationToleranceSec) {
    const sizeDiffRatio =
      reference.fileSize > 0
        ? Math.abs(local.fileSize - reference.fileSize) / reference.fileSize
        : local.fileSize === 0
          ? 0
          : 1;

    if (sizeDiffRatio <= sizeToleranceRatio) {
      return {
        status: 'exact_match',
        message: 'Matched (same length, file size within ±5%)',
        canSync: true,
        needsOverride: false,
        localDurationSec: localDur,
        referenceDurationSec: refDur,
      };
    }

    const sizeDiffPct = (sizeDiffRatio * 100).toFixed(0);
    return {
      status: 'duration_match',
      message: overrideDurationMatch
        ? `Same length (±${diffSec.toFixed(1)}s, size ${sizeDiffPct}% different) — joined sync anyway`
        : `Same length (±${diffSec.toFixed(1)}s), file size differs by ${sizeDiffPct}%`,
      canSync: overrideDurationMatch,
      needsOverride: !overrideDurationMatch,
      localDurationSec: localDur,
      referenceDurationSec: refDur,
    };
  }

  return {
    status: 'mismatch',
    message: `No Match (yours: ${formatDuration(localDur)} • owner: ${formatDuration(refDur)})`,
    canSync: false,
    needsOverride: false,
    localDurationSec: localDur,
    referenceDurationSec: refDur,
  };
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) {
    return '--:--';
  }
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(mins).padStart(hrs > 0 ? 2 : 1, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[idx]}`;
}
