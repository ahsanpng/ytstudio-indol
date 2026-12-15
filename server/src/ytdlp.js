// Backend yt-dlp tool: the system itself lists every video on an account
// link (flat playlist, no download) and downloads a source video file for
// the management pipeline. Binary resolves lazily: YTDLP_PATH env, then the
// standalone Linux binary fetched at install time into server/bin/yt-dlp
// (scripts/fetch-ytdlp.mjs; no Python needed on Vercel), then the
// youtube-dl-exec package, then system PATH. App boots without it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const YTDLP_MAX_ITEMS = 1000;
export const YTDLP_LIST_TIMEOUT_MS = 120_000;
export const YTDLP_DOWNLOAD_TIMEOUT_MS = 180_000;
export const YTDLP_MAX_BYTES = 100 * 1024 * 1024;

const fail = (message, status = 400, code) =>
  Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
const clean = value => String(value || '').trim();

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
// Standalone binary locations: relative to this module (server/bin) and to
// the function root (Vercel includeFiles preserves server/bin/**).
export const bundledYtdlpCandidates = () => [
  path.join(moduleDir, '..', 'bin', 'yt-dlp'),
  path.join(process.cwd(), 'server', 'bin', 'yt-dlp')
];
const usable = bin => {
  try { fs.accessSync(bin, fs.constants.X_OK); return true; } catch { return false; }
};

let cachedPath = null;
export async function ytdlpPath(env = process.env) {
  if (cachedPath) return cachedPath;
  let bin = env.YTDLP_PATH || '';
  if (bin && !usable(bin)) bin = '';
  if (!bin) bin = bundledYtdlpCandidates().find(usable) || '';
  if (!bin) {
    try {
      const mod = await import('youtube-dl-exec');
      bin = mod.constants?.YOUTUBE_DL_PATH || mod.default?.constants?.YOUTUBE_DL_PATH || '';
    } catch { bin = ''; }
    if (bin && !fs.existsSync(bin)) bin = '';
  }
  if (!bin) bin = 'yt-dlp'; // system PATH fallback, verified by status
  cachedPath = bin;
  return bin;
}
export const resetYtdlpPath = () => { cachedPath = null; statusCache = null; };

// Default runner: spawn yt-dlp, collect stdout with a hard cap + timeout.
// Injectable in tests (options.ytdlpRunner) so parsing is tested offline.
export function runYtdlp(bin, args, timeoutMs = YTDLP_LIST_TIMEOUT_MS, maxStdout = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { return reject(fail('yt-dlp could not start.', 501, 'YTDLP_UNAVAILABLE')); }
    let stdout = '', stderr = '', capped = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(fail('yt-dlp timed out listing that account.', 504, 'YTDLP_TIMEOUT'));
    }, timeoutMs);
    child.stdout.on('data', d => {
      stdout += d;
      if (stdout.length > maxStdout && !capped) { capped = true; child.kill('SIGKILL'); }
    });
    child.stderr.on('data', d => { stderr += d; if (stderr.length > 200_000) stderr = stderr.slice(-200_000); });
    child.on('error', () => { clearTimeout(timer); reject(fail('yt-dlp is not available in this deployment.', 501, 'YTDLP_UNAVAILABLE')); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr, capped }); });
  });
}

let statusCache = null;
export async function ytdlpStatus(env = process.env, runner = runYtdlp) {
  if (statusCache && Date.now() - statusCache.at < 60_000) return statusCache.value;
  let version = '';
  try {
    const bin = await ytdlpPath(env);
    const { code, stdout } = await runner(bin, ['--version'], 15_000);
    if (code === 0) version = clean(stdout.split('\n')[0]);
  } catch { version = ''; }
  const value = {
    available: Boolean(version), version: version || null,
    maxItems: YTDLP_MAX_ITEMS, listTimeoutMs: YTDLP_LIST_TIMEOUT_MS,
    downloadTimeoutMs: YTDLP_DOWNLOAD_TIMEOUT_MS, maxBytes: YTDLP_MAX_BYTES
  };
  statusCache = { at: Date.now(), value };
  return value;
}

