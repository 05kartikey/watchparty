import { performance } from 'node:perf_hooks';
import {
  compareMedia,
  computeFileSignature,
  computeTargetMediaTime,
  ControlMode,
  FileMatchResult,
  MediaSignature,
  normalizeMediaBasename,
  PROTOCOL_VERSION,
  RoomSnapshot,
  ServerMessage,
  SyncEngine,
  SyncStatus,
} from '@watchparty/shared';
import { AppLogger } from './logger';
import { SettingsStore } from './settings';
import { VlcController } from './vlcClient';
import { findVlcExecutable } from './vlcFinder';
import { ConnectionState, ResilientWsClient } from './wsClient';

export interface NotificationItem {
  id: number;
  kind: string;
  message: string;
  ts: number;
}

export interface UiSnapshot {
  connectionState: ConnectionState;
  connectionInfo: string | null;
  rttMs: number | null;
  displayName: string;
  serverUrl: string;
  vlcPath: string | null;
  vlcRunning: boolean;
  fakeLatencyMs: number;
  memberId: string | null;
  room: RoomSnapshot | null;
  localFilePath: string | null;
  localFile: MediaSignature | null;
  overrideDurationMatch: boolean;
  fileMatch: FileMatchResult;
  mySyncStatus: SyncStatus;
  mySyncReason: string | null;
  driftMs: number;
  vlcFileSwapped: boolean;
  notifications: NotificationItem[];
  lastError: string | null;
  busyMessage: string | null;
  liveMediaTimeSec: number;
  liveDurationSec: number;
  liveIsPlaying: boolean;
  canControlPlayback: boolean;
  canPromoteLocalAsRef: boolean;
  estimatedServerNowMs: number;
}

const POLL_INTERVAL_MS = 150;
const MAX_NOTIFICATIONS = 25;
const CLOCK_WAIT_MAX_MS = 900;

export class WatchPartyCoordinator {
  private readonly ws: ResilientWsClient;
  private readonly vlc: VlcController;
  private readonly syncEngine = new SyncEngine();

  private pollTimer: NodeJS.Timeout | null = null;
  private pollInFlight = false;
  private notifSeq = 0;

  private connectionState: ConnectionState = 'disconnected';
  private connectionInfo: string | null = null;
  private rttMs: number | null = null;
  private memberId: string | null = null;
  private room: RoomSnapshot | null = null;
  private localFilePath: string | null = null;
  private localFile: MediaSignature | null = null;
  private overrideDurationMatch = false;
  private vlcPath: string | null = null;
  private mySyncStatus: SyncStatus = 'waiting';
  private mySyncReason: string | null = null;
  private lastReportedSyncKey = '';
  private driftMs = 0;
  private vlcFileSwapped = false;
  private notifications: NotificationItem[] = [];
  private lastError: string | null = null;
  private busyMessage: string | null = null;
  private durationSentForHash = '';
  private lastScannedFilenameNorm = '';
  private lastVlcTimeSec = 0;
  private lastVlcLengthSec = 0;
  private lastVlcIsPlaying = false;
  private lastMiniBarEmitMs = 0;
  private waitingForClockSinceMs: number | null = null;

  constructor(
    private readonly settings: SettingsStore,
    private readonly logger: AppLogger,
    private readonly onUiUpdate: (snapshot: UiSnapshot) => void,
    private readonly onVlcOpened: () => void,
    private readonly fakeLatencyMs = 0,
  ) {
    this.vlc = new VlcController(logger);
    this.ws = new ResilientWsClient(
      {
        onConnectionState: (state, info) => {
          this.connectionState = state;
          this.connectionInfo = info ?? null;
          if (state === 'disconnected' && !this.room) {
            this.busyMessage = null;
          }
          if (state === 'reconnecting') {
            this.pushNotification('info', 'Connection dropped — reconnecting...');
          }
          this.emitUi();
        },
        onMessage: (msg) => this.handleServerMessage(msg),
        onClockUpdated: (rtt) => {
          this.rttMs = rtt !== null ? Math.round(rtt) : null;
          this.emitUi();
        },
      },
      logger,
      fakeLatencyMs,
    );
  }

