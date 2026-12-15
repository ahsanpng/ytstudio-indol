// Channel-link loading + Full Auto queue tests. All external services
// (YouTube Data API, RSS, AI provider, render worker, upload) are mocked
// through the injected fetchImpl; nothing here touches the network.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/store.js';
import { encryptToken } from '../src/youtube.js';

const CHANNEL_ID = 'UC1234567890123456789012';
const VIDEOS = [
  { id: 'vidnew', title: 'Newest ocean fact', publishedAt: '2026-03-01T00:00:00Z', views: 50 },
  { id: 'vidmid', title: 'Middle volcano fact', publishedAt: '2026-02-01T00:00:00Z', views: 500 },
  { id: 'vidold', title: 'Oldest desert fact', publishedAt: '2026-01-01T00:00:00Z', views: 100 }
];
const jsonResponse = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json', ...headers }
});
const textResponse = text => new Response(text, { status: 200, headers: { 'Content-Type': 'application/atom+xml' } });

function youtubeApiMock(extra = {}) {
  return async (url, options = {}) => {
    const text = String(url);
    const parsed = new URL(text);
    if (text.includes('googleapis.com/youtube/v3/channels')) {
      return jsonResponse({ items: [{
        id: CHANNEL_ID, snippet: { title: 'Creator Channel' },
        contentDetails: { relatedPlaylists: { uploads: 'UUuploads' } }
      }] });
    }
    if (text.includes('googleapis.com/youtube/v3/playlistItems')) {
      const max = Number(parsed.searchParams.get('maxResults') || 50);
      const start = Number(parsed.searchParams.get('pageToken') || 0);
      const page = VIDEOS.slice(start, start + max);
      return jsonResponse({
        items: page.map(video => ({
          snippet: { title: video.title, description: `${video.title} description`, channelTitle: 'Creator Channel', publishedAt: video.publishedAt, thumbnails: { high: { url: `https://example.com/${video.id}.jpg` } } },
          contentDetails: { videoId: video.id, videoPublishedAt: video.publishedAt }
        })),
        ...(start + max < VIDEOS.length ? { nextPageToken: String(start + max) } : {})
      });
    }
    if (text.includes('googleapis.com/youtube/v3/videos')) {
      const ids = (parsed.searchParams.get('id') || '').split(',');
      return jsonResponse({ items: VIDEOS.filter(v => ids.includes(v.id)).map(video => ({
        id: video.id,
        snippet: { title: video.title, description: `${video.title} description`, channelTitle: 'Creator Channel', channelId: CHANNEL_ID, publishedAt: video.publishedAt, thumbnails: { high: { url: `https://example.com/${video.id}.jpg` } } },
        contentDetails: { duration: 'PT26S' },
        statistics: { viewCount: String(video.views), likeCount: '5', commentCount: '1' }
      })) });
    }
    if (extra.handler) return extra.handler(text, options);
    throw new Error(`Unexpected fetch ${text}`);
  };
}
const rssFeed = entries => `<feed>${entries.map(video => `<entry><yt:videoId>${video.id}</yt:videoId><title>${video.title}</title><published>${video.publishedAt}</published><author><name>Creator Channel</name></author><media:description>${video.title} description</media:description><media:thumbnail url="https://example.com/${video.id}.jpg"/></entry>`).join('')}</feed>`;

