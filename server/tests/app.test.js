// API safety tests using the in-memory store.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/store.js';
import { buildYouTubeMetadata, nextDailySlot, validateVideo } from '../src/utils.js';

async function withServer(run, options = {}) {
  const server = createApp(new MemoryStore(), options).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const signup = await fetch(`${base}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Test Creator', email: 'creator@example.com', password: 'test-password-1' })
  }).then(res => res.json());
  const realFetch = globalThis.fetch;
  // Test helper adds the session token to app requests.
  globalThis.fetch = (url, init = {}) => realFetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${signup.token}`, ...(init.headers || {}) }
  });
  try {
    await run(base, signup);
  } finally {
    globalThis.fetch = realFetch;
    server.close();
  }
}

test('metadata uses English Education defaults', () => {
  const metadata = buildYouTubeMetadata({
    title: 'Why Do We Say OK?',
    description: 'A short fact.',
    tags: ['shorts'],
    privacy: 'private',
    publishAt: new Date(Date.now() + 86400000).toISOString()
  });
  assert.equal(metadata.snippet.categoryId, '27');
  assert.equal(metadata.snippet.defaultLanguage, 'en');
  assert.equal(metadata.status.selfDeclaredMadeForKids, false);
  assert.equal(metadata.status.containsSyntheticMedia, true);
});

test('scheduled videos must start private', () => {
  assert.throws(() => validateVideo({
    title: 'Test', description: '', tags: [], privacy: 'public',
    publishAt: new Date(Date.now() + 86400000).toISOString()
  }), /start private/);
});

test('next slot uses 19:00 Asia/Karachi', () => {
  const slot = nextDailySlot([], '19:00', new Date('2026-12-15T00:00:00Z'));
  assert.equal(slot, '2026-12-15T14:00:00.000Z');
});

test('dashboard seeds Day 1 as an unapproved draft', async () => {
  await withServer(async base => {
    const data = await fetch(`${base}/api/dashboard`).then(res => res.json());
    assert.equal(data.videos[0].status, 'draft');
    assert.match(data.videos[0].id, /-day-1$/);
    assert.equal(data.settings.connectionStatus, 'login_done');
    assert.equal(data.settings.testUploadStatus, 'not_done');
    assert.equal(data.pipeline.length, 1); // Day 1 production item only; no starter idea system.
  });
});

test('upload stays locked before approval and verification', async () => {
  await withServer(async base => {
    const dash = await fetch(`${base}/api/dashboard`).then(res => res.json());
    const response = await fetch(`${base}/api/videos/${dash.videos[0].id}/upload`, { method: 'POST' });
    const data = await response.json();
    assert.equal(response.status, 423);
    assert.match(data.error, /locked/);
  });
});

