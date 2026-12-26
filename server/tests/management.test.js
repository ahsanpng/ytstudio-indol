// Management System tests: self-managing pipeline from watched account to
// scheduled/uploaded. External services (media download, Cloudinary, AI,
// render worker) are mocked through the injected fetchImpl.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/store.js';
import {
  MANAGEMENT_STAGES, adaptGeneratedSeo, backoffMs, extractSourceSeo, overviewCounts
} from '../src/management.js';
import { encryptToken } from '../src/youtube.js';

const jsonResponse = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json' }
});

async function withServer(run, options = {}) {
  const store = new MemoryStore();
  const server = createApp(store, options).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const signup = await fetch(`${base}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Manager', email: 'manager@example.com', password: 'manager-password-1' })
  }).then(res => res.json());
  const auth = { Authorization: `Bearer ${signup.token}`, 'Content-Type': 'application/json' };
  try {
    await run(base, auth, signup, store);
  } finally {
    server.close();
  }
}
const json = (base, path, auth, method = 'GET', body) => fetch(`${base}${path}`, {
  method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body)
});

let seq = 0;
async function seedSource(store, ownerId, posts, sourceChanges = {}) {
  seq += 1;
  const source = {
    id: `source-mgmt-${seq}`, ownerId, platform: 'youtube', name: 'Creator Channel',
    handle: 'creator', accountId: 'UC1234567890123456789012',
    profileUrl: 'https://www.youtube.com/@creator', enabled: true,
    fullAuto: false, managementEnabled: false,
    nextCheckAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    ...sourceChanges
  };
  await store.saveSource(ownerId, source);
  for (const post of posts) {
    await store.saveSourcePost(ownerId, {
      ownerId, sourceId: source.id, platform: 'youtube', author: 'Creator Channel',
      caption: post.title, description: '', mediaUrl: '', thumbnailUrl: '',
      metrics: {}, raw: {}, fetchedAt: new Date().toISOString(),
      status: 'fetched', processingState: 'loaded', processingReason: '',
      ...post
    });
  }
  return source;
}
const post = (id, title, publishedAt, extra = {}) => ({
  id, externalId: id, title, publishedAt,
  url: `https://www.youtube.com/watch?v=${id}`, ...extra
});

test('pure helpers: SEO extraction, adapted SEO not verbatim, backoff, counts', () => {
  const seo = extractSourceSeo({
    title: 'Ocean Secret #Ocean',
    caption: 'The ocean hides this #Ocean #DeepSea secret',
    description: 'Full source description that must never be copied. #Ocean #Facts',
    author: 'Creator', url: 'https://www.youtube.com/watch?v=x',
    publishedAt: '2026-01-01T00:00:00Z',
    metrics: { views: '12345', durationSeconds: 26 },
    raw: { tags: ['ocean', 'deep sea'] }
  });
  assert.deepEqual(seo.hashtags, ['#Ocean', '#DeepSea', '#Facts']);
  assert.equal(seo.views, 12345);
  assert.equal(seo.durationSeconds, 26);
  assert.ok(seo.tags.includes('deep sea'));
  const iso = extractSourceSeo({ title: 'T', metrics: {}, raw: { contentDetails: { duration: 'PT1M5S' }, statistics: { viewCount: '77' } } });
  assert.equal(iso.durationSeconds, 65);
  assert.equal(iso.views, 77);

  const generated = adaptGeneratedSeo(seo, {
    title: seo.title, // verbatim title must be adapted
    description: seo.description, // verbatim description must be replaced
    tags: ['science facts'], pinnedComment: '', generatedBy: 'template', hook: 'Why does the deep ocean glow?'
  });
  assert.notEqual(generated.title.toLowerCase(), seo.title.toLowerCase());
  assert.notEqual(generated.description, seo.description);
  assert.ok(!generated.description.includes('must never be copied'));
  assert.ok(generated.hashtags.includes('#Ocean'));
  assert.ok(generated.hashtags.includes('#Shorts'));
  assert.equal(generated.generatedBy, 'template');

  assert.equal(backoffMs(1), 60000);
  assert.ok(backoffMs(2) > backoffMs(1));
  assert.ok(backoffMs(3) > backoffMs(2));
  assert.equal(backoffMs(50), 6 * 60 * 60 * 1000);
  const counts = overviewCounts([{ stage: 'loaded' }, { stage: 'loaded' }, { stage: 'held' }]);
  assert.deepEqual(Object.keys(counts), MANAGEMENT_STAGES);
  assert.equal(counts.loaded, 2);
  assert.equal(counts.held, 1);
  assert.equal(counts.uploaded, 0);
});

