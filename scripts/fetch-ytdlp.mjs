// Fetch the standalone yt-dlp Linux binary (no Python needed) into
// server/bin/yt-dlp. Runs from postinstall so Vercel builds include it in
// the function bundle (see vercel.json functions.includeFiles).
// A failed download logs loudly but exits 0: the app still boots and
// reports system.ytdlp.available=false instead of breaking the deploy.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dest = path.join(root, 'server', 'bin', 'yt-dlp');
const url = process.env.YTDLP_DOWNLOAD_URL
  || 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux';

const version = bin => new Promise(resolve => {
  execFile(bin, ['--version'], { timeout: 20_000 }, (error, stdout) =>
    resolve(error ? '' : String(stdout || '').trim().split('\n')[0]));
});

if (process.env.YTDLP_SKIP_FETCH === '1') {
  console.log('[fetch-ytdlp] Skipped (YTDLP_SKIP_FETCH=1).');
  process.exit(0);
}
if (process.platform !== 'linux') {
  console.warn(`[fetch-ytdlp] WARNING: standalone binary is Linux-only, platform is ${process.platform}. yt-dlp will fall back to youtube-dl-exec/PATH.`);
  process.exit(0);
}

const existing = fs.existsSync(dest) ? await version(dest) : '';
if (existing) {
  console.log(`[fetch-ytdlp] yt-dlp ${existing} already present at server/bin/yt-dlp.`);
  process.exit(0);
}

let lastError = null;
for (let attempt = 1; attempt <= 3; attempt += 1) {
  try {
    console.log(`[fetch-ytdlp] Downloading standalone yt-dlp (attempt ${attempt}/3): ${url}`);
    let buffer;
    try {
      const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      buffer = Buffer.from(await response.arrayBuffer());
    } catch (fetchError) {
      // Some environments need a proxy Node fetch ignores; curl honours it.
      console.warn(`[fetch-ytdlp] Direct download failed (${fetchError.message}), trying curl.`);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await new Promise((resolve, reject) => {
        execFile('curl', ['-fsSL', '--max-time', '120', '-o', `${dest}.tmp`, url],
          { timeout: 130_000 }, error => (error ? reject(error) : resolve()));
      });
      buffer = await fsp.readFile(`${dest}.tmp`);
    }
    if (buffer.length < 1_000_000) throw new Error(`download too small (${buffer.length} bytes)`);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.writeFile(`${dest}.tmp`, buffer);
    await fsp.chmod(`${dest}.tmp`, 0o755);
    await fsp.rename(`${dest}.tmp`, dest);
    const fetched = await version(dest);
    if (!fetched) throw new Error('binary downloaded but --version failed');
    console.log(`[fetch-ytdlp] yt-dlp ${fetched} ready at server/bin/yt-dlp (${(buffer.length / 1048576).toFixed(1)} MB).`);
    process.exit(0);
  } catch (error) {
    lastError = error;
    console.warn(`[fetch-ytdlp] Attempt ${attempt} failed: ${error.message}`);
  }
}
console.error(`[fetch-ytdlp] ERROR: could not fetch standalone yt-dlp (${lastError?.message}). `
  + 'The app will boot with system.ytdlp.available=false; account listing falls back to public-page routes. '
  + 'Redeploy or set YTDLP_PATH to fix.');
process.exit(0);
