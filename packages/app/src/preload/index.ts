import { contextBridge, ipcRenderer } from 'electron';

const api = {
  getState: () => ipcRenderer.invoke('wp:get-state'),
  createRoom: (payload: { name: string; serverUrl: string }) =>
    ipcRenderer.invoke('wp:create-room', payload),
  joinRoom: (payload: { name: string; passkey: string; serverUrl: string }) =>
    ipcRenderer.invoke('wp:join-room', payload),
  leaveRoom: () => ipcRenderer.invoke('wp:leave-room'),
  pickVideo: () => ipcRenderer.invoke('wp:pick-video'),
  pickVlc: () => ipcRenderer.invoke('wp:pick-vlc'),
  updateSettings: (payload: { displayName?: string; serverUrl?: string; vlcPath?: string | null }) =>
    ipcRenderer.invoke('wp:update-settings', payload),
  acceptDurationMatch: () => ipcRenderer.invoke('wp:accept-duration-match'),
  promoteLocalFile: () => ipcRenderer.invoke('wp:promote-local-file'),
  controlPlayback: (payload: {
    action: 'play' | 'pause' | 'seek' | 'seek_relative';
    value?: number;
  }) => ipcRenderer.invoke('wp:control-playback', payload),
  setControlMode: (mode: 'author' | 'everyone') => ipcRenderer.invoke('wp:set-control-mode', mode),
  transferOwnership: (targetMemberId: string) =>
    ipcRenderer.invoke('wp:transfer-ownership', targetMemberId),
  clearLogs: () => ipcRenderer.invoke('wp:clear-logs'),
  openVlc: () => ipcRenderer.invoke('wp:open-vlc'),
  syncNow: () => ipcRenderer.invoke('wp:sync-now'),
  copyText: (text: string) => ipcRenderer.invoke('wp:copy-text', text),
  clearError: () => ipcRenderer.invoke('wp:clear-error'),
  dismissNotification: (id: number) => ipcRenderer.invoke('wp:dismiss-notification', id),
  onStateUpdated: (handler: (snapshot: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: unknown) => handler(snapshot);
    ipcRenderer.on('wp:state-updated', listener);
    return () => {
      ipcRenderer.removeListener('wp:state-updated', listener);
    };
  },
};

contextBridge.exposeInMainWorld('watchparty', api);
