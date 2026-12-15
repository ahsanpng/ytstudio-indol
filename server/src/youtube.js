import crypto from 'node:crypto';

export const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly'
];

const trimSlash = value => String(value || '').replace(/\/+$/, '');

// Redirect URI can be explicit or derived from the deployed app URL.
export function youtubeConfig(env = process.env, requestOrigin = '') {
  const productionUrl = env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : '';
  const deploymentUrl = env.VERCEL_URL ? `https://${env.VERCEL_URL}` : '';
  const appUrl = trimSlash(env.APP_URL || requestOrigin || productionUrl || deploymentUrl);
  const redirectUri = env.GOOGLE_REDIRECT_URI || (appUrl ? `${appUrl}/api/youtube/callback` : '');
  const values = {
    GOOGLE_CLIENT_ID: env.GOOGLE_CLIENT_ID || '',
    GOOGLE_CLIENT_SECRET: env.GOOGLE_CLIENT_SECRET || '',
    GOOGLE_REDIRECT_URI: redirectUri,
    TOKEN_ENCRYPTION_KEY: env.TOKEN_ENCRYPTION_KEY || '',
    MONGODB_URI: env.MONGODB_URI || ''
  };
  const missing = Object.entries(values).filter(([, value]) => !value).map(([key]) => key);
  return { ...values, appUrl, redirectUri, missing, ready: missing.length === 0, scopes: YOUTUBE_SCOPES };
}

// Public status shows presence only, never secret values.
export function youtubeConfigStatus(env = process.env, requestOrigin = '') {
  const config = youtubeConfig(env, requestOrigin);
  return {
    ready: config.ready, missing: config.missing, redirectUri: config.redirectUri,
    scopes: config.scopes,
    env: {
      GOOGLE_CLIENT_ID: Boolean(config.GOOGLE_CLIENT_ID),
      GOOGLE_CLIENT_SECRET: Boolean(config.GOOGLE_CLIENT_SECRET),
      GOOGLE_REDIRECT_URI: Boolean(config.redirectUri),
      TOKEN_ENCRYPTION_KEY: Boolean(config.TOKEN_ENCRYPTION_KEY),
      MONGODB_URI: Boolean(config.MONGODB_URI),
      APP_URL: Boolean(env.APP_URL || env.VERCEL_URL)
    }
  };
}

// Signed state prevents OAuth callback CSRF without server sessions.
export function createOAuthState(secret, userId = '', now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ nonce: crypto.randomUUID(), userId, exp: now + 10 * 60 * 1000 })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}
export function verifyOAuthState(state, secret, now = Date.now()) {
  const [payload, signature] = String(state || '').split('.');
  if (!payload || !signature || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return false;
  try { return JSON.parse(Buffer.from(payload, 'base64url')).exp > now; } catch { return false; }
}

export function buildAuthUrl(config, userId = '') {
  const params = new URLSearchParams({
    client_id: config.GOOGLE_CLIENT_ID,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: YOUTUBE_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state: createOAuthState(config.GOOGLE_CLIENT_SECRET, userId)
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

function encryptionKey(value) {
  const raw = String(value || '');
  if (/^[a-f0-9]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  try {
    const decoded = Buffer.from(raw, 'base64');
    if (decoded.length === 32) return decoded;
  } catch { /* Fall through to passphrase hashing. */ }
  return crypto.createHash('sha256').update(raw).digest();
}

// AES-256-GCM protects the refresh token at rest.
export function encryptToken(token, keyValue) {
  if (!token || !keyValue) throw new Error('Token encryption is not configured.');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(keyValue), iv);
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.');
}
export function decryptToken(value, keyValue) {
  const [version, iv, tag, encrypted] = String(value || '').split('.');
  if (version !== 'v1' || !iv || !tag || !encrypted) throw new Error('Stored YouTube token is invalid. Reconnect the channel.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(keyValue), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString('utf8');
}

async function googleJson(fetchImpl, url, options = {}) {
  const response = await fetchImpl(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data.error_description || data.error?.message || data.error || `Google request failed (${response.status}).`;
    const error = new Error(String(message));
    error.status = response.status;
    error.code = data.error;
    throw error;
  }
  return data;
}

export async function exchangeCode(config, code, fetchImpl = fetch) {
  return googleJson(fetchImpl, 'https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: config.GOOGLE_CLIENT_ID, client_secret: config.GOOGLE_CLIENT_SECRET,
      redirect_uri: config.redirectUri, grant_type: 'authorization_code'
    })
  });
}

export async function refreshAccessToken(config, refreshToken, fetchImpl = fetch) {
  return googleJson(fetchImpl, 'https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken, client_id: config.GOOGLE_CLIENT_ID,
      client_secret: config.GOOGLE_CLIENT_SECRET, grant_type: 'refresh_token'
    })
  });
}

export async function fetchChannel(accessToken, fetchImpl = fetch) {
  const data = await googleJson(fetchImpl,
    'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&mine=true',
    { headers: { Authorization: `Bearer ${accessToken}` } });
  const channel = data.items?.[0];
  if (!channel) throw new Error('No YouTube channel was found for this Google account. Create or choose a channel, then reconnect.');
  return {
    channelId: channel.id,
    channelTitle: channel.snippet?.title || '',
    channelHandle: channel.snippet?.customUrl || '',
    avatarUrl: channel.snippet?.thumbnails?.default?.url || '',
    subscriberCount: Number(channel.statistics?.subscriberCount || 0),
    videoCount: Number(channel.statistics?.videoCount || 0),
    viewCount: Number(channel.statistics?.viewCount || 0)
  };
}

export async function revokeToken(token, fetchImpl = fetch) {
  if (!token) return;
  await fetchImpl('https://oauth2.googleapis.com/revoke', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token })
  }).catch(() => null); // Local disconnect still completes if Google is unreachable.
}

// Resumable upload: initiate first, then send the file bytes once.
export async function resumableUpload({ accessToken, metadata, buffer, contentType = 'video/mp4', fetchImpl = fetch }) {
  const initiate = await fetchImpl(
    'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json',
        'X-Upload-Content-Length': String(buffer.length), 'X-Upload-Content-Type': contentType
      },
      body: JSON.stringify(metadata)
    }
  );
  if (!initiate.ok) {
    const data = await initiate.json().catch(() => ({}));
    throw new Error(data.error?.message || `YouTube upload could not start (${initiate.status}).`);
  }
  const uploadUrl = initiate.headers.get('location');
  if (!uploadUrl) throw new Error('YouTube did not return an upload URL. Nothing was uploaded.');
  let response;
  try {
    response = await fetchImpl(uploadUrl, {
      method: 'PUT', headers: { 'Content-Type': contentType, 'Content-Length': String(buffer.length) }, body: buffer
    });
  } catch {
    // The file may have arrived. Mark uncertain instead of retrying blindly.
    throw Object.assign(new Error('Upload result is uncertain. Check YouTube Studio before trying again.'), { uncertain: true });
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.id) {
    const uncertain = response.status >= 500;
    throw Object.assign(
      new Error(data.error?.message || `YouTube upload failed (${response.status}).`),
      { uncertain }
    );
  }
  return { youtubeId: data.id, youtubeUrl: `https://www.youtube.com/watch?v=${data.id}` };
}