test('sync dedupes, overview/pipeline shape, auth and owner isolation', async () => {
  await withServer(async (base, auth, signup, store) => {
    const source = await seedSource(store, signup.user.id, [
      post('p-new', 'Newest ocean fact', '2026-03-01T00:00:00Z'),
      post('p-mid', 'Middle volcano fact', '2026-02-01T00:00:00Z'),
      post('p-old', 'Oldest desert fact', '2026-01-01T00:00:00Z')
    ]);
    // Not enabled yet: nothing enters the pipeline.
    let overview = await json(base, '/api/management/overview', auth).then(r => r.json());
    assert.equal(overview.total, 0);
    assert.match(overview.blockers[0], /No account has Management/);

    const enabled = await json(base, `/api/sources/${source.id}/management`, auth, 'PUT', { enabled: true })
      .then(r => r.json());
    assert.equal(enabled.ok, true);
    assert.equal(enabled.source.managementEnabled, true);
    assert.equal(enabled.queued, 3);
    assert.equal(enabled.created, 3);

    // Sync again: dedupe by sourcePostId, no duplicates.
    const again = await json(base, `/api/sources/${source.id}/management`, auth, 'PUT', { enabled: true })
      .then(r => r.json());
    assert.equal(again.queued, 3);
    assert.equal(again.created, 0);

    overview = await json(base, '/api/management/overview', auth).then(r => r.json());
    assert.equal(overview.ok, true);
    assert.equal(overview.paused, false);
    assert.equal(overview.total, 3);
    assert.equal(overview.counts.loaded, 3);
    assert.equal(overview.activeAccounts.length, 1);
    assert.equal(overview.activeAccounts[0].sourceId, source.id);
    assert.equal(overview.activeAccounts[0].managementEnabled, true);
    assert.equal(overview.activeAccounts[0].counts.loaded, 3);
    assert.equal(overview.nextActions[0].title, 'Oldest desert fact'); // oldest first
    assert.ok(overview.blockers.some(b => /AI provider not configured/.test(b)));

    const pipeline = await json(base, '/api/management/pipeline', auth).then(r => r.json());
    assert.deepEqual(pipeline.items.map(i => i.sourceSeo.title),
      ['Oldest desert fact', 'Middle volcano fact', 'Newest ocean fact']);
    assert.equal(pipeline.total, 3);
    assert.equal(pipeline.counts.loaded, 3);
    const newest = await json(base, '/api/management/pipeline?sort=newest', auth).then(r => r.json());
    assert.equal(newest.items[0].sourceSeo.title, 'Newest ocean fact');
    const filtered = await json(base, '/api/management/pipeline?stage=loaded&q=volcano', auth).then(r => r.json());
    assert.equal(filtered.total, 1);
    assert.equal((await json(base, '/api/management/pipeline?stage=bogus', auth)).status, 400);
    assert.equal((await json(base, '/api/management/pipeline?sort=bogus', auth)).status, 400);
    assert.equal((await json(base, `/api/sources/${source.id}/management`, auth, 'PUT', {})).status, 400);

    // Auth + second-user isolation.
    assert.equal((await fetch(`${base}/api/management/overview`)).status, 401);
    assert.equal((await fetch(`${base}/api/management/pipeline`)).status, 401);
    assert.equal((await fetch(`${base}/api/management/run-now`, { method: 'POST' })).status, 401);
    const other = await fetch(`${base}/api/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Other', email: 'other-manager@example.com', password: 'other-password-1' })
    }).then(r => r.json());
    const otherAuth = { Authorization: `Bearer ${other.token}`, 'Content-Type': 'application/json' };
    const otherOverview = await json(base, '/api/management/overview', otherAuth).then(r => r.json());
    assert.equal(otherOverview.total, 0);
    assert.equal((await json(base, '/api/management/pipeline', otherAuth).then(r => r.json())).total, 0);
    const itemId = pipeline.items[0].id;
    assert.equal((await json(base, `/api/management/items/${itemId}/retry`, otherAuth, 'POST', {})).status, 404);
    assert.equal((await json(base, `/api/sources/${source.id}/management`, otherAuth, 'PUT', { enabled: true })).status, 404);
  }, { env: {}, fetchImpl: async () => { throw new Error('no network in test'); } });
});

test('run: download stored to Cloudinary, SEO extracted, template waits for AI', async () => {
  const fetchImpl = async url => {
    const text = String(url);
    if (text === 'https://cdn.example.com/clip.mp4') {
      return new Response(Buffer.from('fake-source-mp4'), {
        status: 200, headers: { 'Content-Type': 'video/mp4' }
      });
    }
    if (text.includes('api.cloudinary.com')) {
      return jsonResponse({ secure_url: 'https://res.cloudinary.com/demo/video/upload/clip.mp4', public_id: 'ytstudio/users/x/clip' });
    }
    throw new Error(`Unexpected fetch ${text}`);
  };
  const env = {
    CLOUDINARY_CLOUD_NAME: 'demo', CLOUDINARY_API_KEY: 'key', CLOUDINARY_API_SECRET: 'secret'
  };
  await withServer(async (base, auth, signup, store) => {
    const source = await seedSource(store, signup.user.id, [
      post('p-file', 'Why the Ocean Glows #Ocean', '2026-01-01T00:00:00Z', {
        caption: 'The ocean glows at night #Ocean #DeepSea',
        description: 'Source description with the full original wording here. #Ocean #Facts',
        mediaUrl: 'https://cdn.example.com/clip.mp4',
        metrics: { views: 9001, durationSeconds: 26 }
      }),
      post('p-nofile', 'Volcano Lightning Explained', '2026-02-01T00:00:00Z', {
        caption: 'Volcano lightning is real #Volcano',
        description: 'Another source description.'
      })
    ]);
    await json(base, `/api/sources/${source.id}/management`, auth, 'PUT', { enabled: true });
    const run = await json(base, '/api/management/run-now', auth, 'POST', { maxItems: 2 }).then(r => r.json());
    assert.equal(run.ok, true);
    assert.equal(run.summary.processed, 2);
    assert.equal(run.overview.counts.ai_recreating, 2);

    const pipeline = await json(base, '/api/management/pipeline', auth).then(r => r.json());
    const [first, second] = pipeline.items;
    assert.equal(first.stage, 'ai_recreating');
    assert.match(first.reason, /Waiting for AI provider: template draft only \(not AI-generated\)/);
    assert.equal(first.resumeStage, 'ai_recreating');
    assert.equal(first.download.status, 'stored');
    assert.equal(first.download.storage, 'cloudinary');
    assert.match(first.download.url, /res\.cloudinary\.com/);
    assert.equal(first.download.publicId, 'ytstudio/users/x/clip');
    assert.equal(first.download.size, Buffer.from('fake-source-mp4').length);
    assert.match(first.download.note, /reference only/);
    const historyStages = first.history.map(h => h.stage);
    assert.deepEqual(historyStages.slice(0, 5),
      ['loaded', 'downloading', 'downloaded', 'seo_extracted', 'ai_recreating']);
    assert.deepEqual(first.sourceSeo.hashtags, ['#Ocean', '#DeepSea', '#Facts']);
    assert.equal(first.sourceSeo.views, 9001);
    assert.equal(first.sourceSeo.durationSeconds, 26);
    assert.equal(first.generatedSeo.generatedBy, 'template');
    assert.notEqual(first.generatedSeo.description, first.sourceSeo.description);
    assert.ok(!first.generatedSeo.description.includes('full original wording'));
    assert.ok(first.generatedSeo.hashtags.includes('#Ocean'));
    assert.ok(first.generatedSeo.hashtags.includes('#Shorts'));
    assert.ok(first.aiJobId);

    // No direct file: download unavailable, pipeline still proceeds.
    assert.equal(second.download.status, 'unavailable');
    assert.match(second.download.note, /No direct source file/);
    assert.equal(second.stage, 'ai_recreating');
  }, { env, fetchImpl });
});

test('direct file without storage: unavailable with note, still proceeds', async () => {
  await withServer(async (base, auth, signup, store) => {
    const source = await seedSource(store, signup.user.id, [
      post('p-direct', 'Desert Glass Fact', '2026-01-01T00:00:00Z', {
        mediaUrl: 'https://cdn.example.com/desert.mp4'
      })
    ]);
    await json(base, `/api/sources/${source.id}/management`, auth, 'PUT', { enabled: true });
    await json(base, '/api/management/run-now', auth, 'POST', {});
    const item = (await json(base, '/api/management/pipeline', auth).then(r => r.json())).items[0];
    assert.equal(item.download.status, 'unavailable');
    assert.match(item.download.note, /Storage not connected/);
    assert.equal(item.stage, 'ai_recreating');
  }, { env: {}, fetchImpl: async () => { throw new Error('must not download without storage'); } });
});

test('pause blocks run, resume advances, settings clamp', async () => {
  await withServer(async (base, auth, signup, store) => {
    const source = await seedSource(store, signup.user.id, [
      post('p-pause', 'Pause Test Fact', '2026-01-01T00:00:00Z')
    ]);
    await json(base, `/api/sources/${source.id}/management`, auth, 'PUT', { enabled: true });

    const paused = await json(base, '/api/management/pause', auth, 'POST', {}).then(r => r.json());
    assert.deepEqual(paused, { ok: true, paused: true });
    const blockedRun = await json(base, '/api/management/run-now', auth, 'POST', {}).then(r => r.json());
    assert.equal(blockedRun.summary.paused, true);
    assert.equal(blockedRun.summary.processed, 0);
    assert.equal(blockedRun.overview.paused, true);
    assert.equal(blockedRun.overview.counts.loaded, 1);
    assert.ok(blockedRun.overview.blockers.some(b => /Management System is paused/.test(b)));

    const resumed = await json(base, '/api/management/resume', auth, 'POST', {}).then(r => r.json());
    assert.deepEqual(resumed, { ok: true, paused: false });
    const run = await json(base, '/api/management/run-now', auth, 'POST', {}).then(r => r.json());
    assert.equal(run.summary.processed, 1); // default cap = postsPerDay cadence
    assert.equal(run.summary.cap, 1);
    assert.equal(run.overview.counts.ai_recreating, 1);

    const defaults = await json(base, '/api/settings/defaults', auth).then(r => r.json());
    assert.equal(defaults.defaults.managementPaused, false);
    assert.equal(defaults.defaults.managementMaxPerRun, 0);
    const saved = await json(base, '/api/settings', auth, 'PUT', {
      managementMaxPerRun: 999, managementPaused: true
    }).then(r => r.json());
    assert.equal(saved.settings.managementMaxPerRun, 20); // clamped
    assert.equal(saved.settings.managementPaused, true);
    await json(base, '/api/settings', auth, 'PUT', { managementMaxPerRun: -5, managementPaused: false });
    const exported = await json(base, '/api/settings/export', auth).then(r => r.json());
    assert.equal(exported.settings.managementMaxPerRun, 0);
  }, { env: {}, fetchImpl: async () => { throw new Error('no network in test'); } });
});

test('transient download failure: failed + backoff, skipped until retry', async () => {
  let downloadAttempts = 0;
  const fetchImpl = async url => {
    const text = String(url);
    if (text === 'https://cdn.example.com/flaky.mp4') {
      downloadAttempts += 1;
      if (downloadAttempts === 1) return new Response('boom', { status: 500 });
      return new Response(Buffer.from('fake-mp4'), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
    }
    if (text.includes('api.cloudinary.com')) {
      return jsonResponse({ secure_url: 'https://res.cloudinary.com/demo/flaky.mp4', public_id: 'flaky' });
    }
    throw new Error(`Unexpected fetch ${text}`);
  };
  const env = { CLOUDINARY_CLOUD_NAME: 'demo', CLOUDINARY_API_KEY: 'key', CLOUDINARY_API_SECRET: 'secret' };
  await withServer(async (base, auth, signup, store) => {
    const source = await seedSource(store, signup.user.id, [
      post('p-flaky', 'Flaky Download Fact', '2026-01-01T00:00:00Z', {
        mediaUrl: 'https://cdn.example.com/flaky.mp4'
      })
    ]);
    await json(base, `/api/sources/${source.id}/management`, auth, 'PUT', { enabled: true });
    const before = Date.now();
    const run = await json(base, '/api/management/run-now', auth, 'POST', {}).then(r => r.json());
    assert.equal(run.summary.advanced[0].stage, 'failed');
    let item = (await json(base, '/api/management/pipeline', auth).then(r => r.json())).items[0];
    assert.equal(item.stage, 'failed');
    assert.equal(item.retryCount, 1);
    assert.equal(item.resumeStage, 'downloading');
    assert.ok(new Date(item.nextRetryAt).getTime() > before);
    assert.match(item.reason, /Download failed \(500\)/);

    // Backoff window: a normal run skips it.
    const skipped = await json(base, '/api/management/run-now', auth, 'POST', {}).then(r => r.json());
    assert.equal(skipped.summary.processed, 0);
    assert.equal(downloadAttempts, 1);

    // Explicit retry clears backoff and resumes at downloading.
    const retried = await json(base, `/api/management/items/${item.id}/retry`, auth, 'POST', {})
      .then(r => r.json());
    assert.equal(retried.ok, true);
    assert.equal(retried.item.stage, 'ai_recreating');
    assert.equal(retried.item.download.status, 'stored');
    assert.equal(retried.item.nextRetryAt, null);
    assert.equal(retried.item.retryCount, 1);
    assert.equal(downloadAttempts, 2);
  }, { env, fetchImpl });
});

const AI_PACKAGE = {
  hook: 'Why does this evidence matter?',
  script: Array.from({ length: 62 }, (_, i) => `evidence${i}`).join(' ') + '.',
  scenes: Array.from({ length: 11 }, (_, i) => ({
    seconds: 2.4, narration: `Step ${i + 1} explains one verified detail.`,
    visualPrompt: `Original illustration ${i + 1}, no text.`, onScreenText: i === 0 ? 'WHY?' : ''
  })),
  title: 'Why the Desert Clue Matters?',
  description: 'An original explanation of the clue.\n#Shorts #ScienceFacts',
  tags: ['science facts', 'shorts'], pinnedComment: 'What surprised you?',
  thumbnailText: 'WHY REALLY?', factCheckQueries: ['desert source'],
  sourcesNeeded: ['Official source'], safetyNotes: ['Original only.'],
  sourceAttribution: 'Inspired by the linked source post.'
};
const ASSET_LICENCES = {
  visuals: 'Original generated illustrations.', music: 'Licensed music, recorded.',
  voice: 'Licensed TTS voice.', fonts: 'Open licensed font.',
  trademarkReview: 'No logos or brand marks.', personLikenessReview: 'No real person imitated.',
  originalAngleConfirmed: true, independentFactCheckConfirmed: true
};
const aiRenderFetch = async url => {
  const text = String(url);
  if (text.includes('/chat/completions')) {
    return jsonResponse({ choices: [{ message: { content: JSON.stringify(AI_PACKAGE) } }] });
  }
  if (text.includes('render.example.com/jobs')) {
    return jsonResponse({
      id: 'render-1', fileUrl: 'https://example.com/rendered.mp4', assetLicences: ASSET_LICENCES
    });
  }
  throw new Error(`Unexpected fetch ${text}`);
};

test('AI without render worker waits at rendering', async () => {
  await withServer(async (base, auth, signup, store) => {
    await json(base, '/api/settings', auth, 'PUT', { aiProvider: 'openai', aiModel: 'test-model' });
    const source = await seedSource(store, signup.user.id, [
      post('p-render-wait', 'Oldest Desert Fact', '2026-01-01T00:00:00Z')
    ]);
    await json(base, `/api/sources/${source.id}/management`, auth, 'PUT', { enabled: true });
    await json(base, '/api/management/run-now', auth, 'POST', {});
    const item = (await json(base, '/api/management/pipeline', auth).then(r => r.json())).items[0];
    assert.equal(item.stage, 'rendering');
    assert.match(item.reason, /Muse extension/); // default generation route
    assert.equal(item.resumeStage, 'rendering');
    assert.equal(item.generatedSeo.generatedBy, 'openai');
    assert.equal(item.generatedSeo.title, AI_PACKAGE.title);
  }, { env: { AI_API_KEY: 'test-ai-key' }, fetchImpl: aiRenderFetch });
});

test('fact gate holds, retry after sources waits for channel at copyright_check', async () => {
  const env = {
    AI_API_KEY: 'test-ai-key',
    RENDER_WORKER_URL: 'https://render.example.com', RENDER_WORKER_SECRET: 'render-secret'
  };
  await withServer(async (base, auth, signup, store) => {
    await json(base, '/api/settings', auth, 'PUT', { aiProvider: 'openai', aiModel: 'test-model' });
    const source = await seedSource(store, signup.user.id, [
      post('p-fact', 'Oldest Desert Fact', '2026-01-01T00:00:00Z')
    ]);
    await json(base, `/api/sources/${source.id}/management`, auth, 'PUT', { enabled: true });
    await json(base, '/api/management/run-now', auth, 'POST', {});
    let item = (await json(base, '/api/management/pipeline', auth).then(r => r.json())).items[0];
    assert.equal(item.stage, 'held');
    assert.match(item.reason, /Fact-check gate/);
    assert.equal(item.resumeStage, 'copyright_check');
    assert.equal(typeof item.copyright.score, 'number');
    assert.ok(item.copyright.level);

    // Held items are skipped by normal runs.
    const skipped = await json(base, '/api/management/run-now', auth, 'POST', {}).then(r => r.json());
    assert.equal(skipped.summary.processed, 0);

    // Record two sources, retry: gates pass, channel gate waits.
    await json(base, `/api/ai-jobs/${item.aiJobId}/fact-check`, auth, 'PUT', {
      source1: 'https://example.com/source-one', source2: 'https://example.com/source-two'
    });
    const retried = await json(base, `/api/management/items/${item.id}/retry`, auth, 'POST', {})
      .then(r => r.json());
    item = retried.item;
    assert.equal(item.stage, 'copyright_check');
    assert.match(item.reason, /Waiting for linked channel/);
    assert.equal(item.resumeStage, 'copyright_check');
  }, { env, fetchImpl: aiRenderFetch });
});

test('full path schedules once, auto-check carries management, uploaded syncs', async () => {
  const encryptionKey = 'c'.repeat(64);
  const env = {
    AI_API_KEY: 'test-ai-key',
    RENDER_WORKER_URL: 'https://render.example.com', RENDER_WORKER_SECRET: 'render-secret',
    TOKEN_ENCRYPTION_KEY: encryptionKey
  };
  await withServer(async (base, auth, signup, store) => {
    await json(base, '/api/settings', auth, 'PUT', {
      aiProvider: 'openai', aiModel: 'test-model', watcherRequireFactCheck: false
    });
    await store.saveYouTubeConnection(signup.user.id, {
      id: 'yt-connection', status: 'connected', channelId: 'UCmine12345678901234567',
      channelTitle: 'My Channel', encryptedRefreshToken: encryptToken('refresh-token', encryptionKey)
    });
    await json(base, '/api/connection', auth, 'PUT', { channelConfirmed: true, testUploadStatus: 'passed' });
    const source = await seedSource(store, signup.user.id, [
      post('p-full', 'Oldest Desert Fact #Desert', '2026-01-01T00:00:00Z', {
        caption: 'Oldest desert fact #Desert', description: 'Source wording stays behind.'
      })
    ]);
    await json(base, `/api/sources/${source.id}/management`, auth, 'PUT', { enabled: true });
    const run = await json(base, '/api/management/run-now', auth, 'POST', {}).then(r => r.json());
    assert.equal(run.summary.advanced[0].stage, 'scheduled');
    let item = (await json(base, '/api/management/pipeline', auth).then(r => r.json())).items[0];
    assert.equal(item.stage, 'scheduled');
    assert.ok(item.videoId);
    assert.ok(new Date(item.scheduledAt) > new Date());
    assert.equal(typeof item.copyright.score, 'number');

    let data = await store.dashboard(signup.user.id);
    const videos = data.videos.filter(v => v.sourcePostId === 'p-full');
    assert.equal(videos.length, 1); // deduped draft, never double-created
    assert.equal(videos[0].status, 'scheduled');
    assert.equal(videos[0].title, item.generatedSeo.title);
    assert.ok(!videos[0].description.includes('Source wording stays behind'));

    // Re-run + auto-check: no second schedule, management result present.
    const rerun = await json(base, '/api/management/run-now', auth, 'POST', {}).then(r => r.json());
    assert.equal(rerun.summary.processed, 0);
    const check = await json(base, '/api/auto-check', auth, 'POST', {}).then(r => r.json());
    assert.equal(check.ok, true);
    assert.ok(check.management);
    assert.equal(check.management.processed, 0);
    data = await store.dashboard(signup.user.id);
    assert.equal(data.videos.filter(v => v.sourcePostId === 'p-full').length, 1);

    // Upload happens via auto-check at the slot; simulate its result and
    // the management item syncs to uploaded with the YouTube URL.
    const video = data.videos.find(v => v.id === item.videoId);
    Object.assign(video, {
      status: 'uploaded', youtubeId: 'abc123',
      youtubeUrl: 'https://www.youtube.com/watch?v=abc123', uploadedAt: new Date().toISOString()
    });
    await store.saveVideo(signup.user.id, video);
    const overview = await json(base, '/api/management/overview', auth).then(r => r.json());
    assert.equal(overview.counts.uploaded, 1);
    item = (await json(base, '/api/management/pipeline', auth).then(r => r.json())).items[0];
    assert.equal(item.stage, 'uploaded');
    assert.equal(item.youtubeUrl, 'https://www.youtube.com/watch?v=abc123');
    const retry = await json(base, `/api/management/items/${item.id}/retry`, auth, 'POST', {})
      .then(r => r.json());
    assert.equal(retry.item.stage, 'uploaded'); // never re-uploaded
  }, { env, fetchImpl: aiRenderFetch });
});

test('cron auto-check advances management and reports it', async () => {
  await withServer(async (base, auth, signup, store) => {
    const source = await seedSource(store, signup.user.id, [
      post('p-cron', 'Cron Management Fact', '2026-01-01T00:00:00Z')
    ], { managementEnabled: true });
    assert.ok(source.id);
    const cron = await fetch(`${base}/api/cron/auto-check`, {
      headers: { Authorization: 'Bearer cron-secret-123' }
    }).then(r => r.json());
    assert.equal(cron.ok, true);
    assert.equal(cron.results[0].management.processed, 1);
    assert.equal(cron.results[0].management.advanced[0].stage, 'ai_recreating');
    const item = (await json(base, '/api/management/pipeline', auth).then(r => r.json())).items[0];
    assert.equal(item.stage, 'ai_recreating');
  }, { env: { CRON_SECRET: 'cron-secret-123' }, fetchImpl: async () => { throw new Error('no network in test'); } });
});

test('render poll needs_check resumes rendering on explicit retry', async () => {
  let polls = 0;
  const fetchImpl = async (url, options = {}) => {
    const text = String(url);
    if (text.includes('/chat/completions')) {
      return jsonResponse({ choices: [{ message: { content: JSON.stringify(AI_PACKAGE) } }] });
    }
    if (text.includes('render.example.com/jobs') && options.method === 'POST') {
      return jsonResponse({ id: 'render-9', detail: 'Render worker accepted the job.' });
    }
    if (text.includes('render.example.com/jobs/render-9')) {
      polls += 1;
      if (polls === 1) return jsonResponse({ status: 'needs_check', detail: 'Render result uncertain.' });
      return jsonResponse({
        status: 'rendered', fileUrl: 'https://example.com/rendered.mp4', assetLicences: ASSET_LICENCES
      });
    }
    throw new Error(`Unexpected fetch ${text}`);
  };
  const env = {
    AI_API_KEY: 'test-ai-key',
    RENDER_WORKER_URL: 'https://render.example.com', RENDER_WORKER_SECRET: 'render-secret'
  };
  await withServer(async (base, auth, signup, store) => {
    await json(base, '/api/settings', auth, 'PUT', {
      aiProvider: 'openai', aiModel: 'test-model', watcherRequireFactCheck: false
    });
    const source = await seedSource(store, signup.user.id, [
      post('p-render-nc', 'Oldest Desert Fact', '2026-01-01T00:00:00Z')
    ]);
    await json(base, `/api/sources/${source.id}/management`, auth, 'PUT', { enabled: true });
    await json(base, '/api/management/run-now', auth, 'POST', {});
    let item = (await json(base, '/api/management/pipeline', auth).then(r => r.json())).items[0];
    assert.equal(item.stage, 'rendering'); // worker accepted, no file yet
    await json(base, '/api/management/run-now', auth, 'POST', {});
    item = (await json(base, '/api/management/pipeline', auth).then(r => r.json())).items[0];
    assert.equal(item.stage, 'needs_check');
    assert.equal(item.resumeStage, 'rendering');
    const retried = await json(base, `/api/management/items/${item.id}/retry`, auth, 'POST', {})
      .then(r => r.json());
    // Rendered on retry; gates pass and it waits for the linked channel.
    assert.equal(retried.item.stage, 'copyright_check');
    assert.match(retried.item.reason, /Waiting for linked channel/);
    assert.equal(polls, 2);
  }, { env, fetchImpl });
});