// Parse --flat-playlist --dump-json output (one JSON object per line) into
// plain video entries. Lines that are not videos are skipped.
export function parseFlatPlaylist(stdout, limit = YTDLP_MAX_ITEMS) {
  const entries = [];
  const seen = new Set();
  for (const line of String(stdout || '').split('\n')) {
    const text = line.trim();
    if (!text.startsWith('{')) continue;
    let item;
    try { item = JSON.parse(text); } catch { continue; }
    const externalId = clean(item.id);
    const url = clean(item.url || item.webpage_url);
    if (!externalId || !url || seen.has(externalId)) continue;
    if (item._type && item._type !== 'url' && item._type !== 'video') continue;
    seen.add(externalId);
    const thumb = Array.isArray(item.thumbnails)
      ? [...item.thumbnails].sort((a, b) => (b.preference ?? 0) - (a.preference ?? 0))[0]?.url || ''
      : clean(item.thumbnail);
    entries.push({
      externalId,
      url,
      title: clean(item.title),
      description: clean(item.description || item.title),
      author: clean(item.uploader || item.channel || item.uploader_id),
      publishedAt: item.timestamp ? new Date(Number(item.timestamp) * 1000).toISOString()
        : item.upload_date && /^\d{8}$/.test(item.upload_date)
          ? `${item.upload_date.slice(0, 4)}-${item.upload_date.slice(4, 6)}-${item.upload_date.slice(6, 8)}T00:00:00.000Z`
          : null,
      thumbnailUrl: clean(thumb),
      durationSeconds: Number(item.duration || 0) || 0,
      views: Number(item.view_count || 0) || 0,
      likes: Number(item.like_count || 0) || 0,
      comments: Number(item.comment_count || 0) || 0
    });
    if (entries.length >= limit) break;
  }
  return entries;
}

const PROFILE_HOSTS = /(?:^|\.)(tiktok\.com|instagram\.com|facebook\.com|fb\.watch|youtube\.com|youtu\.be)$/i;
export function validateYtdlpUrl(input) {
  let url;
  try { url = new URL(clean(input)); } catch { throw fail('Paste a valid account link.'); }
  if (url.protocol !== 'https:' || !PROFILE_HOSTS.test(url.hostname)) {
    throw fail('Only TikTok, YouTube, Instagram, and Facebook links are supported.');
  }
  return url.href;
}

// List ALL videos on an account/channel link (bounded). Returns entries in
// yt-dlp order (newest first); callers queue oldest-first by publishedAt.
export async function listAccountVideos(profileUrl, {
  limit = YTDLP_MAX_ITEMS, env = process.env, runner = runYtdlp,
  timeoutMs = Number(env.YTDLP_LIST_TIMEOUT_MS) || YTDLP_LIST_TIMEOUT_MS
} = {}) {
  const url = validateYtdlpUrl(profileUrl);
  const capped = Math.max(1, Math.min(YTDLP_MAX_ITEMS, Number(limit) || YTDLP_MAX_ITEMS));
  const bin = await ytdlpPath(env);
  const { code, stdout, stderr } = await runner(bin, [
    '--flat-playlist', '--dump-json', '--no-warnings', '--no-playlist-reverse',
    '--playlist-end', String(capped), '--socket-timeout', '20', '--retries', '2', url
  ], timeoutMs);
  const entries = parseFlatPlaylist(stdout, capped);
  if (!entries.length) {
    const tail = clean(stderr).split('\n').filter(Boolean).slice(-1)[0] || '';
    throw fail(tail ? `yt-dlp could not list that account. ${tail.slice(0, 200)}`
      : 'yt-dlp found no videos on that account.', code === 0 ? 404 : 502, 'YTDLP_LIST_FAILED');
  }
  return { entries, hasMore: entries.length >= capped && capped < YTDLP_MAX_ITEMS };
}

// Download one source video file (bounded size/format) into a buffer for
// storage. Reference/processing only; existing gates stop any as-is posting.
export async function downloadWithYtdlp(videoUrl, {
  env = process.env, runner = runYtdlp,
  timeoutMs = Number(env.YTDLP_DOWNLOAD_TIMEOUT_MS) || YTDLP_DOWNLOAD_TIMEOUT_MS,
  maxBytes = YTDLP_MAX_BYTES
} = {}) {
  const url = validateYtdlpUrl(videoUrl);
  const bin = await ytdlpPath(env);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ytstudio-ytdlp-'));
  try {
    const { code, stderr } = await runner(bin, [
      '--no-warnings', '--no-playlist',
      '-f', 'b[ext=mp4][height<=1080]/b[height<=1080]/b',
      '--max-filesize', String(maxBytes),
      '--socket-timeout', '20', '--retries', '2',
      '-o', path.join(dir, 'video.%(ext)s'), url
    ], timeoutMs);
    const files = (await fsp.readdir(dir).catch(() => []))
      .filter(name => /\.(mp4|mov|webm|mkv)$/i.test(name));
    if (code !== 0 || !files.length) {
      const tail = clean(stderr).split('\n').filter(Boolean).slice(-1)[0] || '';
      throw fail(tail ? `yt-dlp download failed. ${tail.slice(0, 200)}`
        : 'yt-dlp download failed.', 502, 'YTDLP_DOWNLOAD_FAILED');
    }
    const fileName = files[0];
    const buffer = await fsp.readFile(path.join(dir, fileName));
    if (!buffer.length) throw fail('Downloaded file is empty.', 502);
    if (buffer.length > maxBytes) throw fail(`File is too large (${maxBytes / 1048576} MB limit).`, 413);
    const extension = fileName.split('.').pop().toLowerCase();
    return {
      buffer, extension, fileName,
      contentType: extension === 'webm' ? 'video/webm' : extension === 'mov' ? 'video/quicktime' : 'video/mp4',
      sourceUrl: url
    };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