test('duplicate drafts return the existing video', async () => {
  await withServer(async base => {
    const body = {
      fileName: 'day1-ok-visuals-fixed.mp4',
      title: 'Why Do We Say OK? It Started as a Joke',
      description: 'Duplicate check.',
      tags: ['shorts'],
      privacy: 'private'
    };
    const data = await fetch(`${base}/api/videos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(res => res.json());
    assert.equal(data.alreadyExists, true);
    assert.match(data.video.id, /-day-1$/);
  });
});


import { ideaVariations, metadataPack, metadataQuality, scoreIdea, scriptMetrics } from '../src/utils.js';

test('idea scoring and template variations are deterministic', () => {
  const scores = scoreIdea({ title: 'Why Are Sharks Older Than Trees?', hook: 'Sharks came first.' });
  assert.ok(scores.overall > 50);
  assert.ok(scores.factRisk >= 0 && scores.factRisk <= 100);
  const variations = ideaVariations('the sky is blue', 'Earth', 'Why?');
  assert.equal(variations.length, 6);
  assert.match(variations[0].source, /Template/);
});

test('script metrics enforce the production window', () => {
  const script = Array.from({ length: 65 }, (_, i) => `word${i}`).join(' ') + '.';
  const metrics = scriptMetrics(script, 'Why does this strange fact happen?');
  assert.equal(metrics.words, 65);
  assert.ok(metrics.secondsAt150 >= 20 && metrics.secondsAt165 <= 30);
  assert.ok(metrics.score >= 60);
});

test('metadata quality and export pack keep safety defaults', () => {
  const video = {
    id: 'v1', title: 'Why Is the Sky Blue?', privacy: 'private', status: 'draft',
    description: 'Sunlight is white, but air scatters blue light toward your eyes.\n#Shorts #ScienceFacts',
    tags: ['science facts', 'sky', 'shorts']
  };
  assert.ok(metadataQuality(video).score >= 80);
  const pack = metadataPack(video);
  assert.equal(pack.youtube.status.selfDeclaredMadeForKids, false);
  assert.equal(pack.youtube.status.containsSyntheticMedia, true);
  assert.equal(pack.productionSpec.width, 1080);
});

test('bulk approve schedules drafts into private slots', async () => {
  await withServer(async base => {
    const created = await fetch(`${base}/api/pipeline`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Why Do Penguins Huddle?', hook: 'They share heat to survive.', category: 'Science', format: 'Why?' })
    }).then(res => res.json());
    const draft = await fetch(`${base}/api/pipeline/${created.item.id}/to-draft`, { method: 'POST' }).then(res => res.json());
    const bulk = await fetch(`${base}/api/videos/bulk`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [(await fetch(`${base}/api/dashboard`).then(r => r.json())).videos[0].id, draft.video.id], action: 'approve_schedule' })
    }).then(res => res.json());
    assert.equal(bulk.results.filter(r => r.ok).length, 2);
    assert.ok(bulk.results.every(r => r.video.privacy === 'private' && r.video.publishAt));
    assert.notEqual(bulk.results[0].video.publishAt, bulk.results[1].video.publishAt);
  });
});

test('production update derives source and script checklist', async () => {
  await withServer(async base => {
    const script = Array.from({ length: 60 }, (_, i) => `fact${i}`).join(' ') + '.';
    const created = await fetch(`${base}/api/pipeline`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Why Is the Sky Blue?', hook: 'Sunlight is white.' })
    }).then(res => res.json());
    const data = await fetch(`${base}/api/pipeline/${created.item.id}/production`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ script, source1: 'NASA', source2: 'Britannica', checklist: { visuals: true } })
    }).then(res => res.json());
    assert.equal(data.item.factCheckStatus, 'two_sources');
    assert.equal(data.item.checklist.sources, true);
    assert.equal(data.item.checklist.script, true);
    assert.equal(data.item.checklist.visuals, true);
  });
});


test('calendar fill and export endpoints work without uploading', async () => {
  await withServer(async base => {
    const dash3 = await fetch(`${base}/api/dashboard`).then(res => res.json());
    const dayOneId = dash3.videos[0].id;
    const filled = await fetch(`${base}/api/calendar/fill`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: dayOneId })
    }).then(res => res.json());
    assert.equal(filled.video.status, 'scheduled');
    assert.equal(filled.video.privacy, 'private');
    const exported = await fetch(`${base}/api/videos/${dayOneId}/export`).then(res => res.json());
    assert.equal(exported.pack.youtube.snippet.categoryId, '27');
    const upload = await fetch(`${base}/api/videos/${dayOneId}/upload`, { method: 'POST' });
    assert.equal(upload.status, 423);
  });
});


import { buildAuthUrl, decryptToken, encryptToken, verifyOAuthState, youtubeConfig } from '../src/youtube.js';

test('signup login logout and protected routes', async () => {
  const server = createApp(new MemoryStore()).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/dashboard`)).status, 401);
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'A', email: 'a@example.com', password: 'password-123' })
    }).then(res => res.json());
    assert.ok(signup.token);
    assert.equal(signup.user.passwordHash, undefined);
    const missing = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'missing@example.com', password: 'password-123' })
    });
    assert.equal(missing.status, 401);
    assert.match((await missing.json()).error, /Demo mode accounts are temporary/);
    const wrong = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com', password: 'wrong-password' })
    });
    assert.equal(wrong.status, 401);
    const me = await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${signup.token}` } }).then(r => r.json());
    assert.equal(me.user.email, 'a@example.com');
    await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${signup.token}` } });
    assert.equal((await fetch(`${base}/api/dashboard`, { headers: { Authorization: `Bearer ${signup.token}` } })).status, 401);
  } finally { server.close(); }
});