  public async init(): Promise<void> {
    this.vlcPath = await findVlcExecutable(this.settings.get().vlcPath);
    this.emitUi();
  }

  public getUiSnapshot(): UiSnapshot {
    const s = this.settings.get();
    const isAuthor = this.isAuthor();
    const refFile = this.room?.referenceFile ?? null;
    const fileMatch: FileMatchResult =
      isAuthor && !refFile
        ? this.localFile
          ? {
              status: 'exact_match',
              message: 'Room reference file',
              canSync: true,
              needsOverride: false,
              localDurationSec: this.localFile.durationSec,
              referenceDurationSec: this.localFile.durationSec,
            }
          : {
              status: 'waiting_author',
              message: 'Choose the video file everyone will watch',
              canSync: false,
              needsOverride: false,
              localDurationSec: null,
              referenceDurationSec: null,
            }
        : compareMedia(this.localFile, refFile, this.overrideDurationMatch);

    const estimatedServerNowMs = this.ws.serverNowMs();
    const roomTime = this.room
      ? computeTargetMediaTime(this.room.playback, estimatedServerNowMs)
      : 0;
    const liveDurationSec =
      this.lastVlcLengthSec > 0
        ? this.lastVlcLengthSec
        : (this.localFile?.durationSec ?? refFile?.durationSec ?? 0);
    const liveMediaTimeSec = this.vlc.isRunning()
      ? Math.max(0, this.lastVlcTimeSec)
      : Math.max(0, roomTime);
    const liveIsPlaying = this.vlc.isRunning()
      ? this.lastVlcIsPlaying
      : (this.room?.playback.isPlaying ?? false);
    const hasControlPermission =
      this.room !== null && (isAuthor || this.room.controlMode === 'everyone');
    const canControlPlayback =
      hasControlPermission &&
      fileMatch.canSync &&
      this.vlc.isRunning() &&
      !this.vlcFileSwapped;
    const canPromoteLocalAsRef =
      isAuthor &&
      this.localFile !== null &&
      refFile !== null &&
      (this.localFile.fileSize !== refFile.fileSize ||
        this.localFile.partialHash !== refFile.partialHash);

    return {
      connectionState: this.connectionState,
      connectionInfo: this.connectionInfo,
      rttMs: this.rttMs,
      displayName: s.displayName,
      serverUrl: s.serverUrl,
      vlcPath: this.vlcPath,
      vlcRunning: this.vlc.isRunning(),
      fakeLatencyMs: this.fakeLatencyMs,
      memberId: this.memberId,
      room: this.room,
      localFilePath: this.localFilePath,
      localFile: this.localFile,
      overrideDurationMatch: this.overrideDurationMatch,
      fileMatch,
      mySyncStatus: this.mySyncStatus,
      mySyncReason: this.mySyncReason,
      driftMs: this.driftMs,
      vlcFileSwapped: this.vlcFileSwapped,
      notifications: [...this.notifications],
      lastError: this.lastError,
      busyMessage: this.busyMessage,
      liveMediaTimeSec,
      liveDurationSec,
      liveIsPlaying,
      canControlPlayback,
      canPromoteLocalAsRef,
      estimatedServerNowMs,
    };
  }

  public clearError(): void {
    this.lastError = null;
    this.emitUi();
  }

  public dismissNotification(id: number): void {
    this.notifications = this.notifications.filter((n) => n.id !== id);
    this.emitUi();
  }

  public clearLogs(): void {
    this.notifications = [];
    this.emitUi();
  }

  public transferOwnership(targetMemberId: string): void {
    if (!this.room || !this.isAuthor()) return;
    if (targetMemberId === this.memberId) return;
    this.ws.send({ type: 'transfer_ownership', targetMemberId });
  }

