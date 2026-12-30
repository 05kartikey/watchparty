# WatchParty (VLC Sync)

Minimal, publish-ready local-file watch party app that keeps everyone's **native VLC Media Player** locked in sync — nothing else.

## Download & Install (Windows)
1. Install **[VLC Media Player](https://www.videolan.org/vlc/)** (2.x, 3.x, or 4.x).
2. Download the latest **`WatchParty Setup *.exe`** from **[GitHub Releases](https://github.com/05kartikey/watchparty/releases/latest)**.
3. Run the installer *(if Windows SmartScreen pops up for this unsigned release, click **More info → Run anyway**)*.
4. Open **WatchParty** — it connects automatically to the hosted room server (`wss://watchparty-server-bi7q.onrender.com`), zero setup required! *(First connection after idle time may take ~30–50s while the free server wakes up.)*

## What It Does (Phase 1)
- Create a room and share an 8-character CSPRNG passkey (`XXXX-XXXX`).
- Verify every member's local video file against the room owner's reference file (`SHA-256(first 64 KB + last 64 KB + exact byte size)` + duration):
  - **Exact match** (or same length ±3s with file size within **±5%**) → Green `Matched` (auto-syncs normally)
  - **Same length (±3s), file size differs > ±5%** → Amber warning + **Join Sync Anyway**
  - **Checking** → Never flashes a false mismatch before VLC parses duration
  - **Different video length (> ±3s)** → Red `No Match` (blocked)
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
