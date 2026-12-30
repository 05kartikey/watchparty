# WatchParty (VLC Sync)

Minimal, publish-ready local-file watch party app that keeps everyone's **native VLC Media Player** locked in sync — nothing else.

## Download & Install (Windows)
1. Install **[VLC Media Player](https://www.videolan.org/vlc/)** (2.x, 3.x, or 4.x).
2. Download the latest **`WatchParty Setup *.exe`** from **[GitHub Releases](https://github.com/05kartikey/watchparty/releases/latest)**.
3. Run the installer *(if Windows SmartScreen pops up for this unsigned release, click **More info → Run anyway**)*.
4. Open **WatchParty** — it connects automatically to the hosted room server (`wss://watchparty-server-bi7q.onrender.com`), zero setup required! *(First connection after idle time may take ~30–50s while the free server wakes up.)*

## User Manual

### 1. Start a Room (Room Owner)
1. Open **WatchParty** and enter your **Display Name**.
2. Click **Create Room**.
3. Click **Copy** next to the 8-character **Passkey** (`XXXX-XXXX`) and send it to your friends.
4. Click **Choose Video** and pick your local copy of the movie or episode.
5. Click **Open in VLC** — your native VLC window opens and WatchParty runs quietly in the background.

### 2. Join a Room (Friends)
1. Open **WatchParty** and enter your **Display Name**.
2. Paste the **Passkey** (`XXXX-XXXX`) into the Join field and click **Join**.
3. Click **Choose Video** and pick your own local copy of the same video *(the filename can be different)*.
4. Check your match badge:
   - **Matched** (green) — Exact match, or same length (±3s) with file size within ±5%. Ready to sync.
   - **Same Length** (amber) — Same length (±3s), but file size differs by more than ±5%. Click **Join Sync Anyway** if it's the same movie/episode.
   - **No Match** (red) — Different video file (sync stays paused until you choose the matching file).
5. Click **Open in VLC** — VLC automatically jumps straight to the room owner's live timestamp.

### 3. Watching & Controls
- **Play / Pause / Seek** directly inside your native **VLC** window, or use the compact **Playback** bar inside WatchParty (`-10s`, `Play/Pause`, `+10s`, timeline slider).
- **Owner only / Everyone:** By default, only the room **Owner** controls playback. The owner can click **Allow all** in the **Members** panel to let anyone control playback (and switch back to **Owner only** anytime).
- **Independent pause / rewind (`Unsynced` → `Sync`):** In **Owner only** mode, if you pause, seek, or change speed (e.g., `1.5x`) in your own VLC, WatchParty won't disturb the room or fight you. Your badge flips to red **Unsynced** — click **Sync** right beside it whenever you want to snap straight back to the owner's live moment (speed resets to `1.0x` automatically).
- **Opening another file in VLC:** WatchParty automatically checks the new file. If it doesn't match, your status switches to **No Match** until you reopen the matching video (owners can click **Set This File as Room Video** if they meant to switch movies).
- **Transfer Ownership:** The owner can click **Make Owner** beside any connected member. WatchParty switches the reference video to the new owner and automatically reverifies everyone's files.
- **Logs:** Connection changes, joins/leaves, disconnects, ownership transfers, and file warnings appear cleanly in the scrollable **Logs** section below **Members** (click **Clear** to reset).

### 4. Closing & Leaving
- Clicking **`X`** while VLC is running minimizes WatchParty to the **system tray** (orange cone icon) so syncing continues seamlessly.
- Right-click the tray icon → **Quit** (or click **Leave**) to disconnect cleanly. Your VLC playback speed resets to `1.0x`, and **VLC stays open undisturbed**.
- A room passkey stays valid only while **at least one connected member** is in the room. Once the last member leaves, the passkey expires immediately.

### Quick Tips & Troubleshooting
- **VLC not found?** Open **Settings** on the home screen and click **Locate** to select `vlc.exe`.
- **Using a self-hosted server?** Open **Settings** and enter your `wss://...` URL (or `ws://127.0.0.1:8787` for local testing).
- **First connection takes ~30–50s?** The free hosted server sleeps when idle — wait a moment and it will wake up automatically.

## Features
- Create a room and share an 8-character CSPRNG passkey (`XXXX-XXXX`).
- Verify every member's local video file against the room owner's reference file (`SHA-256(first 64 KB + last 64 KB + exact byte size)` + duration):
  - **Exact match** (or same length ±3s with file size within **±5%**) → Green `Matched` (auto-syncs normally)
  - **Same length (±3s), file size differs > ±5%** → Amber warning + **Join Sync Anyway**
  - **Different video or unverified signature** → Red `No Match` (blocked until matched; never stuck on perpetual checking)
- Opens each user's real native **VLC Media Player** window (`--extraintf http --no-one-instance`) and runs quietly in the background / system tray. Closing or quitting WatchParty resets VLC speed to `1.0x` and **never closes or disturbs VLC**.
- Automatically scans any new file opened inside VLC mid-movie via `/requests/playlist.json`: shows **`No Match`** until a matching file is opened, then automatically resumes **`Synced` / `Unsynced`** status.
- Includes a compact **Mini Control** bar (`-10s`, `Play/Pause`, `+10s`, seek slider) inside the app alongside full native VLC control.
- **VLC compatibility:** Works with **VLC 2.x, 3.x, and 4.x** (all versions providing `/requests/status.json`, `/requests/playlist.json`, `pl_forcepause`, and `pl_forceresume`). Older VLC 1.x builds are not supported.
- **Owner-only playback control by default** (with an in-room toggle to allow **Everyone**).
- If a non-author manually pauses, plays, or seeks in their own VLC, they are **not** fought or disconnected — their status flips to **Red `Unsynced`** with a one-click **`Sync`** button right beside it to snap back to the owner's live position.
- Member disconnects mid-movie notify everyone else while playback keeps going; brief drops reconnect automatically and preserve identity/Owner role.

## Architecture
- `packages/shared` — Pure protocol schemas (`zod`), partial file fingerprinter, Cristian/NTP clock sync, defensive VLC JSON parser (handles locale comma decimals), and deterministic sync engine.
- `packages/server` — Authoritative WebSocket room relay (`/healthz`, rate limits, payload caps, heartbeats, grace-period author transfer).
- `packages/app` — Hardened Electron desktop app (`contextIsolation`, `nodeIntegration: false`, strict CSP, `127.0.0.1`-only password-protected VLC HTTP, rotating local logs, VLC-inspired UI).

## Local Development & Side-by-Side Windows Test

```powershell
npm install
npm run build
npm test
.\scripts\test-local.ps1
```

To simulate real internet delay between the two local instances:
```powershell
.\scripts\test-local.ps1 -FakeLatencyMs 120
```

## Building a Windows Installer
```powershell
npm run dist:win --workspace=@watchparty/app
```
Installer output is written to `packages/app/release/`.

## Hosting the Room Server Online (One-Click Render Blueprint)
This repo includes [render.yaml](render.yaml) (and a multi-stage [Dockerfile](Dockerfile) for Railway / Fly.io / any Docker host):
1. Push this repo to GitHub.
2. On [Render](https://render.com), click **New → Blueprint**, select this repo, and click **Apply**.
3. Open `https://<your-render-url>/healthz` and verify `"ok": true`.
4. Set `DEFAULT_SERVER_URL` in `packages/app/src/main/settings.ts` to `wss://<your-render-url>`, commit, push, then tag a release:
   ```powershell
   git tag v0.1.0
   git push origin v0.1.0
   ```
   GitHub Actions automatically builds and attaches **`WatchParty Setup 0.1.0.exe`** to your **Releases** page.

The desktop app enforces `wss://` for all remote servers (`ws://` is allowed strictly on `127.0.0.1` / `localhost`).

## License & Code Signing
- Licensed under the [MIT License](LICENSE).
- See [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md) for code signing status, build provenance, and privacy details.