  public async updateSettings(patch: {
    displayName?: string;
    serverUrl?: string;
    vlcPath?: string | null;
  }): Promise<void> {
    this.settings.update(patch);
    if (patch.vlcPath !== undefined) {
      this.vlcPath = await findVlcExecutable(this.settings.get().vlcPath);
    }
    this.emitUi();
  }

  public createRoom(name: string, serverUrl: string): void {
    this.lastError = null;
    this.settings.update({ displayName: name.trim(), serverUrl: serverUrl.trim() });
    this.busyMessage = 'Creating room...';
    this.emitUi();

    const res = this.ws.connectAndSend(serverUrl, {
      type: 'create_room',
      protocolVersion: PROTOCOL_VERSION,
      name: name.trim(),
    });
    if (!res.ok) {
      this.busyMessage = null;
      this.lastError = res.error;
      this.emitUi();
    }
  }

  public joinRoom(name: string, passkey: string, serverUrl: string): void {
    this.lastError = null;
    this.settings.update({ displayName: name.trim(), serverUrl: serverUrl.trim() });
    this.busyMessage = 'Joining room...';
    this.emitUi();

    const res = this.ws.connectAndSend(serverUrl, {
      type: 'join_room',
      protocolVersion: PROTOCOL_VERSION,
      name: name.trim(),
      passkey: passkey.trim(),
    });
    if (!res.ok) {
      this.busyMessage = null;
      this.lastError = res.error;
      this.emitUi();
    }
  }

  public async leaveRoom(): Promise<void> {
    this.stopPolling();
    if (this.ws.getState() === 'connected') {
      this.ws.sendImmediate({ type: 'leave_room' });
    }
    this.ws.disconnect();
    await this.vlc.detach(false);
    this.syncEngine.reset();
    this.memberId = null;
    this.room = null;
    this.localFilePath = null;
    this.localFile = null;
    this.overrideDurationMatch = false;
    this.mySyncStatus = 'waiting';
    this.mySyncReason = null;
    this.lastReportedSyncKey = '';
    this.driftMs = 0;
    this.vlcFileSwapped = false;
    this.notifications = [];
    this.lastError = null;
    this.busyMessage = null;
    this.durationSentForHash = '';
    this.lastScannedFilenameNorm = '';
    this.lastVlcTimeSec = 0;
    this.lastVlcLengthSec = 0;
    this.lastVlcIsPlaying = false;
    this.waitingForClockSinceMs = null;
    this.emitUi();
  }

  public async selectVideoFile(filePath: string): Promise<void> {
    this.lastError = null;
    this.busyMessage = 'Checking file fingerprint...';
    this.emitUi();

    try {
      const signature = await computeFileSignature(filePath, null);
      this.localFilePath = filePath;
      this.localFile = signature;
      this.overrideDurationMatch = false;
      this.durationSentForHash = '';
      this.syncEngine.reset();

      if (this.vlc.isRunning()) {
        // Do NOT overwrite `lastScannedFilenameNorm` while VLC is still playing the old file,
        // otherwise the very next poll thinks the user dragged the old file back into VLC!
        const selectedNorm = normalizeMediaBasename(filePath);
        if (this.lastScannedFilenameNorm && selectedNorm !== this.lastScannedFilenameNorm) {
          this.vlcFileSwapped = true;
          const cmds = this.syncEngine.markUnsynced('Click Open in VLC to load selected file');
          for (const cmd of cmds) {
            try {
              await this.vlc.sendCommand(cmd);
            } catch {
              // ignore
            }
          }
          this.updateMySyncStatus('waiting', 'Click Open in VLC to load selected file');
          this.pushNotification('info', `Selected "${signature.displayName}" — click Open in VLC to switch.`);
        } else {
          this.vlcFileSwapped = false;
        }
      } else {
        this.vlcFileSwapped = false;
        this.lastScannedFilenameNorm = normalizeMediaBasename(filePath);
      }

      if (this.room) {
        this.ws.send({
          type: 'set_file',
          file: signature,
          overrideDurationMatch: false,
        });
      }
      this.logger.info('file_selected', {
        name: signature.displayName,
        size: signature.fileSize,
      });
    } catch (err) {
      this.lastError = `Could not read selected file: ${err instanceof Error ? err.message : String(err)}`;
      this.logger.error('file_hash_error', { error: String(err) });
    } finally {
      this.busyMessage = null;
      this.emitUi();
    }
  }

