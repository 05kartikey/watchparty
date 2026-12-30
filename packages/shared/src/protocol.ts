import { z } from 'zod';

export const PROTOCOL_VERSION = 1;
export const MAX_MESSAGE_BYTES = 16 * 1024;
export const DEFAULT_DURATION_TOLERANCE_SEC = 3;
export const DEFAULT_SIZE_TOLERANCE_RATIO = 0.05; // ±5% file size tolerance when duration matches
export const PASSKEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // No 0/O, 1/I/L
export const PASSKEY_RAW_LENGTH = 8;

export const ControlModeSchema = z.enum(['author', 'everyone']);
export type ControlMode = z.infer<typeof ControlModeSchema>;

export const SyncStatusSchema = z.enum(['synced', 'unsynced', 'waiting']);
export type SyncStatus = z.infer<typeof SyncStatusSchema>;

export const FileMatchStatusSchema = z.enum([
  'waiting_author',
  'no_file',
  'checking',
  'exact_match',
  'duration_match',
  'mismatch',
]);
export type FileMatchStatus = z.infer<typeof FileMatchStatusSchema>;

export const MediaSignatureSchema = z.object({
  displayName: z.string().trim().min(1).max(260),
  fileSize: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  partialHash: z.string().regex(/^[0-9a-f]{64}$/),
  durationSec: z.number().positive().finite().nullable(),
});
export type MediaSignature = z.infer<typeof MediaSignatureSchema>;

export const PlaybackStateSchema = z.object({
  isPlaying: z.boolean(),
  anchorMediaTime: z.number().nonnegative().finite(),
  anchorServerTime: z.number().nonnegative().finite(),
  version: z.number().int().nonnegative(),
  updatedBy: z.string().nullable(),
});
export type PlaybackState = z.infer<typeof PlaybackStateSchema>;

export const MemberSnapshotSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(32),
  isAuthor: z.boolean(),
  connected: z.boolean(),
  joinedAt: z.number().nonnegative().finite(),
  fileMatch: FileMatchStatusSchema,
  overrideDurationMatch: z.boolean(),
  fileDurationSec: z.number().positive().finite().nullable(),
  fileDisplayName: z.string().max(260).nullable(),
  syncStatus: SyncStatusSchema,
  syncReason: z.string().max(120).nullable(),
});
export type MemberSnapshot = z.infer<typeof MemberSnapshotSchema>;

export const RoomSnapshotSchema = z.object({
  passkey: z.string().min(4).max(20),
  authorId: z.string().min(1).max(64),
  controlMode: ControlModeSchema,
  referenceFile: MediaSignatureSchema.nullable(),
  playback: PlaybackStateSchema,
  members: z.array(MemberSnapshotSchema),
  serverTime: z.number().nonnegative().finite(),
});
export type RoomSnapshot = z.infer<typeof RoomSnapshotSchema>;

export const DisplayNameSchema = z
  .string()
  .trim()
  .min(1, 'Name is required')
  .max(32, 'Name must be 32 characters or less');

export const PasskeySchema = z
  .string()
  .trim()
  .transform((v) => normalizePasskey(v))
  .refine((v) => v.length === PASSKEY_RAW_LENGTH && /^[A-Z2-9]+$/.test(v), {
    message: 'Enter a valid 8-character room passkey',
  });

// --- Client -> Server Messages ---

export const CreateRoomMsgSchema = z.object({
  type: z.literal('create_room'),
  protocolVersion: z.number().int(),
  name: DisplayNameSchema,
});

export const JoinRoomMsgSchema = z.object({
  type: z.literal('join_room'),
  protocolVersion: z.number().int(),
  name: DisplayNameSchema,
  passkey: PasskeySchema,
});

export const ResumeSessionMsgSchema = z.object({
  type: z.literal('resume_session'),
  protocolVersion: z.number().int(),
  passkey: PasskeySchema,
  memberId: z.string().min(1).max(64),
  resumeToken: z.string().min(16).max(128),
});

export const LeaveRoomMsgSchema = z.object({
  type: z.literal('leave_room'),
});

export const SetFileMsgSchema = z.object({
  type: z.literal('set_file'),
  file: MediaSignatureSchema.nullable(),
  overrideDurationMatch: z.boolean().optional(),
});

export const SetControlModeMsgSchema = z.object({
  type: z.literal('set_control_mode'),
  mode: ControlModeSchema,
});

export const TransferOwnershipMsgSchema = z.object({
  type: z.literal('transfer_ownership'),
  targetMemberId: z.string().min(1).max(64),
});

