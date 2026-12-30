import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine } from '../src/syncEngine';
import { PlaybackState } from '../src/protocol';
import { VlcStatusSnapshot } from '../src/vlcJson';

function makeVlc(overrides: Partial<VlcStatusSnapshot> = {}): VlcStatusSnapshot {
  return {
    state: 'playing',
    mediaTimeSec: 100,
    lengthSec: 3600,
    rate: 1,
    filename: 'movie.mkv',
    hasMedia: true,
    isEof: false,
    ...overrides,
  };
}

function makeRoom(overrides: Partial<PlaybackState> = {}): PlaybackState {
  return {
    isPlaying: true,
    anchorMediaTime: 100,
    anchorServerTime: 10_000,
    version: 1,
    updatedBy: 'author-1',
    ...overrides,
  };
}

test('initial join snaps follower straight to room live position', () => {
  const engine = new SyncEngine();
  const out = engine.tick({
    vlc: makeVlc({ state: 'paused', mediaTimeSec: 0 }),
    roomPlayback: makeRoom({ isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 12_500, // 2.5s elapsed
    localNowMs: 1000,
  });

  assert.equal(out.syncStatus, 'synced');
  assert.deepEqual(out.vlcCommands, [
    { type: 'seek', value: 103 },
    { type: 'resume' },
  ]);
  assert.equal(out.roomEvents.length, 0);
});

test('echo suppression prevents ping-pong loop after remote pause', () => {
  const engine = new SyncEngine();
  // Initial synced state at 100s playing
  engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 100 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'everyone',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 10_000,
    localNowMs: 1000,
  });

  // Remote pause arrives (version 2) at 101.0s
  const remoteOut = engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 101.2 }),
    roomPlayback: makeRoom({ version: 2, isPlaying: false, anchorMediaTime: 101.0, anchorServerTime: 11_000 }),
    controlMode: 'everyone',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 11_200,
    localNowMs: 2200,
  });
  assert.deepEqual(remoteOut.vlcCommands, [{ type: 'pause' }]);
  assert.equal(remoteOut.roomEvents.length, 0);

  // Next poll: VLC reports old state while still transitioning -> NO echo!
  const midTransition = engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 101.25 }),
    roomPlayback: makeRoom({ version: 2, isPlaying: false, anchorMediaTime: 101.0, anchorServerTime: 11_000 }),
    controlMode: 'everyone',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 11_350,
    localNowMs: 2350,
  });
  assert.equal(midTransition.roomEvents.length, 0);

  // Next poll: VLC reports paused at 101.0 -> settles cleanly, NO echo!
  const settled = engine.tick({
    vlc: makeVlc({ state: 'paused', mediaTimeSec: 101.0 }),
    roomPlayback: makeRoom({ version: 2, isPlaying: false, anchorMediaTime: 101.0, anchorServerTime: 11_000 }),
    controlMode: 'everyone',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 11_500,
    localNowMs: 2500,
  });
  assert.equal(settled.roomEvents.length, 0);
  assert.equal(settled.syncStatus, 'synced');
});