async function withServer(run, options = {}) {
  const store = new MemoryStore();
  const server = createApp(store, options).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const signup = await fetch(`${base}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Channel Creator', email: 'channel@example.com', password: 'channel-password-1' })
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

test('channel link load: handle resolution, pagination, dedupe, list search/sort', async () => {
  await withServer(async (base, auth) => {
    const loaded = await json(base, '/api/channels/load', auth, 'POST', {
      url: 'https://www.youtube.com/@creator', limit: 2
    }).then(r => r.json());
    assert.equal(loaded.ok, true);
    assert.equal(loaded.source.accountId, CHANNEL_ID);
    assert.equal(loaded.source.handle, 'creator');
    assert.equal(loaded.count, 2);
    assert.equal(loaded.total, 2);
    assert.equal(loaded.hasMore, true);
    assert.equal(loaded.posts[0].title, 'Newest ocean fact');
    assert.equal(loaded.posts[0].metrics.views, 50);
    assert.equal(loaded.posts[0].metrics.durationSeconds, 26);
    assert.ok(loaded.note && loaded.message);
    const sourceId = loaded.source.id;

    const more = await json(base, `/api/sources/${sourceId}/load-more`, auth, 'POST', {}).then(r => r.json());
    assert.equal(more.added, 1);
    assert.equal(more.total, 3);
    assert.equal(more.hasMore, false);

    // Reload via channel-ID URL: same source, everything deduped.
    const reloaded = await json(base, '/api/channels/load', auth, 'POST', {
      url: `https://www.youtube.com/channel/${CHANNEL_ID}`
    }).then(r => r.json());
    assert.equal(reloaded.source.id, sourceId);
    assert.equal(reloaded.added, 0);
    assert.equal(reloaded.duplicates, 3);
    assert.equal(reloaded.total, 3);

    const oldest = await json(base, `/api/source-posts?sourceId=${sourceId}&sort=oldest`, auth).then(r => r.json());
    assert.deepEqual(oldest.posts.map(p => p.externalId), ['vidold', 'vidmid', 'vidnew']);
    const byViews = await json(base, `/api/source-posts?sourceId=${sourceId}&sort=views`, auth).then(r => r.json());
    assert.equal(byViews.posts[0].externalId, 'vidmid');
    const searched = await json(base, `/api/source-posts?sourceId=${sourceId}&search=volcano`, auth).then(r => r.json());
    assert.equal(searched.total, 1);
    const paged = await json(base, `/api/source-posts?sourceId=${sourceId}&limit=1&offset=1`, auth).then(r => r.json());
    assert.equal(paged.total, 3);
    assert.equal(paged.posts.length, 1);

    // Owner isolation.
    const other = await fetch(`${base}/api/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Other', email: 'other-channel@example.com', password: 'other-password-1' })
    }).then(r => r.json());
    const otherAuth = { Authorization: `Bearer ${other.token}`, 'Content-Type': 'application/json' };
    assert.equal((await json(base, `/api/source-posts?sourceId=${sourceId}`, otherAuth)).status, 404);
    assert.equal((await json(base, `/api/sources/${sourceId}/load-more`, otherAuth, 'POST', {})).status, 404);
    assert.equal((await json(base, `/api/sources/${sourceId}/queue`, otherAuth)).status, 404);
  }, { env: { YOUTUBE_API_KEY: 'test-youtube-key' }, fetchImpl: youtubeApiMock() });
});

test('RSS limited load, handle without key is honest 423, unsupported and TikTok limits', async () => {
  let rssEntries = VIDEOS.slice(1);
  const fetchImpl = async url => {
    if (String(url).includes('feeds/videos.xml')) return textResponse(rssFeed(rssEntries));
    throw new Error(`Unexpected fetch ${url}`);
  };
  await withServer(async (base, auth) => {
    const loaded = await json(base, '/api/channels/load', auth, 'POST', {
      url: `https://www.youtube.com/channel/${CHANNEL_ID}`
    }).then(r => r.json());
    assert.equal(loaded.total, 2);
    assert.equal(loaded.hasMore, false);
    assert.match(loaded.note, /RSS \(limited/);
    assert.match(loaded.note, /YOUTUBE_API_KEY/);

    const handle = await json(base, '/api/channels/load', auth, 'POST', { url: 'https://www.youtube.com/@creator' });
    assert.equal(handle.status, 423);
    assert.match((await handle.json()).error, /YOUTUBE_API_KEY.*channel ID URL/s);

    const unsupported = await json(base, '/api/channels/load', auth, 'POST', { url: 'https://example.com/@creator' });
    assert.equal(unsupported.status, 400);

    const tiktok = await json(base, '/api/channels/load', auth, 'POST', { url: 'https://www.tiktok.com/@creator' })
      .then(r => r.json());
    assert.equal(tiktok.ok, true);
    assert.equal(tiktok.total, 0); // no fake posts
    assert.equal(tiktok.note, 'Account saved.');
    assert.doesNotMatch(tiktok.note, /Research API|token/i);
    assert.equal(tiktok.needsVideoLinks, true);
    assert.equal(tiktok.limited, true);
  }, { env: {}, fetchImpl });
});