export const PlaybackActionMsgSchema = z.object({
  type: z.literal('playback_action'),
  action: z.enum(['play', 'pause', 'seek']),
  mediaTime: z.number().nonnegative().finite(),
  isPlaying: z.boolean().optional(), // used for seek
  clientVersionSeen: z.number().int().nonnegative().optional(),
});

export const SyncStatusMsgSchema = z.object({
  type: z.literal('sync_status'),
  status: SyncStatusSchema,
  reason: z.string().max(120).nullable().optional(),
});

export const RequestResyncMsgSchema = z.object({
  type: z.literal('request_resync'),
});

export const PingMsgSchema = z.object({
  type: z.literal('ping'),
  t0: z.number().finite(),
});

export const ClientMessageSchema = z.discriminatedUnion('type', [
  CreateRoomMsgSchema,
  JoinRoomMsgSchema,
  ResumeSessionMsgSchema,
  LeaveRoomMsgSchema,
  SetFileMsgSchema,
  SetControlModeMsgSchema,
  TransferOwnershipMsgSchema,
  PlaybackActionMsgSchema,
  SyncStatusMsgSchema,
  RequestResyncMsgSchema,
  PingMsgSchema,
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

// --- Server -> Client Messages ---

export const ErrorCodeSchema = z.enum([
  'INVALID_MESSAGE',
  'PROTOCOL_MISMATCH',
  'RATE_LIMITED',
  'ROOM_NOT_FOUND',
  'ROOM_FULL',
  'SERVER_FULL',
  'NOT_IN_ROOM',
  'UNAUTHORIZED',
  'FILE_NOT_MATCHED',
  'INVALID_SESSION',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const NotificationKindSchema = z.enum([
  'member_joined',
  'member_left',
  'member_disconnected',
  'member_reconnected',
  'author_changed',
  'reference_file_changed',
  'control_mode_changed',
]);
export type NotificationKind = z.infer<typeof NotificationKindSchema>;

export const ServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('session_joined'),
    protocolVersion: z.number().int(),
    memberId: z.string(),
    resumeToken: z.string(),
    room: RoomSnapshotSchema,
  }),
  z.object({
    type: z.literal('room_state'),
    room: RoomSnapshotSchema,
  }),
  z.object({
    type: z.literal('notification'),
    kind: NotificationKindSchema,
    message: z.string().max(200),
    memberId: z.string().optional(),
    serverTime: z.number().nonnegative().finite(),
  }),
  z.object({
    type: z.literal('pong'),
    t0: z.number().finite(),
    serverTime: z.number().nonnegative().finite(),
  }),
  z.object({
    type: z.literal('author_sync_probe'),
  }),
  z.object({
    type: z.literal('error'),
    code: ErrorCodeSchema,
    message: z.string().max(240),
  }),
]);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;

export function normalizePasskey(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function formatPasskey(raw: string): string {
  const clean = normalizePasskey(raw);
  if (clean.length === PASSKEY_RAW_LENGTH) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return clean;
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

/**
 * Validates WebSocket server URL:
 * - Enforces wss:// for all remote hosts to protect integrity and privacy in transit.
 * - Permits ws:// strictly for loopback addresses (local development / side-by-side testing).
 */
export function validateServerUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'Server URL is required' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Enter a valid WebSocket URL (e.g. wss://your-server.com)' };
  }
  if (parsed.protocol === 'wss:') {
    return { ok: true, url: parsed.toString() };
  }
  if (parsed.protocol === 'ws:') {
    if (isLoopbackHost(parsed.hostname)) {
      return { ok: true, url: parsed.toString() };
    }
    return {
      ok: false,
      error: 'Remote servers must use wss:// (encrypted) for security',
    };
  }
  return { ok: false, error: 'Server URL must start with wss:// (or ws:// for localhost)' };
}

/**
 * Computes canonical media timestamp for a playback anchor at a given server clock instant.
 */
export function computeTargetMediaTime(playback: PlaybackState, serverNowMs: number): number {
  if (!playback.isPlaying) {
    return Math.max(0, playback.anchorMediaTime);
  }
  const elapsedSec = (serverNowMs - playback.anchorServerTime) / 1000;
  // Clamp negative clock noise gently to avoid jumping backward on sub-ms rounding
  const safeElapsed = elapsedSec < 0 ? 0 : elapsedSec;
  return Math.max(0, playback.anchorMediaTime + safeElapsed);
}