  public acceptDurationOverride(): void {
    if (!this.localFile || !this.room) return;
    this.overrideDurationMatch = true;
    this.vlcFileSwapped = false;
    this.ws.send({
      type: 'set_file',
      file: this.localFile,
      overrideDurationMatch: true,
    });
    this.syncEngine.requestResync();
    this.emitUi();
  }

  /**
   * Lets the room owner promote a newly opened VLC file as the room's reference video.
   */
  public promoteLocalFileAsReference(): void {
    if (!this.room || !this.isAuthor() || !this.localFile) return;
    this.vlcFileSwapped = false;
    this.overrideDurationMatch = false;
    this.ws.send({
      type: 'set_file',
      file: this.localFile,
      overrideDurationMatch: false,
    });
    this.syncEngine.requestResync();
    this.emitUi();
  }

  /**
   * Handles Play / Pause / Seek actions triggered from the compact in-app mini control bar.
   */
  public async controlPlayback(
    action: 'play' | 'pause' | 'seek' | 'seek_relative',
    value?: number,
  ): Promise<void> {
    if (!this.room || !this.vlc.isRunning()) return;
    const isAuthor = this.isAuthor();
    if (!isAuthor && this.room.controlMode === 'author') {
      return;
    }
    const match =
      isAuthor && !this.room.referenceFile && this.localFile
        ? { canSync: true }
        : compareMedia(this.localFile, this.room.referenceFile, this.overrideDurationMatch);
    if (!match.canSync || this.vlcFileSwapped) {
      return;
    }

    const duration = this.lastVlcLengthSec > 0 ? this.lastVlcLengthSec : Number.MAX_SAFE_INTEGER;
    const current = this.lastVlcTimeSec;

    let targetAction: 'play' | 'pause' | 'seek';
    let targetTime = current;
    let targetPlaying = this.lastVlcIsPlaying;

    if (action === 'play') {
      targetAction = 'play';
      targetPlaying = true;
    } else if (action === 'pause') {
      targetAction = 'pause';
      targetPlaying = false;
    } else if (action === 'seek') {
      targetAction = 'seek';
      targetTime = Math.max(0, Math.min(duration, Math.round(value ?? current)));
      } else {
        targetAction = 'seek';
        targetTime = Math.max(0, Math.min(duration, Math.round(current + (value ?? 0))));
      }

    this.syncEngine.prepareLocalControl(
      performance.now(),
      targetPlaying ? 'playing' : 'paused',
      targetTime,
      targetAction === 'seek',
    );

    try {
      if (targetAction === 'play') {
        await this.vlc.sendCommand({ type: 'rate', value: 1 });
        await this.vlc.sendCommand({ type: 'resume' });
      } else if (targetAction === 'pause') {
        await this.vlc.sendCommand({ type: 'rate', value: 1 });
        await this.vlc.sendCommand({ type: 'pause' });
      } else {
        await this.vlc.sendCommand({ type: 'rate', value: 1 });
        await this.vlc.sendCommand({ type: 'seek', value: targetTime });
      }
    } catch (err) {
      this.logger.warn('minibar_vlc_cmd_failed', { error: String(err) });
    }

    this.lastVlcTimeSec = targetTime;
    this.lastVlcIsPlaying = targetPlaying;
    this.ws.send({
      type: 'playback_action',
      action: targetAction,
      mediaTime: targetTime,
      ...(targetAction === 'seek' ? { isPlaying: targetPlaying } : {}),
      clientVersionSeen: this.room.playback.version,
    });
    this.updateMySyncStatus('synced', null);
    this.emitUi();
  }

