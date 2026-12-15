// yt-dlp tests: flat-playlist parsing, account listing, dedupe/check-append,
// fallback, and source download. The yt-dlp runner is mocked; no network.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/store.js';
import {
  bundledYtdlpCandidates, downloadWithYtdlp, listAccountVideos,
  parseFlatPlaylist, resetYtdlpPath, ytdlpStatus
} from '../src/ytdlp.js';

const entry = (id, title, views, ts) => JSON.stringify({
  id, _type: 'url', url: `https://www.tiktok.com/@creator/video/${id}`,
  title, description: `${title} #FunnyCats`, uploader: 'creator',
  timestamp: ts, duration: 12, view_count: views, like_count: 7, comment_count: 2,
  thumbnails: [{ id: 'cover', url: `https://cdn.example.com/${id}.jpg`, preference: -1 }]
});
const LINES = [
  entry('3003', 'Newest cat clip', 5000, 1797332400),
  entry('2002', 'Middle cat clip', 900, 1797246000),
  entry('1001', 'Oldest cat clip', 100, 1797159600)
];
const jsonResponse = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json' }
});

async function withServer(run, options = {}) {
  const store = new MemoryStore();
  const server = createApp(store, options).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const signup = await fetch(`${base}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Loader', email: 'loader@example.com', password: 'loader-password-1' })
  }).then(res => res.json());
  const auth = { Authorization: `Bearer ${signup.token}`, 'Content-Type': 'application/json' };
  try { await run(base, auth, signup, store); } finally { server.close(); }
}
const json = (base, pathName, auth, method = 'GET', body) => fetch(`${base}${pathName}`, {
  method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body)
});

test('parseFlatPlaylist: entries, dedupe, thumbnail/views/date, junk skipped', () => {
  const entries = parseFlatPlaylist(['not json', ...LINES, LINES[0], '{"id":"x"}'].join('\n'));
  assert.equal(entries.length, 3);
  assert.equal(entries[0].externalId, '3003');
  assert.equal(entries[0].title, 'Newest cat clip');
  assert.equal(entries[0].views, 5000);
  assert.equal(entries[0].durationSeconds, 12);
  assert.equal(entries[0].thumbnailUrl, 'https://cdn.example.com/3003.jpg');
  assert.ok(entries[0].publishedAt.startsWith('20'));
  assert.equal(parseFlatPlaylist(LINES.join('\n'), 2).length, 2);
});

test('listAccountVideos: bounded args, failure throws', async () => {
  let seenArgs = null;
  const runner = async (bin, args) => { seenArgs = args; return { code: 0, stdout: LINES.join('\n'), stderr: '' }; };
  const { entries, hasMore } = await listAccountVideos(
    'https://www.tiktok.com/@creator', { limit: 2, runner });
  assert.equal(entries.length, 2);
  assert.equal(hasMore, true);
  assert.ok(seenArgs.includes('--flat-playlist'));
  assert.ok(seenArgs.includes('--dump-json'));
  assert.equal(seenArgs[seenArgs.indexOf('--playlist-end') + 1], '2');
  await assert.rejects(
    listAccountVideos('https://www.tiktok.com/@creator', {
      runner: async () => ({ code: 1, stdout: '', stderr: 'ERROR: blocked' })
    }), /could not list/);
  await assert.rejects(
    listAccountVideos('https://example.com/@creator', { runner }), /Only TikTok/);
});

test('channel load via yt-dlp: all videos with card data, dedupe, check appends only new', async () => {
  let lines = [...LINES];
  const runner = async (bin, args) => {
    if (args.includes('--version')) return { code: 0, stdout: '2026.12.12\n', stderr: '' };
    const end = Number(args[args.indexOf('--playlist-end') + 1] || 1000);
    return { code: 0, stdout: lines.slice(0, end).join('\n'), stderr: '' };
  };
  const fetchImpl = async url => { throw new Error(`Unexpected fetch ${url}`); };
  await withServer(async (base, auth) => {
    const loaded = await json(base, '/api/channels/load', auth, 'POST', {
      url: 'https://www.tiktok.com/@creator'
    }).then(r => r.json());
    assert.equal(loaded.ok, true);
    assert.equal(loaded.total, 3);
    assert.equal(loaded.added, 3);
    assert.equal(loaded.note, 'Loaded 3 videos.');
    assert.equal(loaded.needsVideoLinks, false);
    const newest = loaded.posts.find(p => p.externalId === '3003');
    assert.equal(newest.title, 'Newest cat clip');
    assert.equal(newest.thumbnailUrl, 'https://cdn.example.com/3003.jpg');
    assert.equal(newest.metrics.views, 5000);
    assert.equal(newest.metrics.durationSeconds, 12);
    assert.ok(newest.publishedAt);

    const again = await json(base, '/api/channels/load', auth, 'POST', {
      url: 'https://www.tiktok.com/@creator'
    }).then(r => r.json());
    assert.equal(again.added, 0);
    assert.equal(again.duplicates, 3);
    assert.equal(again.total, 3);

    lines = [entry('4004', 'Brand new clip', 10, 1797418800), ...LINES];
    const checked = await json(base, `/api/sources/${loaded.source.id}/check`, auth, 'POST', {})
      .then(r => r.json());
    assert.equal(checked.newPosts, 1);
    assert.equal(checked.duplicates, 3);
    const listed = await json(base, `/api/source-posts?sourceId=${loaded.source.id}&sort=oldest&limit=50`, auth)
      .then(r => r.json());
    assert.equal(listed.total, 4);
    assert.equal(listed.posts[0].externalId, '1001'); // oldest first

    const health = await json(base, '/api/health', auth).then(r => r.json());
    assert.equal(health.system.ytdlp.available, true);
    assert.equal(health.system.ytdlp.version, '2026.12.12');
  }, { env: {}, fetchImpl, ytdlpRunner: runner });
});

test('yt-dlp failure falls back to account saved, no fake videos', async () => {
  const runner = async (bin, args) => args.includes('--version')
    ? { code: 0, stdout: '2026.12.12\n', stderr: '' }
    : { code: 1, stdout: '', stderr: 'ERROR: Sign in to confirm' };
  const fetchImpl = async () => new Response('<html>blocked</html>', { status: 403 });
  await withServer(async (base, auth) => {
    const loaded = await json(base, '/api/channels/load', auth, 'POST', {
      url: 'https://www.tiktok.com/@creator'
    }).then(r => r.json());
    assert.equal(loaded.ok, true);
    assert.equal(loaded.total, 0);
    assert.equal(loaded.note, 'Account saved.');
    assert.equal(loaded.needsVideoLinks, true);
  }, { env: {}, fetchImpl, ytdlpRunner: runner });
});

test('downloadWithYtdlp: bounded format, returns file buffer', async () => {
  let seenArgs = null;
  const runner = async (bin, args) => {
    seenArgs = args;
    const out = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4');
    await fs.writeFile(out, Buffer.from('fake-video-bytes'));
    return { code: 0, stdout: '', stderr: '' };
  };
  const media = await downloadWithYtdlp('https://www.tiktok.com/@creator/video/3003', { runner });
  assert.equal(media.buffer.toString(), 'fake-video-bytes');
  assert.equal(media.extension, 'mp4');
  assert.ok(seenArgs.includes('--max-filesize'));
  assert.ok(seenArgs.some(arg => arg.includes('height<=1080')));
  await assert.rejects(downloadWithYtdlp('https://www.tiktok.com/@creator/video/3003', {
    runner: async () => ({ code: 1, stdout: '', stderr: 'ERROR: unavailable' })
  }), /download failed/);
});

test('management download uses yt-dlp to Cloudinary, never posts source as-is', async () => {
  const runner = async (bin, args) => {
    if (args.includes('--version')) return { code: 0, stdout: '2026.12.12\n', stderr: '' };
    if (args.includes('--flat-playlist')) return { code: 0, stdout: LINES.join('\n'), stderr: '' };
    const out = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4');
    await fs.writeFile(out, Buffer.from('source-video-bytes'));
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchImpl = async url => {
    if (String(url).includes('api.cloudinary.com')) {
      return jsonResponse({
        secure_url: 'https://res.cloudinary.com/demo/video/upload/source.mp4',
        public_id: 'ytstudio/users/x/source'
      });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };
  const env = { CLOUDINARY_CLOUD_NAME: 'demo', CLOUDINARY_API_KEY: 'key', CLOUDINARY_API_SECRET: 'secret' };
  await withServer(async (base, auth) => {
    const loaded = await json(base, '/api/channels/load', auth, 'POST', {
      url: 'https://www.tiktok.com/@creator'
    }).then(r => r.json());
    assert.equal(loaded.total, 3);
    const enabled = await json(base, `/api/sources/${loaded.source.id}/management`, auth, 'PUT',
      { enabled: true }).then(r => r.json());
    assert.equal(enabled.ok, true);
    await json(base, '/api/management/run-now', auth, 'POST', {});
    const pipeline = await json(base, '/api/management/pipeline?limit=50', auth).then(r => r.json());
    const items = pipeline.items || pipeline.pipeline || [];
    assert.ok(items.length >= 1);
    const downloaded = items.find(item => item.download?.status === 'stored');
    assert.ok(downloaded, 'one item downloaded via yt-dlp to Cloudinary');
    assert.equal(downloaded.download.storage, 'cloudinary');
    assert.match(downloaded.download.url, /res\.cloudinary\.com/);
    assert.match(downloaded.download.note, /reference only/);
  }, { env, fetchImpl, ytdlpRunner: runner });
});

test('bundled standalone binary resolves under server/bin', () => {
  const candidates = bundledYtdlpCandidates();
  assert.ok(candidates.length >= 1);
  for (const candidate of candidates) {
    assert.match(candidate.replaceAll('\\', '/'), /server\/bin\/yt-dlp$/);
  }
});

test('ytdlpStatus reports unavailable honestly', async () => {
  resetYtdlpPath();
  const status = await ytdlpStatus({}, async () => { throw new Error('missing'); });
  assert.equal(status.available, false);
  assert.equal(status.version, null);
});