test('users cannot read each other data or secrets', async () => {
  const server = createApp(new MemoryStore()).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const makeUser = async email => fetch(`${base}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: email, email, password: 'password-123' })
  }).then(res => res.json());
  try {
    const a = await makeUser('a2@example.com');
    const b = await makeUser('b2@example.com');
    const authA = { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json' };
    const authB = { Authorization: `Bearer ${b.token}`, 'Content-Type': 'application/json' };
    await fetch(`${base}/api/videos`, {
      method: 'POST', headers: authA,
      body: JSON.stringify({ title: 'Private A Video', description: '#Shorts', tags: ['shorts'], privacy: 'private' })
    });
    const dashB = await fetch(`${base}/api/dashboard`, { headers: authB }).then(r => r.json());
    assert.ok(!dashB.videos.some(v => v.title === 'Private A Video'));
    await fetch(`${base}/api/secrets/GOOGLE_CLIENT_SECRET`, {
      method: 'PUT', headers: authA, body: JSON.stringify({ value: 'super-secret-value-1234', confirm: true })
    });
    const secretsB = await fetch(`${base}/api/secrets`, { headers: authB }).then(r => r.json());
    assert.equal(secretsB.secrets.find(s => s.key === 'GOOGLE_CLIENT_SECRET').configured, false);
    const secretsA = await fetch(`${base}/api/secrets`, { headers: authA }).then(r => r.json());
    const record = secretsA.secrets.find(s => s.key === 'GOOGLE_CLIENT_SECRET');
    assert.equal(record.configured, true);
    assert.ok(!JSON.stringify(secretsA).includes('super-secret-value'));
    assert.match(record.masked, /1234/);
  } finally { server.close(); }
});

test('oauth url scopes state and token encryption', () => {
  const config = youtubeConfig({
    GOOGLE_CLIENT_ID: 'x.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'secret',
    APP_URL: 'https://example.com', TOKEN_ENCRYPTION_KEY: 'a'.repeat(64), MONGODB_URI: 'mongodb://x'
  });
  const url = new URL(buildAuthUrl(config, 'user-1'));
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.match(url.searchParams.get('scope'), /youtube\.upload/);
  assert.match(url.searchParams.get('scope'), /youtube\.readonly/);
  assert.equal(url.searchParams.get('redirect_uri'), 'https://example.com/api/youtube/callback');
  assert.equal(verifyOAuthState(url.searchParams.get('state'), 'secret'), true);
  assert.equal(verifyOAuthState(url.searchParams.get('state'), 'wrong'), false);
  const encrypted = encryptToken('refresh-token', 'a'.repeat(64));
  assert.ok(!encrypted.includes('refresh-token'));
  assert.equal(decryptToken(encrypted, 'a'.repeat(64)), 'refresh-token');
});

test('bulk import validation schedule preview and settings import export', async () => {
  await withServer(async base => {
    const imported = await fetch(`${base}/api/videos/import`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        csv: 'title,description,tags,fileName,fileUrl\n"Why One?","#Shorts","shorts",one.mp4,https://example.com/one.mp4\n,"missing title","shorts",bad.txt,'
      })
    }).then(r => r.json());
    assert.equal(imported.saved, 1);
    assert.equal(imported.errors, 1);
    const dash = await fetch(`${base}/api/dashboard`).then(r => r.json());
    const ids = dash.videos.filter(v => v.status === 'draft').map(v => v.id);
    const preview = await fetch(`${base}/api/videos/schedule-preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, rules: { dailyTime: '19:00', postsPerDay: 2, spacingHours: 3 } })
    }).then(r => r.json());
    assert.equal(preview.preview.length, ids.length);
    assert.notEqual(preview.preview[0].publishAt, preview.preview[1].publishAt);
    const exported = await fetch(`${base}/api/settings/export`).then(r => r.json());
    assert.equal(exported.settings.GOOGLE_CLIENT_SECRET, undefined);
    const badImport = await fetch(`${base}/api/settings/import`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { GOOGLE_CLIENT_SECRET: 'nope' } })
    });
    assert.equal(badImport.status, 400);
    const saved = await fetch(`${base}/api/settings`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dailyTime: '20:30', category: 'Science', approvalRequired: false })
    }).then(r => r.json());
    assert.equal(saved.settings.dailyTime, '20:30');
    assert.ok(saved.changed.includes('dailyTime'));
    const reset = await fetch(`${base}/api/settings/reset`, { method: 'POST' }).then(r => r.json());
    assert.equal(reset.settings.dailyTime, '19:00');
  });
});

test('cron requires secret and pause blocks processing', async () => {
  await withServer(async base => {
    assert.equal((await fetch(`${base}/api/cron/auto-check`)).status, 401);
    await fetch(`${base}/api/settings`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ automationPaused: true })
    });
    const check = await fetch(`${base}/api/auto-check`, { method: 'POST' }).then(r => r.json());
    assert.match(check.summary, /paused/);
  }, { env: { ...process.env, CRON_SECRET: 'cron-test-secret' } });
});

import {
  dueSources, fallbackAiPackage, nextSourceCheck, parseAiJson, parsePostUrl,
  parseYouTubeRss, postMatchesFilters
} from '../src/watcher.js';

const jsonResponse = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => 'application/json' },
  text: async () => JSON.stringify(data),
  json: async () => data,
  arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(data)).buffer
});
const textResponse = text => ({
  ok: true, status: 200,
  headers: { get: () => 'application/atom+xml' },
  text: async () => text,
  json: async () => { throw new Error('not json'); }
});

