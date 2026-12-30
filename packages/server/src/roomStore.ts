import crypto from 'node:crypto';
import {
  compareMedia,
  ControlMode,
  ErrorCode,
  FileMatchStatus,
  formatPasskey,
  MediaSignature,
  MemberSnapshot,
  normalizePasskey,
  NotificationKind,
  PASSKEY_ALPHABET,
  PASSKEY_RAW_LENGTH,
  PlaybackState,
  RoomSnapshot,
  SyncStatus,
} from '@watchparty/shared';

export interface RoomStoreOptions {
  maxRooms: number;
  maxMembersPerRoom: number;
  disconnectGraceMs: number;
  emptyRoomTtlMs: number;
}

export interface RoomStoreCallbacks {
  onBroadcastState: (passkeyKey: string, snapshot: RoomSnapshot) => void;
  onBroadcastNotification: (
    passkeyKey: string,
    kind: NotificationKind,
    message: string,
    memberId?: string,
  ) => void;
}

export interface InternalMember {
  id: string;
  name: string;
  resumeTokenHash: string;
  connected: boolean;
  joinedAt: number;
  localFile: MediaSignature | null;
  overrideDurationMatch: boolean;
  fileMatch: FileMatchStatus;
  syncStatus: SyncStatus;
  syncReason: string | null;
  disconnectTimer: NodeJS.Timeout | null;
}

export interface InternalRoom {
  passkeyKey: string;
  passkeyDisplay: string;
  authorId: string;
  controlMode: ControlMode;
  referenceFile: MediaSignature | null;
  playback: PlaybackState;
  members: Map<string, InternalMember>;
  emptyTimer: NodeJS.Timeout | null;
}

export type StoreError = { ok: false; code: ErrorCode; message: string };
export type JoinResult =
  | {
      ok: true;
      passkeyKey: string;
      memberId: string;
      resumeToken: string;
      snapshot: RoomSnapshot;
    }
  | StoreError;

export type SimpleResult = { ok: true; passkeyKey: string; snapshot: RoomSnapshot } | StoreError;

/**
 * Generates an unbiased CSPRNG passkey using rejection sampling.
 */
function generatePasskey(): string {
  const len = PASSKEY_ALPHABET.length;
  const maxUnbiased = Math.floor(256 / len) * len;
  let result = '';
  while (result.length < PASSKEY_RAW_LENGTH) {
    const bytes = crypto.randomBytes(PASSKEY_RAW_LENGTH);
    for (let i = 0; i < bytes.length && result.length < PASSKEY_RAW_LENGTH; i += 1) {
      const b = bytes[i]!;
      if (b < maxUnbiased) {
        result += PASSKEY_ALPHABET[b % len];
      }
    }
  }
  return result;
}

function generateToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export class RoomStore {
  private readonly rooms = new Map<string, InternalRoom>();

  constructor(
    private readonly options: RoomStoreOptions,
    private readonly callbacks: RoomStoreCallbacks,
  ) {}

  public getRoomCount(): number {
    return this.rooms.size;
  }

  public getConnectedMemberIds(passkeyKey: string): string[] {
    const room = this.rooms.get(passkeyKey);
    if (!room) return [];
    const ids: string[] = [];
    for (const member of room.members.values()) {
      if (member.connected) ids.push(member.id);
    }
    return ids;
  }

  public createRoom(name: string, nowMs: number = Date.now()): JoinResult {
    if (this.rooms.size >= this.options.maxRooms) {
      return { ok: false, code: 'SERVER_FULL', message: 'Server is at maximum room capacity' };
    }

    let passkeyKey = generatePasskey();
    while (this.rooms.has(passkeyKey)) {
      passkeyKey = generatePasskey();
    }

    const memberId = `m_${crypto.randomBytes(8).toString('hex')}`;
    const resumeToken = generateToken();
    const member: InternalMember = {
      id: memberId,
      name,
      resumeTokenHash: hashToken(resumeToken),
      connected: true,
      joinedAt: nowMs,
      localFile: null,
      overrideDurationMatch: false,
      fileMatch: 'waiting_author',
      syncStatus: 'waiting',
      syncReason: 'Select a video file to start',
      disconnectTimer: null,
    };

    const room: InternalRoom = {
      passkeyKey,
      passkeyDisplay: formatPasskey(passkeyKey),
      authorId: memberId,
      controlMode: 'author',
      referenceFile: null,
      playback: {
        isPlaying: false,
        anchorMediaTime: 0,
        anchorServerTime: nowMs,
        version: 0,
        updatedBy: null,
      },
      members: new Map([[memberId, member]]),
      emptyTimer: null,
    };

    this.rooms.set(passkeyKey, room);
    return {
      ok: true,
      passkeyKey,
      memberId,
      resumeToken,
      snapshot: this.buildSnapshot(room, nowMs),
    };
  }

  public joinRoom(rawPasskey: string, name: string, nowMs: number = Date.now()): JoinResult {
    const passkeyKey = normalizePasskey(rawPasskey);
    const room = this.rooms.get(passkeyKey);
    if (!room || !this.hasConnectedMember(room)) {
      return { ok: false, code: 'ROOM_NOT_FOUND', message: 'No active room found with that passkey' };
    }
    if (room.members.size >= this.options.maxMembersPerRoom) {
      return { ok: false, code: 'ROOM_FULL', message: 'This room is full' };
    }

    this.cancelEmptyTimer(room);

    const memberId = `m_${crypto.randomBytes(8).toString('hex')}`;
    const resumeToken = generateToken();
    const match = compareMedia(null, room.referenceFile, false);
    const member: InternalMember = {
      id: memberId,
      name,
      resumeTokenHash: hashToken(resumeToken),
      connected: true,
      joinedAt: nowMs,
      localFile: null,
      overrideDurationMatch: false,
      fileMatch: match.status,
      syncStatus: 'waiting',
      syncReason: room.referenceFile ? 'Choose your matching file' : 'Waiting for owner file',
      disconnectTimer: null,
    };

    room.members.set(memberId, member);
    const snapshot = this.buildSnapshot(room, nowMs);
    this.callbacks.onBroadcastNotification(passkeyKey, 'member_joined', `${name} joined the room`, memberId);
    this.callbacks.onBroadcastState(passkeyKey, snapshot);

    return { ok: true, passkeyKey, memberId, resumeToken, snapshot };
  }

  public resumeSession(
    rawPasskey: string,
    memberId: string,
    resumeToken: string,
    nowMs: number = Date.now(),
  ): JoinResult {
    const passkeyKey = normalizePasskey(rawPasskey);
    const room = this.rooms.get(passkeyKey);
    if (!room) {
      return { ok: false, code: 'ROOM_NOT_FOUND', message: 'Room no longer exists' };
    }
    const member = room.members.get(memberId);
    if (!member) {
      return { ok: false, code: 'INVALID_SESSION', message: 'Session expired — please rejoin with the passkey' };
    }

    const tokenHash = hashToken(resumeToken);
    if (!timingSafeHexEqual(member.resumeTokenHash, tokenHash)) {
      return { ok: false, code: 'INVALID_SESSION', message: 'Invalid session token' };
    }

    const wasDisconnected = !member.connected;
    if (member.disconnectTimer) {
      clearTimeout(member.disconnectTimer);
      member.disconnectTimer = null;
    }
    this.cancelEmptyTimer(room);
    member.connected = true;

    const snapshot = this.buildSnapshot(room, nowMs);
    if (wasDisconnected) {
      this.callbacks.onBroadcastNotification(
        passkeyKey,
        'member_reconnected',
        `${member.name} reconnected`,
        member.id,
      );
    }
    this.callbacks.onBroadcastState(passkeyKey, snapshot);

    return { ok: true, passkeyKey, memberId, resumeToken, snapshot };
  }

  public setFile(
    passkeyKey: string,
    memberId: string,
    file: MediaSignature | null,
    overrideDurationMatch = false,
    nowMs: number = Date.now(),
  ): SimpleResult {
    const room = this.rooms.get(passkeyKey);
    if (!room) return { ok: false, code: 'NOT_IN_ROOM', message: 'Room not found' };
    const member = room.members.get(memberId);
    if (!member) return { ok: false, code: 'NOT_IN_ROOM', message: 'Member not in room' };

    const isAuthor = room.authorId === memberId;
    member.localFile = file;

    if (isAuthor) {
      const prevRef = room.referenceFile;
      const isSameRefFile =
        prevRef !== null &&
        file !== null &&
        prevRef.fileSize === file.fileSize &&
        prevRef.partialHash === file.partialHash;

      room.referenceFile = file;
      member.overrideDurationMatch = false;
      member.fileMatch = file ? 'exact_match' : 'waiting_author';
      member.syncStatus = file ? member.syncStatus : 'waiting';
      if (!file) {
        member.syncReason = 'Select a video file to start';
      }

      // If author changed to a genuinely different movie, reset playback anchor cleanly & re-verify everyone.
      if (!isSameRefFile) {
        room.playback = {
          isPlaying: false,
          anchorMediaTime: 0,
          anchorServerTime: nowMs,
          version: room.playback.version + 1,
          updatedBy: memberId,
        };
        for (const other of room.members.values()) {
          if (other.id === memberId) continue;
          other.overrideDurationMatch = false;
          const m = compareMedia(other.localFile, room.referenceFile, false);
          other.fileMatch = m.status;
          if (!m.canSync) {
            other.syncStatus = 'waiting';
            other.syncReason = m.status === 'waiting_author' ? 'Waiting for owner file' : 'File needs matching';
          }
        }
        if (file) {
          this.callbacks.onBroadcastNotification(
            passkeyKey,
            'reference_file_changed',
            `${member.name} set the room video: ${file.displayName}`,
            memberId,
          );
        }
      } else {
        // Same reference file (e.g. duration just arrived from VLC) — re-evaluate waiting/checking members smoothly!
        for (const other of room.members.values()) {
          if (other.id === memberId) continue;
          const m = compareMedia(other.localFile, room.referenceFile, other.overrideDurationMatch);
          other.fileMatch = m.status;
        }
      }
    } else {
      const match = compareMedia(file, room.referenceFile, overrideDurationMatch);
      member.overrideDurationMatch = overrideDurationMatch && match.status === 'duration_match';
      member.fileMatch = match.status;
      if (!match.canSync) {
        member.syncStatus = 'waiting';
        member.syncReason =
          match.status === 'duration_match'
            ? 'Click "Join Sync Anyway" to confirm'
            : match.status === 'checking'
              ? 'Checking video length...'
              : 'File not matched';
      } else if (member.syncStatus === 'waiting') {
        member.syncReason = 'Ready to open VLC';
      }
    }

    const snapshot = this.buildSnapshot(room, nowMs);
    this.callbacks.onBroadcastState(passkeyKey, snapshot);
    return { ok: true, passkeyKey, snapshot };
  }

  public getAuthorId(passkeyKey: string): string | null {
    return this.rooms.get(passkeyKey)?.authorId ?? null;
  }

  /**
   * Transfers room ownership to another connected member and reverifies ALL members'
   * videos against the new owner's file.
   * Keeps the live playback timeline intact if the new owner has the same movie;
   * resets playback to 0:00 paused only if the new owner has a genuinely different movie.
   */
  public transferOwnership(
    passkeyKey: string,
    requesterId: string,
    targetMemberId: string,
    nowMs: number = Date.now(),
  ): SimpleResult {
    const room = this.rooms.get(passkeyKey);
    if (!room) return { ok: false, code: 'NOT_IN_ROOM', message: 'Room not found' };
    const requester = room.members.get(requesterId);
    if (!requester) return { ok: false, code: 'NOT_IN_ROOM', message: 'Member not in room' };
    if (room.authorId !== requesterId) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: 'Only the current room owner can transfer ownership',
      };
    }
    if (targetMemberId === requesterId) {
      return { ok: false, code: 'INVALID_MESSAGE', message: 'You are already the room owner' };
    }
    const target = room.members.get(targetMemberId);
    if (!target || !target.connected) {
      return {
        ok: false,
        code: 'INVALID_MESSAGE',
        message: 'Selected member is not currently connected',
      };
    }

    this.applyNewAuthorAndReverify(
      room,
      passkeyKey,
      target,
      target.localFile
        ? `${requester.name} transferred ownership to ${target.name} — reverifying all videos`
        : `${requester.name} transferred ownership to ${target.name}`,
      nowMs,
    );

    const snapshot = this.buildSnapshot(room, nowMs);
    this.callbacks.onBroadcastState(passkeyKey, snapshot);
    return { ok: true, passkeyKey, snapshot };
  }

  private applyNewAuthorAndReverify(
    room: InternalRoom,
    passkeyKey: string,
    target: InternalMember,
    notificationMessage: string,
    nowMs: number,
  ): void {
    const prevRef = room.referenceFile;
    const nextRef = target.localFile;

    // Determine whether the new owner has essentially the same video as before
    const sameMovie =
      prevRef !== null &&
      nextRef !== null &&
      ((prevRef.fileSize === nextRef.fileSize && prevRef.partialHash === nextRef.partialHash) ||
        compareMedia(nextRef, prevRef, true).status === 'duration_match' ||
        compareMedia(nextRef, prevRef, true).status === 'exact_match');

    room.authorId = target.id;
    room.referenceFile = nextRef;

    // Reset playback anchor only when switching to a different video or no video
    if (!sameMovie && (prevRef !== null || nextRef === null)) {
      room.playback = {
        isPlaying: false,
        anchorMediaTime: 0,
        anchorServerTime: nowMs,
        version: room.playback.version + 1,
        updatedBy: target.id,
      };
    }

    // Reverify EVERY member (including the previous owner!) against the new owner's video
    for (const m of room.members.values()) {
      m.overrideDurationMatch = false;
      if (m.id === target.id) {
        m.fileMatch = nextRef ? 'exact_match' : 'waiting_author';
        if (!nextRef) {
          m.syncStatus = 'waiting';
          m.syncReason = 'Select a video file';
        }
        continue;
      }

      const match = compareMedia(m.localFile, nextRef, false);
      m.fileMatch = match.status;
      if (!match.canSync) {
        m.syncStatus = match.status === 'mismatch' ? 'unsynced' : 'waiting';
        m.syncReason =
          match.status === 'waiting_author'
            ? 'Waiting for new owner video'
            : match.status === 'duration_match'
              ? 'Click "Join Sync Anyway" to confirm'
              : match.status === 'mismatch'
                ? 'No match'
                : 'Choose your matching file';
      } else if (m.syncStatus === 'waiting') {
        m.syncReason = 'Ready to open VLC';
      }
    }

    this.callbacks.onBroadcastNotification(
      passkeyKey,
      'author_changed',
      notificationMessage,
      target.id,
    );
  }

  public setControlMode(
    passkeyKey: string,
    memberId: string,
    mode: ControlMode,
    nowMs: number = Date.now(),
  ): SimpleResult {
    const room = this.rooms.get(passkeyKey);
    if (!room) return { ok: false, code: 'NOT_IN_ROOM', message: 'Room not found' };
    const member = room.members.get(memberId);
    if (!member) return { ok: false, code: 'NOT_IN_ROOM', message: 'Member not in room' };
    if (room.authorId !== memberId) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: 'Only the room owner can change playback control mode',
      };
    }

    if (room.controlMode !== mode) {
      room.controlMode = mode;
      this.callbacks.onBroadcastNotification(
        passkeyKey,
        'control_mode_changed',
        mode === 'everyone'
          ? `${member.name} allowed everyone to control playback`
          : `${member.name} switched to owner-only playback control`,
        memberId,
      );
    }

    const snapshot = this.buildSnapshot(room, nowMs);
    this.callbacks.onBroadcastState(passkeyKey, snapshot);
    return { ok: true, passkeyKey, snapshot };
  }

  public applyPlaybackAction(
    passkeyKey: string,
    memberId: string,
    action: 'play' | 'pause' | 'seek',
    mediaTime: number,
    isPlayingOverride: boolean | undefined,
    nowMs: number = Date.now(),
  ): SimpleResult {
    const room = this.rooms.get(passkeyKey);
    if (!room) return { ok: false, code: 'NOT_IN_ROOM', message: 'Room not found' };
    const member = room.members.get(memberId);
    if (!member) return { ok: false, code: 'NOT_IN_ROOM', message: 'Member not in room' };

    const isAuthor = room.authorId === memberId;
    if (room.controlMode === 'author' && !isAuthor) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: 'Only the room owner can control playback right now',
      };
    }

    const match = compareMedia(member.localFile, room.referenceFile, member.overrideDurationMatch);
    if (!isAuthor && !match.canSync) {
      return {
        ok: false,
        code: 'FILE_NOT_MATCHED',
        message: 'Match the room video before controlling playback',
      };
    }
    if (isAuthor && !room.referenceFile) {
      return {
        ok: false,
        code: 'FILE_NOT_MATCHED',
        message: 'Select a video file first',
      };
    }

    const clampedTime = Math.max(0, mediaTime);
    const nextIsPlaying =
      action === 'play'
        ? true
        : action === 'pause'
          ? false
          : (isPlayingOverride ?? room.playback.isPlaying);

    room.playback = {
      isPlaying: nextIsPlaying,
      anchorMediaTime: clampedTime,
      anchorServerTime: nowMs,
      version: room.playback.version + 1,
      updatedBy: memberId,
    };
    member.syncStatus = 'synced';
    member.syncReason = null;

    const snapshot = this.buildSnapshot(room, nowMs);
    this.callbacks.onBroadcastState(passkeyKey, snapshot);
    return { ok: true, passkeyKey, snapshot };
  }

  public setSyncStatus(
    passkeyKey: string,
    memberId: string,
    status: SyncStatus,
    reason: string | null = null,
    nowMs: number = Date.now(),
  ): SimpleResult {
    const room = this.rooms.get(passkeyKey);
    if (!room) return { ok: false, code: 'NOT_IN_ROOM', message: 'Room not found' };
    const member = room.members.get(memberId);
    if (!member) return { ok: false, code: 'NOT_IN_ROOM', message: 'Member not in room' };

    const changed = member.syncStatus !== status || member.syncReason !== reason;
    member.syncStatus = status;
    member.syncReason = reason;

    const snapshot = this.buildSnapshot(room, nowMs);
    if (changed) {
      this.callbacks.onBroadcastState(passkeyKey, snapshot);
    }
    return { ok: true, passkeyKey, snapshot };
  }

  public getSnapshot(passkeyKey: string, nowMs: number = Date.now()): RoomSnapshot | null {
    const room = this.rooms.get(passkeyKey);
    if (!room) return null;
    return this.buildSnapshot(room, nowMs);
  }

  public handleDisconnect(passkeyKey: string, memberId: string, nowMs: number = Date.now()): void {
    const room = this.rooms.get(passkeyKey);
    if (!room) return;
    const member = room.members.get(memberId);
    if (!member || !member.connected) return;

    member.connected = false;
    member.syncStatus = 'unsynced';
    member.syncReason = 'Disconnected';

    // Notify everyone else immediately while KEEPING playback running!
    this.callbacks.onBroadcastNotification(
      passkeyKey,
      'member_disconnected',
      `${member.name} disconnected`,
      memberId,
    );
    this.callbacks.onBroadcastState(passkeyKey, this.buildSnapshot(room, nowMs));

    if (member.disconnectTimer) clearTimeout(member.disconnectTimer);
    member.disconnectTimer = setTimeout(() => {
      member.disconnectTimer = null;
      this.evictMember(passkeyKey, memberId, true);
    }, this.options.disconnectGraceMs);

    this.scheduleEmptyRoomIfNeeded(room);
  }

  public leaveRoom(passkeyKey: string, memberId: string): void {
    this.evictMember(passkeyKey, memberId, false);
  }

  public dispose(): void {
    for (const room of this.rooms.values()) {
      if (room.emptyTimer) clearTimeout(room.emptyTimer);
      for (const member of room.members.values()) {
        if (member.disconnectTimer) clearTimeout(member.disconnectTimer);
      }
    }
    this.rooms.clear();
  }

  private evictMember(passkeyKey: string, memberId: string, timedOut: boolean): void {
    const room = this.rooms.get(passkeyKey);
    if (!room) return;
    const member = room.members.get(memberId);
    if (!member) return;

    if (member.disconnectTimer) {
      clearTimeout(member.disconnectTimer);
      member.disconnectTimer = null;
    }

    const wasAuthor = room.authorId === memberId;
    room.members.delete(memberId);

    if (!timedOut) {
      this.callbacks.onBroadcastNotification(
        passkeyKey,
        'member_left',
        `${member.name} left the room`,
        memberId,
      );
    }

    const nowMs = Date.now();
    if (wasAuthor) {
      const nextAuthor = this.pickNextAuthor(room);
      if (nextAuthor) {
        this.applyNewAuthorAndReverify(
          room,
          passkeyKey,
          nextAuthor,
          nextAuthor.localFile
            ? `${nextAuthor.name} is now the room owner — reverifying all videos`
            : `${nextAuthor.name} is now the room owner`,
          nowMs,
        );
      }
    }

    if (room.members.size === 0) {
      // Delete immediately once no members remain so the passkey is invalid right away
      this.cancelEmptyTimer(room);
      this.rooms.delete(passkeyKey);
      return;
    }

    this.callbacks.onBroadcastState(passkeyKey, this.buildSnapshot(room, nowMs));
    this.scheduleEmptyRoomIfNeeded(room);
  }

  private hasConnectedMember(room: InternalRoom): boolean {
    for (const member of room.members.values()) {
      if (member.connected) return true;
    }
    return false;
  }

  private pickNextAuthor(room: InternalRoom): InternalMember | null {
    const candidates = Array.from(room.members.values()).sort((a, b) => a.joinedAt - b.joinedAt);
    const connectedCandidate = candidates.find((m) => m.connected);
    return connectedCandidate ?? candidates[0] ?? null;
  }

  private scheduleEmptyRoomIfNeeded(room: InternalRoom): void {
    if (this.hasConnectedMember(room)) {
      this.cancelEmptyTimer(room);
      return;
    }
    if (room.emptyTimer) return;
    room.emptyTimer = setTimeout(() => {
      for (const m of room.members.values()) {
        if (m.disconnectTimer) clearTimeout(m.disconnectTimer);
      }
      this.rooms.delete(room.passkeyKey);
    }, this.options.emptyRoomTtlMs);
  }

  private cancelEmptyTimer(room: InternalRoom): void {
    if (room.emptyTimer) {
      clearTimeout(room.emptyTimer);
      room.emptyTimer = null;
    }
  }

  private buildSnapshot(room: InternalRoom, nowMs: number): RoomSnapshot {
    const members: MemberSnapshot[] = Array.from(room.members.values())
      .sort((a, b) => a.joinedAt - b.joinedAt)
      .map((m) => ({
        id: m.id,
        name: m.name,
        isAuthor: m.id === room.authorId,
        connected: m.connected,
        joinedAt: m.joinedAt,
        fileMatch: m.fileMatch,
        overrideDurationMatch: m.overrideDurationMatch,
        fileDurationSec: m.localFile?.durationSec ?? null,
        fileDisplayName: m.localFile?.displayName ?? null,
        syncStatus: m.syncStatus,
        syncReason: m.syncReason,
      }));

    return {
      passkey: room.passkeyDisplay,
      authorId: room.authorId,
      controlMode: room.controlMode,
      referenceFile: room.referenceFile,
      playback: { ...room.playback },
      members,
      serverTime: nowMs,
    };
  }
}
