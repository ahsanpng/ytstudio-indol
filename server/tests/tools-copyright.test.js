// Contract tests: creator tools, Copyright Testing tool, settings defaults,
// reschedule/import compatibility, cookie-only auth, backend media upload,
// and secret-free workspace backup. Memory store; no external providers.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/store.js';

async function withServer(run) {
  const server = createApp(new MemoryStore(), { env: {} }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const signup = await fetch(`${base}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Tools Creator', email: 'tools@example.com', password: 'tools-password-1' })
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
const signupUser = async (base, email) => {
  const user = await fetch(`${base}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Other Creator', email, password: 'other-password-1' })
  }).then(res => res.json());
  return { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' };
};

test('metadata-score returns score, level, and contract checks', async () => {
  await withServer(async (base, auth) => {
    const good = await json(base, '/api/tools/metadata-score', auth, 'POST', {
      title: 'Why Is the Sky Blue, Really?',
      description: 'Sunlight looks white, but air scatters blue light toward your eyes. Here is the simple reason.\n#Shorts #ScienceFacts',
      tags: 'science facts, sky, shorts',
      coverText: 'WHY BLUE SKY?',
      fileUrl: 'https://example.com/sky.mp4'
    }).then(r => r.json());
    assert.equal(good.ok, true);
    assert.ok(good.score >= 85, `score ${good.score}`);
    assert.equal(good.level, 'excellent');
    for (const check of good.checks) {
      assert.ok(check.id && check.label && typeof check.passed === 'boolean' && check.fix);
    }
    assert.ok(good.checks.every(check => check.passed));

    const weak = await json(base, '/api/tools/metadata-score', auth, 'POST', {
      title: 'Sky', description: 'Blue.', tags: ['sky'], coverText: 'this cover text has far too many words in it'
    }).then(r => r.json());
    assert.ok(weak.score < good.score);
    assert.ok(['weak', 'fair'].includes(weak.level));
    assert.ok(weak.checks.some(check => !check.passed && check.fix));
    // No fileUrl sent: the optional file check does not apply.
    assert.ok(!weak.checks.some(check => check.id === 'file-url'));
  });
});

test('script-check uses owner settings for duration, scenes, and sources', async () => {
  await withServer(async (base, auth) => {
    const script = Array.from({ length: 65 }, (_, i) => `word${i}`).join(' ') + '.';
    const ready = await json(base, '/api/tools/script-check', auth, 'POST', {
      hook: 'Why does this strange fact happen?', script,
      source1: 'https://example.com/a', source2: 'https://example.com/b'
    }).then(r => r.json());
    assert.equal(ready.ok, true);
    assert.equal(ready.wordCount, 65);
    assert.ok(ready.durationSeconds >= 20 && ready.durationSeconds <= 30);
    assert.ok(ready.sceneEstimate >= 10 && ready.sceneEstimate <= 12);
    assert.equal(ready.ready, true);
    assert.equal(ready.settings.wordsPerMinute, 158);

    const notReady = await json(base, '/api/tools/script-check', auth, 'POST', {
      hook: 'Sky fact', script: 'Too short.', source1: 'https://example.com/a'
    }).then(r => r.json());
    assert.equal(notReady.ready, false);
    assert.equal(notReady.checks.find(check => check.id === 'sources').passed, false);

    // Changing wordsPerMinute in settings changes the estimate.
    await json(base, '/api/settings', auth, 'PUT', { wordsPerMinute: 100 });
    const slower = await json(base, '/api/tools/script-check', auth, 'POST', {
      hook: 'Why does this strange fact happen?', script,
      source1: 'https://example.com/a', source2: 'https://example.com/b'
    }).then(r => r.json());
    assert.equal(slower.settings.wordsPerMinute, 100);
    assert.ok(slower.durationSeconds > ready.durationSeconds);
    assert.equal(slower.ready, false);
  });
});

test('bulk-validate parses CSV and JSON, reports row errors, dedupes, caps, saves nothing', async () => {
  await withServer(async (base, auth) => {
    const before = await json(base, '/api/dashboard', auth).then(r => r.json());
    const csv = [
      'title,description,tags,fileName,coverText',
      '"Why Is the Sky Blue?","Scattered light, explained simply for everyone watching today. #Shorts","science;sky;shorts",sky.mp4,WHY BLUE?',
      '"Why Is the Sky Blue?","Duplicate row with the same title and file name here. #Shorts","science;sky",sky.mp4,WHY BLUE?',
      ',"Missing title row that must be reported as an error.",,bad.mp4,NO TITLE',
      '"Why Do Onions Make You Cry?","A gas reaches your eyes and triggers tears fast. #Shorts","science;onion;shorts",onion.mp4,ONION TEARS'
    ].join('\n');
    const validated = await json(base, '/api/tools/bulk-validate', auth, 'POST', { text: csv, format: 'csv' })
      .then(r => r.json());
    assert.equal(validated.ok, true);
    assert.equal(validated.count, 2);
    assert.equal(validated.rows.length, 2);
    assert.deepEqual(validated.rows[0].tags, ['science', 'sky', 'shorts']);
    assert.equal(validated.rows[0].thumbnailText, 'WHY BLUE?');
    assert.equal(validated.errors.length, 2);
    assert.match(validated.errors.find(e => e.row === 2).message, /Duplicate of row 1/);
    assert.match(validated.errors.find(e => e.row === 3).message, /Title is required/);

    const fromJson = await json(base, '/api/tools/bulk-validate', auth, 'POST', {
      text: JSON.stringify([{ title: 'Why Do We Say OK?', tags: 'history, words, shorts', fileName: 'ok.mp4' }])
    }).then(r => r.json()); // format auto-detected
    assert.equal(fromJson.format, 'json');
    assert.equal(fromJson.count, 1);
    assert.deepEqual(fromJson.rows[0].tags, ['history', 'words', 'shorts']);

    const invalidJson = await json(base, '/api/tools/bulk-validate', auth, 'POST', { text: '[{bad', format: 'json' });
    assert.equal(invalidJson.status, 400);

    const many = Array.from({ length: 205 }, (_, i) => ({ title: `Why Fact Number ${i} Happens?`, fileName: `fact-${i}.mp4` }));
    const capped = await json(base, '/api/tools/bulk-validate', auth, 'POST', { text: JSON.stringify(many), format: 'json' })
      .then(r => r.json());
    assert.equal(capped.count, 200);
    assert.match(capped.errors[0].message, /200/);

    const after = await json(base, '/api/dashboard', auth).then(r => r.json());
    assert.equal(after.videos.length, before.videos.length); // validate never saves
  });
});

test('variations are template-labelled on new and legacy routes', async () => {
  await withServer(async (base, auth) => {
    const byTitle = await json(base, '/api/tools/variations', auth, 'POST', { title: 'the sky is blue' })
      .then(r => r.json());
    assert.equal(byTitle.ok, true);
    assert.equal(byTitle.label, 'Template, not AI');
    assert.ok(byTitle.variations.length >= 1);
    const byTopic = await json(base, '/api/tools/variations', auth, 'POST', { topic: 'Roman concrete' })
      .then(r => r.json());
    assert.equal(byTopic.label, 'Template, not AI');
    const legacy = await json(base, '/api/ideas/variations', auth, 'POST', { topic: 'Roman concrete' })
      .then(r => r.json());
    assert.equal(legacy.label, 'Template, not AI');
    assert.ok(legacy.variations.length >= 1);
    const empty = await json(base, '/api/tools/variations', auth, 'POST', {});
    assert.equal(empty.status, 400);
  });
});

test('settings defaults are the canonical server defaults', async () => {
  await withServer(async (base, auth) => {
    const { ok, defaults } = await json(base, '/api/settings/defaults', auth).then(r => r.json());
    assert.equal(ok, true);
    assert.equal(defaults.wordsPerMinute, 158);
    assert.equal(defaults.targetDurationSeconds, 26);
    assert.equal(defaults.factCheckSourcesRequired, 2);
    assert.equal(defaults.copyrightMaxAllowedRisk, 69);
    assert.equal(defaults.timezone, 'Asia/Karachi');
  });
});

const SOURCE_TEXT = 'Roman builders mixed volcanic ash with lime and seawater to create a material that grew stronger underwater over many centuries of waves.';
const ORIGINAL_ADHOC = {
  title: 'Why Seawater Helped One Roman Recipe',
  script: 'A harbour wall can reveal a clever chemical trick. Minerals formed inside tiny cracks, sealing the structure while waves kept pushing against it. Independent studies explain the reaction without copying any creator wording or presentation style at all.',
  description: 'Original explanation with a new angle. Inspired by Source Creator: https://www.youtube.com/watch?v=source123 #Shorts',
  sourceTitle: 'Ancient concrete secret',
  sourceText: SOURCE_TEXT,
  sourceUrl: 'https://www.youtube.com/watch?v=source123',
  attribution: 'Inspired by Source Creator: https://www.youtube.com/watch?v=source123',
  licenceNotes: 'Original illustrations, licensed music and voice, open font; licences recorded.',
  disclosure: true,
  originalAngleConfirmed: true,
  factCheckStatus: 'two_sources'
};

test('copyright test: copied ad-hoc is high/blocked, original is low, flags fire', async () => {
  await withServer(async (base, auth) => {
    const copied = await json(base, '/api/copyright/test', auth, 'POST', {
      adhoc: {
        ...ORIGINAL_ADHOC,
        title: 'Ancient concrete secret',
        script: SOURCE_TEXT,
        attribution: '', licenceNotes: '', disclosure: false,
        originalAngleConfirmed: false, factCheckStatus: 'not_started',
        thumbnailUrl: 'https://example.com/source-thumb.jpg',
        sourceThumbnailUrl: 'https://example.com/source-thumb.jpg'
      }
    }).then(r => r.json());
    assert.equal(copied.ok, true);
    assert.ok(['high', 'blocked'].includes(copied.report.level), copied.report.level);
    assert.equal(typeof copied.report.riskScore, 'number');
    assert.ok(copied.report.similarity.longestPhraseWords >= 12);
    assert.equal(typeof copied.report.similarity.jaccard, 'number');
    assert.ok(Array.isArray(copied.report.similarity.repeatedPhrases));
    assert.equal(copied.report.providerConfigured, false);
    assert.match(copied.report.disclaimer, /cannot guarantee/);
    assert.ok(copied.report.checkerVersion && copied.report.checkedAt);
    for (const finding of copied.report.findings) {
      assert.ok(finding.id && finding.label && finding.fix && finding.severity);
    }
    assert.ok(copied.report.findings.some(f => f.id === 'copied_phrase'));
    assert.ok(copied.report.findings.some(f => f.id === 'source_media_reuse'));
    assert.equal(copied.gate.allowed, false);

    const original = await json(base, '/api/copyright/test', auth, 'POST', { adhoc: ORIGINAL_ADHOC })
      .then(r => r.json());
    assert.equal(original.report.level, 'low', JSON.stringify(original.report.findings));
    assert.ok(original.report.riskScore <= 29);
    assert.equal(original.gate.allowed, true);

    const flagged = await json(base, '/api/copyright/test', auth, 'POST', {
      adhoc: { ...ORIGINAL_ADHOC, script: `${ORIGINAL_ADHOC.script} A Disney logo and the face of a celebrity appear.` }
    }).then(r => r.json());
    assert.ok(flagged.report.findings.some(f => f.id === 'trademark_manual_review'));
    assert.ok(flagged.report.findings.some(f => f.id === 'person_likeness_manual_review'));

    // Ad-hoc persists no video; only an audit event with score metadata.
    const dash = await json(base, '/api/dashboard', auth).then(r => r.json());
    assert.ok(dash.events.some(e => e.event === 'copyright_test_adhoc'));
    assert.ok(!dash.videos.some(v => v.title === 'Ancient concrete secret'));

    const noMode = await json(base, '/api/copyright/test', auth, 'POST', {});
    assert.equal(noMode.status, 400);
    const emptyAdhoc = await json(base, '/api/copyright/test', auth, 'POST', { adhoc: {} });
    assert.equal(emptyAdhoc.status, 400);
  });
});

test('copyright video/job test, history, override acknowledgement, owner isolation', async () => {
  await withServer(async (base, auth) => {
    const created = await json(base, '/api/videos', auth, 'POST', {
      title: 'Why Do Sharks Outlive Trees?', fileName: 'sharks.mp4', privacy: 'private',
      description: 'Sharks appeared long before trees, and the fossil record shows the gap clearly. #Shorts',
      tags: ['science', 'sharks', 'shorts'], script: 'Sharks came first by a huge margin of deep time.'
    }).then(r => r.json());
    const videoId = created.video.id;

    const tested = await json(base, '/api/copyright/test', auth, 'POST', { videoId }).then(r => r.json());
    assert.equal(tested.ok, true);
    assert.ok(tested.report.id);
    assert.equal(typeof tested.report.riskScore, 'number');

    const history = await json(base, `/api/copyright/history?videoId=${videoId}`, auth).then(r => r.json());
    assert.equal(history.ok, true);
    assert.ok(history.history.length >= 1);
    assert.equal(history.history[history.history.length - 1].riskScore, tested.report.riskScore);

    const noId = await json(base, '/api/copyright/history', auth);
    assert.equal(noId.status, 400);

    const refused = await json(base, '/api/copyright/override', auth, 'POST', { videoId });
    assert.equal(refused.status, 400);
    const overridden = await json(base, '/api/copyright/override', auth, 'POST', { videoId, acknowledged: true })
      .then(r => r.json());
    assert.equal(overridden.ok, true);
    assert.ok(overridden.override.acknowledgedAt);
    assert.equal(overridden.gate.allowed, true);
    assert.equal(overridden.gate.overrideAcknowledged, true);
    assert.equal(overridden.gate.maxAllowedRisk, 69);

    // Job mode: import a source post (topic only) and test its AI job.
    const imported = await json(base, '/api/source-posts/import', auth, 'POST', {
      urls: 'https://www.youtube.com/watch?v=jobtest1'
    }).then(r => r.json());
    const watcher = await json(base, '/api/watcher', auth).then(r => r.json());
    const job = watcher.jobs.find(item => item.sourcePostId === imported.posts[0].id);
    assert.ok(job);
    const jobTest = await json(base, '/api/copyright/test', auth, 'POST', { jobId: job.id }).then(r => r.json());
    assert.equal(jobTest.ok, true);
    const jobHistory = await json(base, `/api/copyright/history?jobId=${job.id}`, auth).then(r => r.json());
    assert.ok(jobHistory.history.length >= 1);

    // Owner isolation: another user gets JSON 404, never the report.
    const other = await signupUser(base, 'other@example.com');
    for (const [method, path, body] of [
      ['POST', '/api/copyright/test', { videoId }],
      ['GET', `/api/copyright/history?videoId=${videoId}`, undefined],
      ['POST', '/api/copyright/override', { videoId, acknowledged: true }],
      ['POST', '/api/copyright/test', { jobId: job.id }]
    ]) {
      const res = await json(base, path, other, method, body);
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.equal((await res.json()).ok, false);
    }
  });
});

test('new endpoints require auth (401 JSON)', async () => {
  await withServer(async base => {
    for (const [method, path, body] of [
      ['POST', '/api/tools/metadata-score', {}],
      ['POST', '/api/tools/script-check', {}],
      ['POST', '/api/tools/bulk-validate', { text: 'title\nx' }],
      ['POST', '/api/tools/variations', { title: 'sky' }],
      ['GET', '/api/settings/defaults', undefined],
      ['POST', '/api/copyright/test', { adhoc: ORIGINAL_ADHOC }],
      ['GET', '/api/copyright/history?videoId=x', undefined],
      ['POST', '/api/copyright/override', { videoId: 'x', acknowledged: true }],
      ['POST', '/api/media/upload?filename=a.mp4', undefined]
    ]) {
      const res = await fetch(`${base}${path}`, {
        method, headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      assert.equal(res.status, 401, `${method} ${path}`);
      assert.equal((await res.json()).ok, false);
    }
  });
});

test('reschedule accepts publishAtLocal + timezone and legacy publishAt, stores UTC', async () => {
  await withServer(async (base, auth) => {
    const created = await json(base, '/api/videos', auth, 'POST', {
      title: 'Why Is Lightning Hotter Than the Sun Surface?', fileName: 'lightning.mp4',
      privacy: 'private', tags: ['science', 'shorts']
    }).then(r => r.json());
    const id = created.video.id;
    const approved = await json(base, `/api/videos/${id}/approve`, auth, 'POST', { schedule: false });
    assert.equal(approved.status, 200);

    // 19:00 Asia/Karachi (UTC+5) is 14:00 UTC.
    const karachi = await json(base, `/api/videos/${id}/reschedule`, auth, 'POST', {
      publishAtLocal: '2027-01-15T19:00', timezone: 'Asia/Karachi'
    }).then(r => r.json());
    assert.equal(karachi.video.publishAt, '2027-01-15T14:00:00.000Z');
    assert.equal(karachi.video.status, 'scheduled');

    // 19:00 America/New_York in January (EST, UTC-5) is midnight UTC next day.
    const newYork = await json(base, `/api/videos/${id}/reschedule`, auth, 'POST', {
      publishAtLocal: '2027-01-16T19:00', timezone: 'America/New_York'
    }).then(r => r.json());
    assert.equal(newYork.video.publishAt, '2027-01-17T00:00:00.000Z');

    // Legacy UTC publishAt still works.
    const legacy = await json(base, `/api/videos/${id}/reschedule`, auth, 'POST', {
      publishAt: '2027-01-18T14:00:00.000Z'
    }).then(r => r.json());
    assert.equal(legacy.video.publishAt, '2027-01-18T14:00:00.000Z');

    const past = await json(base, `/api/videos/${id}/reschedule`, auth, 'POST', {
      publishAtLocal: '2020-01-15T19:00', timezone: 'Asia/Karachi'
    });
    assert.equal(past.status, 400);
    const badZone = await json(base, `/api/videos/${id}/reschedule`, auth, 'POST', {
      publishAtLocal: '2027-01-15T19:00', timezone: 'Mars/Olympus'
    });
    assert.equal(badZone.status, 400);
  });
});

test('bulk import accepts rows and {text,format} with honest created/skipped counts', async () => {
  await withServer(async (base, auth) => {
    const csv = [
      'title,fileName,tags',
      '"Why Imported Fact One Happens?",one.mp4,"science;shorts"',
      '"Why Imported Fact One Happens?",one.mp4,"science;shorts"',
      ',missing.mp4,"science"',
      '"Why Imported Fact Two Happens?",two.mp4,"science;shorts"'
    ].join('\n');
    const fromText = await json(base, '/api/videos/import', auth, 'POST', { text: csv, format: 'csv' })
      .then(r => r.json());
    assert.equal(fromText.ok, true);
    assert.equal(fromText.created, 2);
    assert.equal(fromText.saved, 2);
    assert.equal(fromText.skipped, 2); // one duplicate, one invalid
    assert.equal(fromText.errors, 2);

    // Rows shape (bulk-validate output) still imports.
    const validated = await json(base, '/api/tools/bulk-validate', auth, 'POST', {
      text: JSON.stringify([{ title: 'Why Imported Fact Three Happens?', fileName: 'three.mp4', tags: ['science'] }]),
      format: 'json'
    }).then(r => r.json());
    const fromRows = await json(base, '/api/videos/import', auth, 'POST', { rows: validated.rows })
      .then(r => r.json());
    assert.equal(fromRows.created, 1);
    assert.equal(fromRows.skipped, 0);

    const dash = await json(base, '/api/dashboard', auth).then(r => r.json());
    for (const title of ['Why Imported Fact One Happens?', 'Why Imported Fact Two Happens?', 'Why Imported Fact Three Happens?']) {
      assert.ok(dash.videos.some(v => v.title === title), title);
    }
  });
});

test('cookie-only session: HttpOnly cookie, me, CSRF header, logout clears', async () => {
  await withServer(async base => {
    // Signup itself is not blocked by the CSRF header check.
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Cookie Creator', email: 'cookie@example.com', password: 'cookie-password-1' })
    });
    assert.equal(signup.status, 201);
    const setCookie = signup.headers.get('set-cookie') || '';
    assert.match(setCookie, /ytstudio_session=/);
    assert.match(setCookie, /HttpOnly/);
    const cookie = setCookie.split(';')[0];

    const me = await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } }).then(r => r.json());
    assert.equal(me.ok, true);
    assert.equal(me.user.email, 'cookie@example.com');
    const anonymous = await fetch(`${base}/api/auth/me`);
    assert.equal(anonymous.status, 401);
    assert.equal((await anonymous.json()).ok, false);

    // Cookie mutation without the CSRF header is refused; with it, it works.
    const blocked = await fetch(`${base}/api/tools/metadata-score`, {
      method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Why Is the Sky Blue?' })
    });
    assert.equal(blocked.status, 403);
    const allowed = await fetch(`${base}/api/tools/metadata-score`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-requested-with': 'ytstudio' },
      body: JSON.stringify({ title: 'Why Is the Sky Blue?' })
    });
    assert.equal(allowed.status, 200);

    // Login is not CSRF-blocked either; logout clears the cookie + session.
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'cookie@example.com', password: 'cookie-password-1' })
    });
    assert.equal(login.status, 200);
    const loginCookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const logout = await fetch(`${base}/api/auth/logout`, {
      method: 'POST', headers: { Cookie: loginCookie, 'x-requested-with': 'ytstudio' }
    });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie') || '', /Max-Age=0/);
    const afterLogout = await fetch(`${base}/api/auth/me`, { headers: { Cookie: loginCookie } });
    assert.equal(afterLogout.status, 401);
  });
});

