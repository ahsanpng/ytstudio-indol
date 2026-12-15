// Cloudinary storage: signature, mocked upload, fallback order, masking.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/store.js';
import { signCloudinaryParams, storageStatus, storeBuffer, uploadToCloudinary } from '../src/storage.js';

const CLOUD = { CLOUDINARY_CLOUD_NAME: 'demo-cloud', CLOUDINARY_API_KEY: '123456789', CLOUDINARY_API_SECRET: 'test-secret-value' };

test('signature is SHA1 of sorted params plus secret', () => {
  const params = { timestamp: 1700000000, folder: 'ytstudio/media', use_filename: 'true' };
  const expected = crypto.createHash('sha1')
    .update('folder=ytstudio/media&timestamp=1700000000&use_filename=true' + 'test-secret-value').digest('hex');
  assert.equal(signCloudinaryParams(params, 'test-secret-value'), expected);
});

test('mocked Cloudinary upload sends signed form and returns secure_url', async () => {
  let seenUrl = ''; let seenForm = null;
  const fetchImpl = async (url, options) => {
    seenUrl = String(url); seenForm = options.body;
    return new Response(JSON.stringify({
      secure_url: 'https://res.cloudinary.com/demo-cloud/video/upload/v1/ytstudio/users/u1/clip.mp4',
      public_id: 'ytstudio/users/u1/clip'
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const out = await uploadToCloudinary(
    { buffer: Buffer.from('video-bytes'), fileName: 'clip.mp4', contentType: 'video/mp4', folder: 'ytstudio/users/u1' },
    CLOUD, fetchImpl);
  assert.equal(seenUrl, 'https://api.cloudinary.com/v1_1/demo-cloud/video/upload');
  assert.equal(seenForm.get('api_key'), '123456789');
  assert.ok(seenForm.get('signature'));
  assert.equal(out.storage, 'cloudinary');
  assert.match(out.url, /res\.cloudinary\.com/);
  assert.equal(out.publicId, 'ytstudio/users/u1/clip');
});

test('Cloudinary failure is an honest 502, nothing fake-stored', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: { message: 'bad signature' } }), { status: 401 });
  await assert.rejects(
    uploadToCloudinary({ buffer: Buffer.from('x'), fileName: 'a.mp4', contentType: 'video/mp4' }, CLOUD, fetchImpl),
    /Cloudinary upload failed/);
});

test('fallback order: Cloudinary first, then Blob, then null', async () => {
  assert.deepEqual(storageStatus({}), {
    provider: null, configured: false, cloudinaryConfigured: false, blobConfigured: false, fileUrlsSupported: true
  });
  assert.equal(storageStatus({ BLOB_READ_WRITE_TOKEN: 'x' }).provider, 'vercel-blob');
  assert.equal(storageStatus({ ...CLOUD, BLOB_READ_WRITE_TOKEN: 'x' }).provider, 'cloudinary');
  // Both configured: Cloudinary wins, Blob never called.
  let cloudinaryCalls = 0;
  const fetchImpl = async () => {
    cloudinaryCalls += 1;
    return new Response(JSON.stringify({ secure_url: 'https://res.cloudinary.com/demo-cloud/image/upload/t.jpg', public_id: 't' }), { status: 200 });
  };
  const stored = await storeBuffer(
    { buffer: Buffer.from('img'), fileName: 't.jpg', contentType: 'image/jpeg', userId: 'u1' },
    { ...CLOUD, BLOB_READ_WRITE_TOKEN: 'blob-token' }, fetchImpl);
  assert.equal(stored.storage, 'cloudinary');
  assert.equal(cloudinaryCalls, 1);
  // Nothing configured: null, caller answers 501 Storage not connected.
  assert.equal(await storeBuffer({ buffer: Buffer.from('x'), fileName: 'a.mp4', contentType: 'video/mp4' }, {}, fetchImpl), null);
});

test('secrets are masked and Cloudinary test pings with basic auth', async () => {
  let pingAuth = '';
  const fetchImpl = async (url, options) => {
    if (String(url).endsWith('/ping')) {
      pingAuth = options.headers.Authorization;
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
    }
    return new Response('missing', { status: 404 });
  };
  const server = createApp(new MemoryStore(), { env: {}, fetchImpl }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const signup = await fetch(`${base}/api/auth/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Cloud Creator', email: 'cloud@example.com', password: 'cloud-password-1' })
    }).then(r => r.json());
    const auth = { Authorization: `Bearer ${signup.token}`, 'Content-Type': 'application/json' };
    for (const [key, value] of Object.entries(CLOUD)) {
      const saved = await fetch(`${base}/api/secrets/${key}`, {
        method: 'PUT', headers: auth, body: JSON.stringify({ value, confirm: true })
      });
      assert.equal(saved.status, 200, key);
    }
    const secrets = await fetch(`${base}/api/secrets`, { headers: auth }).then(r => r.json());
    const cloudSecrets = secrets.secrets.filter(s => s.key.startsWith('CLOUDINARY_'));
    assert.equal(cloudSecrets.length, 3);
    for (const secret of cloudSecrets) {
      assert.equal(secret.configured, true);
      assert.ok(!JSON.stringify(secret).includes(CLOUD[secret.key]), `${secret.key} leaked`);
    }
    const health = await fetch(`${base}/api/health`, { headers: auth }).then(r => r.json());
    assert.equal(health.system.storage.provider, 'cloudinary');
    assert.equal(health.system.storage.configured, true);
    assert.ok(!JSON.stringify(health).includes('test-secret-value'));
    const tested = await fetch(`${base}/api/secrets/CLOUDINARY_API_SECRET/test`, {
      method: 'POST', headers: auth, body: JSON.stringify({})
    }).then(r => r.json());
    assert.equal(tested.ok, true);
    assert.match(tested.result, /Cloudinary connected/);
    assert.equal(pingAuth, `Basic ${Buffer.from('123456789:test-secret-value').toString('base64')}`);
  } finally { server.close(); }
});