test('full auto: oldest-first queue, waiting blockers, fact-check held, new append only', async () => {
  let rssEntries = [VIDEOS[0], VIDEOS[2]]; // newest + oldest
  const aiPackage = topic => ({
    hook: 'Why does this evidence matter?',
    script: Array.from({ length: 62 }, (_, i) => `proof${i}`).join(' ') + '.',
    scenes: Array.from({ length: 11 }, (_, i) => ({
      seconds: 2.4, narration: `Step ${i + 1} explains one verified detail.`,
      visualPrompt: `Original illustration ${i + 1}, no text.`, onScreenText: i === 0 ? 'WHY?' : ''
    })),
    title: `Why ${topic} Matters, Really?`.slice(0, 100),
    description: 'An original explanation.\n#Shorts #ScienceFacts',
    tags: ['science facts', 'shorts'], pinnedComment: 'What surprised you?',
    thumbnailText: 'WHY REALLY?', factCheckQueries: ['reliable source'],
    sourcesNeeded: ['Official source'], safetyNotes: ['Original only.'],
    sourceAttribution: 'Inspired by the linked source post.'
  });
  const fetchImpl = async (url, options = {}) => {
    const text = String(url);
    if (text.includes('feeds/videos.xml')) return textResponse(rssFeed(rssEntries));
    if (text.includes('/chat/completions')) {
      const prompt = JSON.parse(options.body).messages.map(m => m.content).join(' ');
      const topic = prompt.includes('desert') ? 'the desert clue' : 'the ocean clue';
      return jsonResponse({ choices: [{ message: { content: JSON.stringify(aiPackage(topic)) } }] });
    }
    if (text.includes('render.example.com/jobs')) {
      return jsonResponse({ id: 'render-1', fileUrl: 'https://example.com/rendered.mp4' });
    }
    throw new Error(`Unexpected fetch ${text}`);
  };
  await withServer(async (base, auth) => {
    const loaded = await json(base, '/api/channels/load', auth, 'POST', {
      url: `https://www.youtube.com/channel/${CHANNEL_ID}`
    }).then(r => r.json());
    const sourceId = loaded.source.id;

    const enabled = await json(base, `/api/sources/${sourceId}/full-auto`, auth, 'PUT', { enabled: true })
      .then(r => r.json());
    assert.equal(enabled.source.fullAuto, true);
    assert.equal(enabled.counts.queued, 2);
    assert.equal(enabled.nextVideo.externalId, 'vidold'); // oldest first
    assert.ok(enabled.blockers.some(b => /AI provider/.test(b)));
    assert.ok(enabled.blockers.some(b => /Render worker/.test(b)));
    assert.ok(enabled.blockers.some(b => /channel not connected/.test(b)));

    // No AI key: template draft labelled, job waits at ai_done.
    const waiting = await json(base, `/api/sources/${sourceId}/queue/run`, auth, 'POST', {}).then(r => r.json());
    assert.equal(waiting.advanced.postId, enabled.nextVideo.id);
    assert.equal(waiting.advanced.state, 'ai_done');
    assert.match(waiting.advanced.reason, /template draft only \(not AI\)/i);
    assert.equal(waiting.counts.ai_done, 1);
    assert.equal(waiting.counts.queued, 1);

    // Configure AI + render; fact-check gate then holds the item (no sources).
    await json(base, '/api/settings', auth, 'PUT', { aiProvider: 'openai', aiModel: 'test-model' });
    for (const [key, value] of [['AI_API_KEY', 'ai-key-123456'], ['RENDER_WORKER_URL', 'https://render.example.com']]) {
      await json(base, `/api/secrets/${key}`, auth, 'PUT', { value, confirm: true });
    }
    const held = await json(base, `/api/sources/${sourceId}/queue/run`, auth, 'POST', {}).then(r => r.json());
    assert.equal(held.advanced.state, 'held');
    assert.match(held.advanced.reason, /Fact-check gate/);
    assert.equal(held.counts.held, 1);
    assert.equal(held.nextVideo.externalId, 'vidnew'); // queue moves on

    // Re-check appends only the new video; held markers survive reload.
    rssEntries = [VIDEOS[0], VIDEOS[1], VIDEOS[2]];
    const checked = await json(base, `/api/sources/${sourceId}/check`, auth, 'POST', {}).then(r => r.json());
    assert.equal(checked.newPosts, 1);
    const queue = await json(base, `/api/sources/${sourceId}/queue`, auth).then(r => r.json());
    assert.equal(queue.total, 3);
    assert.equal(queue.counts.held, 1);
    assert.equal(queue.counts.queued, 2);
    assert.equal(queue.nextVideo.externalId, 'vidmid'); // appends in date order, held skipped
  }, { env: {}, fetchImpl });
});