test('non-author manual pause in author mode flips to unsynced without fighting or broadcasting', () => {
  const engine = new SyncEngine();
  // Initial sync (settled)
  engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 100 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 10_000,
    localNowMs: 1000,
  });
  // Settle past suppression window
  engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 100.2 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 10_200,
    localNowMs: 1200,
  });

  // Non-author pauses locally
  const pausedOut = engine.tick({
    vlc: makeVlc({ state: 'paused', mediaTimeSec: 100.4 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 10_400,
    localNowMs: 1400,
  });
  assert.equal(pausedOut.syncStatus, 'unsynced');
  assert.equal(pausedOut.syncReason, 'Paused locally');
  assert.equal(pausedOut.roomEvents.length, 0);
  assert.equal(pausedOut.vlcCommands.length, 0); // Does NOT fight them!

  // Even if author seeks (version 2) while member is unsynced, still does NOT hijack their VLC
  const ignoredRemote = engine.tick({
    vlc: makeVlc({ state: 'paused', mediaTimeSec: 100.4 }),
    roomPlayback: makeRoom({ version: 2, isPlaying: true, anchorMediaTime: 500, anchorServerTime: 12_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 13_000,
    localNowMs: 4000,
  });
  assert.equal(ignoredRemote.syncStatus, 'unsynced');
  assert.equal(ignoredRemote.vlcCommands.length, 0);

  // Member clicks `Sync` button -> snaps straight to author's live position (501.5s) and plays!
  engine.requestResync();
  const resynced = engine.tick({
    vlc: makeVlc({ state: 'paused', mediaTimeSec: 100.4 }),
    roomPlayback: makeRoom({ version: 2, isPlaying: true, anchorMediaTime: 500, anchorServerTime: 12_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 13_500,
    localNowMs: 4500,
  });
  assert.equal(resynced.syncStatus, 'synced');
  assert.deepEqual(resynced.vlcCommands, [
    { type: 'seek', value: 502 },
    { type: 'resume' },
  ]);
});

test('proportional drift slewing speeds up gently when behind and resets to 1.0x in deadband', () => {
  const engine = new SyncEngine();
  // Initial sync at 100s
  engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 100 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 10_000,
    localNowMs: 1000,
  });

  // 0.5s behind (driftSec = +0.5 => desired rate = 1.04)
  const slewUp = engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 100.5 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 11_000,
    localNowMs: 2000,
  });
  assert.deepEqual(slewUp.vlcCommands, [{ type: 'rate', value: 1.04 }]);

  // Back inside deadband -> resets rate back to 1.0x!
  const reset = engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 101.95, rate: 1.04 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 12_000,
    localNowMs: 3000,
  });
  assert.deepEqual(reset.vlcCommands, [{ type: 'rate', value: 1 }]);
});

test('keyframe snap cooldown prevents infinite hard-seek loops', () => {
  const engine = new SyncEngine();
  // Initial hard seek to 200s from 0s
  const init = engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 0 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 200, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 10_000,
    localNowMs: 1000,
  });
  assert.equal(init.vlcCommands[0]?.type, 'seek');

  // MKV keyframe forced VLC to land at 197.5s (2.5s behind target!) -> settles cleanly, zero seek loop
  const afterLanding = engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 197.5 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 200, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 10_400,
    localNowMs: 1400,
  });
  assert.equal(afterLanding.vlcCommands.some((c) => c.type === 'seek'), false);
  assert.equal(afterLanding.roomEvents.length, 0);

  // Next poll: still within keyframe cooldown -> smoothly nudges faster catch-up rate (1.08x) instead of re-seeking!
  const followUp = engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 197.65 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 200, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 10_550,
    localNowMs: 1550,
  });
  assert.equal(followUp.vlcCommands.some((c) => c.type === 'seek'), false);
  assert.equal(followUp.roomEvents.length, 0);
  assert.deepEqual(followUp.vlcCommands, [{ type: 'rate', value: 1.08 }]);
});

test('author scrubber seek is debounced before broadcasting', () => {
  const engine = new SyncEngine({ seekDebounceMs: 250 });
  engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 100 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: true,
    fileCanSync: true,
    serverNowMs: 10_000,
    localNowMs: 1000,
  });

  // Dragging across 140 -> 180
  const drag1 = engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 140 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: true,
    fileCanSync: true,
    serverNowMs: 10_200,
    localNowMs: 1200,
  });
  assert.equal(drag1.roomEvents.length, 0);

  const drag2 = engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 180 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: true,
    fileCanSync: true,
    serverNowMs: 10_300,
    localNowMs: 1300,
  });
  assert.equal(drag2.roomEvents.length, 0);

  // Scrubber rests at 180.3s for >=250ms -> single clean seek event
  const settle = engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 180.3 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: true,
    fileCanSync: true,
    serverNowMs: 10_600,
    localNowMs: 1600,
  });
  assert.deepEqual(settle.roomEvents, [{ type: 'seek', mediaTime: 180.3, isPlaying: true }]);
});