  public setControlMode(mode: ControlMode): void {
    if (!this.room || !this.isAuthor()) return;
    this.ws.send({ type: 'set_control_mode', mode });
  }

  public async openInVlc(): Promise<void> {
    this.lastError = null;
    if (!this.localFilePath || !this.localFile) {
      this.lastError = 'Select a video file first';
      this.emitUi();
      return;
    }

    const vlcExe = await findVlcExecutable(this.settings.get().vlcPath);
    this.vlcPath = vlcExe;
    if (!vlcExe) {
      this.lastError =
        'VLC Media Player was not found. Install VLC or pick vlc.exe in Settings.';
      this.emitUi();
      return;
    }

    this.busyMessage = 'Launching VLC Media Player...';
    this.emitUi();

    try {
      this.stopPolling();
      this.vlcFileSwapped = false;
      this.waitingForClockSinceMs = null;
      this.lastScannedFilenameNorm = normalizeMediaBasename(this.localFilePath);
      this.syncEngine.reset();
      await this.vlc.launch({
        vlcPath: vlcExe,
        filePath: this.localFilePath,
        onExit: () => {
          this.stopPolling();
          this.syncEngine.reset();
          this.updateMySyncStatus('waiting', 'VLC closed');
          this.emitUi();
        },
      });
      this.startPolling();
      this.onVlcOpened();
    } catch (err) {
      this.lastError = `Failed to launch VLC: ${err instanceof Error ? err.message : String(err)}`;
      this.logger.error('vlc_launch_failed', { error: String(err) });
    } finally {
      this.busyMessage = null;
      this.emitUi();
    }
  }

  /**
   * Called when the user clicks the `Sync` button beside their Red `Unsynced` badge.
   * Snaps their VLC immediately to the room owner's live reference point.
   */
  public requestSyncNow(): void {
    if (!this.room) return;
    if (this.vlcFileSwapped) {
      this.lastError = 'Please reopen your matched video file in VLC before syncing.';
      this.emitUi();
      return;
    }
    this.syncEngine.requestResync();
    this.ws.send({ type: 'request_resync' });
    this.updateMySyncStatus('synced', null);
    this.emitUi();
  }

  public async shutdown(): Promise<void> {
    this.stopPolling();
    if (this.ws.getState() === 'connected') {
      this.ws.sendImmediate({ type: 'leave_room' });
    }
    this.ws.disconnect();
    await this.vlc.detach(false);
  }

