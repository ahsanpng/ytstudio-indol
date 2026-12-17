// New system: AI video provider, reference flow, bulk schedule plan, queue.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/store.js';
import {
  aiVideoConfig, aiVideoWaitReason, buildVideoPrompt, planSlots, pollAiVideo, submitAiVideo
} from '../src/aivideo.js';

const jsonResponse = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json' }
});

async function withServer(run, options = {}) {
  const store = new MemoryStore();
  const server = createApp(store, options).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const signup = await fetch(`${base}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Creator', email: 'creator@example.com', password: 'creator-password-1' })
  }).then(res => res.json());
  const auth = { Authorization: `Bearer ${signup.token}`, 'Content-Type': 'application/json' };
  try { await run(base, auth, signup, store); } finally { server.close(); }
}
const json = (base, path, auth, method = 'GET', body) => fetch(`${base}${path}`, {
  method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body)
});

test('planSlots: per-day times in timezone, past slots skipped', () => {
  const slots = planSlots({
    count: 5, startDate: '2027-01-01', perDay: 2, times: ['10:00', '19:00'],
    timezone: 'Asia/Karachi', now: new Date('2026-12-17T00:00:00Z')
  });
  assert.equal(slots.length, 5);
  assert.equal(slots[0], '2027-01-01T05:00:00.000Z'); // 10:00 PKT
  assert.equal(slots[1], '2027-01-01T14:00:00.000Z'); // 19:00 PKT
  assert.equal(slots[4], '2027-01-03T05:00:00.000Z');
  const filled = planSlots({
    count: 3, startDate: '2027-01-01', perDay: 3, times: ['09:00'],
    timezone: 'UTC', now: new Date('2026-12-17T00:00:00Z')
  });
  assert.deepEqual(filled, [
    '2027-01-01T09:00:00.000Z', '2027-01-01T11:00:00.000Z', '2027-01-01T13:00:00.000Z'
  ]);
});

test('provider config + prompt + submit/poll (custom and runway shapes)', async () => {
  assert.equal(aiVideoConfig({}, {}).configured, false);
  assert.match(aiVideoWaitReason({}, {}), /Add AI video key/);
  assert.match(aiVideoWaitReason({ aiVideoProvider: 'custom' }, { AI_VIDEO_API_KEY: 'k' }), /base URL/);
  const prompt = buildVideoPrompt({
    hook: 'Why is the sky blue?', script: 'Sunlight is white.',
    scenes: [{ visual: 'Sun over Earth' }, { visual: 'Blue light scattering' }]
  });
  assert.match(prompt, /9:16/);
  assert.match(prompt, /no text/);
  assert.match(prompt, /Sun over Earth/);

  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith('/videos')) return jsonResponse({ id: 'job-1', status: 'processing' });
    return jsonResponse({ id: 'job-1', status: 'completed', video_url: 'https://cdn.example.com/ai.mp4' });
  };
  const settings = { aiVideoProvider: 'custom', aiVideoModel: 'vid-1' };
  const resolved = { AI_VIDEO_API_KEY: 'secret-key', AI_VIDEO_BASE_URL: 'https://video.example.com/v1' };
  const submitted = await submitAiVideo({ settings, resolved, pack: { hook: 'H', script: 'S' }, fetchImpl });
  assert.equal(submitted.externalId, 'job-1');
  assert.equal(submitted.status, 'processing');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer secret-key');
  const polled = await pollAiVideo({ settings, resolved, externalId: 'job-1', fetchImpl });
  assert.equal(polled.status, 'completed');
  assert.equal(polled.videoUrl, 'https://cdn.example.com/ai.mp4');

  const runway = await submitAiVideo({
    settings: { aiVideoProvider: 'runway' }, resolved: { AI_VIDEO_API_KEY: 'k' },
    pack: { hook: 'H' },
    fetchImpl: async (url, options) => {
      assert.match(String(url), /api\.dev\.runwayml\.com/);
      assert.equal(options.headers['X-Runway-Version'], '2024-11-06');
      return jsonResponse({ id: 'task-9' });
    }
  });
  assert.equal(runway.externalId, 'task-9');
  await assert.rejects(
    submitAiVideo({ settings: {}, resolved: {}, pack: {}, fetchImpl }),
    /Add AI video key/);
});

test('reference link enters queue and waits honestly without AI keys', async () => {
  const fetchImpl = async url => {
    if (String(url).includes('oembed')) {
      return jsonResponse({ title: 'Why the Ocean Glows', author_name: 'Creator', thumbnail_url: 'https://i.example.com/t.jpg' });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };
  await withServer(async (base, auth) => {
    const created = await json(base, '/api/reference', auth, 'POST', {
      url: 'https://www.youtube.com/watch?v=abc123XYZ_0', publishAt: 'now'
    }).then(r => r.json());
    assert.equal(created.ok, true);
    assert.equal(created.item.origin, 'reference');
    assert.ok(created.item.plannedPublishAt);
    assert.equal(created.post.thumbnailUrl, 'https://i.example.com/t.jpg');
    // No AI script key: template only, waits, never fake-posts.
    assert.equal(created.item.stage, 'ai_recreating');
    assert.match(created.item.reason, /Waiting for AI provider/);
    const queue = await json(base, '/api/queue', auth).then(r => r.json());
    assert.equal(queue.total, 1);
    assert.equal(queue.items[0].thumbnailUrl, 'https://i.example.com/t.jpg');
    assert.equal((await json(base, '/api/reference', auth, 'POST', {})).status, 400);
  }, { env: {}, fetchImpl });
});

test('bulk schedule plan: selected oldest-first slots + queue', async () => {
  await withServer(async (base, auth, signup, store) => {
    const source = {
      id: 'source-plan', ownerId: signup.user.id, platform: 'tiktok', name: 'acc',
      handle: 'acc', profileUrl: 'https://www.tiktok.com/@acc', enabled: true,
      managementEnabled: false, fullAuto: false,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    await store.saveSource(signup.user.id, source);
    for (const [id, day] of [['p3', '03'], ['p1', '01'], ['p2', '02']]) {
      await store.saveSourcePost(signup.user.id, {
        id, ownerId: signup.user.id, sourceId: source.id, platform: 'tiktok',
        externalId: id, dedupeKey: `k-${id}`, title: `Video ${id}`, caption: '',
        description: '', author: 'acc', url: `https://www.tiktok.com/@acc/video/${id}`,
        publishedAt: `2026-01-${day}T00:00:00Z`, thumbnailUrl: `https://i.example.com/${id}.jpg`,
        mediaUrl: '', metrics: {}, raw: {}, fetchedAt: new Date().toISOString(),
        status: 'loaded', processingState: 'loaded', processingReason: ''
      });
    }
    const plan = await json(base, `/api/sources/${source.id}/schedule-plan`, auth, 'POST', {
      startDate: '2027-02-01', perDay: 2, times: ['10:00', '19:00'],
      timezone: 'Asia/Karachi', runNow: false
    }).then(r => r.json());
    assert.equal(plan.ok, true);
    assert.equal(plan.planned, 3);
    assert.equal(plan.firstSlot, '2027-02-01T05:00:00.000Z');
    assert.equal(plan.lastSlot, '2027-02-02T05:00:00.000Z');
    const queue = await json(base, '/api/queue', auth).then(r => r.json());
    assert.equal(queue.total, 3);
    // Oldest video gets the first slot.
    assert.equal(queue.items[0].sourcePostId, 'p1');
    assert.equal(queue.items[0].plannedPublishAt, '2027-02-01T05:00:00.000Z');
    assert.equal(queue.items[0].thumbnailUrl, 'https://i.example.com/p1.jpg');
    const empty = await json(base, `/api/sources/${source.id}/schedule-plan`, auth, 'POST', {
      postIds: ['missing'], runNow: false
    });
    assert.equal(empty.status, 400);
  }, { env: {}, fetchImpl: async () => { throw new Error('no network'); } });
});

