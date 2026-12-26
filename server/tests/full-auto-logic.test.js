// Full Auto logic: one press queues all oldest-first with slots; restart
// never duplicates; new videos append after the last slot; pause stops
// queueing; summary counts are correct.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/store.js';

async function withServer(run, options = {}) {
  const store = new MemoryStore();
  const server = createApp(store, options).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const signup = await fetch(`${base}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Creator', email: 'auto@example.com', password: 'creator-password-1' })
  }).then(res => res.json());
  const auth = { Authorization: `Bearer ${signup.token}`, 'Content-Type': 'application/json' };
  try { await run(base, auth, store); } finally { server.close(); }
}
const json = (base, path, auth, method = 'GET', body) => fetch(`${base}${path}`, {
  method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body)
});

test('full auto: start queues all oldest-first, restart no dupes, new appends, pause stops', async () => {
  const item = (id, desc, createTime) => ({
    id, desc, createTime, author: { uniqueId: 'creator' },
    stats: { playCount: 100, diggCount: 5 },
    video: { cover: 'https://example.com/x.jpg', duration: 20 }
  });
  let items = [
    item('7300000000000000011', 'Newest fact', 1800000000),
    item('7300000000000000012', 'Oldest fact', 1600000000),
    item('7300000000000000013', 'Middle fact', 1700000000)
  ];
  const fetchImpl = async url => {
    if (String(url) === 'https://www.tiktok.com/@creator') {
      const html = `<html><body><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
        __DEFAULT_SCOPE__: { 'webapp.user-detail': { itemList: items } }
      })}</script></body></html>`;
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };
  await withServer(async (base, auth) => {
    // One press: link + defaults. Everything queues with slots.
    const started = await json(base, '/api/full-auto/start', auth, 'POST', {
      url: 'https://www.tiktok.com/@creator', perDay: 1, time: '19:00',
      timezone: 'Asia/Karachi', route: 'extension', runNow: false
    }).then(r => r.json());
    assert.equal(started.enabled, true);
    assert.equal(started.watching, true);
    assert.equal(started.totalVideos, 3);
    assert.equal(started.queued, 3);
    assert.equal(started.done, 0);
    assert.equal(started.config.perDay, 1);
    assert.equal(started.config.time, '19:00');
    assert.ok(started.nextUploadAt);
    const sourceId = started.sourceId;

    const queue = await json(base, '/api/queue', auth).then(r => r.json());
    assert.equal(queue.total, 3);
    // Oldest video gets the earliest slot, one per day.
    const byTitle = Object.fromEntries(queue.items.map(entry => [entry.sourceTitle, entry.plannedAt]));
    assert.ok(byTitle['Oldest fact'] < byTitle['Middle fact']);
    assert.ok(byTitle['Middle fact'] < byTitle['Newest fact']);
    const dayMs = 24 * 60 * 60 * 1000;
    assert.equal(new Date(byTitle['Middle fact']) - new Date(byTitle['Oldest fact']), dayMs);
    assert.equal(started.nextUploadAt, byTitle['Oldest fact']);
    assert.equal(started.lastSlotAt, byTitle['Newest fact']);

    // Re-start: idempotent, no duplicates, slots unchanged.
    const restarted = await json(base, '/api/full-auto/start', auth, 'POST', {
      sourceId, perDay: 1, time: '19:00', timezone: 'Asia/Karachi', runNow: false
    }).then(r => r.json());
    assert.equal(restarted.queued, 3);
    assert.equal(restarted.queuedNow, 0);
    const queue2 = await json(base, '/api/queue', auth).then(r => r.json());
    assert.equal(queue2.total, 3);
    assert.deepEqual(
      Object.fromEntries(queue2.items.map(entry => [entry.sourceTitle, entry.plannedAt])), byTitle);

    // New video on the account: check appends it after the last slot.
    items = [item('7300000000000000014', 'Brand new fact', 1900000000), ...items];
    const checked = await json(base, `/api/sources/${sourceId}/check`, auth, 'POST', {})
      .then(r => r.json());
    assert.equal(checked.newPosts, 1);
    const queue3 = await json(base, '/api/queue', auth).then(r => r.json());
    assert.equal(queue3.total, 4);
    const appended = queue3.items.find(entry => entry.sourceTitle === 'Brand new fact');
    assert.equal(new Date(appended.plannedAt) - new Date(byTitle['Newest fact']), dayMs);

    // Summary endpoint counts.
    const list = await json(base, '/api/full-auto', auth).then(r => r.json());
    assert.equal(list.accounts.length, 1);
    assert.equal(list.accounts[0].totalVideos, 4);
    assert.equal(list.accounts[0].queued, 4);
    assert.equal(list.accounts[0].done, 0);

    // Pause: a further new video is saved but NOT queued.
    const paused = await json(base, `/api/sources/${sourceId}/full-auto/pause`, auth, 'POST', {})
      .then(r => r.json());
    assert.equal(paused.paused, true);
    assert.equal(paused.watching, false);
    items = [item('7300000000000000015', 'While paused fact', 2000000000), ...items];
    await json(base, `/api/sources/${sourceId}/check`, auth, 'POST', {});
    const queue4 = await json(base, '/api/queue', auth).then(r => r.json());
    assert.equal(queue4.total, 4);
    assert.ok(!queue4.items.some(entry => entry.sourceTitle === 'While paused fact'));

    // Resume: the waiting video queues after the previous last slot.
    const resumed = await json(base, `/api/sources/${sourceId}/full-auto/resume`, auth, 'POST',
      { runNow: false }).then(r => r.json());
    assert.equal(resumed.paused, false);
    assert.equal(resumed.queued, 5);
    const queue5 = await json(base, '/api/queue', auth).then(r => r.json());
    const late = queue5.items.find(entry => entry.sourceTitle === 'While paused fact');
    assert.equal(new Date(late.plannedAt) - new Date(appended.plannedAt), dayMs);

    // Watch toggle off: new videos save but do not queue.
    await json(base, `/api/sources/${sourceId}/full-auto/watch`, auth, 'POST', { watchNew: false });
    items = [item('7300000000000000016', 'Unwatched fact', 2100000000), ...items];
    await json(base, `/api/sources/${sourceId}/check`, auth, 'POST', {});
    const queue6 = await json(base, '/api/queue', auth).then(r => r.json());
    assert.equal(queue6.total, 5);
  }, { env: {}, fetchImpl });
});