test('full auto cron: gates pass -> scheduled -> mock upload posted once', async () => {
  const encryptionKey = 'a'.repeat(64);
  let uploadAttempts = 0;
  const aiPackage = {
    hook: 'Why does this evidence matter?',
    script: Array.from({ length: 62 }, (_, i) => `evidence${i}`).join(' ') + '.',
    scenes: Array.from({ length: 11 }, (_, i) => ({
      seconds: 2.4, narration: `Step ${i + 1} explains one verified detail.`,
      visualPrompt: `Original illustration ${i + 1}, no text.`, onScreenText: i === 0 ? 'WHY?' : ''
    })),
    title: 'Why the Oldest Desert Clue Matters?',
    description: 'An original explanation.\n#Shorts #ScienceFacts',
    tags: ['science facts', 'shorts'], pinnedComment: 'What surprised you?',
    thumbnailText: 'WHY REALLY?', factCheckQueries: ['desert source'],
    sourcesNeeded: ['Official source'], safetyNotes: ['Original only.'],
    sourceAttribution: 'Inspired by the linked source post.'
  };
  const fetchImpl = youtubeApiMock({
    handler: async (text, options = {}) => {
      if (text.includes('/chat/completions')) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify(aiPackage) } }] });
      }
      if (text.includes('render.example.com/jobs')) {
        return jsonResponse({
          id: 'render-1', fileUrl: 'https://example.com/rendered.mp4',
          assetLicences: {
            visuals: 'Original generated illustrations.', music: 'Licensed music, recorded.',
            voice: 'Licensed TTS voice.', fonts: 'Open licensed font.',
            trademarkReview: 'No logos or brand marks.', personLikenessReview: 'No real person imitated.',
            originalAngleConfirmed: true, independentFactCheckConfirmed: true
          }
        });
      }
      if (text.includes('oauth2.googleapis.com/token')) return jsonResponse({ access_token: 'access-token-1' });
      if (text.includes('upload/youtube/v3/videos')) {
        return new Response('{}', { status: 200, headers: { Location: 'https://upload.example.com/session-1' } });
      }
      if (text.includes('upload.example.com/session-1')) {
        uploadAttempts += 1;
        return jsonResponse({ id: 'uploaded123' });
      }
      if (text === 'https://example.com/rendered.mp4') {
        return new Response(Buffer.from('fake-mp4-bytes'), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
      }
      throw new Error(`Unexpected fetch ${text}`);
    }
  });
  const env = {
    YOUTUBE_API_KEY: 'test-youtube-key', AI_API_KEY: 'ai-key-123456',
    RENDER_WORKER_URL: 'https://render.example.com', RENDER_WORKER_SECRET: 'render-secret',
    GOOGLE_CLIENT_ID: 'client.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'client-secret',
    TOKEN_ENCRYPTION_KEY: encryptionKey, MONGODB_URI: 'mongodb://localhost/test',
    CRON_SECRET: 'cron-secret-123'
  };
  await withServer(async (base, auth, signup, store) => {
    await json(base, '/api/settings', auth, 'PUT', {
      aiProvider: 'openai', aiModel: 'test-model', watcherRequireFactCheck: false,
      // Start tomorrow so the first cron cannot upload inside auto-check's
      // 2-hour due window when the suite runs near the 19:00 PKT slot.
      scheduleStartDate: new Date(Date.now() + 24 * 60 * 60 * 1000)
        .toLocaleDateString('en-CA', { timeZone: 'Asia/Karachi' })
    });
    await store.saveYouTubeConnection(signup.user.id, {
      id: 'yt-connection', status: 'connected', channelId: 'UCmine12345678901234567',
      channelTitle: 'My Channel', encryptedRefreshToken: encryptToken('refresh-token', encryptionKey)
    });
    await json(base, '/api/connection', auth, 'PUT', { channelConfirmed: true, testUploadStatus: 'passed' });

    const loaded = await json(base, '/api/channels/load', auth, 'POST', {
      url: 'https://www.youtube.com/@creator', limit: 1
    }).then(r => r.json());
    // Load all three, then enable full auto (oldest first).
    const sourceId = loaded.source.id;
    const enabled = await json(base, `/api/sources/${sourceId}/full-auto`, auth, 'PUT', { enabled: true })
      .then(r => r.json());
    assert.equal(enabled.total, 3);
    assert.equal(enabled.nextVideo.externalId, 'vidold');
    assert.deepEqual(enabled.blockers, []);

    const cron = await fetch(`${base}/api/cron/auto-check`, {
      headers: { Authorization: 'Bearer cron-secret-123' }
    }).then(r => r.json());
    assert.equal(cron.ok, true);
    assert.equal(cron.results[0].fullAuto.advanced[0].results[0].state, 'scheduled');
    let queue = await json(base, `/api/sources/${sourceId}/queue`, auth).then(r => r.json());
    assert.equal(queue.counts.scheduled, 1);
    assert.equal(queue.nextVideo.externalId, 'vidmid');

    // Make the scheduled video due soon; cron uploads it exactly once.
    const data = await store.dashboard(signup.user.id);
    const video = data.videos.find(v => v.status === 'scheduled');
    assert.ok(video.publishAt);
    video.publishAt = new Date(Date.now() + 30 * 60000).toISOString();
    await store.saveVideo(signup.user.id, video);
    const uploadCron = await fetch(`${base}/api/cron/auto-check`, {
      headers: { Authorization: 'Bearer cron-secret-123' }
    }).then(r => r.json());
    assert.equal(uploadCron.results[0].uploaded, 1);
    queue = await json(base, `/api/sources/${sourceId}/queue`, auth).then(r => r.json());
    assert.equal(queue.posted, 1);
    const again = await fetch(`${base}/api/cron/auto-check`, {
      headers: { Authorization: 'Bearer cron-secret-123' }
    }).then(r => r.json());
    assert.equal(again.results[0].uploaded, 0);
    assert.equal(uploadAttempts, 1); // never posts twice
  }, { env, fetchImpl });
});

