// ffmpeg media tool tests: status, download validation, probe, thumbnail,
// extract-audio, convert 9:16. Sample video is generated with ffmpeg itself;
// media tests skip when no ffmpeg binary is available.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/store.js';
import { mediaToolPaths, mediaToolsStatus, runTool, validateMediaUrl } from '../src/media.js';

const status = await mediaToolsStatus({});
const hasFfmpeg = status.ffmpeg;

async function sampleVideo() {
  const { ffmpeg } = await mediaToolPaths({});
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ytstudio-sample-'));
  const file = path.join(dir, 'sample.mp4');
  const { code, stderr } = await runTool(ffmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=15',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-codec:v', 'libx264', '-pix_fmt', 'yuv420p', '-codec:a', 'aac', '-shortest', '-y', file
  ]);
  assert.equal(code, 0, stderr);
  const buffer = await fs.readFile(file);
  await fs.rm(dir, { recursive: true, force: true });
  return buffer;
}

async function withServer(run) {
  const buffer = hasFfmpeg ? await sampleVideo() : Buffer.from('not a video');
  const fetchImpl = async url => {
    if (String(url).includes('sample.mp4')) {
      return new Response(buffer, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(buffer.length) } });
    }
    if (String(url).includes('page.html')) {
      return new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    return new Response('missing', { status: 404 });
  };
  const server = createApp(new MemoryStore(), { env: {}, fetchImpl }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const signup = await fetch(`${base}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Media Creator', email: 'media@example.com', password: 'media-password-1' })
  }).then(res => res.json());
  const auth = { Authorization: `Bearer ${signup.token}`, 'Content-Type': 'application/json' };
  try { await run(base, auth); } finally { server.close(); }
}
const post = (base, pathName, auth, body) => fetch(`${base}${pathName}`, {
  method: 'POST', headers: auth, body: JSON.stringify(body)
});

test('media tools status reports ffmpeg honestly', async () => {
  await withServer(async (base, auth) => {
    const out = await fetch(`${base}/api/media/tools/status`, { headers: auth }).then(r => r.json());
    assert.equal(out.ok, true);
    assert.equal(typeof out.ffmpeg, 'boolean');
    if (out.ffmpeg) assert.match(out.version, /ffmpeg/i);
    const health = await fetch(`${base}/api/health`).then(r => r.json());
    assert.equal(health.system.mediaTools.ffmpeg, out.ffmpeg);
  });
});

test('download validation rejects bad URLs and non-media files', async () => {
  assert.throws(() => validateMediaUrl('http://example.com/a.mp4'), /HTTPS/);
  assert.throws(() => validateMediaUrl('https://127.0.0.1/a.mp4'), /publicly/);
  assert.throws(() => validateMediaUrl('not a url'), /valid HTTPS/);
  await withServer(async (base, auth) => {
    const noUrl = await post(base, '/api/media/download', auth, {});
    assert.equal(noUrl.status, 400);
    const html = await post(base, '/api/media/download', auth, { url: 'https://example.com/page.html' });
    assert.equal(html.status, 400);
    assert.match((await html.json()).error, /not a video\/audio file/);
    const missing = await post(base, '/api/media/download', auth, { url: 'https://example.com/nope.mp4' });
    assert.equal(missing.status, 502);
    // Valid file but Blob not configured: honest 501, nothing stored.
    const noBlob = await post(base, '/api/media/download', auth, { url: 'https://example.com/sample.mp4' });
    if (hasFfmpeg) {
      assert.equal(noBlob.status, 501);
      assert.equal((await noBlob.json()).code, 'STORAGE_NOT_CONFIGURED');
    }
    const unauth = await fetch(`${base}/api/media/tools/status`);
    assert.equal(unauth.status, 401);
  });
});

test('probe, thumbnail, audio, and convert work on a generated sample', { skip: !hasFfmpeg && 'ffmpeg binary not available' }, async () => {
  await withServer(async (base, auth) => {
    const url = 'https://example.com/sample.mp4';
    const probe = await post(base, '/api/media/tools/probe', auth, { url }).then(r => r.json());
    assert.equal(probe.ok, true);
    assert.ok(probe.probe.durationSeconds >= 1.5 && probe.probe.durationSeconds <= 2.5, `duration ${probe.probe.durationSeconds}`);
    assert.equal(probe.probe.video.width, 320);
    assert.equal(probe.probe.video.height, 240);
    assert.ok(probe.probe.audio.codec);

    const thumb = await post(base, '/api/media/tools/thumbnail', auth, { url, atSeconds: 1 }).then(r => r.json());
    assert.equal(thumb.ok, true);
    assert.ok(thumb.size > 0);
    assert.ok(thumb.dataUrl?.startsWith('data:image/jpeg;base64,') || thumb.fileUrl);

    // Audio/convert outputs need Blob storage; without it they answer 501
    // after processing, which still proves ffmpeg ran without error.
    const audio = await post(base, '/api/media/tools/extract-audio', auth, { url });
    assert.equal(audio.status, 501);
    assert.equal((await audio.json()).code, 'STORAGE_NOT_CONFIGURED');
    const convert = await post(base, '/api/media/tools/convert', auth, { url });
    assert.equal(convert.status, 501);
    assert.equal((await convert.json()).code, 'STORAGE_NOT_CONFIGURED');
  });
});

test('convert output is really 1080x1920 H.264/AAC', { skip: !hasFfmpeg && 'ffmpeg binary not available' }, async () => {
  const { convertShortsMedia, extractAudioMedia, probeMedia } = await import('../src/media.js');
  const buffer = await sampleVideo();
  const converted = await convertShortsMedia(buffer, 'mp4', {});
  const probe = await probeMedia(converted, 'mp4', {});
  assert.equal(probe.video.width, 1080);
  assert.equal(probe.video.height, 1920);
  assert.equal(probe.video.codec, 'h264');
  assert.equal(probe.audio.codec, 'aac');
  const audio = await extractAudioMedia(buffer, 'mp4', {});
  assert.ok(audio.length > 0);
  const audioProbe = await probeMedia(audio, 'mp3', {});
  assert.equal(audioProbe.audio.codec, 'mp3');
});
