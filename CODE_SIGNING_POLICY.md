# Code Signing Policy

> **Status:** Prepared for [SignPath Foundation](https://signpath.org) application. Until SignPath approval is granted, GitHub Releases are distributed unsigned.

Once approved: Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## What Is Signed
- Only the official WatchParty Windows installer (`WatchParty Setup *.exe`) built from this public repository's `v*` release tags.
- Third-party software such as **VLC Media Player** is not bundled and is not signed by this project.

## Build Provenance
- Official release binaries are built exclusively via GitHub Actions (`.github/workflows/release.yml`) on clean, ephemeral `windows-latest` runners directly from public `v*` tags in `05kartikey/watchparty`.
- No release binaries are built or signed locally on a developer machine.

## Project Team Roles
- **Authors / Committers:** [@05kartikey](https://github.com/05kartikey)
- **Reviewers:** [@05kartikey](https://github.com/05kartikey)
- **Approvers (SignPath release signing):** [@05kartikey](https://github.com/05kartikey)

## Privacy Policy
This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it.

When a user creates or joins a watch party room, WatchParty sends only:
- Display name and room passkey
- Selected video metadata (filename, byte size, partial SHA-256 fingerprint of the first and last 64 KB, and video duration)
- Playback synchronization state (play/pause state, timeline position, sync status, and latency pings)

WatchParty **never** uploads, streams, reads outside the selected file's fingerprint, or shares video files over the internet.

## License
Licensed under the [MIT License](LICENSE).