test('uncertain upload becomes needs_check and is never blind-retried', async () => {
  const encryptionKey = 'b'.repeat(64);
  let uploadAttempts = 0;
  const fetchImpl = async text => {
    const url = String(text);
    if (url.includes('feeds/videos.xml')) return textResponse(rssFeed([VIDEOS[2]]));
    if (url.includes('oauth2.googleapis.com/token')) return jsonResponse({ access_token: 'access-token-1' });
    if (url.includes('upload/youtube/v3/videos')) {
      return new Response('{}', { status: 200, headers: { Location: 'https://upload.example.com/session-9' } });
    }
    if (url.includes('upload.example.com/session-9')) {
      uploadAttempts += 1;
      throw new Error('network dropped mid-upload');
    }
    if (url === 'https://example.com/rendered.mp4') {
      return new Response(Buffer.from('fake-mp4-bytes'), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };
  const env = {
    GOOGLE_CLIENT_ID: 'client.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'client-secret',
    TOKEN_ENCRYPTION_KEY: encryptionKey, MONGODB_URI: 'mongodb://localhost/test'
  };
  await withServer(async (base, auth, signup, store) => {
    await store.saveYouTubeConnection(signup.user.id, {
      id: 'yt-connection', status: 'connected', channelId: 'UCmine12345678901234567',
      encryptedRefreshToken: encryptToken('refresh-token', encryptionKey)
    });
    await json(base, '/api/connection', auth, 'PUT', { channelConfirmed: true, testUploadStatus: 'passed' });
    await json(base, '/api/settings', auth, 'PUT', {
      copyrightAutoApproveMaxRisk: 100, copyrightRequireManualReview: false
    });
    const loaded = await json(base, '/api/channels/load', auth, 'POST', {
      url: `https://www.youtube.com/channel/${CHANNEL_ID}`
    }).then(r => r.json());
    const post = loaded.posts[0];
    const created = await json(base, '/api/videos', auth, 'POST', {
      title: 'Why the Desert Clue Matters?', fileName: 'desert.mp4', privacy: 'private',
      fileUrl: 'https://example.com/rendered.mp4', tags: ['science', 'shorts'],
      description: 'An original explanation of the desert clue with evidence. #Shorts'
    }).then(r => r.json());
    const data = await store.dashboard(signup.user.id);
    const video = data.videos.find(v => v.id === created.video.id);
    Object.assign(video, {
      status: 'scheduled', sourcePostId: post.id,
      publishAt: new Date(Date.now() + 30 * 60000).toISOString()
    });
    await store.saveVideo(signup.user.id, video);

    const first = await json(base, '/api/auto-check', auth, 'POST', { processDue: true }).then(r => r.json());
    assert.equal(first.needsCheck, 1);
    const queue = await json(base, `/api/sources/${loaded.source.id}/queue`, auth).then(r => r.json());
    assert.equal(queue.counts.needs_check, 1);
    const second = await json(base, '/api/auto-check', auth, 'POST', { processDue: true }).then(r => r.json());
    assert.equal(second.processed, 0);
    assert.equal(uploadAttempts, 1); // no blind retry
  }, { env, fetchImpl });
});

test('copyright sourcePostId mode, media X-File-Name header, health message', async () => {
  const fetchImpl = async url => {
    if (String(url).includes('feeds/videos.xml')) return textResponse(rssFeed([VIDEOS[2]]));
    throw new Error(`Unexpected fetch ${url}`);
  };
  await withServer(async (base, auth) => {
    const health = await fetch(`${base}/api/health`).then(r => r.json());
    assert.match(health.message, /Demo mode/);
    const loaded = await json(base, '/api/channels/load', auth, 'POST', {
      url: `https://www.youtube.com/channel/${CHANNEL_ID}`
    }).then(r => r.json());
    const tested = await json(base, '/api/copyright/test', auth, 'POST', {
      sourcePostId: loaded.posts[0].id,
      title: 'Why the Desert Clue Matters?',
      sourceTitle: loaded.posts[0].title,
      sourceUrl: loaded.posts[0].url
    }).then(r => r.json());
    assert.equal(tested.ok, true);
    assert.equal(typeof tested.report.riskScore, 'number');
    assert.ok(tested.report.findings.every(f => f.id && f.label && f.fix));

    // Raw upload with filename only in the URI-encoded header: parsed, then
    // honest 501 because Blob storage is not configured in this test.
    const upload = await fetch(`${base}/api/media/upload`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'video/mp4', 'X-File-Name': encodeURIComponent('my short.mp4') },
      body: Buffer.from('fake-video-bytes')
    });
    assert.equal(upload.status, 501);
    assert.equal((await upload.json()).code, 'STORAGE_NOT_CONFIGURED');
  }, { env: {}, fetchImpl });
});