test('EOF guard prevents broadcasting seek to 0 at end of movie', () => {
  const engine = new SyncEngine();
  engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 99, lengthSec: 100 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 99, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: true,
    fileCanSync: true,
    serverNowMs: 10_000,
    localNowMs: 1000,
  });

  const eofOut = engine.tick({
    vlc: makeVlc({ state: 'stopped', mediaTimeSec: 0, lengthSec: 100, isEof: true }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 99, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: true,
    fileCanSync: true,
    serverNowMs: 11_000,
    localNowMs: 2000,
  });
  assert.equal(eofOut.roomEvents.length, 0);
  assert.equal(eofOut.vlcCommands.length, 0);
});

test('non-author seek stall (frozen frame) does not falsely mark unsynced', () => {
  const engine = new SyncEngine();
  engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 100 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 10_000,
    localNowMs: 1000,
  });

  // Video temporarily froze on 100.0 for 2.5 seconds (>2.0s hard seek threshold)
  const out = engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 100.02 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 12_500,
    localNowMs: 3500,
  });
  assert.equal(out.syncStatus, 'synced');
  assert.equal(out.vlcCommands[0]?.type, 'seek');
});

test('notifyAuthoritativeActionApplied prevents self-echo seek-back on sender', () => {
  const engine = new SyncEngine();
  engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 50 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 50, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: true,
    fileCanSync: true,
    serverNowMs: 10_000,
    localNowMs: 1000,
  });

  // Author clicks pause locally -> emits pause at 50.2
  const pauseOut = engine.tick({
    vlc: makeVlc({ state: 'paused', mediaTimeSec: 50.2 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 50, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: true,
    fileCanSync: true,
    serverNowMs: 10_200,
    localNowMs: 1200,
  });
  assert.deepEqual(pauseOut.roomEvents, [{ type: 'pause', mediaTime: 50.2 }]);

  // Server echoes version 2 back slightly after VLC stopped at 50.6
  engine.notifyAuthoritativeActionApplied(2, 1300);
  const afterEcho = engine.tick({
    vlc: makeVlc({ state: 'paused', mediaTimeSec: 50.6 }),
    roomPlayback: makeRoom({ version: 2, isPlaying: false, anchorMediaTime: 50.2, anchorServerTime: 10_300, updatedBy: 'author-1' }),
    controlMode: 'author',
    isAuthor: true,
    fileCanSync: true,
    serverNowMs: 10_400,
    localNowMs: 1400,
  });
  assert.equal(afterEcho.vlcCommands.length, 0);
  assert.equal(afterEcho.roomEvents.length, 0);
});

test('prepareLocalControl suppresses echo right after mini-bar seek', () => {
  const engine = new SyncEngine();
  engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 100 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: true,
    fileCanSync: true,
    serverNowMs: 10_000,
    localNowMs: 1000,
  });

  engine.prepareLocalControl(1200, 'playing', 110, true);
  const rightAfter = engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 109.8 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: true,
    fileCanSync: true,
    serverNowMs: 10_350,
    localNowMs: 1350,
  });
  assert.equal(rightAfter.roomEvents.length, 0);
  assert.equal(rightAfter.syncStatus, 'synced');
});

test('non-author manual VLC speed change marks unsynced without fighting rate, then Sync resets to 1.0x', () => {
  const engine = new SyncEngine();
  engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 100, rate: 1 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 10_000,
    localNowMs: 1000,
  });

  // Non-author presses `]` in VLC to watch at 1.5x
  const changed = engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 100.3, rate: 1.5 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 10_200,
    localNowMs: 1200,
  });
  assert.equal(changed.syncStatus, 'unsynced');
  assert.equal(changed.vlcCommands.length, 0); // Does NOT overwrite their 1.5x speed!

  // Clicking Sync resets rate back to 1.0x and snaps cleanly
  engine.requestResync();
  const resync = engine.tick({
    vlc: makeVlc({ state: 'playing', mediaTimeSec: 105, rate: 1.5 }),
    roomPlayback: makeRoom({ version: 1, isPlaying: true, anchorMediaTime: 100, anchorServerTime: 10_000 }),
    controlMode: 'author',
    isAuthor: false,
    fileCanSync: true,
    serverNowMs: 12_000,
    localNowMs: 3000,
  });
  assert.equal(resync.syncStatus, 'synced');
  assert.deepEqual(resync.vlcCommands[0], { type: 'rate', value: 1 });
});
