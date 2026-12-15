// Regression tests for the 2026-12-15 backend + real-MongoDB audit.
// Each test names the bug it guards. Memory store here; the env-gated
// mongo.test.js covers the same paths against a real MongoDB.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/store.js';
import { assignSlots, slotForDay, validateVideo } from '../src/utils.js';
import { prepareWorkspaceImport } from '../src/workspace.js';

async function withServer(run, options = {}) {
  const server = createApp(new MemoryStore(), options).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const signup = await fetch(`${base}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Audit Creator', email: 'audit@example.com', password: 'audit-password-1' })
  }).then(res => res.json());
  const auth = { Authorization: `Bearer ${signup.token}`, 'Content-Type': 'application/json' };
  try {
    await run(base, auth, signup);
  } finally {
    server.close();
  }
}
const json = (base, path, auth, method = 'GET', body) => fetch(`${base}${path}`, {
  method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body)
});

test('uploaded video metadata edit is exempt from creation-time publish rules', async () => {
  // Unit: past publishAt + public privacy is legitimate once uploaded.
  const uploaded = validateVideo({
    title: 'Why Do We Say OK?', privacy: 'public', status: 'uploaded',
    publishAt: new Date(Date.now() - 86400000).toISOString(), tags: []
  });
  assert.equal(uploaded.privacy, 'public');
  // Drafts/scheduled keep the strict rules.
  assert.throws(() => validateVideo({
    title: 'Draft', privacy: 'public', status: 'draft',
    publishAt: new Date(Date.now() + 86400000).toISOString(), tags: []
  }), /start private/);
  assert.throws(() => validateVideo({
    title: 'Draft', privacy: 'private', status: 'scheduled',
    publishAt: new Date(Date.now() - 86400000).toISOString(), tags: []
  }), /in the future/);

  await withServer(async (base, auth) => {
    const created = await json(base, '/api/videos', auth, 'POST', {
      title: 'Why Is the Sky Blue?', fileName: 'sky.mp4', privacy: 'private', tags: ['shorts']
    }).then(r => r.json());
    const id = created.video.id;
    const result = await json(base, `/api/videos/${id}/result`, auth, 'POST', {
      status: 'uploaded', youtubeId: 'abc123XYZ09', youtubeUrl: 'https://www.youtube.com/watch?v=abc123XYZ09'
    });
    assert.equal(result.status, 200);
    // Simulate the video having gone public after its scheduled slot passed,
    // then edit only metadata (what the client now sends).
    const dash = await json(base, '/api/dashboard', auth).then(r => r.json());
    const stored = dash.videos.find(v => v.id === id);
    assert.equal(stored.status, 'uploaded');
    const edit = await json(base, `/api/videos/${id}`, auth, 'PUT', {
      title: 'Why Is the Sky Blue, Really?', privacy: 'public',
      publishAt: new Date(Date.now() - 3600000).toISOString()
    });
    assert.equal(edit.status, 200);
    const edited = await edit.json();
    assert.equal(edited.video.title, 'Why Is the Sky Blue, Really?');
    // Export pack for an uploaded video must not throw either.
    const pack = await json(base, `/api/videos/${id}/export`, auth);
    assert.equal(pack.status, 200);
  });
});

test('schedule-preview label uses the computation timezone, not hardcoded Karachi', async () => {
  await withServer(async (base, auth) => {
    const dash = await json(base, '/api/dashboard', auth).then(r => r.json());
    const ids = [dash.videos[0].id];
    const preview = await json(base, '/api/videos/schedule-preview', auth, 'POST', {
      ids, rules: { dailyTime: '19:00', timezone: 'America/New_York', postsPerDay: 1 }
    }).then(r => r.json());
    // 19:00 in New York must be labelled 19:00 (Karachi would show 05:00 next day).
    assert.match(preview.preview[0].label, /19:00/);
    const karachi = await json(base, '/api/videos/schedule-preview', auth, 'POST', {
      ids, rules: { dailyTime: '19:00', timezone: 'Asia/Karachi', postsPerDay: 1 }
    }).then(r => r.json());
    assert.match(karachi.preview[0].label, /19:00/);
    assert.notEqual(preview.preview[0].publishAt, karachi.preview[0].publishAt);
  });
});

test('slot math is DST-correct and startDate honours the workspace timezone', () => {
  // 2026-03-08 is the US spring-forward day: 19:00 EDT = 23:00 UTC.
  const slot = slotForDay(1, '19:00', new Date('2026-03-07T12:00:00Z'), 'America/New_York');
  assert.equal(slot.toISOString(), '2026-03-08T23:00:00.000Z');
  const slots = assignSlots([], 1, {
    dailyTime: '19:00', timezone: 'America/New_York', startDate: '2026-12-20'
  }, new Date('2026-12-15T12:00:00Z'));
  assert.equal(slots[0], '2026-12-21T00:00:00.000Z'); // 19:00 EST on Dec 20.
});

test('malformed cookie returns 401 instead of crashing the server', async () => {
  await withServer(async base => {
    const res = await fetch(`${base}/api/dashboard`, {
      headers: { Cookie: 'ytstudio_session=%E0%A4%A' }
    });
    assert.equal(res.status, 401);
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
  });
});

test('editing a video into a duplicate reference is a friendly 409', async () => {
  await withServer(async (base, auth) => {
    const one = await json(base, '/api/videos', auth, 'POST', {
      title: 'Collision One?', fileName: 'same.mp4', privacy: 'private'
    }).then(r => r.json());
    const two = await json(base, '/api/videos', auth, 'POST', {
      title: 'Collision Two?', fileName: 'other.mp4', privacy: 'private'
    }).then(r => r.json());
    const res = await json(base, `/api/videos/${two.video.id}`, auth, 'PUT', {
      title: 'Collision One?', fileName: 'same.mp4'
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.match(body.error, /already has this title/);
    assert.doesNotMatch(body.error, /E11000/);
    assert.ok(one.video.id);
  });
});

test('workspace import with duplicate ids dedupes instead of failing mid-restore', () => {
  const prepared = prepareWorkspaceImport({
    version: 1,
    workspace: {
      settings: { dailyTime: '19:00', timezone: 'Asia/Karachi' },
      videos: [
        { id: 'dup-1', title: 'First Dup Video', reference: 'ref-a', status: 'draft', privacy: 'private' },
        { id: 'dup-1', title: 'Second Dup Video', reference: 'ref-b', status: 'draft', privacy: 'private' }
      ],
      pipeline: [], sources: [], sourcePosts: [], aiJobs: [], events: []
    }
  }, 'user-test');
  assert.equal(prepared.workspace.videos.length, 2);
  assert.notEqual(prepared.workspace.videos[0].id, prepared.workspace.videos[1].id);
  assert.ok(prepared.skipped.some(note => /duplicate/.test(note)));
});

test('deleting every video leaves a working empty dashboard', async () => {
  await withServer(async (base, auth) => {
    const dash = await json(base, '/api/dashboard', auth).then(r => r.json());
    for (const video of dash.videos) {
      const res = await json(base, `/api/videos/${video.id}`, auth, 'DELETE');
      assert.equal(res.status, 200);
    }
    const after = await json(base, '/api/dashboard', auth);
    assert.equal(after.status, 200);
    const body = await after.json();
    assert.equal(body.videos.length, 0);
    assert.equal(body.settings.id, 'settings');
  });
});

test('dailyTime 99:99 is rejected', async () => {
  await withServer(async (base, auth) => {
    const res = await json(base, '/api/settings', auth, 'PUT', { dailyTime: '99:99' });
    assert.equal(res.status, 400);
  });
});

test('demoMode reflects the live store, not a MONGODB_URI value', async () => {
  await withServer(async base => {
    const health = await fetch(`${base}/api/health`).then(r => r.json());
    assert.equal(health.system.demoMode, true);
    assert.equal(health.system.mongoConfigured, false);
  }, { env: { ...process.env, MONGODB_URI: 'mongodb://not-actually-connected' } });
});

test('TOKEN_ENCRYPTION_KEY replacement is refused while the env key takes precedence', async () => {
  await withServer(async (base, auth) => {
    const res = await json(base, '/api/secrets/TOKEN_ENCRYPTION_KEY', auth, 'PUT', {
      value: 'b'.repeat(64), confirm: true
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /takes precedence/);
  }, { env: { ...process.env, TOKEN_ENCRYPTION_KEY: 'a'.repeat(64) } });
});

test('adding the same watched source twice returns the existing source', async () => {
  await withServer(async (base, auth) => {
    const first = await json(base, '/api/sources', auth, 'POST', {
      platform: 'youtube', handle: '@FactsChannel'
    });
    assert.equal(first.status, 201);
    const second = await json(base, '/api/sources', auth, 'POST', {
      platform: 'youtube', handle: 'FactsChannel'
    }).then(r => r.json());
    assert.equal(second.alreadyExists, true);
    const watcher = await json(base, '/api/watcher', auth).then(r => r.json());
    assert.equal(watcher.sources.length, 1);
  });
});

test('pipeline delete of a missing item is 404', async () => {
  await withServer(async (base, auth) => {
    const res = await json(base, '/api/pipeline/nope-not-real', auth, 'DELETE');
    assert.equal(res.status, 404);
  });
});

test('frontend routes exist: auth-required is 401, missing resource is a clear JSON 404', async () => {
  await withServer(async (base, auth) => {
    // Every route the frontend calls: unauthenticated must be 401 (never a
    // bare 404), except the deliberately public health/cron/callback routes.
    const protectedRoutes = [
      ['GET', '/api/dashboard'], ['GET', '/api/workspace/export'],
      ['POST', '/api/workspace/import'], ['GET', '/api/secrets'],
      ['POST', '/api/secrets/AI_API_KEY/test'], ['GET', '/api/watcher'],
      ['POST', '/api/sources/check-all'], ['POST', '/api/sources/nope/check'],
      ['POST', '/api/videos/nope/copyright-check'],
      ['POST', '/api/ai-jobs/nope/copyright-check'],
      ['POST', '/api/videos/schedule-preview'], ['POST', '/api/videos/auto-schedule'],
      ['POST', '/api/videos/bulk'], ['POST', '/api/auto-check'],
      ['GET', '/api/youtube/connect'], ['GET', '/api/youtube/status'],
      ['POST', '/api/videos/nope/upload'], ['POST', '/api/blob/upload'],
      ['GET', '/api/auth/me'], ['GET', '/api/system']
    ];
    for (const [method, path] of protectedRoutes) {
      const res = await fetch(`${base}${path}`, {
        method, headers: { 'Content-Type': 'application/json' },
        body: method === 'GET' ? undefined : '{}'
      });
      assert.equal(res.status, 401, `${method} ${path} unauthenticated should be 401, got ${res.status}`);
      const body = await res.json();
      assert.equal(body.authRequired, true, `${method} ${path} should carry authRequired`);
    }
    // Public routes behave honestly without a session.
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
    assert.equal((await fetch(`${base}/api/cron/auto-check`)).status, 401);
    assert.equal((await fetch(`${base}/api/cron/auto-check`, {
      headers: { Authorization: 'Bearer wrong' }
    })).status, 401);

    // Authenticated: routes exist; truly-missing resources get a clear
    // JSON 404 message (never Express HTML, never a fake auth error).
    const missing = [
      ['POST', '/api/sources/nope/check', /Source account not found/],
      ['POST', '/api/videos/nope/copyright-check', /Video not found/],
      ['POST', '/api/ai-jobs/nope/copyright-check', /AI job not found/],
      ['POST', '/api/videos/nope/upload', /Video not found/]
    ];
    for (const [method, path, pattern] of missing) {
      const res = await json(base, path, auth, method, {});
      assert.equal(res.status, 404, `${method} ${path}`);
      const body = await res.json();
      assert.match(body.error, pattern);
      assert.equal(body.authRequired, undefined);
    }
    const okRoutes = [
      ['GET', '/api/workspace/export', 200], ['GET', '/api/watcher', 200],
      ['POST', '/api/sources/check-all', 200], ['POST', '/api/auto-check', 200],
      ['GET', '/api/youtube/status', 200], ['GET', '/api/auth/me', 200]
    ];
    for (const [method, path, expected] of okRoutes) {
      const res = await json(base, path, auth, method, method === 'GET' ? undefined : {});
      assert.equal(res.status, expected, `${method} ${path}`);
    }
    // YouTube connect without config: honest 400 naming what is missing.
    const connect = await json(base, '/api/youtube/connect', auth);
    assert.ok([200, 400].includes(connect.status));
    if (connect.status === 400) assert.match((await connect.json()).error, /Cannot connect yet/);
    // Blob upload without token: honest 400, not 404/403.
    const blob = await json(base, '/api/blob/upload', auth, 'POST', {});
    assert.equal(blob.status, 400);
    assert.match((await blob.json()).error, /Blob is not configured/);
    // Secrets test for an unconfigured key: clear 400.
    const secretTest = await json(base, '/api/secrets/AI_API_KEY/test', auth, 'POST', {});
    assert.equal(secretTest.status, 400);
    // Unknown API route: JSON 404 with a clear message when authenticated,
    // 401 when not (auth loss is never disguised as a missing route).
    const unknown = await json(base, '/api/does-not-exist', auth);
    assert.equal(unknown.status, 404);
    assert.match((await unknown.json()).error, /No such API route: GET \/api\/does-not-exist/);
    const unknownAnon = await fetch(`${base}/api/does-not-exist`);
    assert.equal(unknownAnon.status, 401);
    // Malformed JSON body: JSON 400, not HTML.
    const badJson = await fetch(`${base}/api/videos`, {
      method: 'POST', headers: auth, body: '{not json'
    });
    assert.equal(badJson.status, 400);
    assert.match((await badJson.json()).error, /not valid JSON/);
  });
});

test('session cookie flags, sliding renewal, and clean 401 semantics', async () => {
  const server = createApp(new MemoryStore(), {
    env: { ...process.env, VERCEL: '1' }
  }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ name: 'Session User', email: 'session@example.com', password: 'session-pass-1' })
    });
    assert.equal(signup.status, 201);
    const cookieHeader = signup.headers.get('set-cookie') || '';
    assert.match(cookieHeader, /ytstudio_session=/);
    assert.match(cookieHeader, /HttpOnly/);
    assert.match(cookieHeader, /Path=\//);
    assert.match(cookieHeader, /SameSite=Lax/);
    assert.match(cookieHeader, /Max-Age=604800/);
    assert.match(cookieHeader, /Expires=/);
    assert.match(cookieHeader, /Secure/); // Vercel HTTPS deployment.
    const cookie = cookieHeader.split(';')[0];

    // Cookie-authenticated request works; health does not invalidate it.
    assert.equal((await fetch(`${base}/api/health`, { headers: { Cookie: cookie } })).status, 200);
    const me = await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } });
    assert.equal(me.status, 200);
    // Fresh session (>6 days left): no renewal cookie churn.
    assert.equal(me.headers.get('set-cookie'), null);

    // Cookie mutation with the CSRF header succeeds; without it, 403 (not 401).
    const csrf = await fetch(`${base}/api/settings`, {
      method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dailyTime: '20:00' })
    });
    assert.equal(csrf.status, 403);
    const okPut = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-requested-with': 'ytstudio' },
      body: JSON.stringify({ dailyTime: '20:00' })
    });
    assert.equal(okPut.status, 200);

    // Wrong-password login is 401 WITHOUT authRequired (must not be treated
    // as session loss by the client).
    const wrong = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'session@example.com', password: 'wrong-password' })
    });
    assert.equal(wrong.status, 401);
    assert.equal((await wrong.json()).authRequired, undefined);

    // Logout really ends the session; reuse is a clean 401 + authRequired.
    await fetch(`${base}/api/auth/logout`, {
      method: 'POST', headers: { Cookie: cookie, 'x-requested-with': 'ytstudio' }
    });
    const after = await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } });
    assert.equal(after.status, 401);
    assert.equal((await after.json()).authRequired, true);
  } finally {
    server.close();
  }
});

test('new users are not seeded a starter idea system', async () => {
  await withServer(async (base, auth) => {
    const dash = await json(base, '/api/dashboard', auth).then(r => r.json());
    assert.equal(dash.pipeline.length, 1);
    assert.equal(dash.pipeline[0].videoId, dash.videos[0].id);
    assert.equal(dash.videos[0].status, 'draft');
    // Existing pipeline data still round-trips through export/import.
    const exported = await json(base, '/api/workspace/export', auth).then(r => r.json());
    const imported = await json(base, '/api/workspace/import', auth, 'POST', exported);
    assert.equal(imported.status, 200);
    assert.equal((await imported.json()).counts.pipeline, 1);
  });
});

test('stale-selection endpoints answer 400 with a clear message, not 404', async () => {
  await withServer(async (base, auth) => {
    const cases = [
      ['/api/videos/schedule-preview', { ids: ['stale-id'] }, /Select at least one video/],
      ['/api/videos/auto-schedule', { ids: ['stale-id'], approve: true }, /Select at least one video/],
      ['/api/videos/export', { ids: ['stale-id'] }, /No videos found to export/],
      ['/api/calendar/fill', { videoId: 'stale-id' }, /No draft is available/]
    ];
    for (const [path, body, pattern] of cases) {
      const res = await json(base, path, auth, 'POST', body);
      assert.equal(res.status, 400, path);
      assert.match((await res.json()).error, pattern);
    }
  });
});

test('workspace import sanitizes URL-unsafe ids', () => {
  const prepared = prepareWorkspaceImport({
    version: 1,
    workspace: {
      settings: {},
      videos: [{ id: 'a/b c?d#e', title: 'Unsafe Id Video', reference: 'ref-x', status: 'draft', privacy: 'private' }],
      pipeline: [], sources: [], sourcePosts: [], aiJobs: [], events: []
    }
  }, 'user-test');
  assert.match(prepared.workspace.videos[0].id, /^[A-Za-z0-9._-]+$/);
});

test('sliding renewal extends an ageing session instead of logging the user out', async () => {
  const store = new MemoryStore();
  const server = createApp(store).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Renew User', email: 'renew@example.com', password: 'renew-pass-1' })
    });
    const cookie = (signup.headers.get('set-cookie') || '').split(';')[0];
    // Age the session to 2 days remaining (5 days since login).
    const [session] = [...store.sessions.values()];
    session.expiresAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    const me = await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } });
    assert.equal(me.status, 200);
    assert.match(me.headers.get('set-cookie') || '', /ytstudio_session=/);
    const extendedMs = new Date(session.expiresAt).getTime() - Date.now();
    assert.ok(extendedMs > 6.9 * 24 * 60 * 60 * 1000, 'session expiry extended to ~7 days');
  } finally {
    server.close();
  }
});
