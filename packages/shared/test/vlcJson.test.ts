import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractCurrentPlaylistFilePath,
  normalizeMediaBasename,
  parseVlcStatusJson,
} from '../src/vlcJson';

test('parseVlcStatusJson computes sub-second time using position * length', () => {
  const raw = JSON.stringify({
    state: 'playing',
    time: 124,
    position: 0.12465,
    length: 1000,
    rate: 1.0,
    information: {
      category: {
        meta: { filename: 'Inception.2010.mkv' },
      },
    },
  });
  const snap = parseVlcStatusJson(raw);
  assert.equal(snap.state, 'playing');
  assert.equal(snap.hasMedia, true);
  assert.ok(Math.abs(snap.mediaTimeSec - 124.65) < 0.01);
  assert.equal(snap.isEof, false);
});

test('parseVlcStatusJson survives VLC locale decimal-comma bug', () => {
  const brokenLocaleJson = `{
    "state": "playing",
    "time": 45,
    "position": 0,25125,
    "length": 180,
    "rate": 1,03,
    "information": {
      "category": {
        "meta": { "filename": "Film, Director Cut.mkv" }
      }
    }
  }`;
  const snap = parseVlcStatusJson(brokenLocaleJson);
  assert.equal(snap.state, 'playing');
  assert.ok(Math.abs(snap.mediaTimeSec - 45.225) < 0.01);
  assert.equal(snap.rate, 1.03);
  assert.equal(snap.filename, 'Film, Director Cut.mkv');
});

test('parseVlcStatusJson guards zero length and detects EOF cleanly', () => {
  const loading = parseVlcStatusJson(JSON.stringify({ state: 'opening', length: 0, position: 0 }));
  assert.equal(loading.hasMedia, false);
  assert.equal(loading.mediaTimeSec, 0);

  const eof = parseVlcStatusJson(
    JSON.stringify({
      state: 'stopped',
      length: 100,
      position: 0,
      information: { category: { meta: { filename: 'clip.mp4' } } },
    }),
  );
  assert.equal(eof.isEof, true);
});

test('normalizeMediaBasename handles Windows paths and file:// URIs', () => {
  assert.equal(
    normalizeMediaBasename('C:\\Movies\\My%20Movie%20[1080p].mkv'),
    'my movie [1080p].mkv',
  );
  assert.equal(
    normalizeMediaBasename('file:///D:/Films/My%20Movie%20%5B1080p%5D.mkv'),
    'my movie [1080p].mkv',
  );
});

test('extractCurrentPlaylistFilePath finds current local file URI in playlist.json tree', () => {
  const samplePlaylist = JSON.stringify({
    name: 'Undefined',
    type: 'node',
    children: [
      {
        name: 'Playlist',
        type: 'node',
        children: [
          {
            name: 'other.mkv',
            type: 'leaf',
            uri: 'file:///D:/Movies/other.mkv',
          },
          {
            name: 'Inception [1080p].mkv',
            type: 'leaf',
            current: 'current',
            uri: 'file:///D:/Movies/Inception%20%5B1080p%5D.mkv',
          },
        ],
      },
    ],
  });

  const resolved = extractCurrentPlaylistFilePath(samplePlaylist);
  assert.ok(resolved !== null);
  assert.ok(resolved.toLowerCase().includes('inception [1080p].mkv'));

  const streamPlaylist = JSON.stringify({
    type: 'node',
    children: [{ type: 'leaf', current: 'current', uri: 'https://example.com/stream.m3u8' }],
  });
  assert.equal(extractCurrentPlaylistFilePath(streamPlaylist), null);
});
