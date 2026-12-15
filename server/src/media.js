// Backend ffmpeg media tool: download, probe, thumbnail, audio, convert.
// Binaries resolve lazily (env override, ffmpeg-static, system PATH) so the
// app still boots when no binary is present; status reports that honestly.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const MEDIA_MAX_BYTES = 100 * 1024 * 1024; // bounded for serverless
export const MEDIA_TIMEOUT_MS = 55_000;

const fail = (message, status = 400, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

let cachedPaths = null;
export async function mediaToolPaths(env = process.env) {
  if (cachedPaths) return cachedPaths;
  let ffmpeg = env.FFMPEG_PATH || '';
  if (!ffmpeg) {
    try {
      const mod = await import('ffmpeg-static');
      ffmpeg = mod.default || '';
    } catch { ffmpeg = ''; }
  }
  if (ffmpeg && !fs.existsSync(ffmpeg)) ffmpeg = '';
  if (!ffmpeg) ffmpeg = 'ffmpeg'; // system PATH fallback, verified by status
  let ffprobe = env.FFPROBE_PATH || '';
  if (ffprobe && !fs.existsSync(ffprobe)) ffprobe = '';
  if (!ffprobe) ffprobe = 'ffprobe';
  cachedPaths = { ffmpeg, ffprobe };
  return cachedPaths;
}
// Test hook: forget resolved paths (env changes between tests).
export const resetMediaToolPaths = () => { cachedPaths = null; };

export function runTool(bin, args, timeoutMs = MEDIA_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { return reject(fail(`${path.basename(bin)} could not start.`, 501, 'FFMPEG_UNAVAILABLE')); }
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(fail('Media tool timed out. Use a shorter or smaller file.', 504, 'MEDIA_TIMEOUT')); }, timeoutMs);
    child.stdout.on('data', d => { stdout += d; if (stdout.length > 2_000_000) stdout = stdout.slice(-2_000_000); });
    child.stderr.on('data', d => { stderr += d; if (stderr.length > 200_000) stderr = stderr.slice(-200_000); });
    child.on('error', () => { clearTimeout(timer); reject(fail('ffmpeg is not available in this deployment.', 501, 'FFMPEG_UNAVAILABLE')); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

let statusCache = null;
export async function mediaToolsStatus(env = process.env) {
  if (statusCache && Date.now() - statusCache.at < 60_000) return statusCache.value;
  const { ffmpeg, ffprobe } = await mediaToolPaths(env);
  const check = async bin => {
    try {
      const { code, stdout, stderr } = await runTool(bin, ['-version'], 10_000);
      const line = (stdout || stderr).split('\n')[0] || '';
      return code === 0 ? line.trim() : '';
    } catch { return ''; }
  };
  const [ffmpegVersion, ffprobeVersion] = await Promise.all([check(ffmpeg), check(ffprobe)]);
  const value = {
    ffmpeg: Boolean(ffmpegVersion), ffprobe: Boolean(ffprobeVersion),
    version: ffmpegVersion || null, ffprobeVersion: ffprobeVersion || null,
    maxBytes: MEDIA_MAX_BYTES, timeoutMs: MEDIA_TIMEOUT_MS
  };
  statusCache = { at: Date.now(), value };
  return value;
}

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[?::1\]?$)/;
export function validateMediaUrl(input) {
  let url;
  try { url = new URL(String(input || '')); } catch { throw fail('Paste a valid HTTPS video file URL.'); }
  if (url.protocol !== 'https:') throw fail('Media URL must use HTTPS.');
  if (PRIVATE_HOST.test(url.hostname) || url.hostname.endsWith('.local') || url.hostname.endsWith('.internal')) {
    throw fail('Media URL must be publicly accessible, not a local address.');
  }
  return url;
}

const EXT_BY_TYPE = {
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'video/x-matroska': 'mkv', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a'
};
export function mediaExtension(url, contentType = '') {
  const fromPath = url.pathname.split('.').pop()?.toLowerCase();
  if (['mp4', 'mov', 'webm', 'mkv', 'mp3', 'm4a'].includes(fromPath)) return fromPath;
  return EXT_BY_TYPE[String(contentType).split(';')[0].trim().toLowerCase()] || '';
}

// Download a user-provided HTTPS media file with size bound. Returns buffer.
export async function downloadMediaBuffer(input, fetchImpl = fetch) {
  const url = validateMediaUrl(input);
  let response;
  try { response = await fetchImpl(url); }
  catch { throw fail('Could not download that URL. Check the link and try again.', 502); }
  if (!response.ok) throw fail(`Download failed (${response.status}). Check the link.`, 502);
  const contentType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const extension = mediaExtension(url, contentType);
  if (!extension || (contentType && !contentType.startsWith('video/') && !contentType.startsWith('audio/')
      && contentType !== 'application/octet-stream')) {
    throw fail('That URL is not a video/audio file. Paste a direct MP4, MOV, WebM, or MKV file link.');
  }
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MEDIA_MAX_BYTES) throw fail(`File is too large for media tools (${MEDIA_MAX_BYTES / 1048576} MB limit).`, 413);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw fail('Downloaded file is empty.', 502);
  if (buffer.length > MEDIA_MAX_BYTES) throw fail(`File is too large for media tools (${MEDIA_MAX_BYTES / 1048576} MB limit).`, 413);
  const fileName = decodeURIComponent(url.pathname.split('/').pop() || `media.${extension}`)
    .replace(/[^a-zA-Z0-9._-]+/g, '-') || `media.${extension}`;
  return { buffer, contentType: contentType || 'video/mp4', extension, fileName, sourceUrl: url.href };
}