test('AI video key secret is write-only and settings validate provider', async () => {
  await withServer(async (base, auth) => {
    const saved = await json(base, '/api/secrets/AI_VIDEO_API_KEY', auth, 'PUT', {
      value: 'video-key-1234', confirm: true
    }).then(r => r.json());
    assert.equal(saved.ok, true);
    const secret = saved.secrets.find(entry => entry.key === 'AI_VIDEO_API_KEY');
    assert.equal(secret.configured, true);
    assert.ok(!JSON.stringify(saved).includes('video-key-1234'));
    const bad = await json(base, '/api/settings', auth, 'PUT', { aiVideoProvider: 'bogus' });
    assert.equal(bad.status, 400);
    const good = await json(base, '/api/settings', auth, 'PUT', {
      aiVideoProvider: 'runway', aiVideoModel: 'gen4_turbo'
    }).then(r => r.json());
    assert.equal(good.settings.aiVideoProvider, 'runway');
  }, { env: {}, fetchImpl: async () => { throw new Error('no network'); } });
});

test('extension queue: token auth, claim, submit continues pipeline, revoke', async () => {
  const fetchImpl = async url => {
    if (String(url).includes('oembed')) {
      return jsonResponse({ title: 'Why the Ocean Glows', author_name: 'Creator', thumbnail_url: 'https://i.example.com/t.jpg' });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };
  await withServer(async (base, auth) => {
    // No token yet.
    assert.equal((await fetch(`${base}/api/extension/jobs`)).status, 401);
    let status = await json(base, '/api/extension/status', auth).then(r => r.json());
    assert.equal(status.connected, false);
    const created = await json(base, '/api/extension/token', auth, 'POST', {}).then(r => r.json());
    assert.match(created.token, /^ext_/);
    const ext = { Authorization: `Bearer ${created.token}`, 'Content-Type': 'application/json' };
    status = await json(base, '/api/extension/status', auth).then(r => r.json());
    assert.equal(status.connected, true);
    assert.ok(!JSON.stringify(status).includes(created.token));

    // Reference video -> generation job waiting for Muse.
    const reference = await json(base, '/api/reference', auth, 'POST', {
      url: 'https://www.youtube.com/watch?v=abc123XYZ_0', publishAt: 'now'
    }).then(r => r.json());
    assert.equal(reference.item.stage, 'rendering');
    assert.match(reference.item.reason, /Muse extension/);

    const jobs = await json(base, '/api/extension/jobs?state=waiting', ext).then(r => r.json());
    assert.equal(jobs.total, 1);
    assert.equal(jobs.jobs[0].reference.title, 'Why the Ocean Glows');
    assert.ok(jobs.jobs[0].package.script);
    const jobId = jobs.jobs[0].id;

    const claimed = await json(base, `/api/extension/jobs/${jobId}/claim`, ext, 'POST', { worker: 'muse-1' })
      .then(r => r.json());
    assert.equal(claimed.job.state, 'claimed');
    const conflict = await json(base, `/api/extension/jobs/${jobId}/claim`, ext, 'POST', { worker: 'muse-2' });
    assert.equal(conflict.status, 409);

    const submitted = await json(base, `/api/extension/jobs/${jobId}/submit`, ext, 'POST', {
      fileUrl: 'https://cdn.example.com/generated.mp4', title: 'Why the Ocean Glows at Night'
    }).then(r => r.json());
    assert.equal(submitted.ok, true);
    assert.equal(submitted.job.renderedFileUrl, 'https://cdn.example.com/generated.mp4');
    assert.equal(submitted.job.generation.state, 'done');
    // Pipeline continued past rendering to the gates (held or waiting, not rendering).
    assert.notEqual(submitted.item.stage, 'rendering');
    const after = await json(base, '/api/extension/jobs', ext).then(r => r.json());
    assert.equal(after.total, 0);

    // Revoke: token stops working.
    await json(base, '/api/extension/token', auth, 'DELETE');
    assert.equal((await json(base, '/api/extension/jobs', ext)).status, 401);
  }, { env: {}, fetchImpl });
});