test('watcher URL parsing, filters, RSS, fallback AI, and backoff', () => {
  assert.equal(parsePostUrl('https://www.tiktok.com/@creator/video/123456').platform, 'tiktok');
  assert.equal(parsePostUrl('https://www.youtube.com/shorts/abc123XYZ').externalId, 'abc123XYZ');
  assert.equal(parsePostUrl('https://www.instagram.com/reel/Cabc123/').platform, 'instagram');
  assert.equal(parsePostUrl('https://www.facebook.com/page/posts/98765').platform, 'facebook');
  assert.equal(postMatchesFilters({ title: 'Roman concrete history' },
    { includeKeywords: ['history'], excludeKeywords: ['giveaway'] }), true);
  assert.equal(postMatchesFilters({ title: 'History giveaway' },
    { includeKeywords: ['history'], excludeKeywords: ['giveaway'] }), false);
  const rss = `<feed><entry><yt:videoId>vid123</yt:videoId><title>Why Is the Sky Blue?</title>
    <published>2026-12-15T00:00:00Z</published><author><name>Science Channel</name></author>
    <media:description>Sunlight is white.</media:description>
    <media:thumbnail url="https://example.com/thumb.jpg"/></entry></feed>`;
  const posts = parseYouTubeRss(rss, { id: 's1', handle: 'science' });
  assert.equal(posts[0].externalId, 'vid123');
  assert.equal(posts[0].thumbnailUrl, 'https://example.com/thumb.jpg');
  const pack = fallbackAiPackage(posts[0], {});
  assert.equal(pack.generatedBy, 'template');
  assert.ok(pack.scriptWords >= 50 && pack.scriptWords <= 80);
  assert.equal(pack.scenes.length, 11);
  assert.match(pack.captionSrt, /00:00:00,000/);
  assert.equal(parseAiJson('```json\n{"hook":"Why?"}\n```').hook, 'Why?');
  const now = new Date('2026-12-15T00:00:00Z');
  assert.equal(dueSources([{ enabled: true, nextCheckAt: '2026-12-14T00:00:00Z' }], now).length, 1);
  assert.ok(new Date(nextSourceCheck({ checkIntervalMinutes: 60, failureCount: 1 }, true, now)) >
    new Date(nextSourceCheck({ checkIntervalMinutes: 60 }, false, now)));
});