test('public TikTok account: save without token, bulk video links via oEmbed, dedupe, sort=all default', async () => {
  const fetchImpl = async url => {
    const text = String(url);
    if (text.includes('tiktok.com/oembed')) {
      const target = decodeURIComponent(new URL(text).searchParams.get('url'));
      const id = target.match(/video\/(\d+)/)[1];
      return jsonResponse({
        title: `TikTok fact ${id}`, author_name: 'creator',
        thumbnail_url: `https://example.com/tt${id}.jpg`, provider_name: 'TikTok'
      });
    }
    throw new Error(`Unexpected fetch ${text}`);
  };
  await withServer(async (base, auth) => {
    const loaded = await json(base, '/api/channels/load', auth, 'POST', {
      url: 'https://www.tiktok.com/@creator'
    }).then(r => r.json());
    assert.equal(loaded.ok, true);
    assert.equal(loaded.source.platform, 'tiktok');
    assert.equal(loaded.needsVideoLinks, true);
    assert.equal(loaded.total, 0);
    const sourceId = loaded.source.id;

    const links = [
      'https://www.tiktok.com/@creator/video/111',
      'https://www.tiktok.com/@creator/video/222',
      'https://www.tiktok.com/@creator/video/111'
    ].join('\n');
    const imported = await json(base, '/api/source-posts/import', auth, 'POST', {
      urls: links, sourceId, autoCreateDraft: false
    }).then(r => r.json());
    assert.equal(imported.imported, 2);
    assert.equal(imported.duplicates, 1);
    assert.equal(imported.jobs, 0); // grid-only load
    assert.equal(imported.posts[0].thumbnailUrl, 'https://example.com/tt111.jpg');
    assert.equal(imported.posts[0].author, 'creator');
    assert.equal(imported.posts[0].processingState, 'loaded');

    // Single TikTok video link via Paste channel link also loads.
    const single = await json(base, '/api/channels/load', auth, 'POST', {
      url: 'https://www.tiktok.com/@creator/video/333'
    }).then(r => r.json());
    assert.equal(single.added, 1);
    assert.equal(single.total, 3);
    assert.equal(single.needsVideoLinks, true);

    const all = await json(base, `/api/source-posts?sourceId=${sourceId}`, auth).then(r => r.json());
    assert.equal(all.sort, 'all'); // default shows every loaded video
    assert.equal(all.total, 3);
    assert.equal(all.posts.length, 3);
    assert.equal(all.hasMore, false);
    const pagedAll = await json(base, `/api/source-posts?sourceId=${sourceId}&sort=all&limit=2&offset=0`, auth).then(r => r.json());
    assert.equal(pagedAll.posts.length, 2);
    assert.equal(pagedAll.hasMore, true);
    assert.equal(pagedAll.nextOffset, 2);
    const rest = await json(base, `/api/source-posts?sourceId=${sourceId}&sort=all&limit=2&offset=2`, auth).then(r => r.json());
    assert.equal(rest.posts.length, 1);
    assert.equal(rest.hasMore, false);
    for (const sort of ['newest', 'oldest', 'views']) {
      const res = await json(base, `/api/source-posts?sourceId=${sourceId}&sort=${sort}`, auth).then(r => r.json());
      assert.equal(res.total, 3, sort);
    }
    assert.equal((await json(base, `/api/source-posts?sort=bogus`, auth)).status, 400);
  }, { env: {}, fetchImpl });
});


