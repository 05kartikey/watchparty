import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket } from 'ws';
import {
  MediaSignature,
  PROTOCOL_VERSION,
  ServerMessage,
  ServerMessageSchema,
} from '@watchparty/shared';
import { createWatchPartyServer } from '../src/server';
import { ServerLogger } from '../src/logger';

class QuietLogger extends ServerLogger {
  public override log(): void {
    // Keep test output clean
  }
}

class TestClient {
  public readonly ws: WebSocket;
  public readonly messages: ServerMessage[] = [];
  private waiters: Array<{
    pred: (m: ServerMessage) => boolean;
    resolve: (m: ServerMessage) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data) => {
      const parsed = ServerMessageSchema.parse(JSON.parse(data.toString('utf8')));
      this.messages.push(parsed);
      for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
        const w = this.waiters[i]!;
        if (w.pred(parsed)) {
          clearTimeout(w.timer);
          this.waiters.splice(i, 1);
          w.resolve(parsed);
        }
      }
    });
  }

  public static async connect(url: string): Promise<TestClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return new TestClient(ws);
  }

  public send(msg: unknown): void {
    this.ws.send(JSON.stringify(msg));
  }

  public waitFor(
    pred: (m: ServerMessage) => boolean,
    timeoutMs = 2000,
  ): Promise<ServerMessage> {
    const existing = this.messages.find(pred);
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for message after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  public waitForNext(
    pred: (m: ServerMessage) => boolean,
    timeoutMs = 2000,
  ): Promise<ServerMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for next message after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  public async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

async function withServer(
  fn: (url: string, port: number) => Promise<void>,
  overrides: { disconnectGraceMs?: number; emptyRoomTtlMs?: number } = {},
): Promise<void> {
  const srv = createWatchPartyServer(
    {
      host: '127.0.0.1',
      port: 0,
      maxRooms: 50,
      maxMembersPerRoom: 10,
      disconnectGraceMs: overrides.disconnectGraceMs ?? 400,
      emptyRoomTtlMs: overrides.emptyRoomTtlMs ?? 5000,
      heartbeatIntervalMs: 30_000,
      trustProxy: false,
      roomActionLimitPerMin: 100,
      socketMsgLimitPer5s: 200,
    },
    new QuietLogger(),
  );
  const { port } = await srv.start();
  try {
    await fn(`ws://127.0.0.1:${port}`, port);
  } finally {
    await srv.stop();
  }
}

const sampleFile: MediaSignature = {
  displayName: 'Author.Movie.mkv',
  fileSize: 1_500_000_000,
  partialHash: 'a'.repeat(64),
  durationSec: 5400,
};

test('healthz endpoint responds ok', async () => {
  await withServer(async (_url, port) => {
    const body = await new Promise<string>((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/healthz`, (res) => {
        assert.equal(res.statusCode, 200);
        let buf = '';
        res.on('data', (chunk) => (buf += chunk));
        res.on('end', () => resolve(buf));
      }).on('error', reject);
    });
    const json = JSON.parse(body);
    assert.equal(json.ok, true);
    assert.equal(json.protocolVersion, PROTOCOL_VERSION);
  });
});

test('room create/join, file matching override, author-only enforcement, and unsynced/resync status', async () => {
  await withServer(async (url) => {
    const alice = await TestClient.connect(url);
    const bob = await TestClient.connect(url);

    // Malformed packet never crashes server
    alice.ws.send('{not valid json');
    const badErr = await alice.waitForNext((m) => m.type === 'error');
    assert.equal(badErr.type, 'error');
    if (badErr.type === 'error') assert.equal(badErr.code, 'INVALID_MESSAGE');

    // Protocol mismatch rejected
    bob.send({ type: 'create_room', protocolVersion: 999, name: 'Bob' });
    const protoErr = await bob.waitForNext((m) => m.type === 'error');
    assert.equal(protoErr.type, 'error');
    if (protoErr.type === 'error') assert.equal(protoErr.code, 'PROTOCOL_MISMATCH');

    // Alice creates room
    alice.send({ type: 'create_room', protocolVersion: PROTOCOL_VERSION, name: 'Alice' });
    const created = await alice.waitForNext((m) => m.type === 'session_joined');
    assert.equal(created.type, 'session_joined');
    if (created.type !== 'session_joined') return;
    const passkey = created.room.passkey;

    // Bob joins with lowercase passkey without hyphen
    bob.send({
      type: 'join_room',
      protocolVersion: PROTOCOL_VERSION,
      name: 'Bob',
      passkey: passkey.replace('-', '').toLowerCase(),
    });
    const joined = await bob.waitForNext((m) => m.type === 'session_joined');
    assert.equal(joined.type, 'session_joined');

    // Alice sets reference file
    alice.send({ type: 'set_file', file: sampleFile });
    await alice.waitForNext(
      (m) => m.type === 'room_state' && m.room.referenceFile?.partialHash === sampleFile.partialHash,
    );

    // Bob selects slightly different encode with same duration (±1.2s) without override -> duration_match
    const similarEncode: MediaSignature = {
      displayName: 'Bob_Copy.mkv',
      fileSize: 900_000_000,
      partialHash: 'b'.repeat(64),
      durationSec: 5401.2,
    };
    bob.send({ type: 'set_file', file: similarEncode, overrideDurationMatch: false });
    const bobCheck = await bob.waitForNext(
      (m) =>
        m.type === 'room_state' &&
        m.room.members.some((mem) => mem.name === 'Bob' && mem.fileMatch === 'duration_match'),
    );
    assert.equal(bobCheck.type, 'room_state');

    // Bob accepts override
    bob.send({ type: 'set_file', file: similarEncode, overrideDurationMatch: true });
    await bob.waitForNext(
      (m) =>
        m.type === 'room_state' &&
        m.room.members.some((mem) => mem.name === 'Bob' && mem.overrideDurationMatch === true),
    );

    // Non-author Bob cannot play in default `author` control mode
    bob.send({ type: 'playback_action', action: 'play', mediaTime: 10 });
    const unauth = await bob.waitForNext((m) => m.type === 'error');
    assert.equal(unauth.type, 'error');
    if (unauth.type === 'error') assert.equal(unauth.code, 'UNAUTHORIZED');

    // Author Alice starts playback at 42.5s
    alice.send({ type: 'playback_action', action: 'play', mediaTime: 42.5 });
    const playingState = await bob.waitForNext(
      (m) => m.type === 'room_state' && m.room.playback.isPlaying === true && m.room.playback.anchorMediaTime === 42.5,
    );
    assert.equal(playingState.type, 'room_state');

    // Bob pauses locally -> marks himself Red Unsynced, room stays playing!
    bob.send({ type: 'sync_status', status: 'unsynced', reason: 'Paused locally' });
    const aliceSeesUnsynced = await alice.waitForNext(
      (m) =>
        m.type === 'room_state' &&
        m.room.members.some((mem) => mem.name === 'Bob' && mem.syncStatus === 'unsynced'),
    );
    assert.equal(aliceSeesUnsynced.type, 'room_state');
    if (aliceSeesUnsynced.type === 'room_state') {
      assert.equal(aliceSeesUnsynced.room.playback.isPlaying, true);
    }

    // Alice toggles control mode to `everyone` -> Bob CAN control playback now
    alice.send({ type: 'set_control_mode', mode: 'everyone' });
    await bob.waitForNext((m) => m.type === 'room_state' && m.room.controlMode === 'everyone');
    bob.send({ type: 'playback_action', action: 'pause', mediaTime: 55.2 });
    const bobPaused = await alice.waitForNext(
      (m) => m.type === 'room_state' && m.room.playback.isPlaying === false && m.room.playback.anchorMediaTime === 55.2,
    );
    assert.equal(bobPaused.type, 'room_state');

    await alice.close();
    await bob.close();
  });
});

test('mid-movie disconnect notifies others, keeps playing, resume restores author, and grace expiry transfers author', async () => {
  await withServer(
    async (url) => {
      const alice = await TestClient.connect(url);
      const bob = await TestClient.connect(url);

      alice.send({ type: 'create_room', protocolVersion: PROTOCOL_VERSION, name: 'Alice' });
      const created = await alice.waitForNext((m) => m.type === 'session_joined');
      assert.equal(created.type, 'session_joined');
      if (created.type !== 'session_joined') return;
      const { memberId: aliceId, resumeToken: aliceToken, room } = created;
      const passkey = room.passkey;

      bob.send({ type: 'join_room', protocolVersion: PROTOCOL_VERSION, name: 'Bob', passkey });
      await bob.waitForNext((m) => m.type === 'session_joined');

      alice.send({ type: 'set_file', file: sampleFile });
      await bob.waitForNext((m) => m.type === 'room_state' && m.room.referenceFile !== null);
      bob.send({ type: 'set_file', file: sampleFile });
      await bob.waitForNext(
        (m) => m.type === 'room_state' && m.room.members.some((mem) => mem.name === 'Bob' && mem.fileMatch === 'exact_match'),
      );

      alice.send({ type: 'playback_action', action: 'play', mediaTime: 100 });
      await bob.waitForNext((m) => m.type === 'room_state' && m.room.playback.isPlaying === true);

      // Alice briefly disconnects -> Bob gets notification, playback STAYS playing!
      const discNotifPromise = bob.waitForNext(
        (m) => m.type === 'notification' && m.kind === 'member_disconnected',
      );
      const stateAfterDiscPromise = bob.waitForNext(
        (m) => m.type === 'room_state' && m.room.members.some((mem) => mem.name === 'Alice' && !mem.connected),
      );
      await alice.close();
      const discNotif = await discNotifPromise;
      assert.equal(discNotif.type, 'notification');
      const stateAfterDisc = await stateAfterDiscPromise;
      if (stateAfterDisc.type === 'room_state') {
        assert.equal(stateAfterDisc.room.playback.isPlaying, true);
      }

      // Alice reconnects within grace window using resume token -> keeps Author role!
      const alice2 = await TestClient.connect(url);
      const resumedPromise = alice2.waitForNext((m) => m.type === 'session_joined');
      alice2.send({
        type: 'resume_session',
        protocolVersion: PROTOCOL_VERSION,
        passkey,
        memberId: aliceId,
        resumeToken: aliceToken,
      });
      const resumed = await resumedPromise;
      assert.equal(resumed.type, 'session_joined');
      if (resumed.type === 'session_joined') {
        assert.equal(resumed.room.authorId, aliceId);
      }

      // Now Alice disconnects for longer than grace (350ms) -> Bob becomes new Author, ref file preserved!
      const authorChangedPromise = bob.waitForNext(
        (m) => m.type === 'notification' && m.kind === 'author_changed',
        1500,
      );
      const bobAuthorStatePromise = bob.waitForNext(
        (m) =>
          m.type === 'room_state' &&
          m.room.members.some((mem) => mem.name === 'Bob' && mem.isAuthor) &&
          m.room.referenceFile?.partialHash === sampleFile.partialHash,
        1500,
      );
      await alice2.close();
      const authorChanged = await authorChangedPromise;
      assert.equal(authorChanged.type, 'notification');
      const bobAuthorState = await bobAuthorStatePromise;
      assert.equal(bobAuthorState.type, 'room_state');

      await bob.close();
    },
    { disconnectGraceMs: 350 },
  );
});

test('ping/pong clock sync and concurrent version ordering work cleanly', async () => {
  await withServer(async (url) => {
    const alice = await TestClient.connect(url);
    alice.send({ type: 'ping', t0: 1234.5 });
    const pong = await alice.waitForNext((m) => m.type === 'pong');
    assert.equal(pong.type, 'pong');
    if (pong.type === 'pong') {
      assert.equal(pong.t0, 1234.5);
      assert.ok(pong.serverTime > 0);
    }

    alice.send({ type: 'create_room', protocolVersion: PROTOCOL_VERSION, name: 'Alice' });
    await alice.waitForNext((m) => m.type === 'session_joined');
    alice.send({ type: 'set_file', file: sampleFile });
    await alice.waitForNext((m) => m.type === 'room_state' && m.room.referenceFile !== null);

    // Fire 3 rapid actions -> strictly monotonic versions
    alice.send({ type: 'playback_action', action: 'play', mediaTime: 10 });
    alice.send({ type: 'playback_action', action: 'seek', mediaTime: 50, isPlaying: true });
    alice.send({ type: 'playback_action', action: 'pause', mediaTime: 51 });

    const finalState = await alice.waitForNext(
      (m) => m.type === 'room_state' && m.room.playback.version === 4,
    );
    assert.equal(finalState.type, 'room_state');
    if (finalState.type === 'room_state') {
      assert.equal(finalState.room.playback.isPlaying, false);
      assert.equal(finalState.room.playback.anchorMediaTime, 51);
    }

    await alice.close();
  });
});

test('transfer_ownership reverifies all room videos against new owner and mid-movie join triggers author_sync_probe', async () => {
  await withServer(async (url) => {
    const alice = await TestClient.connect(url);
    const bob = await TestClient.connect(url);

    alice.send({ type: 'create_room', protocolVersion: PROTOCOL_VERSION, name: 'Alice' });
    const created = await alice.waitForNext((m) => m.type === 'session_joined');
    assert.equal(created.type, 'session_joined');
    if (created.type !== 'session_joined') return;
    const passkey = created.room.passkey;

    alice.send({ type: 'set_file', file: sampleFile });
    await alice.waitForNext((m) => m.type === 'room_state' && m.room.referenceFile !== null);

    // Mid-movie join by Bob should send author_sync_probe to Alice!
    const probePromise = alice.waitForNext((m) => m.type === 'author_sync_probe');
    const bobJoinPromise = bob.waitForNext((m) => m.type === 'session_joined');
    bob.send({ type: 'join_room', protocolVersion: PROTOCOL_VERSION, name: 'Bob', passkey });
    const joined = await bobJoinPromise;
    await probePromise;
    assert.equal(joined.type, 'session_joined');
    if (joined.type !== 'session_joined') return;
    const bobId = joined.memberId;

    // Bob selects a DIFFERENT movie file -> mismatch
    const otherMovie: MediaSignature = {
      displayName: 'Other.Movie.mkv',
      fileSize: 800_000_000,
      partialHash: 'f'.repeat(64),
      durationSec: 4200,
    };
    bob.send({ type: 'set_file', file: otherMovie });
    await alice.waitForNext(
      (m) => m.type === 'room_state' && m.room.members.some((mem) => mem.id === bobId && mem.fileMatch === 'mismatch'),
    );

    // Alice transfers ownership to Bob -> Bob becomes author, room ref becomes Bob's movie, Alice becomes No Match (mismatch)!
    const transferredPromise = alice.waitForNext(
      (m) =>
        m.type === 'room_state' &&
        m.room.authorId === bobId &&
        m.room.referenceFile?.partialHash === otherMovie.partialHash &&
        m.room.members.some((mem) => mem.name === 'Alice' && mem.fileMatch === 'mismatch'),
    );
    alice.send({ type: 'transfer_ownership', targetMemberId: bobId });
    const transferred = await transferredPromise;
    assert.equal(transferred.type, 'room_state');

    await alice.close();
    await bob.close();
  });
});

test('room passkey is valid only while at least one connected member remains', async () => {
  await withServer(
    async (url) => {
      // Case 1: Last member explicitly leaves -> passkey immediately invalid (no TTL wait!)
      const alice = await TestClient.connect(url);
      const bob = await TestClient.connect(url);
      alice.send({ type: 'create_room', protocolVersion: PROTOCOL_VERSION, name: 'Alice' });
      const created = await alice.waitForNext((m) => m.type === 'session_joined');
      assert.equal(created.type, 'session_joined');
      if (created.type !== 'session_joined') return;
      const pk1 = created.room.passkey;

      alice.send({ type: 'leave_room' });
      await new Promise((r) => setTimeout(r, 40));

      const joinAfterLeave = bob.waitForNext((m) => m.type === 'error');
      bob.send({ type: 'join_room', protocolVersion: PROTOCOL_VERSION, name: 'Bob', passkey: pk1 });
      const err1 = await joinAfterLeave;
      assert.equal(err1.type, 'error');
      if (err1.type === 'error') assert.equal(err1.code, 'ROOM_NOT_FOUND');

      // Case 2: Sole member disconnects (inside grace) -> new join_room rejected, owner resume_session still allowed
      alice.send({ type: 'create_room', protocolVersion: PROTOCOL_VERSION, name: 'Alice' });
      const created2 = await alice.waitForNext(
        (m) => m.type === 'session_joined' && m.room.passkey !== pk1,
      );
      assert.equal(created2.type, 'session_joined');
      if (created2.type !== 'session_joined') return;
      const { memberId: aId, resumeToken: aTok, room: r2 } = created2;
      const pk2 = r2.passkey;

      await alice.close();
      await new Promise((r) => setTimeout(r, 40));

      const joinWhileEmpty = bob.waitForNext((m) => m.type === 'error');
      bob.send({ type: 'join_room', protocolVersion: PROTOCOL_VERSION, name: 'Bob', passkey: pk2 });
      const err2 = await joinWhileEmpty;
      assert.equal(err2.type, 'error');
      if (err2.type === 'error') assert.equal(err2.code, 'ROOM_NOT_FOUND');

      const aliceBack = await TestClient.connect(url);
      const resumedP = aliceBack.waitForNext((m) => m.type === 'session_joined');
      aliceBack.send({
        type: 'resume_session',
        protocolVersion: PROTOCOL_VERSION,
        passkey: pk2,
        memberId: aId,
        resumeToken: aTok,
      });
      const resumed = await resumedP;
      assert.equal(resumed.type, 'session_joined');

      await aliceBack.close();
      await bob.close();
    },
    { disconnectGraceMs: 500, emptyRoomTtlMs: 60_000 },
  );
});
