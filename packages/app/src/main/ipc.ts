import { BrowserWindow, clipboard, dialog, ipcMain } from 'electron';
import { z } from 'zod';
import { ControlModeSchema, DisplayNameSchema, PasskeySchema } from '@watchparty/shared';
import { WatchPartyCoordinator } from './coordinator';

const CreateRoomIpcSchema = z.object({
  name: DisplayNameSchema,
  serverUrl: z.string().trim().min(1).max(512),
});

const JoinRoomIpcSchema = z.object({
  name: DisplayNameSchema,
  passkey: PasskeySchema,
  serverUrl: z.string().trim().min(1).max(512),
});

const UpdateSettingsIpcSchema = z.object({
  displayName: z.string().max(32).optional(),
  serverUrl: z.string().max(512).optional(),
  vlcPath: z.string().max(1024).nullable().optional(),
});

const ControlPlaybackIpcSchema = z.object({
  action: z.enum(['play', 'pause', 'seek', 'seek_relative']),
  value: z.number().finite().optional(),
});

export function registerIpcHandlers(
  coordinator: WatchPartyCoordinator,
  getWindow: () => BrowserWindow | null,
): void {
  ipcMain.handle('wp:get-state', () => coordinator.getUiSnapshot());

  ipcMain.handle('wp:create-room', (_ev, payload: unknown) => {
    const parsed = CreateRoomIpcSchema.safeParse(payload);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' };
    }
    coordinator.createRoom(parsed.data.name, parsed.data.serverUrl);
    return { ok: true };
  });

  ipcMain.handle('wp:join-room', (_ev, payload: unknown) => {
    const parsed = JoinRoomIpcSchema.safeParse(payload);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid passkey or name' };
    }
    coordinator.joinRoom(parsed.data.name, parsed.data.passkey, parsed.data.serverUrl);
    return { ok: true };
  });

  ipcMain.handle('wp:leave-room', async () => {
    await coordinator.leaveRoom();
    return { ok: true };
  });

  ipcMain.handle('wp:pick-video', async () => {
    const win = getWindow();
    const opts: Electron.OpenDialogOptions = {
      title: 'Choose your local video file',
      properties: ['openFile'],
      filters: [
        {
          name: 'Video Files',
          extensions: ['mkv', 'mp4', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v', 'ts', 'm2ts'],
        },
        { name: 'All Files', extensions: ['*'] },
      ],
    };
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || res.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }
    await coordinator.selectVideoFile(res.filePaths[0]!);
    return { ok: true };
  });

  ipcMain.handle('wp:pick-vlc', async () => {
    const win = getWindow();
    const opts: Electron.OpenDialogOptions = {
      title: 'Locate VLC Media Player',
      properties: ['openFile'],
      filters:
        process.platform === 'win32'
          ? [{ name: 'VLC Executable', extensions: ['exe'] }]
          : [{ name: 'All Files', extensions: ['*'] }],
    };
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || res.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }
    await coordinator.updateSettings({ vlcPath: res.filePaths[0]! });
    return { ok: true };
  });

  ipcMain.handle('wp:update-settings', async (_ev, payload: unknown) => {
    const parsed = UpdateSettingsIpcSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, error: 'Invalid settings' };
    await coordinator.updateSettings(parsed.data);
    return { ok: true };
  });

  ipcMain.handle('wp:accept-duration-match', () => {
    coordinator.acceptDurationOverride();
    return { ok: true };
  });

  ipcMain.handle('wp:promote-local-file', () => {
    coordinator.promoteLocalFileAsReference();
    return { ok: true };
  });

  ipcMain.handle('wp:control-playback', async (_ev, payload: unknown) => {
    const parsed = ControlPlaybackIpcSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, error: 'Invalid playback command' };
    await coordinator.controlPlayback(parsed.data.action, parsed.data.value);
    return { ok: true };
  });

  ipcMain.handle('wp:set-control-mode', (_ev, mode: unknown) => {
    const parsed = ControlModeSchema.safeParse(mode);
    if (!parsed.success) return { ok: false, error: 'Invalid control mode' };
    coordinator.setControlMode(parsed.data);
    return { ok: true };
  });

  ipcMain.handle('wp:transfer-ownership', (_ev, targetMemberId: unknown) => {
    if (typeof targetMemberId !== 'string' || targetMemberId.length === 0 || targetMemberId.length > 64) {
      return { ok: false, error: 'Invalid member' };
    }
    coordinator.transferOwnership(targetMemberId);
    return { ok: true };
  });

  ipcMain.handle('wp:clear-logs', () => {
    coordinator.clearLogs();
    return { ok: true };
  });

  ipcMain.handle('wp:open-vlc', async () => {
    await coordinator.openInVlc();
    return { ok: true };
  });

  ipcMain.handle('wp:sync-now', () => {
    coordinator.requestSyncNow();
    return { ok: true };
  });

  ipcMain.handle('wp:copy-text', (_ev, text: unknown) => {
    if (typeof text === 'string' && text.length > 0 && text.length <= 200) {
      clipboard.writeText(text);
      return { ok: true };
    }
    return { ok: false };
  });

  ipcMain.handle('wp:clear-error', () => {
    coordinator.clearError();
    return { ok: true };
  });

  ipcMain.handle('wp:dismiss-notification', (_ev, id: unknown) => {
    if (typeof id === 'number' && Number.isInteger(id)) {
      coordinator.dismissNotification(id);
    }
    return { ok: true };
  });
}