test('source CRUD, manual import, dedupe, fact gate, attach, and schedule handoff', async () => {
  const fetchImpl = async url => {
    const text = String(url);
    if (text.includes('oembed')) {
      return jsonResponse({ title: 'Why Roman concrete lasted', author_name: 'Creator', thumbnail_url: 'https://example.com/t.jpg' });
    }
    throw new Error(`Unexpected fetch ${text}`);
  };
  await withServer(async base => {
    const source = await fetch(`${base}/api/sources`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'youtube', name: 'Science', accountId: 'UC1234567890123456789012', autoApprove: false })
    }).then(r => r.json());
    assert.equal(source.source.platform, 'youtube');
    const urls = [
      'https://www.youtube.com/watch?v=abc123XYZ',
      'https://www.tiktok.com/@creator/video/123456',
      'https://www.instagram.com/reel/Cabc123/',
      'https://www.facebook.com/page/posts/98765'
    ].join('\n');
    const imported = await fetch(`${base}/api/source-posts/import`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls })
    }).then(r => r.json());
    assert.equal(imported.imported, 4);
    assert.equal(imported.jobs, 4);
    const duplicate = await fetch(`${base}/api/source-posts/import`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: urls.split('\n')[0] })
    }).then(r => r.json());
    assert.equal(duplicate.imported, 0);
    assert.equal(duplicate.duplicates, 1);
    const watcher = await fetch(`${base}/api/watcher`).then(r => r.json());
    assert.equal(watcher.stats.sources, 1);
    assert.equal(watcher.jobs.length, 4);
    assert.equal(watcher.jobs[0].package.generatedBy, 'template');
    const job = watcher.jobs[0];
    const blocked = await fetch(`${base}/api/ai-jobs/${job.id}/approve`, { method: 'POST' });
    assert.equal(blocked.status, 423);
    await fetch(`${base}/api/ai-jobs/${job.id}/fact-check`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source1: 'https://example.com/source-one', source2: 'https://example.com/source-two' })
    });
    const attached = await fetch(`${base}/api/ai-jobs/${job.id}/attach-file`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileUrl: 'https://example.com/rendered.mp4' })
    }).then(r => r.json());
    assert.equal(attached.job.stage, 'rendered');
    assert.ok(attached.job.videoId);
    const approved = await fetch(`${base}/api/ai-jobs/${job.id}/approve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schedule: true })
    }).then(r => r.json());
    assert.equal(approved.job.stage, 'scheduled');
    assert.equal(approved.video.status, 'scheduled');
    assert.match(approved.video.description, /Inspired by/);
    const deleted = await fetch(`${base}/api/sources/${source.source.id}`, { method: 'DELETE' }).then(r => r.json());
    assert.equal(deleted.ok, true);
  }, { fetchImpl });
});

test('watcher account checks use RSS and clear platform authorization errors', async () => {
  const rss = `<feed><entry><yt:videoId>rss123</yt:videoId><title>Ocean fact</title>
    <published>2026-12-15T00:00:00Z</published><author><name>Ocean</name></author>
    <media:description>Why the ocean is salty.</media:description></entry></feed>`;
  const fetchImpl = async url => {
    if (String(url).includes('feeds/videos.xml')) return textResponse(rss);
    throw new Error(`Unexpected fetch ${url}`);
  };
  await withServer(async base => {
    const makeSource = async body => fetch(`${base}/api/sources`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }).then(r => r.json()).then(data => data.source);
    const youtube = await makeSource({ platform: 'youtube', accountId: 'UC1234567890123456789012' });
    const checked = await fetch(`${base}/api/sources/${youtube.id}/check`, { method: 'POST' }).then(r => r.json());
    assert.equal(checked.newPosts, 1);
    const instagram = await makeSource({ platform: 'instagram', handle: 'creator' });
    const igCheck = await fetch(`${base}/api/sources/${instagram.id}/check`, { method: 'POST' }).then(r => r.json());
    assert.equal(igCheck.ok, true); // public account: saved, no token demanded
    assert.equal(igCheck.needsVideoLinks, true);
    assert.match(igCheck.note, /no token needed/i);
    const tiktok = await makeSource({ platform: 'tiktok', handle: 'creator' });
    const ttCheck = await fetch(`${base}/api/sources/${tiktok.id}/check`, { method: 'POST' }).then(r => r.json());
    assert.equal(ttCheck.ok, true);
    assert.equal(ttCheck.needsVideoLinks, true);
    assert.match(ttCheck.note, /Research API/);
    assert.doesNotMatch(ttCheck.note, /need TIKTOK_ACCESS_TOKEN/);
  }, { fetchImpl });
});

test('AI provider, render callback, auto-approve, secrets, and cron watcher', async () => {
  const aiPackage = {
    hook: 'Why did this ancient material survive?',
    script: Array.from({ length: 62 }, (_, i) => `evidence${i}`).join(' ') + '.',
    scenes: Array.from({ length: 11 }, (_, i) => ({
      seconds: 2.4, narration: `Verified step ${i + 1}.`,
      visualPrompt: `Original illustration ${i + 1}, no text.`,
      onScreenText: i === 0 ? 'Why did it survive?' : ''
    })),
    title: 'Why Did This Ancient Material Survive?',
    description: 'An original fact-checked explanation.\n#Shorts #HistoryFacts',
    tags: ['history facts', 'shorts'], pinnedComment: 'What surprised you?',
    thumbnailText: 'WHY SURVIVE?', factCheckQueries: ['ancient material source'],
    sourcesNeeded: ['Official source', 'Independent source'],
    safetyNotes: ['Original script and visuals only.'],
    sourceAttribution: 'Inspired by the linked source post.'
  };
  let renderPayload = null;
  const fetchImpl = async (url, options = {}) => {
    const text = String(url);
    if (text.includes('/chat/completions')) {
      return jsonResponse({ choices: [{ message: { content: JSON.stringify(aiPackage) } }] });
    }
    if (text.includes('render.example.com/jobs')) {
      renderPayload = JSON.parse(options.body);
      return jsonResponse({ id: 'render-1', status: 'rendering' });
    }
    if (text.includes('oembed')) return jsonResponse({ title: 'Ancient material post', author_name: 'Creator' });
    if (text.includes('feeds/videos.xml')) {
      return textResponse(`<feed><entry><yt:videoId>cron123</yt:videoId><title>Cron fact</title>
        <published>2026-12-15T00:00:00Z</published><author><name>Cron</name></author>
        <media:description>Cron description.</media:description></entry></feed>`);
    }
    throw new Error(`Unexpected fetch ${text}`);
  };
  await withServer(async (base, signup) => {
    await fetch(`${base}/api/settings`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aiProvider: 'openai', aiModel: 'test-model', watcherAutoApprove: true })
    });
    for (const [key, value] of [
      ['AI_API_KEY', 'ai-secret-value-9999'],
      ['RENDER_WORKER_URL', 'https://render.example.com'],
      ['RENDER_WORKER_SECRET', 'render-secret-8888']
    ]) {
      const saved = await fetch(`${base}/api/secrets/${key}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value, confirm: true })
      }).then(r => r.json());
      assert.ok(!JSON.stringify(saved).includes(value));
    }
    const exported = await fetch(`${base}/api/settings/export`).then(r => r.json());
    assert.equal(exported.settings.AI_API_KEY, undefined);
    const source = await fetch(`${base}/api/sources`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'youtube', accountId: 'UC1234567890123456789012', autoApprove: true })
    }).then(r => r.json()).then(data => data.source);
    const imported = await fetch(`${base}/api/source-posts/import`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: 'https://www.youtube.com/watch?v=ai123', sourceId: source.id })
    }).then(r => r.json());
    assert.equal(imported.jobs, 1);
    let watcher = await fetch(`${base}/api/watcher`).then(r => r.json());
    let job = watcher.jobs.find(item => item.sourcePostId === imported.posts[0].id);
    assert.equal(job.package.generatedBy, 'openai');
    assert.equal(job.stage, 'rendering');
    assert.equal(renderPayload.package.metadata.title, aiPackage.title);
    await fetch(`${base}/api/ai-jobs/${job.id}/fact-check`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source1: 'Official source', source2: 'Independent source' })
    });
    await fetch(`${base}/api/ai-jobs/${job.id}/copyright-assets`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ copyrightAssets: {
        visuals: 'Original generated illustrations.', music: 'Generated royalty-free music, licence recorded.',
        voice: 'Licensed TTS voice.', fonts: 'Open licensed font.',
        trademarkReview: 'No logos or brand marks.', personLikenessReview: 'No real person imitated.',
        originalAngleConfirmed: true, independentFactCheckConfirmed: true
      } })
    });
    const badCallback = await fetch(`${base}/api/render/callback`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' },
      body: JSON.stringify({ ownerId: signup.user.id, jobId: job.id, fileUrl: 'https://example.com/final.mp4' })
    });
    assert.equal(badCallback.status, 401);
    const callback = await fetch(`${base}/api/render/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer render-secret-8888' },
      body: JSON.stringify({ ownerId: signup.user.id, jobId: job.id, fileUrl: 'https://example.com/final.mp4' })
    }).then(r => r.json());
    assert.equal(callback.job.stage, 'scheduled');
    assert.ok(callback.job.videoId);
    const cron = await fetch(`${base}/api/cron/auto-check`, {
      headers: { Authorization: 'Bearer cron-test-secret' }
    }).then(r => r.json());
    assert.equal(cron.ok, true);
    assert.equal(cron.results[0].watcher.checked, 1);
    assert.equal(cron.results[0].watcher.newPosts, 1);
    watcher = await fetch(`${base}/api/watcher`).then(r => r.json());
    job = watcher.jobs.find(item => item.id === job.id);
    assert.equal(job.stage, 'scheduled');
  }, { fetchImpl, env: { ...process.env, CRON_SECRET: 'cron-test-secret' } });
});

import { analyzeCopyright, copyrightGate, longestCopiedPhrase } from '../src/copyright.js';

test('copyright checker detects copied phrases, missing records, media reuse, and gates', () => {
  const source = {
    title: 'Ancient concrete secret', caption: 'Roman builders mixed volcanic ash with lime and seawater to create a material that grew stronger underwater over many centuries.',
    url: 'https://www.youtube.com/watch?v=source123', author: 'Source Creator',
    thumbnailUrl: 'https://example.com/source-thumb.jpg'
  };
  const copied = analyzeCopyright({
    candidate: {
      title: 'Ancient concrete secret',
      script: 'Roman builders mixed volcanic ash with lime and seawater to create a material that grew stronger underwater over many centuries.',
      description: 'Copied package.', thumbnailUrl: source.thumbnailUrl,
      syntheticMediaDisclosure: false, factCheckStatus: 'not_started'
    },
    source, assets: {}, settings: { syntheticMedia: false }
  });
  assert.ok(copied.score >= 90);
  assert.equal(copied.level, 'blocked');
  assert.ok(copied.findings.some(finding => finding.code === 'copied_phrase'));
  assert.ok(copied.findings.some(finding => finding.code === 'source_media_reuse'));
  assert.ok(copied.findings.some(finding => finding.code === 'missing_music_licence'));
  assert.ok(copied.findings.some(finding => finding.code === 'missing_attribution'));
  assert.ok(copied.findings.some(finding => finding.code === 'missing_disclosure'));
  assert.equal(longestCopiedPhrase('one two three four five', 'x one two three four y').words, 4);

  const low = analyzeCopyright({
    candidate: {
      title: 'Why Seawater Helped One Roman Recipe',
      script: 'A harbour wall can reveal a clever chemical trick. Minerals formed inside tiny cracks, sealing the structure while waves kept pushing against it. Independent studies explain the reaction without copying any creator wording or presentation.',
      description: 'Original explanation. Inspired by Source Creator: https://www.youtube.com/watch?v=source123',
      sourceAttribution: 'Inspired by Source Creator: https://www.youtube.com/watch?v=source123',
      syntheticMediaDisclosure: true, factCheckStatus: 'two_sources'
    },
    source,
    assets: {
      visuals: 'Original generated illustrations.', music: 'Generated music, licence recorded.',
      voice: 'Licensed TTS.', fonts: 'Open licensed font.',
      trademarkReview: 'No logos.', personLikenessReview: 'No person imitated.',
      originalAngleConfirmed: true, independentFactCheckConfirmed: true
    },
    settings: { syntheticMedia: true },
    providerResult: { status: 'not_configured' }
  });
  assert.equal(low.level, 'low');
  assert.ok(low.score <= 29);
  assert.match(copyrightGate({ score: 45, level: 'medium' }, {}, { automatic: true }), /auto-approve limit/);
  assert.match(copyrightGate({ score: 80, level: 'high' }, {}, {}), /explicitly acknowledge/);
  assert.equal(copyrightGate({ score: 80, level: 'high' }, {},
    { copyrightOverrideAcknowledgement: true }), null);
});

test('copyright report persistence, provider webhook, override audit, and isolation', async () => {
  let providerMode = 'success';
  const fetchImpl = async url => {
    const text = String(url);
    if (text.includes('copyright.example/check')) {
      if (providerMode === 'failure') return jsonResponse({ error: 'Provider unavailable' }, 503);
      return jsonResponse({
        id: 'provider-1', score: 82, level: 'high',
        findings: [{
          code: 'audio_match', severity: 'high', points: 30,
          title: 'Possible audio match', detail: 'Provider matched a music segment.',
          fix: 'Replace the music with generated or licensed audio.'
        }]
      });
    }
    throw new Error(`Unexpected fetch ${text}`);
  };
  await withServer(async base => {
    const created = await fetch(`${base}/api/videos`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Original Harbour Wall Explanation',
        description: 'An original explanation with enough detail for viewers. #Shorts',
        tags: ['history facts', 'shorts', 'science'],
        script: 'A harbour wall can reveal a clever chemical trick from minerals forming inside tiny cracks.',
        source1: 'Official source', source2: 'Independent source'
      })
    }).then(r => r.json());
    const videoId = created.video.id;
    for (const [key, value] of [
      ['COPYRIGHT_PROVIDER_URL', 'https://copyright.example/check'],
      ['COPYRIGHT_PROVIDER_API_KEY', 'copyright-secret-7777']
    ]) {
      const saved = await fetch(`${base}/api/secrets/${key}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value, confirm: true })
      }).then(r => r.json());
      assert.ok(!JSON.stringify(saved).includes(value));
    }
    const checked = await fetch(`${base}/api/videos/${videoId}/copyright-check`, { method: 'POST' })
      .then(r => r.json());
    assert.equal(checked.report.provider.status, 'completed');
    assert.equal(checked.report.level, 'high');
    assert.ok(checked.report.findings.some(finding => finding.code === 'audio_match'));
    const blocked = await fetch(`${base}/api/videos/${videoId}/approve`, { method: 'POST' });
    assert.equal(blocked.status, 423);
    const approved = await fetch(`${base}/api/videos/${videoId}/approve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ copyrightOverrideAcknowledgement: 'I reviewed the provider finding and accept the risk.' })
    }).then(r => r.json());
    assert.equal(approved.video.status, 'scheduled');
    assert.ok(approved.video.copyrightOverride.acknowledgedAt);
    let dashboard = await fetch(`${base}/api/dashboard`).then(r => r.json());
    assert.ok(dashboard.events.some(event => event.event === 'copyright_override'));
    assert.ok(dashboard.videos.find(video => video.id === videoId).copyrightHistory.length >= 2);

    providerMode = 'failure';
    const failed = await fetch(`${base}/api/videos/${videoId}/copyright-check`, { method: 'POST' })
      .then(r => r.json());
    assert.equal(failed.report.provider.status, 'failed');
    assert.ok(failed.report.findings.some(finding => finding.code === 'external_check_failed'));

    const second = await fetch(`${base}/api/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Second Creator', email: 'second@example.com', password: 'test-password-2' })
    }).then(r => r.json());
    const isolated = await fetch(`${base}/api/videos/${videoId}/copyright-check`, {
      method: 'POST', headers: { Authorization: `Bearer ${second.token}` }
    });
    assert.equal(isolated.status, 404);
    dashboard = await fetch(`${base}/api/dashboard`, {
      headers: { Authorization: `Bearer ${second.token}` }
    }).then(r => r.json());
    assert.ok(!dashboard.videos.some(video => video.id === videoId));
  }, { fetchImpl });
});