test('media upload validates type and answers honest 501 when Blob is not configured', async () => {
  await withServer(async (base, auth) => {
    const upload = (path, headers, body) => fetch(`${base}${path}`, { method: 'POST', headers, body });
    const notConfigured = await upload('/api/media/upload?filename=sky.mp4&contentType=video/mp4',
      { ...auth, 'Content-Type': 'video/mp4' }, Buffer.from('fake-video-bytes'));
    assert.equal(notConfigured.status, 501);
    const body = await notConfigured.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, 'STORAGE_NOT_CONFIGURED');
    assert.deepEqual(body.missing, ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET']);
    assert.equal(body.error, 'Storage not connected.');
    assert.equal(body.error, 'Storage not connected.');

    const badType = await upload('/api/media/upload?filename=notes.txt&contentType=text/plain',
      { ...auth, 'Content-Type': 'text/plain' }, Buffer.from('hello'));
    assert.equal(badType.status, 400);
    const mismatch = await upload('/api/media/upload?filename=sky.mp4&contentType=video/webm',
      { ...auth, 'Content-Type': 'video/webm' }, Buffer.from('fake-video-bytes'));
    assert.equal(mismatch.status, 400);
    const empty = await upload('/api/media/upload?filename=sky.mp4&contentType=video/mp4',
      { ...auth, 'Content-Type': 'video/mp4' }, Buffer.alloc(0));
    assert.equal(empty.status, 400);
    // Attach target must be owned: unknown videoId is a JSON 404, no store.
    const unknownVideo = await upload('/api/media/upload?filename=sky.mp4&contentType=video/mp4&videoId=nope',
      { ...auth, 'Content-Type': 'video/mp4' }, Buffer.from('fake-video-bytes'));
    assert.equal(unknownVideo.status, 404);
  });
});

