import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type VlcPlayState = 'playing' | 'paused' | 'stopped' | 'unknown';

export interface VlcStatusSnapshot {
  state: VlcPlayState;
  mediaTimeSec: number;
  lengthSec: number;
  rate: number;
  filename: string | null;
  hasMedia: boolean;
  isEof: boolean;
}

/**
 * Fixes VLC's well-known locale JSON bug where non-English OS locales emit decimal commas
 * inside unquoted numbers (e.g. `"position": 0,15` instead of `"position": 0.15`).
 * Only invoked as a fallback when strict JSON.parse fails.
 */
export function sanitizeVlcJson(raw: string): string {
  // Replace comma decimals only when preceded by digits after `:` or `[` or `,` (with optional whitespace/minus)
  // and followed by digits and a JSON delimiter (`,` `}` `]` or whitespace).
  return raw.replace(
    /(:\s*-?\d+),(\d+)(?=\s*[,}\]])/g,
    '$1.$2',
  );
}

/**
 * Parses VLC HTTP `/requests/status.json` defensively.
 * - Handles locale decimal-comma bug.
 * - Computes sub-second `mediaTimeSec` using float `position * length` (with fallback to `time`).
 * - Guards against `length <= 0`, missing fields, and `NaN`.
 */
export function parseVlcStatusJson(raw: string): VlcStatusSnapshot {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    data = JSON.parse(sanitizeVlcJson(raw));
  }

  if (typeof data !== 'object' || data === null) {
    throw new Error('VLC status payload is not a JSON object');
  }

  const obj = data as Record<string, unknown>;
  const rawState = typeof obj.state === 'string' ? obj.state.toLowerCase() : '';
  const state: VlcPlayState =
    rawState === 'playing'
      ? 'playing'
      : rawState === 'paused'
        ? 'paused'
        : rawState === 'stopped'
          ? 'stopped'
          : 'unknown';

  const lengthSec = toSafeNonNegativeNumber(obj.length, 0);
  const rawTime = toSafeNonNegativeNumber(obj.time, 0);
  const rawPos = toSafeNumber(obj.position, -1);
  const rateRaw = toSafeNumber(obj.rate, 1);
  const rate = rateRaw > 0 && rateRaw <= 16 ? rateRaw : 1;

  let mediaTimeSec = rawTime;
  if (lengthSec > 0 && rawPos >= 0 && rawPos <= 1.001) {
    const posTime = Math.min(lengthSec, rawPos * lengthSec);
    // Prefer high-precision `position * length`, sanity-checked against integer `time`
    if (rawTime === 0 || Math.abs(posTime - rawTime) <= 2.5) {
      mediaTimeSec = posTime;
    } else {
      mediaTimeSec = rawTime;
    }
  }

  const filename = extractFilename(obj);
  const hasMedia =
    state !== 'stopped' && (lengthSec > 0 || filename !== null || mediaTimeSec > 0);
  const isEof =
    (state === 'stopped' && filename !== null) ||
    (lengthSec > 2 && mediaTimeSec >= lengthSec - 1.0);

  return {
    state,
    mediaTimeSec: Math.max(0, mediaTimeSec),
    lengthSec,
    rate,
    filename,
    hasMedia,
    isEof,
  };
}

function extractFilename(obj: Record<string, unknown>): string | null {
  const info = obj.information;
  if (typeof info !== 'object' || info === null) return null;
  const category = (info as Record<string, unknown>).category;
  if (typeof category !== 'object' || category === null) return null;
  const meta = (category as Record<string, unknown>).meta;
  if (typeof meta !== 'object' || meta === null) return null;
  const raw = (meta as Record<string, unknown>).filename;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  return raw.trim();
}

/**
 * Normalizes a VLC filename or local file path for reliable swap-detection across Windows/POSIX/URIs.
 */
export function normalizeMediaBasename(rawPathOrName: string): string {
  let value = rawPathOrName.trim();
  if (/^file:\/\//i.test(value)) {
    try {
      value = decodeURIComponent(value.replace(/^file:\/+/i, ''));
    } catch {
      value = value.replace(/^file:\/+/i, '');
    }
  } else {
    try {
      value = decodeURIComponent(value);
    } catch {
      // Keep original string if not valid percent-encoding
    }
  }
  const unified = value.replace(/\\/g, '/');
  return path.posix.basename(unified).toLowerCase();
}

/**
 * Extracts the absolute local disk path of the currently active playlist item from VLC's
 * `/requests/playlist.json` response. Returns null for non-file streams or missing items.
 */
export function extractCurrentPlaylistFilePath(raw: string): string | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    data = JSON.parse(sanitizeVlcJson(raw));
  }
  const uri = findCurrentItemUri(data);
  if (!uri || !/^file:\/\//i.test(uri)) {
    return null;
  }
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

function findCurrentItemUri(node: unknown): string | null {
  if (typeof node !== 'object' || node === null) return null;
  const obj = node as Record<string, unknown>;
  if (obj.current === 'current' && typeof obj.uri === 'string' && obj.uri.trim().length > 0) {
    return obj.uri.trim();
  }
  if (Array.isArray(obj.children)) {
    for (const child of obj.children) {
      const found = findCurrentItemUri(child);
      if (found) return found;
    }
  }
  return null;
}

function toSafeNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value.replace(',', '.'));
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function toSafeNonNegativeNumber(value: unknown, fallback: number): number {
  const n = toSafeNumber(value, fallback);
  return n >= 0 ? n : fallback;
}
