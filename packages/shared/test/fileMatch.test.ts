import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compareMedia, computeFileSignature, PARTIAL_HASH_CHUNK_BYTES } from '../src/fileMatch';
import { validateServerUrl, formatPasskey, normalizePasskey } from '../src/protocol';

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wp-filematch-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('computeFileSignature matches identical content even with different filenames', async () => {
  await withTempDir(async (dir) => {
    const content = Buffer.alloc(PARTIAL_HASH_CHUNK_BYTES * 3, 0x42);
    content.write('HEAD_MARKER', 0);
    content.write('TAIL_MARKER', content.length - 11);

    const f1 = path.join(dir, 'Movie.2024.1080p.mkv');
    const f2 = path.join(dir, 'renamed_copy.mkv');
    await fs.writeFile(f1, content);
    await fs.writeFile(f2, content);

    const sig1 = await computeFileSignature(f1, 7200);
    const sig2 = await computeFileSignature(f2, 7200);
    assert.equal(sig1.fileSize, sig2.fileSize);
    assert.equal(sig1.partialHash, sig2.partialHash);
    assert.notEqual(sig1.displayName, sig2.displayName);

    const match = compareMedia(sig2, sig1);
    assert.equal(match.status, 'exact_match');
    assert.equal(match.canSync, true);
    assert.equal(match.needsOverride, false);
  });
});

test('computeFileSignature handles tiny files (<128KB) and empty files safely', async () => {
  await withTempDir(async (dir) => {
    const emptyPath = path.join(dir, 'empty.mp4');
    const tinyA = path.join(dir, 'tinyA.mp4');
    const tinyB = path.join(dir, 'tinyB.mp4');
    await fs.writeFile(emptyPath, Buffer.alloc(0));
    await fs.writeFile(tinyA, Buffer.from('hello tiny clip A'));
    await fs.writeFile(tinyB, Buffer.from('hello tiny clip B'));

    const sEmpty = await computeFileSignature(emptyPath, null);
    const sA = await computeFileSignature(tinyA, 5);
    const sB = await computeFileSignature(tinyB, 5);

    assert.equal(sEmpty.fileSize, 0);
    assert.notEqual(sA.partialHash, sB.partialHash);
    assert.match(sA.partialHash, /^[0-9a-f]{64}$/);
  });
});

test('compareMedia immediately reports mismatch (No Match) instead of stuck checking when duration is unknown', () => {
  const ref = {
    displayName: 'movie.mkv',
    fileSize: 1000000,
    partialHash: 'a'.repeat(64),
    durationSec: 5400,
  };
  const localDifferent = {
    displayName: 'movie_other.mkv',
    fileSize: 1000100,
    partialHash: 'b'.repeat(64),
    durationSec: null,
  };
  const res = compareMedia(localDifferent, ref);
  assert.equal(res.status, 'mismatch');
  assert.equal(res.message, 'No Match');
  assert.equal(res.canSync, false);
});

test('compareMedia treats same-length file within ±5% size as normal match', () => {
  const ref = {
    displayName: 'author.mkv',
    fileSize: 5_000_000_000,
    partialHash: 'a'.repeat(64),
    durationSec: 7200,
  };
  const localWithin5Pct = {
    displayName: 'friend_remux.mkv',
    fileSize: 5_200_000_000, // +4%
    partialHash: 'c'.repeat(64),
    durationSec: 7200.5,
  };

  const res = compareMedia(localWithin5Pct, ref, false);
  assert.equal(res.status, 'exact_match');
  assert.equal(res.canSync, true);
  assert.equal(res.needsOverride, false);
});

test('compareMedia requires override when same-length file size differs by more than ±5%', () => {
  const ref = {
    displayName: 'author.mkv',
    fileSize: 5_000_000_000,
    partialHash: 'a'.repeat(64),
    durationSec: 7200,
  };
  const local = {
    displayName: 'friend.mkv',
    fileSize: 2_500_000_000, // -50% (> ±5%)
    partialHash: 'c'.repeat(64),
    durationSec: 7202.4,
  };

  const beforeOverride = compareMedia(local, ref, false);
  assert.equal(beforeOverride.status, 'duration_match');
  assert.equal(beforeOverride.canSync, false);
  assert.equal(beforeOverride.needsOverride, true);

  const afterOverride = compareMedia(local, ref, true);
  assert.equal(afterOverride.status, 'duration_match');
  assert.equal(afterOverride.canSync, true);
  assert.equal(afterOverride.needsOverride, false);
});

test('compareMedia flags truly different durations as mismatch', () => {
  const ref = {
    displayName: 'theatrical.mkv',
    fileSize: 5_000_000_000,
    partialHash: 'a'.repeat(64),
    durationSec: 7200,
  };
  const local = {
    displayName: 'directors_cut.mkv',
    fileSize: 5_800_000_000,
    partialHash: 'd'.repeat(64),
    durationSec: 7800,
  };
  const res = compareMedia(local, ref);
  assert.equal(res.status, 'mismatch');
  assert.equal(res.canSync, false);
});

test('validateServerUrl enforces wss:// remotely and allows ws:// on loopback', () => {
  assert.equal(validateServerUrl('wss://watch.example.com/ws').ok, true);
  assert.equal(validateServerUrl('ws://127.0.0.1:8787').ok, true);
  assert.equal(validateServerUrl('ws://localhost:8787').ok, true);
  assert.equal(validateServerUrl('ws://watch.example.com').ok, false);
  assert.equal(validateServerUrl('http://watch.example.com').ok, false);
});

test('passkey normalization and formatting work consistently', () => {
  assert.equal(normalizePasskey(' abcd-2345 '), 'ABCD2345');
  assert.equal(formatPasskey('abcd2345'), 'ABCD-2345');
});