  private handleServerMessage(msg: ServerMessage): void {
    switch (msg.type) {
      case 'session_joined': {
        const prevRefHash = this.room?.referenceFile?.partialHash ?? null;
        const isFreshSession = this.memberId !== msg.memberId;
        this.busyMessage = null;
        this.lastError = null;
        this.memberId = msg.memberId;
        this.room = msg.room;
        if (isFreshSession) {
          // Reset sync engine cleanly on every fresh room join (prevents stale version from a prior room!)
          this.syncEngine.reset();
          this.overrideDurationMatch = false;
          this.vlcFileSwapped = false;
          this.waitingForClockSinceMs = null;
          this.lastReportedSyncKey = '';
          this.notifications = [];
          this.pushNotification('info', `Joined room ${msg.room.passkey}`);
        } else {
          const newRefHash = msg.room.referenceFile?.partialHash ?? null;
          if (!this.isAuthor() && prevRefHash !== null && newRefHash !== prevRefHash) {
            this.overrideDurationMatch = false;
            this.syncEngine.reset();
          }
        }
        this.ws.setCredentials({
          passkey: msg.room.passkey,
          memberId: msg.memberId,
          resumeToken: msg.resumeToken,
        });
        // If we already picked a file before reconnecting/joining, re-announce it cleanly
        if (this.localFile) {
          this.ws.send({
            type: 'set_file',
            file: this.localFile,
            overrideDurationMatch: this.overrideDurationMatch,
          });
        }
        this.emitUi();
        return;
      }

      case 'room_state': {
        const prevRefHash = this.room?.referenceFile?.partialHash ?? null;
        const prevAuthorId = this.room?.authorId ?? null;
        const prevVersion = this.room?.playback.version ?? -1;
        this.room = msg.room;
        const newRefHash = msg.room.referenceFile?.partialHash ?? null;
        const authorChanged = prevAuthorId !== null && prevAuthorId !== msg.room.authorId;

        if (authorChanged || (!this.isAuthor() && prevRefHash !== null && newRefHash !== prevRefHash)) {
          // Reverify local file cleanly against the new owner's reference file
          this.overrideDurationMatch = false;
          this.syncEngine.reset();
          this.lastReportedSyncKey = '';
          if (this.localFile) {
            const match = compareMedia(this.localFile, msg.room.referenceFile, false);
            if (match.canSync) {
              this.vlcFileSwapped = false;
              this.syncEngine.requestResync();
            } else if (match.status === 'mismatch') {
              this.vlcFileSwapped = true;
              this.updateMySyncStatus('unsynced', 'No match');
            } else {
              this.vlcFileSwapped = false;
              this.updateMySyncStatus(
                'waiting',
                match.status === 'waiting_author'
                  ? 'Waiting for new owner video'
                  : 'File needs matching',
              );
            }
          } else {
            this.updateMySyncStatus(
              'waiting',
              msg.room.referenceFile ? 'Choose your matching file' : 'Waiting for new owner video',
            );
          }
        } else if (
          msg.room.playback.version > prevVersion &&
          msg.room.playback.updatedBy === this.memberId &&
          !this.syncEngine.isLocallyUnsynced()
        ) {
          // Do not needlessly seek ourselves back when the server echoes our own action
          this.syncEngine.notifyAuthoritativeActionApplied(
            msg.room.playback.version,
            performance.now(),
          );
        }
        this.emitUi();
        return;
      }

      case 'author_sync_probe': {
        // Server asked the current owner for their exact live VLC state (e.g. someone joined mid-movie or clicked Sync)
        if (
          !this.room ||
          !this.isAuthor() ||
          !this.vlc.isRunning() ||
          this.vlcFileSwapped ||
          this.lastVlcLengthSec <= 0 ||
          this.syncEngine.isLocallyUnsynced()
        ) {
          return;
        }
        const match =
          !this.room.referenceFile && this.localFile
            ? { canSync: true }
            : compareMedia(this.localFile, this.room.referenceFile, this.overrideDurationMatch);
        if (!match.canSync) return;
        this.ws.send({
          type: 'playback_action',
          action: this.lastVlcIsPlaying ? 'play' : 'pause',
          mediaTime: Math.max(0, Number.isFinite(this.lastVlcTimeSec) ? this.lastVlcTimeSec : 0),
          clientVersionSeen: this.room.playback.version,
        });
        return;
      }

      case 'notification':
        this.pushNotification(msg.kind, msg.message);
        this.emitUi();
        return;

      case 'error':
        this.busyMessage = null;
        this.lastError = msg.message;
        if (msg.code === 'ROOM_NOT_FOUND' || msg.code === 'INVALID_SESSION') {
          this.ws.disconnect();
          this.memberId = null;
          this.room = null;
        }
        this.emitUi();
        return;

      case 'pong':
        return;
    }
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollTimer = setInterval(() => {
      void this.pollTick();
    }, POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async autoScanSwappedVlcFile(vlcFilename: string, lengthSec: number): Promise<void> {
    if (!this.room) return;
    const diskPath = await this.vlc.getCurrentMediaPath();

    if (!diskPath) {
      // Unreadable or non-local stream opened in VLC -> mark No Match and pause sync safely
      this.vlcFileSwapped = true;
      const cmds = this.syncEngine.markUnsynced('No match — unrecognized media in VLC');
      for (const cmd of cmds) {
        await this.vlc.sendCommand(cmd);
      }
      this.updateMySyncStatus('unsynced', 'No match');
      this.pushNotification('warning', `Opened "${vlcFilename}" in VLC — does not match room video.`);
      this.emitUi();
      return;
    }

    try {
      const signature = await computeFileSignature(diskPath, lengthSec > 0 ? lengthSec : null);
      this.localFilePath = diskPath;
      this.localFile = signature;
      this.overrideDurationMatch = false;
      this.durationSentForHash = lengthSec > 0 ? signature.partialHash : '';

      const refFile = this.room.referenceFile;
      const match = compareMedia(signature, refFile, false);

      // Update server with the member's newly scanned file (never silently overwrite room reference for Author!)
      if (!this.isAuthor()) {
        this.ws.send({
          type: 'set_file',
          file: signature,
          overrideDurationMatch: false,
        });
      }

      if (match.canSync) {
        // Exact match found! Automatically resume Synced/Unsynced flow.
        this.vlcFileSwapped = false;
        this.syncEngine.requestResync();
        this.pushNotification('info', `Matched "${signature.displayName}" — sync ready.`);
      } else if (match.status === 'checking') {
        // Duration not yet reported by VLC — hold off marking red No Match!
        this.vlcFileSwapped = false;
        const cmds = this.syncEngine.markUnsynced('Checking file match...');
        for (const cmd of cmds) {
          await this.vlc.sendCommand(cmd);
        }
        this.updateMySyncStatus('waiting', 'Checking file match...');
      } else {
        // Mismatch or unconfirmed same-length file
        this.vlcFileSwapped = true;
        const cmds = this.syncEngine.markUnsynced('No match');
        for (const cmd of cmds) {
          await this.vlc.sendCommand(cmd);
        }
        this.updateMySyncStatus('unsynced', 'No match');
        this.pushNotification(
          'warning',
          match.status === 'duration_match'
            ? `"${signature.displayName}" has the same length — confirm "Join Sync Anyway" to sync.`
            : `"${signature.displayName}" does not match the room video — No Match.`,
        );
      }
      this.emitUi();
    } catch (err) {
      this.logger.warn('autoscan_hash_failed', { error: String(err) });
      this.vlcFileSwapped = true;
      const cmds = this.syncEngine.markUnsynced('No match');
      for (const cmd of cmds) {
        await this.vlc.sendCommand(cmd);
      }
      this.updateMySyncStatus('unsynced', 'No match');
      this.emitUi();
    }
  }

  private async pollTick(): Promise<void> {
    if (this.pollInFlight || !this.vlc.isRunning() || !this.room) return;
    this.pollInFlight = true;
    try {
      const status = await this.vlc.getStatus();
      this.lastVlcTimeSec = status.mediaTimeSec;
      this.lastVlcLengthSec = status.lengthSec;
      this.lastVlcIsPlaying = status.state === 'playing';

      // Auto-scan whenever the user opens a different file inside VLC mid-movie
      if (status.filename) {
        const actualNorm = normalizeMediaBasename(status.filename);
        if (actualNorm !== this.lastScannedFilenameNorm) {
          this.lastScannedFilenameNorm = actualNorm;
          await this.autoScanSwappedVlcFile(status.filename, status.lengthSec);
          return;
        }
      }

      const prevRef = this.room.referenceFile;
      const vlcMatchesSelectedFile =
        this.localFilePath !== null &&
        status.filename !== null &&
        normalizeMediaBasename(status.filename) === normalizeMediaBasename(this.localFilePath);
      if (
        vlcMatchesSelectedFile &&
        !this.vlcFileSwapped &&
        this.localFile &&
        status.lengthSec > 0 &&
        this.durationSentForHash !== this.localFile.partialHash
      ) {
        this.localFile = { ...this.localFile, durationSec: status.lengthSec };
        this.durationSentForHash = this.localFile.partialHash;
        if (!this.isAuthor() || !this.vlcFileSwapped) {
          this.ws.send({
            type: 'set_file',
            file: this.localFile,
            overrideDurationMatch: this.overrideDurationMatch,
          });
        }
        const recheck = compareMedia(
          this.localFile,
          prevRef,
          this.overrideDurationMatch,
        );
        if (recheck.canSync) {
          if (this.vlcFileSwapped || this.syncEngine.isLocallyUnsynced()) {
            this.vlcFileSwapped = false;
            this.syncEngine.requestResync();
          }
        } else if (recheck.status === 'mismatch') {
          this.vlcFileSwapped = true;
          this.updateMySyncStatus('unsynced', 'No match');
        }
        this.emitUi();
      }

      const refFile = this.room.referenceFile;
      const match =
        this.isAuthor() && !refFile && this.localFile
          ? { status: 'exact_match' as const, canSync: true }
          : compareMedia(this.localFile, refFile, this.overrideDurationMatch);
      const fileCanSync = match.canSync;

      if (!fileCanSync || this.vlcFileSwapped) {
        if (match.status === 'mismatch' || this.vlcFileSwapped) {
          const cmds = this.syncEngine.markUnsynced('No match');
          for (const cmd of cmds) {
            await this.vlc.sendCommand(cmd);
          }
          this.updateMySyncStatus('unsynced', 'No match');
        }
        return;
      }

      // On initial mid-movie join, wait briefly for at least 1 NTP pong so skewed PC clocks never jump to the wrong time
      if (!this.isAuthor() && !this.ws.hasClockEstimate()) {
        const nowMono = performance.now();
        if (this.waitingForClockSinceMs === null) {
          this.waitingForClockSinceMs = nowMono;
          return;
        }
        if (nowMono - this.waitingForClockSinceMs < CLOCK_WAIT_MAX_MS) {
          return;
        }
      }
      this.waitingForClockSinceMs = null;

      const out = this.syncEngine.tick({
        vlc: status,
        roomPlayback: this.room.playback,
        controlMode: this.room.controlMode,
        isAuthor: this.isAuthor(),
        fileCanSync,
        serverNowMs: this.ws.serverNowMs(),
        localNowMs: performance.now(),
      });

      this.driftMs = out.driftMs;

      for (const cmd of out.vlcCommands) {
        try {
          await this.vlc.sendCommand(cmd);
        } catch (err) {
          this.logger.warn('vlc_cmd_failed', {
            cmd: cmd.type,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      for (const ev of out.roomEvents) {
        this.ws.send({
          type: 'playback_action',
          action: ev.type,
          mediaTime: ev.mediaTime,
          ...(ev.type === 'seek' ? { isPlaying: ev.isPlaying } : {}),
          clientVersionSeen: this.room.playback.version,
        });
      }

      this.updateMySyncStatus(out.syncStatus, out.syncReason);
      const nowEmit = performance.now();
      if (nowEmit - this.lastMiniBarEmitMs >= 500) {
        this.lastMiniBarEmitMs = nowEmit;
        this.emitUi();
      }
    } catch {
      // Transient HTTP timeout while VLC seeks heavily — ignore single missed poll safely
    } finally {
      this.pollInFlight = false;
    }
  }

  private updateMySyncStatus(status: SyncStatus, reason: string | null): void {
    const key = `${status}:${reason ?? ''}`;
    this.mySyncStatus = status;
    this.mySyncReason = reason;
    if (key !== this.lastReportedSyncKey) {
      this.lastReportedSyncKey = key;
      if (this.room && this.ws.getState() === 'connected') {
        this.ws.send({ type: 'sync_status', status, reason });
      }
      this.emitUi();
    }
  }

  private isAuthor(): boolean {
    return this.room !== null && this.memberId !== null && this.room.authorId === this.memberId;
  }

  private pushNotification(kind: string, message: string): void {
    this.notifications.unshift({
      id: ++this.notifSeq,
      kind,
      message,
      ts: Date.now(),
    });
    if (this.notifications.length > MAX_NOTIFICATIONS) {
      this.notifications.length = MAX_NOTIFICATIONS;
    }
  }

  private emitUi(): void {
    this.onUiUpdate(this.getUiSnapshot());
  }
}
