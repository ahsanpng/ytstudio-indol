// Six-step system: load -> save -> generate route -> copyright -> schedule -> upload.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/store.js';
import { generationRouteInfo, resolveGenerationRoute } from '../src/aivideo.js';

async function withServer(run, options = {}) {
  const store = new MemoryStore();
  const server = createApp(store, options).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const signup = await fetch(`${base}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Creator', email: 'six@example.com', password: 'creator-password-1' })
  }).then(res => res.json());
  const auth = { Authorization: `Bearer ${signup.token}`, 'Content-Type': 'application/json' };
  try { await run(base, auth, store); } finally { server.close(); }
}
const json = (base, path, auth, method = 'GET', body) => fetch(`${base}${path}`, {
  method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body)
});

test('generation route: extension default, AI API when chosen or legacy provider', () => {
  assert.equal(resolveGenerationRoute({}, {}), 'extension');
  assert.equal(resolveGenerationRoute({ generationRoute: 'ai_api' }, {}), 'ai_api');
  assert.equal(resolveGenerationRoute({ generationRoute: 'extension', aiVideoProvider: 'runway' },
    { AI_VIDEO_API_KEY: 'k' }), 'extension');
  assert.equal(resolveGenerationRoute({ aiVideoProvider: 'runway' }, { AI_VIDEO_API_KEY: 'k' }), 'ai_api');
  const info = generationRouteInfo({ generationRoute: 'ai_api', aiVideoProvider: 'runway' }, {});
  assert.equal(info.ready, false);
  assert.match(info.waitReason, /AI video key/);
  assert.equal(generationRouteInfo({}, {}, true).ready, true);
});

test('saved videos: all sorts, search, state filter and counts; queue + home', async () => {
  const items = [
    { id: '7300000000000000001', desc: 'Alpha ocean fact', createTime: 1700000000,
      author: { uniqueId: 'creator' }, stats: { playCount: 900, diggCount: 40 },
      video: { cover: 'https://example.com/a.jpg', duration: 27 } },
    { id: '7300000000000000002', desc: 'Beta desert fact', createTime: 1600000000,
      author: { uniqueId: 'creator' }, stats: { playCount: 100, diggCount: 90 },
      video: { cover: 'https://example.com/b.jpg', duration: 60 } },
    { id: '7300000000000000003', desc: 'Gamma volcano fact', createTime: 1800000000,
      author: { uniqueId: 'creator' }, stats: { playCount: 500, diggCount: 10 },
      video: { cover: 'https://example.com/c.jpg', duration: 12 } }
  ];
  const profileHtml = `<html><body><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
    __DEFAULT_SCOPE__: { 'webapp.user-detail': { itemList: items } }
  })}</script></body></html>`;
  const fetchImpl = async url => {
    if (String(url) === 'https://www.tiktok.com/@creator') {
      return new Response(profileHtml, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };
  await withServer(async (base, auth) => {
    const loaded = await json(base, '/api/channels/load', auth, 'POST', {
      url: 'https://www.tiktok.com/@creator'
    }).then(r => r.json());
    assert.equal(loaded.total, 3);
    const sourceId = loaded.source.id;
    const titles = async query => {
      const data = await json(base, `/api/source-posts?sourceId=${sourceId}&${query}`, auth).then(r => r.json());
      return data;
    };
    assert.equal((await titles('sort=views')).posts[0].title, 'Alpha ocean fact');
    assert.equal((await titles('sort=least_views')).posts[0].title, 'Beta desert fact');
    assert.equal((await titles('sort=longest')).posts[0].title, 'Beta desert fact');
    assert.equal((await titles('sort=shortest')).posts[0].title, 'Gamma volcano fact');
    assert.equal((await titles('sort=most_liked')).posts[0].title, 'Beta desert fact');
    assert.equal((await titles('sort=newest')).posts[0].title, 'Gamma volcano fact');
    assert.equal((await titles('sort=oldest')).posts[0].title, 'Beta desert fact');
    const searched = await titles('search=volcano');
    assert.equal(searched.total, 1);
    assert.deepEqual(searched.counts, { all: 3, new: 3, queued: 0, done: 0 });
    assert.equal(searched.posts[0].savedState, 'new');
    assert.equal(searched.posts[0].durationSeconds, 12);
    assert.equal((await json(base, `/api/source-posts?sourceId=${sourceId}&state=bogus`, auth)).status, 400);

    // Schedule one saved video: state becomes queued, queue shows the plan.
    const alpha = (await titles('search=alpha')).posts[0];
    const plan = await json(base, `/api/sources/${sourceId}/schedule-plan`, auth, 'POST', {
      postIds: [alpha.id], perDay: 1, startDate: '2027-01-01', times: ['19:00'],
      timezone: 'Asia/Karachi', runNow: false
    }).then(r => r.json());
    assert.equal(plan.planned, 1);
    const queued = await titles('state=queued');
    assert.equal(queued.total, 1);
    assert.deepEqual(queued.counts, { all: 3, new: 2, queued: 1, done: 0 });

    const queue = await json(base, '/api/queue', auth).then(r => r.json());
    assert.equal(queue.total, 1);
    assert.equal(queue.items[0].plannedAt, '2027-01-01T14:00:00.000Z');
    assert.equal(queue.items[0].copyright.score, null); // not checked yet, honest
    assert.equal(queue.generationRoute.route, 'extension');
    assert.ok(queue.blockers.some(text => /YouTube channel not connected/.test(text)));

    const home = await json(base, '/api/home', auth).then(r => r.json());
    assert.equal(home.accounts, 1);
    assert.equal(home.savedVideos, 3);
    assert.equal(home.inQueue, 1);
    assert.equal(home.channelConnected, false);

    // Route selector persists; bad route rejected.
    const bad = await json(base, '/api/settings', auth, 'PUT', { generationRoute: 'bogus' });
    assert.equal(bad.status, 400);
    const good = await json(base, '/api/settings', auth, 'PUT', {
      generationRoute: 'ai_api', aiVideoProvider: 'runway'
    }).then(r => r.json());
    assert.equal(good.settings.generationRoute, 'ai_api');
    const queue2 = await json(base, '/api/queue', auth).then(r => r.json());
    assert.equal(queue2.generationRoute.route, 'ai_api');
    assert.equal(queue2.generationRoute.ready, false);
    assert.ok(queue2.blockers.some(text => /AI video key/.test(text)));
  }, { env: {}, fetchImpl });
});