test('workspace export is secret-free and owner-scoped; import restores without secrets', async () => {
  await withServer(async (base, auth) => {
    await json(base, '/api/videos', auth, 'POST', {
      title: 'Why Owner Only Fact Happens?', fileName: 'owner.mp4', privacy: 'private', tags: ['science']
    });
    const secretValue = 'sk-test-secret-value-1234567890';
    const saved = await json(base, '/api/secrets/AI_API_KEY', auth, 'PUT', { value: secretValue, confirm: true });
    assert.equal(saved.status, 200);

    const exported = await json(base, '/api/workspace/export', auth).then(r => r.json());
    assert.equal(exported.ok, true);
    assert.ok(!JSON.stringify(exported).includes(secretValue), 'export must not contain secret values');
    assert.ok(exported.workspace.videos.some(v => v.title === 'Why Owner Only Fact Happens?'));

    const other = await signupUser(base, 'backup-other@example.com');
    const otherExport = await json(base, '/api/workspace/export', other).then(r => r.json());
    assert.ok(!otherExport.workspace.videos.some(v => v.title === 'Why Owner Only Fact Happens?'));

    const imported = await json(base, '/api/workspace/import', other, 'POST', exported).then(r => r.json());
    assert.equal(imported.ok, true);
    assert.match(imported.note, /not imported/);
    const restored = await json(base, '/api/workspace/export', other).then(r => r.json());
    assert.ok(restored.workspace.videos.some(v => v.title === 'Why Owner Only Fact Happens?'));
    assert.ok(!JSON.stringify(restored).includes(secretValue));
    const otherSecrets = await json(base, '/api/secrets', other).then(r => r.json());
    const aiKey = otherSecrets.secrets.find(secret => secret.key === 'AI_API_KEY');
    assert.equal(aiKey.configured, false);
  });
});
