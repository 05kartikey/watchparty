import path from 'node:path';
import { app, BrowserWindow, Menu, nativeImage, Tray } from 'electron';
import { WatchPartyCoordinator } from './coordinator';
import { registerIpcHandlers } from './ipc';
import { AppLogger } from './logger';
import { SettingsStore } from './settings';

function getArgValue(name: string): string | null {
  const prefix = `--${name}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  if (!match) return null;
  return match.slice(prefix.length).trim() || null;
}

/**
 * Generates a crisp 16x16 VLC-orange traffic-cone-inspired tray icon in memory
 * so no external icon file can ever go missing.
 */
function createTrayIcon(): Electron.NativeImage {
  const size = 16;
  const buf = Buffer.alloc(size * size * 4, 0);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      // Cone triangle + base
      const isBase = y >= 12 && y <= 14 && x >= 2 && x <= 13;
      const halfWidth = Math.max(0, Math.floor(((y - 1) / 11) * 5));
      const isCone = y >= 1 && y <= 12 && Math.abs(x - 7.5) <= halfWidth + 0.5;
      if (!isBase && !isCone) continue;

      const isStripe = (y === 5 || y === 6 || y === 9 || y === 10) && isCone;
      const idx = (y * size + x) * 4;
      if (isStripe) {
        // White stripe (BGRA on Windows nativeImage bitmap)
        buf[idx] = 245;
        buf[idx + 1] = 245;
        buf[idx + 2] = 245;
        buf[idx + 3] = 255;
      } else {
        // VLC orange #ff8800 (BGRA)
        buf[idx] = 0x00;
        buf[idx + 1] = 0x88;
        buf[idx + 2] = 0xff;
        buf[idx + 3] = 255;
      }
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

const profile = getArgValue('profile');
const serverOverride = getArgValue('server');
const nameOverride = getArgValue('name');
const fakeLatencyRaw = getArgValue('fake-latency');
const fakeLatencyMs = fakeLatencyRaw ? Math.max(0, Math.min(2000, Number.parseInt(fakeLatencyRaw, 10) || 0)) : 0;

if (profile) {
  const safeProfile = profile.replace(/[^a-zA-Z0-9_-]/g, '');
  if (safeProfile) {
    app.setPath('userData', path.join(app.getPath('appData'), `WatchParty-${safeProfile}`));
  }
}

// Enforce single instance per profile (allows side-by-side testing with --profile=alice / --profile=bob)
const gotLock = profile ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  let mainWindow: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let isQuitting = false;
  let coordinator: WatchPartyCoordinator | null = null;

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  const createMainWindow = () => {
    const windowIconPath = path.join(__dirname, '..', 'assets', 'icon.png');
    mainWindow = new BrowserWindow({
      width: 560,
      height: 700,
      minWidth: 480,
      minHeight: 580,
      title: profile ? `WatchParty (${profile})` : 'WatchParty',
      backgroundColor: '#f4f5f7',
      autoHideMenuBar: true,
      icon: windowIconPath,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });

    // Block navigation or popup windows for security
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.webContents.on('will-navigate', (event) => {
      event.preventDefault();
    });

    mainWindow.once('ready-to-show', () => {
      mainWindow?.show();
    });

    // Run quietly in background tray while inside a room with VLC active
    mainWindow.on('close', (event) => {
      if (!isQuitting && coordinator?.getUiSnapshot().vlcRunning) {
        event.preventDefault();
        mainWindow?.hide();
      }
    });

    void mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  };

  const createTray = () => {
    tray = new Tray(createTrayIcon());
    tray.setToolTip(profile ? `WatchParty (${profile}) — syncing VLC` : 'WatchParty — syncing VLC');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: 'Open WatchParty',
          click: () => {
            mainWindow?.show();
            mainWindow?.focus();
          },
        },
        { type: 'separator' },
        {
          label: 'Quit',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ]),
    );
    tray.on('click', () => {
      if (!mainWindow) return;
      if (mainWindow.isVisible()) {
        mainWindow.focus();
      } else {
        mainWindow.show();
      }
    });
  };

  void app.whenReady().then(async () => {
    const userData = app.getPath('userData');
    const logger = new AppLogger(path.join(userData, 'logs'));
    const settings = new SettingsStore(userData);

    if (serverOverride) settings.update({ serverUrl: serverOverride });
    if (nameOverride) settings.update({ displayName: nameOverride });

    coordinator = new WatchPartyCoordinator(
      settings,
      logger,
      (snapshot) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('wp:state-updated', snapshot);
        }
      },
      () => {
        // Minimize to tray-ready background cleanly once native VLC launches
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.minimize();
        }
      },
      fakeLatencyMs,
    );

    registerIpcHandlers(coordinator, () => mainWindow);
    createTray();
    createMainWindow();
    await coordinator.init();
  });

  app.on('before-quit', (event) => {
    if (!coordinator || isQuitting) return;
    isQuitting = true;
    event.preventDefault();
    void coordinator.shutdown().finally(() => {
      app.quit();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !coordinator?.getUiSnapshot().vlcRunning) {
      app.quit();
    }
  });
}