test('TikTok public profile auto-loads videos; blocked fetch falls back short', async () => {
  const profileHtml = `<html><head></head><body>
    <script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
      __DEFAULT_SCOPE__: { 'webapp.user-detail': { itemList: [
        { id: '7300000000000000001', desc: 'Why the ocean is salty', createTime: 1700000000,
          author: { uniqueId: 'creator' }, stats: { playCount: 900, diggCount: 40, commentCount: 3, shareCount: 2 },
          video: { cover: 'https://example.com/tt1.jpg', duration: 27 } },
        { id: '7300000000000000002', desc: 'Oldest desert fact', createTime: 1600000000,
          author: { uniqueId: 'creator' }, stats: { playCount: 100 },
          video: { cover: 'https://example.com/tt2.jpg', duration: 24 } }
      ] } }
    })}</script></body></html>`;
  let blocked = false;
  const fetchImpl = async url => {
    const text = String(url);
    if (text === 'https://www.tiktok.com/@creator') {
      return blocked
        ? new Response('blocked', { status: 403 })
        : new Response(profileHtml, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (text === 'https://www.tiktok.com/@other') return new Response('blocked', { status: 403 });
    throw new Error(`Unexpected fetch ${text}`);
  };
  await withServer(async (base, auth) => {
    const loaded = await json(base, '/api/channels/load', auth, 'POST', {
      url: 'https://www.tiktok.com/@creator'
    }).then(r => r.json());
    assert.equal(loaded.ok, true);
    assert.equal(loaded.total, 2);
    assert.equal(loaded.added, 2);
    assert.equal(loaded.needsVideoLinks, false);
    assert.equal(loaded.note, 'Loaded 2 videos.');
    const titles = loaded.posts.map(post => post.title).sort();
    assert.deepEqual(titles, ['Oldest desert fact', 'Why the ocean is salty']);
    assert.equal(loaded.posts[0].processingState, 'loaded');
    const views = await json(base, `/api/source-posts?sourceId=${loaded.source.id}&sort=views`, auth)
      .then(r => r.json());
    assert.equal(views.posts[0].metrics.views, 900);

    // Re-load dedupes; blocked profile falls back silently with short copy.
    blocked = true;
    const again = await json(base, '/api/channels/load', auth, 'POST', {
      url: 'https://www.tiktok.com/@creator'
    }).then(r => r.json());
    assert.equal(again.total, 2);
    assert.equal(again.added, 0);
    const other = await json(base, '/api/channels/load', auth, 'POST', {
      url: 'https://www.tiktok.com/@other'
    }).then(r => r.json());
    assert.equal(other.ok, true);
    assert.equal(other.total, 0); // no fake videos
    assert.equal(other.needsVideoLinks, true);
    assert.equal(other.note, 'Account saved.');
    assert.doesNotMatch(other.note, /Research API|token/i);
  }, { env: {}, fetchImpl });
});
