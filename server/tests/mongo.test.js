// Real-MongoDB regression tests. Skipped unless YTSTUDIO_MONGO_TEST_URI is
// set, so `npm test` never needs network or a database:
//   YTSTUDIO_MONGO_TEST_URI=mongodb://127.0.0.1:27017/ytstudio_test npm test
// (mongodb-memory-server in a scratch harness can provide that URI.)
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

const uri = process.env.YTSTUDIO_MONGO_TEST_URI;

test('real MongoDB: signup, seed labels, delete-all, restart login', { skip: !uri && 'YTSTUDIO_MONGO_TEST_URI not set' }, async () => {
  const mongoose = (await import('mongoose')).default;
  const { createApp } = await import('../src/app.js');
  const { MongoStore } = await import('../src/store.js');
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  const env = {
    ...process.env, MONGODB_URI: uri,
    TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex')
  };
  const email = `mongo-audit-${Date.now()}@example.com`;
  const password = 'mongo-audit-pass-1';
  let server;
  try {
    server = createApp(new MongoStore(), { env }).listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    const health = await fetch(`${base}/api/health`).then(r => r.json());
    assert.equal(health.system.demoMode, false);
    assert.equal(health.system.mongoConfigured, true);

    const signup = await fetch(`${base}/api/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Mongo Audit', email, password })
    }).then(r => r.json());
    const auth = { Authorization: `Bearer ${signup.token}`, 'Content-Type': 'application/json' };
    const dash = await fetch(`${base}/api/dashboard`, { headers: auth }).then(r => r.json());
    assert.equal(dash.videos.length, 1);
    assert.equal(dash.videos[0].status, 'draft');
    assert.equal(dash.pipeline.length, 1);
    // Starter labels and the settings singleton id must survive Mongo.
    assert.equal(dash.pipeline[0].origin, 'starter');
    assert.equal(dash.settings.id, 'settings');

    await fetch(`${base}/api/settings`, {
      method: 'PUT', headers: auth, body: JSON.stringify({ dailyTime: '20:30' })
    });
    // Deleting every video must not resurrect the seed or break the dashboard.
    for (const video of dash.videos) {
      const res = await fetch(`${base}/api/videos/${video.id}`, { method: 'DELETE', headers: auth });
      assert.equal(res.status, 200);
    }
    const empty = await fetch(`${base}/api/dashboard`, { headers: auth });
    assert.equal(empty.status, 200);
    assert.equal((await empty.json()).videos.length, 0);
    server.close();

    // Simulated restart: a brand-new app/store against the same database.
    server = createApp(new MongoStore(), { env }).listen(0);
    const base2 = `http://127.0.0.1:${server.address().port}`;
    const login = await fetch(`${base2}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    assert.equal(login.status, 200);
    const { token } = await login.json();
    const dash2 = await fetch(`${base2}/api/dashboard`, {
      headers: { Authorization: `Bearer ${token}` }
    }).then(r => r.json());
    assert.equal(dash2.settings.dailyTime, '20:30');
    assert.equal(dash2.pipeline.length, 1);
    const wrong = await fetch(`${base2}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'wrong-password' })
    });
    assert.equal(wrong.status, 401);
  } finally {
    server?.close();
    await mongoose.disconnect();
  }
});