test('workspace export strips secrets and import restores into another owner safely', async () => {
  const server = createApp(new MemoryStore()).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const signup = async email => fetch(`${base}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: email, email, password: 'password-123' })
  }).then(r => r.json());
  try {
    const a = await signup('backup-a@example.com');
    const b = await signup('backup-b@example.com');
    const authA = { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json' };
    const authB = { Authorization: `Bearer ${b.token}`, 'Content-Type': 'application/json' };
    await fetch(`${base}/api/secrets/AI_API_KEY`, {
      method: 'PUT', headers: authA,
      body: JSON.stringify({ value: 'ai-secret-value-9999', confirm: true })
    });
    await fetch(`${base}/api/videos`, {
      method: 'POST', headers: authA,
      body: JSON.stringify({
        title: 'Backup Restore Marker Video', description: '#Shorts',
        tags: ['shorts'], privacy: 'private', script: 'Original script.'
      })
    });
    await fetch(`${base}/api/settings`, {
      method: 'PUT', headers: authA, body: JSON.stringify({ dailyTime: '20:30', postsPerDay: 2 })
    });

    const exported = await fetch(`${base}/api/workspace/export`, { headers: authA }).then(r => r.json());
    const exportedText = JSON.stringify(exported);
    assert.equal(exported.version, 1);
    assert.ok(exported.workspace.videos.some(v => v.title === 'Backup Restore Marker Video'));
    assert.ok(Array.isArray(exported.workspace.copyrightReports));
    for (const forbidden of ['ai-secret-value-9999', 'passwordHash', 'encryptedRefreshToken', 'appSecrets']) {
      assert.ok(!exportedText.includes(forbidden), `export leaked ${forbidden}`);
    }

    // Crafted secret fields in a backup file must be stripped on import.
    exported.workspace.settings.password = 'crafted-password';
    exported.workspace.settings.channelId = 'UC-crafted';
    exported.workspace.settings.connectionStatus = 'verified';
    exported.workspace.settings.channelConfirmed = true;
    exported.workspace.settings.testUploadStatus = 'passed';
    exported.workspace.videos[0].refreshToken = 'crafted-refresh-token';
    exported.workspace.videos[0].apiKey = 'crafted-api-key';

    const imported = await fetch(`${base}/api/workspace/import`, {
      method: 'POST', headers: authB, body: JSON.stringify(exported)
    }).then(r => r.json());
    assert.equal(imported.restored, true);
    assert.equal(imported.counts.videos, exported.workspace.videos.length);

    const dashB = await fetch(`${base}/api/dashboard`, { headers: authB }).then(r => r.json());
    const marker = dashB.videos.find(v => v.title === 'Backup Restore Marker Video');
    assert.ok(marker);
    assert.notEqual(marker.id, exported.workspace.videos.find(v => v.title === marker.title).id);
    assert.equal(marker.ownerId, b.user.id);
    assert.equal(marker.refreshToken, undefined);
    assert.equal(marker.apiKey, undefined);
    assert.equal(dashB.settings.dailyTime, '20:30');
    assert.equal(dashB.settings.password, undefined);
    assert.equal(dashB.settings.channelConfirmed, false);
    assert.equal(dashB.settings.testUploadStatus, 'not_done');
    assert.notEqual(dashB.settings.connectionStatus, 'verified');
    assert.ok(dashB.events.some(e => e.event === 'workspace_restored'));
    // Pipeline references point at remapped video IDs, not the old owner's.
    const linked = dashB.pipeline.find(item => item.videoId);
    assert.ok(dashB.videos.some(v => v.id === linked.videoId));

    // Re-importing the same backup replaces, never duplicates.
    await fetch(`${base}/api/workspace/import`, {
      method: 'POST', headers: authB, body: JSON.stringify(exported)
    });
    const dashAgain = await fetch(`${base}/api/dashboard`, { headers: authB }).then(r => r.json());
    assert.equal(dashAgain.videos.length, dashB.videos.length);
    assert.equal(dashAgain.pipeline.length, dashB.pipeline.length);

    // Owner A is untouched by B's restore.
    const dashA = await fetch(`${base}/api/dashboard`, { headers: authA }).then(r => r.json());
    assert.equal(dashA.settings.dailyTime, '20:30');
    assert.ok(dashA.videos.some(v => v.title === 'Backup Restore Marker Video'));

    const invalid = await fetch(`${base}/api/workspace/import`, {
      method: 'POST', headers: authB, body: JSON.stringify({ workspace: { videos: 'nope' } })
    });
    assert.equal(invalid.status, 400);
    const unauthenticated = await fetch(`${base}/api/workspace/export`);
    assert.equal(unauthenticated.status, 401);
  } finally { server.close(); }
});

test('simulated demo reset: recreated account restores workspace from backup', async () => {
  const first = createApp(new MemoryStore()).listen(0);
  const firstBase = `http://127.0.0.1:${first.address().port}`;
  let exported;
  try {
    const signup = await fetch(`${firstBase}/api/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Reset Creator', email: 'reset@example.com', password: 'password-123' })
    }).then(r => r.json());
    const auth = { Authorization: `Bearer ${signup.token}`, 'Content-Type': 'application/json' };
    await fetch(`${firstBase}/api/pipeline`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ title: 'Why Does Ice Float?', hook: 'Ice is less dense than water.', category: 'Science', format: 'Why?' })
    });
    exported = await fetch(`${firstBase}/api/workspace/export`, { headers: auth }).then(r => r.json());
  } finally { first.close(); }

  // Fresh memory store simulates the serverless demo reset.
  const second = createApp(new MemoryStore()).listen(0);
  const secondBase = `http://127.0.0.1:${second.address().port}`;
  try {
    const health = await fetch(`${secondBase}/api/health`).then(r => r.json());
    assert.equal(health.system.demoMode, true);
    const login = await fetch(`${secondBase}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'reset@example.com', password: 'password-123' })
    });
    assert.equal(login.status, 401);
    assert.equal((await login.json()).code, 'ACCOUNT_NOT_FOUND_DEMO');

    const recreated = await fetch(`${secondBase}/api/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Reset Creator', email: 'reset@example.com', password: 'password-123' })
    }).then(r => r.json());
    const auth = { Authorization: `Bearer ${recreated.token}`, 'Content-Type': 'application/json' };
    const imported = await fetch(`${secondBase}/api/workspace/import`, {
      method: 'POST', headers: auth, body: JSON.stringify(exported)
    }).then(r => r.json());
    assert.equal(imported.restored, true);
    const dashboard = await fetch(`${secondBase}/api/dashboard`, { headers: auth }).then(r => r.json());
    assert.ok(dashboard.pipeline.some(item => item.title === 'Why Does Ice Float?'));
    assert.equal(dashboard.pipeline.length, exported.workspace.pipeline.length);
  } finally { second.close(); }
});