// Run fn with input buffer written to a temp dir; always cleans up.
export async function withTempMedia(buffer, extension, fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ytstudio-media-'));
  const inputPath = path.join(dir, `input.${extension || 'mp4'}`);
  try {
    await fsp.writeFile(inputPath, buffer);
    return await fn({ dir, inputPath });
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const parseDuration = text => {
  const m = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(text || '');
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
};

// Probe via ffprobe when present, else parse `ffmpeg -i` output.
export async function probeMedia(buffer, extension, env = process.env) {
  const { ffmpeg, ffprobe } = await mediaToolPaths(env);
  return withTempMedia(buffer, extension, async ({ inputPath }) => {
    try {
      const { code, stdout } = await runTool(ffprobe, [
        '-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', inputPath
      ]);
      if (code === 0 && stdout.trim()) {
        const data = JSON.parse(stdout);
        const video = (data.streams || []).find(s => s.codec_type === 'video');
        const audio = (data.streams || []).find(s => s.codec_type === 'audio');
        return {
          durationSeconds: Number(data.format?.duration || video?.duration || 0) || null,
          sizeBytes: Number(data.format?.size || buffer.length),
          format: data.format?.format_name || null,
          video: video ? { codec: video.codec_name, width: video.width, height: video.height } : null,
          audio: audio ? { codec: audio.codec_name, channels: audio.channels } : null
        };
      }
    } catch (error) {
      if (error.code === 'MEDIA_TIMEOUT') throw error;
      // fall through to ffmpeg parsing
    }
    const { stderr } = await runTool(ffmpeg, ['-hide_banner', '-i', inputPath]);
    const videoMatch = /Stream.*Video:\s*([a-z0-9_]+)[^,]*,\s*[^,]*,\s*(\d+)x(\d+)/i.exec(stderr);
    const audioMatch = /Stream.*Audio:\s*([a-z0-9_]+)/i.exec(stderr);
    if (!videoMatch && !audioMatch && !parseDuration(stderr)) {
      throw fail('Could not read that media file. It may be corrupt or unsupported.', 422);
    }
    return {
      durationSeconds: parseDuration(stderr), sizeBytes: buffer.length, format: null,
      video: videoMatch ? { codec: videoMatch[1], width: Number(videoMatch[2]), height: Number(videoMatch[3]) } : null,
      audio: audioMatch ? { codec: audioMatch[1], channels: null } : null
    };
  });
}

async function ffmpegToBuffer(buffer, extension, buildArgs, outName, env) {
  const { ffmpeg } = await mediaToolPaths(env);
  return withTempMedia(buffer, extension, async ({ dir, inputPath }) => {
    const outputPath = path.join(dir, outName);
    const { code, stderr } = await runTool(ffmpeg, buildArgs(inputPath, outputPath));
    if (code !== 0) {
      const tail = stderr.trim().split('\n').slice(-2).join(' ').slice(0, 300);
      throw fail(`ffmpeg failed. ${tail || 'Check the file and try again.'}`, 422);
    }
    const out = await fsp.readFile(outputPath).catch(() => null);
    if (!out?.length) throw fail('ffmpeg produced no output. Check the file and try again.', 422);
    if (out.length > MEDIA_MAX_BYTES) throw fail('Output is too large for media tools.', 413);
    return out;
  });
}

export const thumbnailMedia = (buffer, extension, atSeconds = 1, env) => {
  const at = Math.max(0, Math.min(3600, Number(atSeconds) || 0));
  return ffmpegToBuffer(buffer, extension,
    (input, output) => ['-hide_banner', '-loglevel', 'error', '-ss', String(at), '-i', input,
      '-frames:v', '1', '-vf', 'scale=540:-2', '-q:v', '3', '-y', output],
    'thumbnail.jpg', env);
};

export const extractAudioMedia = (buffer, extension, env) =>
  ffmpegToBuffer(buffer, extension,
    (input, output) => ['-hide_banner', '-loglevel', 'error', '-i', input, '-vn',
      '-codec:a', 'libmp3lame', '-b:a', '128k', '-y', output],
    'audio.mp3', env);

// Convert/resize to a 1080x1920 (9:16) Shorts MP4, H.264 + AAC, padded.
export const convertShortsMedia = (buffer, extension, env) =>
  ffmpegToBuffer(buffer, extension,
    (input, output) => ['-hide_banner', '-loglevel', 'error', '-i', input,
      '-vf', 'scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30',
      '-codec:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
      '-codec:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-y', output],
    'shorts-1080x1920.mp4', env);

export const mediaId = () => `media-${crypto.randomUUID()}`;
