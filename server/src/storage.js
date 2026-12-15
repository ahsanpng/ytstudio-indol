// Video storage: Cloudinary first, Vercel Blob fallback.
// Plain REST + SHA1 signature, no SDK. Secrets never leave the backend.
import crypto from 'node:crypto';

export const CLOUDINARY_KEYS = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];

export const cloudinaryConfig = (resolved = {}) => ({
  cloudName: String(resolved.CLOUDINARY_CLOUD_NAME || '').trim(),
  apiKey: String(resolved.CLOUDINARY_API_KEY || '').trim(),
  apiSecret: String(resolved.CLOUDINARY_API_SECRET || '').trim()
});
export const cloudinaryConfigured = (resolved = {}) => {
  const c = cloudinaryConfig(resolved);
  return Boolean(c.cloudName && c.apiKey && c.apiSecret);
};
export const storageStatus = (resolved = {}) => {
  const cloudinary = cloudinaryConfigured(resolved);
  const blob = Boolean(resolved.BLOB_READ_WRITE_TOKEN);
  return {
    provider: cloudinary ? 'cloudinary' : blob ? 'vercel-blob' : null,
    configured: cloudinary || blob,
    cloudinaryConfigured: cloudinary,
    blobConfigured: blob,
    fileUrlsSupported: true
  };
};

// Cloudinary signature: SHA1 of alphabetically sorted key=value pairs
// joined with &, with the API secret appended.
export function signCloudinaryParams(params, apiSecret) {
  const toSign = Object.keys(params).sort()
    .filter(key => params[key] !== undefined && params[key] !== null && params[key] !== '')
    .map(key => `${key}=${params[key]}`).join('&');
  return crypto.createHash('sha1').update(toSign + apiSecret).digest('hex');
}

const resourceTypeFor = contentType =>
  String(contentType || '').startsWith('video/') ? 'video'
    : String(contentType || '').startsWith('image/') ? 'image' : 'raw';

export async function uploadToCloudinary({ buffer, fileName, contentType, folder }, resolved, fetchImpl = fetch) {
  const { cloudName, apiKey, apiSecret } = cloudinaryConfig(resolved);
  if (!cloudName || !apiKey || !apiSecret) throw new Error('Storage not connected.');
  const resourceType = resourceTypeFor(contentType);
  const params = {
    folder: folder || 'ytstudio/media',
    timestamp: Math.floor(Date.now() / 1000),
    unique_filename: 'true',
    use_filename: 'true'
  };
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: contentType || 'application/octet-stream' }), fileName || 'file');
  form.append('api_key', apiKey);
  for (const [key, value] of Object.entries(params)) form.append(key, String(value));
  form.append('signature', signCloudinaryParams(params, apiSecret));
  const response = await fetchImpl(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/${resourceType}/upload`, {
    method: 'POST', body: form
  }).catch(() => null);
  const data = response ? await response.json().catch(() => ({})) : {};
  if (!response?.ok || !data.secure_url) {
    const error = new Error('Cloudinary upload failed. Check the Cloudinary keys in Setup, then try again. No file was stored.');
    error.status = 502;
    throw error;
  }
  return { url: data.secure_url, publicId: data.public_id || '', storage: 'cloudinary', resourceType };
}

export async function pingCloudinary(resolved, fetchImpl = fetch) {
  const { cloudName, apiKey, apiSecret } = cloudinaryConfig(resolved);
  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error('Add Cloud Name, API Key, and API Secret first, then test again.');
  }
  const auth = Buffer.from(`${apiKey}:${apiSecret}`).toString('base64');
  const response = await fetchImpl(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/ping`, {
    headers: { Authorization: `Basic ${auth}` }
  }).catch(() => null);
  const data = response ? await response.json().catch(() => ({})) : {};
  if (!response?.ok || data.status !== 'ok') {
    throw new Error('Cloudinary test failed. Check Cloud Name, API Key, and API Secret.');
  }
  return 'Cloudinary connected. Videos will be stored there.';
}

// Primary storage entry point. Returns null when nothing is configured.
export async function storeBuffer({ buffer, fileName, contentType, userId }, resolved, fetchImpl = fetch) {
  if (cloudinaryConfigured(resolved)) {
    return uploadToCloudinary(
      { buffer, fileName, contentType, folder: `ytstudio/users/${userId || 'media'}` }, resolved, fetchImpl);
  }
  if (resolved.BLOB_READ_WRITE_TOKEN) {
    const { put } = await import('@vercel/blob').catch(() => ({}));
    if (!put) return null;
    const blob = await put(`users/${userId}/media/${fileName}`, buffer, {
      access: 'public', contentType, token: resolved.BLOB_READ_WRITE_TOKEN, addRandomSuffix: true
    }).catch(() => {
      const error = new Error('Blob storage upload failed. Check BLOB_READ_WRITE_TOKEN on the backend. No file was stored.');
      error.status = 502;
      throw error;
    });
    return { url: blob.url, publicId: '', storage: 'vercel-blob' };
  }
  return null;
}
