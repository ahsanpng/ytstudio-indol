import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import cors from 'cors';
import express from 'express';
import { MemoryStore } from './store.js';
import {
  CATEGORIES, CHECKLIST_KEYS, DEFAULT_SETTINGS, FORMATS, PRODUCTION_SPEC,
  assignSlots, buildCalendar, buildYouTubeMetadata, bulkStats, checklistProgress,
  metadataPack, metadataQuality, nextBestAction, nextDailySlot, parseCsv,
  readiness, scoreIdea, scriptMetrics, validateVideo, videoReference, zonedLocalToUtc
} from './utils.js';
import {
  buildAuthUrl, decryptToken, encryptToken, exchangeCode, fetchChannel,
  refreshAccessToken, resumableUpload, revokeToken, verifyOAuthState,
  youtubeConfig, youtubeConfigStatus
} from './youtube.js';
import {
  WATCHER_SECRET_KEYS, dueSources, fetchManualPost, fetchSourcePosts, generateAiPackage,
  loadChannelPosts, sourceCheckBlocker, nextSourceCheck, normalizePost, parseChannelUrl, pollRender,
  postDedupeKey, productionPackage, requestRender, resolveYouTubeChannelId,
  resolveYouTubeVideoChannel, validateSource, watcherStats
} from './watcher.js';
import {
  analyzeCopyright, buildAdhocCopyrightInput, copyrightGate, defaultCopyrightAssets,
  normalizeCopyrightReport, runExternalCopyrightCheck
} from './copyright.js';
import { bulkValidate, metadataScore, normalizeBulkRow } from './tools.js';
import { buildWorkspaceExport, prepareWorkspaceImport } from './workspace.js';
import {
  convertShortsMedia, downloadMediaBuffer, extractAudioMedia, mediaId,
  mediaToolsStatus, probeMedia, thumbnailMedia
} from './media.js';
import { CLOUDINARY_KEYS, pingCloudinary, storageStatus, storeBuffer } from './storage.js';
import { downloadWithYtdlp, runYtdlp, ytdlpStatus } from './ytdlp.js';
import {
  MANAGEMENT_STAGES, adaptGeneratedSeo, backoffMs, extractSourceSeo, overviewCounts
} from './management.js';
import {
  AI_VIDEO_SECRET_KEYS, aiVideoConfig, aiVideoWaitReason, generationRouteInfo,
  planSlots, pollAiVideo, resolveGenerationRoute, submitAiVideo
} from './aivideo.js';

const id = prefix => `${prefix}-${crypto.randomUUID()}`;
const now = () => new Date().toISOString();
const route = handler => async (req, res) => {
  try { await handler(req, res); }
  catch (error) {
    // Map database errors to honest, friendly messages. Raw driver errors
    // (E11000 duplicate key, validation dumps) must never reach the client.
    let status = error.status || 400;
    let message = error.message;
    if (error.code === 11000) {
      status = 409;
      message = error.keyPattern?.email
        ? 'An account with this email already exists. Log in instead.'
        : error.keyPattern?.reference
          ? 'Another video already has this title and file name. Change one of them.'
          : error.keyPattern?.dayNumber
            ? 'That pipeline day number is already used.'
            : error.keyPattern?.dedupeKey
              ? 'That source post was already imported.'
              : 'That record already exists.';
    } else if (error.name === 'ValidationError') {
      status = 400;
      message = Object.values(error.errors || {}).map(e => e.message).join(' ') || 'Some fields are invalid.';
    } else if (error.name === 'CastError') {
      status = 400;
      message = 'Some fields have the wrong format.';
    }
    res.status(status).json({
      ok: false, error: message, ...(error.code && error.code !== 11000 ? { code: error.code } : {})
    });
  }
};
const timingSafeEqual = (a, b) => {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
};
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const cleanChecklist = (input = {}, base = {}) => Object.fromEntries(
  CHECKLIST_KEYS.map(key => [key, Boolean(input[key] ?? base[key])])
);
const factStatus = (source1, source2, requested) => {
  if (requested === 'needs_revision') return requested;
  if (source1 && source2) return 'two_sources';
  if (source1 || source2) return 'one_source';
  return 'not_started';
};


export function createApp(baseStore = new MemoryStore(), options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  // yt-dlp lists/downloads account videos itself. When fetch is mocked in
  // tests, yt-dlp stays off unless a runner is injected explicitly.
  const ytdlpRunner = options.ytdlpRunner !== undefined ? options.ytdlpRunner
    : options.fetchImpl ? null : runYtdlp;
  const app = express();
  app.use(cors({ origin: process.env.CLIENT_ORIGIN || true }));
  app.use(express.json({ limit: '5mb' })); // Workspace backups can exceed 1 MB.
  app.use((error, req, res, next) => {
    if (error?.type === 'entity.parse.failed' || error instanceof SyntaxError) {
      return res.status(400).json({ ok: false, error: 'Request body is not valid JSON.' });
    }
    if (error?.type === 'entity.too.large') {
      return res.status(413).json({ ok: false, error: 'Request body is too large.' });
    }
    return next(error);
  });

  // --- User accounts (no admin role) ---
  const hashPassword = password => new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, 64, (err, key) => err ? reject(err) : resolve(`${salt}:${key.toString('hex')}`));
  });
  const verifyPassword = (password, stored) => new Promise(resolve => {
    const [salt, hash] = String(stored || '').split(':');
    if (!salt || !hash) return resolve(false);
    crypto.scrypt(password, salt, 64, (err, key) => {
      if (err) return resolve(false);
      const expected = Buffer.from(hash, 'hex');
      resolve(key.length === expected.length && crypto.timingSafeEqual(key, expected));
    });
  });
  const publicUser = user => user ? { id: user.id, name: user.name, email: user.email, createdAt: user.createdAt } : null;
  const sessionCookie = (req, token, maxAge) => {
    const forwarded = String(req.get?.('x-forwarded-proto') || '').split(',')[0].trim();
    const secure = Boolean(env.VERCEL) || req.protocol === 'https' || forwarded === 'https';
    const expires = new Date(Date.now() + maxAge * 1000).toUTCString();
    return `ytstudio_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}; Expires=${expires}${secure ? '; Secure' : ''}`;
  };
  const safeDecode = value => { try { return decodeURIComponent(value); } catch { return value; } };
  const readCookie = req => Object.fromEntries(String(req.headers.cookie || '').split(';')
    .map(part => part.trim().split('=').map(safeDecode)).filter(part => part[0]));
  const startSession = async (req, res, user) => {
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await baseStore.createSession({
      id: id('session'), userId: user.id, tokenHash,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
    });
    res.setHeader('Set-Cookie', sessionCookie(req, token, 7 * 24 * 60 * 60));
    return token;
  };
  // Scoped store: every query is bound to the logged-in owner.
  const scopedStore = ownerId => ({
    dashboard: () => baseStore.dashboard(ownerId),
    saveVideo: video => baseStore.saveVideo(ownerId, video),
    deleteVideo: videoId => baseStore.deleteVideo(ownerId, videoId),
    saveSettings: settings => baseStore.saveSettings(ownerId, settings),
    addEvent: event => baseStore.addEvent(ownerId, event),
    getYouTubeConnection: () => baseStore.getYouTubeConnection(ownerId),
    saveYouTubeConnection: c => baseStore.saveYouTubeConnection(ownerId, c),
    deleteYouTubeConnection: () => baseStore.deleteYouTubeConnection(ownerId),
    listSecrets: () => baseStore.listSecrets(ownerId),
    getSecret: key => baseStore.getSecret(ownerId, key),
    saveSecret: secret => baseStore.saveSecret(ownerId, secret),
    deleteSecret: key => baseStore.deleteSecret(ownerId, key),
    claimVideo: (videoId, claimId) => baseStore.claimVideo(ownerId, videoId, claimId),
    saveSource: source => baseStore.saveSource(ownerId, source),
    deleteSource: sourceId => baseStore.deleteSource(ownerId, sourceId),
    saveSourcePost: post => baseStore.saveSourcePost(ownerId, post),
    deleteSourcePost: postId => baseStore.deleteSourcePost(ownerId, postId),
    saveAiJob: job => baseStore.saveAiJob(ownerId, job),
    deleteAiJob: jobId => baseStore.deleteAiJob(ownerId, jobId),
    listManagement: () => baseStore.listManagement(ownerId),
    saveManagement: item => baseStore.saveManagement(ownerId, item),
    deleteManagement: itemId => baseStore.deleteManagement(ownerId, itemId),
    replaceWorkspace: workspace => baseStore.replaceWorkspace(ownerId, workspace)
  });

  // --- Write-only secrets, encrypted at rest ---
  const SECRET_KEYS = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'MONGODB_URI',
    'TOKEN_ENCRYPTION_KEY', ...CLOUDINARY_KEYS, 'BLOB_READ_WRITE_TOKEN', 'CRON_SECRET', ...WATCHER_SECRET_KEYS, ...AI_VIDEO_SECRET_KEYS];
  const bootstrapKey = () => env.SECRET_MASTER_KEY || env.TOKEN_ENCRYPTION_KEY || '';
  const ephemeralKey = crypto.randomBytes(32).toString('base64');
  const secretMasterKey = () => bootstrapKey() || ephemeralKey;
  const secretsPersistent = () => Boolean(baseStore.isMongo && bootstrapKey());
  const resolveEnv = async ownerId => {
    const resolved = { ...env };
    const sources = {};
    if (ownerId) {
      for (const secret of await baseStore.listSecrets(ownerId)) {
        try {
          const value = decryptToken(secret.encryptedValue, secretMasterKey());
          if (!resolved[secret.key]) { resolved[secret.key] = value; sources[secret.key] = 'Saved in app'; }
          else sources[secret.key] = 'Environment';
        } catch { sources[secret.key] = 'Saved in app (cannot decrypt)'; }
      }
    }
    for (const key of SECRET_KEYS) if (!sources[key]) sources[key] = resolved[key] ? 'Environment' : 'Missing';
    return { resolved, sources };
  };
  const publicSecrets = async ownerId => {
    const { sources } = await resolveEnv(ownerId);
    const saved = ownerId ? await baseStore.listSecrets(ownerId) : [];
    return SECRET_KEYS.map(key => {
      const record = saved.find(secret => secret.key === key);
      return {
        key, configured: sources[key] !== 'Missing', source: sources[key],
        masked: record ? `••••${record.maskedLast4 || ''}` : (env[key] ? '•••• (environment)' : ''),
        updatedAt: record?.updatedAt || null, persistent: secretsPersistent()
      };
    });
  };

  const requestOrigin = req => {
    if (!req) return '';
    const host = req.get('host');
    const forwarded = String(req.get('x-forwarded-proto') || '').split(',')[0].trim();
    const local = /^(localhost|127\.0\.0\.1)(:|$)/.test(host || '');
    const protocol = forwarded || (local ? req.protocol : 'https');
    return `${protocol}://${host}`;
  };
  const systemStatus = async req => {
    const { resolved, sources } = await resolveEnv(req?.user?.id);
    const youtube = youtubeConfigStatus(resolved, requestOrigin(req));
    return {
      authRequired: true, user: publicUser(req?.user),
      // Demo mode is about the live store. A MONGODB_URI saved in Secrets (or
      // present in env while the process runs on memory) does not make data
      // persistent until the server actually connects with it and redeploys.
      demoMode: !baseStore.isMongo,
      mongoConfigured: Boolean(baseStore.isMongo),
      environment: env.VERCEL ? 'Vercel' : 'Local',
      productionSpec: PRODUCTION_SPEC,
      youtube,
      env: { ...youtube.env, BLOB_READ_WRITE_TOKEN: Boolean(resolved.BLOB_READ_WRITE_TOKEN), CRON_SECRET: Boolean(resolved.CRON_SECRET),
        ...Object.fromEntries(CLOUDINARY_KEYS.map(key => [key, Boolean(resolved[key])])) },
      secretSources: sources, secretsPersistent: secretsPersistent(),
      storage: storageStatus(resolved),
      mediaTools: await mediaToolsStatus(env),
      ytdlp: ytdlpRunner ? await ytdlpStatus(env, ytdlpRunner)
        : { available: false, version: null },
      watcher: {
        youtubeApi: Boolean(resolved.YOUTUBE_API_KEY),
        meta: Boolean(resolved.META_ACCESS_TOKEN),
        tiktok: Boolean(resolved.TIKTOK_ACCESS_TOKEN),
        ai: Boolean(resolved.AI_API_KEY),
        aiVideo: Boolean(resolved.AI_VIDEO_API_KEY),
        renderWorker: Boolean(resolved.RENDER_WORKER_URL),
        copyrightProvider: Boolean(resolved.COPYRIGHT_PROVIDER_URL),
        env: Object.fromEntries(WATCHER_SECRET_KEYS.map(key => [key, Boolean(resolved[key])]))
      },
      warnings: [
        ...(!secretsPersistent() ? ['Saved secrets are temporary until MONGODB_URI and a bootstrap TOKEN_ENCRYPTION_KEY are set in Vercel.'] : []),
        ...(!baseStore.isMongo ? ['MongoDB is not connected. Data and secrets are temporary demo data and can reset.'] : []),
        ...(youtube.missing.length ? [`YouTube connection needs: ${youtube.missing.join(', ')}.`] : [])
      ]
    };
  };
  const publicConnection = connection => {
    if (!connection) return null;
    const { encryptedRefreshToken, ...safe } = connection;
    return { ...safe, hasRefreshToken: Boolean(encryptedRefreshToken) };
  };

  // Public: health, auth, OAuth callback, cron. Everything else needs a user session.
  app.use('/api', async (req, res, next) => {
    try {
      const publicPaths = ['/health', '/auth/signup', '/auth/login', '/youtube/callback', '/cron/auto-check', '/render/callback'];
      // Chrome extension / Muse agent: token auth, separate from session.
      if (req.path.startsWith('/extension/jobs')) {
        const extToken = req.headers.authorization?.replace(/^Bearer\s+/i, '') ||
          String(req.headers['x-extension-token'] || '');
        if (!extToken) return res.status(401).json({ ok: false, error: 'Extension token required.' });
        const extHash = crypto.createHash('sha256').update(extToken).digest('hex');
        for (const ownerId of await baseStore.listOwnerIds()) {
          const record = await baseStore.getSecret(ownerId, 'EXTENSION_TOKEN_HASH');
          const stored = record?.encryptedValue || '';
          if (stored && stored.length === extHash.length &&
              crypto.timingSafeEqual(Buffer.from(stored), Buffer.from(extHash))) {
            req.user = await baseStore.findUserById(ownerId);
            if (req.user) { req.store = scopedStore(ownerId); req.extensionAuth = true; }
            break;
          }
        }
        if (!req.user) return res.status(401).json({ ok: false, error: 'Extension token is invalid or revoked.' });
        return next();
      }
      const token = req.headers.authorization?.replace(/^Bearer\s+/i, '') || readCookie(req).ytstudio_session;
      if (token) {
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        const session = await baseStore.findSession(tokenHash);
        if (session && new Date(session.expiresAt) > new Date()) {
          req.user = await baseStore.findUserById(session.userId);
          req.sessionTokenHash = tokenHash;
          if (req.user) req.store = scopedStore(req.user.id);
          // Sliding renewal: an active user should not be logged out just
          // because 7 days passed since login. Extend at most once a day
          // (when under 6 days remain) and reissue the cookie.
          const remainingMs = new Date(session.expiresAt).getTime() - Date.now();
          if (req.user && remainingMs < 6 * 24 * 60 * 60 * 1000) {
            const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
            await baseStore.touchSession(tokenHash, expiresAt);
            if (!req.headers.authorization) {
              res.setHeader('Set-Cookie', sessionCookie(req, token, 7 * 24 * 60 * 60));
            }
          }
        }
      }
      if (publicPaths.includes(req.path)) return next();
      if (!req.user) return res.status(401).json({ ok: false, error: 'Log in to continue.', authRequired: true });
      // Cookie-auth mutations need a custom header (CSRF defence with SameSite=Lax).
      // /blob/upload is called by the Vercel Blob client library, which
      // cannot set custom headers; it still requires a valid session and a
      // JSON body (not a simple cross-site form post), so it is exempt.
      if (!['GET', 'HEAD'].includes(req.method) && !req.headers.authorization &&
          req.path !== '/blob/upload' &&
          req.headers['x-requested-with'] !== 'ytstudio') {
        return res.status(403).json({ ok: false, error: 'Missing request header. Refresh the page and try again.' });
      }
      return next();
    } catch (error) {
      // A store/database failure must answer 500, never crash the process.
      return res.status(500).json({ ok: false, error: 'Server error. Please try again in a moment.' });
    }
  });

  const event = async (req, videoId, name, detail) => req.store.addEvent({ id: id('event'), videoId, event: name, detail, createdAt: now() });
  const enrichVideo = video => ({ ...video, quality: metadataQuality(video), checklistProgress: checklistProgress(video.checklist) });
  const enrichPipeline = item => ({
    ...item, scores: item.scores || scoreIdea(item),
    scriptMetrics: scriptMetrics(item.script, item.hook),
    checklistProgress: checklistProgress(item.checklist)
  });
  const dashboard = async req => {
    const raw = await req.store.dashboard();
    const data = {
      ...raw,
      settings: { channelConfirmed: false, ...raw.settings },
      videos: raw.videos.map(enrichVideo),
      pipeline: raw.pipeline.map(enrichPipeline)
    };
    const calendar = buildCalendar(data.videos, data.settings.dailyTime, 14, new Date(), data.settings.timezone);
    const futureDays = calendar.filter(day => day.state !== 'past_empty');
    const coveredDays = futureDays.filter(day => day.videoId).length;
    const coverage = {
      covered: coveredDays, total: futureDays.length,
      percent: futureDays.length ? Math.round(coveredDays / futureDays.length * 100) : 0
    };
    return {
      ...data, youtubeConnection: publicConnection(raw.youtubeConnection),
      readiness: readiness(data),
      // Calendar coverage only (the Calendar page reads insights.coverage);
      // the old duplicate Analytics/insights payload is gone.
      insights: { coverage }, coverage,
      bulk: bulkStats(data), calendar,
      watcher: watcherStats(raw.sources || [], raw.sourcePosts || [], raw.aiJobs || []),
      nextAction: nextBestAction(data), system: await systemStatus(req)
    };
  };
  const findVideo = async (req, videoId) => {
    const data = await req.store.dashboard();
    const video = data.videos.find(item => item.id === videoId);
    if (!video) throw fail('Video not found.', 404);
    return { data, video };
  };
  const copyrightHash = value => crypto.createHash('sha256')
    .update(JSON.stringify(value)).digest('hex').slice(0, 32);
  const candidateFromJob = (job, settings) => ({
    hook: job.package?.hook || '', script: job.package?.script || '',
    title: job.package?.title || '', description: job.package?.description || '',
    captions: (job.package?.scenes || []).map(scene => scene.narration).join(' ') || job.package?.captionSrt || '',
    visualPrompts: job.package?.visualPrompts || [],
    scenes: job.package?.scenes || [], thumbnailText: job.package?.thumbnailText || '',
    generatedBy: job.package?.generatedBy || '', factCheckStatus: job.factCheckStatus,
    sourceAttribution: job.package?.sourceAttribution || '',
    syntheticMediaDisclosure: settings.syntheticMedia !== false,
    fileUrl: job.renderedFileUrl || ''
  });
  const candidateFromVideo = (video, settings, job = null) => ({
    hook: job?.package?.hook || '', script: video.script || job?.package?.script || '',
    title: video.title || '', description: video.description || '',
    captions: job ? candidateFromJob(job, settings).captions : '',
    visualPrompts: job?.package?.visualPrompts || [], scenes: job?.package?.scenes || [],
    thumbnailText: video.thumbnailText || '', generatedBy: job?.package?.generatedBy || '',
    factCheckStatus: video.factCheckStatus,
    sourceAttribution: video.sourceAttribution || job?.package?.sourceAttribution || '',
    syntheticMediaDisclosure: settings.syntheticMedia !== false,
    fileUrl: video.fileUrl || video.blobUrl || '', thumbnailUrl: video.thumbnailUrl || '',
    mediaUrl: video.mediaUrl || '', mediaHash: video.mediaHash || '',
    thumbnailHash: video.thumbnailHash || '', fileHash: video.fileHash || ''
  });
  const buildCopyrightReport = async (req, candidate, source, assets, settings, previousScripts, subject) => {
    const { resolved } = await resolveEnv(req.user.id);
    const local = analyzeCopyright({ candidate, source, assets, settings, previousScripts, manualReviewChecks: true });
    const providerResult = await runExternalCopyrightCheck({
      version: 1, subject, candidate, source: source ? {
        platform: source.platform, url: source.url, author: source.author,
        title: source.title, caption: source.caption, description: source.description
      } : null, assets, localReport: local
    }, resolved, fetchImpl);
    const report = analyzeCopyright({ candidate, source, assets, settings, previousScripts, providerResult, manualReviewChecks: true });
    report.reportHash = copyrightHash({ candidate, sourceId: source?.id || '', assets });
    // Contract superset: riskScore/findings[].id+label/similarity.jaccard etc.,
    // while stored-report fields (score, code, title) keep working.
    return normalizeCopyrightReport(report, {
      id: id('copyright-report'), subject,
      providerConfigured: Boolean(resolved.COPYRIGHT_PROVIDER_URL)
    });
  };
  // Gate state for the copyright testing tool and override responses.
  const copyrightGateState = (report, settings, override = null) => {
    const blocker = copyrightGate(report, settings, { overrideAcknowledged: Boolean(override) });
    const maxAllowedRisk = Number(settings.copyrightMaxAllowedRisk ?? 69);
    return {
      allowed: !blocker, blocker,
      requiresOverride: report.score > maxAllowedRisk || ['high', 'blocked'].includes(report.level),
      riskScore: report.score, level: report.level, maxAllowedRisk,
      autoApproveMaxRisk: Number(settings.copyrightAutoApproveMaxRisk ?? 29),
      overrideAcknowledged: Boolean(override), override: override || null
    };
  };
  const storeCopyrightOnJob = async (req, job, report) => {
    job.copyrightReport = report;
    job.copyrightHistory = [...(job.copyrightHistory || []), report].slice(-20);
    await req.store.saveAiJob(job);
    if (job.videoId) {
      const data = await req.store.dashboard();
      const video = data.videos.find(item => item.id === job.videoId);
      if (video) {
        video.copyrightReport = report;
        video.copyrightHistory = job.copyrightHistory;
        video.copyrightAssets = job.copyrightAssets;
        video.copyrightOverride = job.copyrightOverride || video.copyrightOverride || null;
        await req.store.saveVideo(video);
      }
    }
    await event(req, job.videoId || null, 'copyright_checked',
      `AI job risk ${report.score}/100 (${report.level}); provider ${report.provider.status}.`);
    return report;
  };
  const runCopyrightForJob = async (req, job, post = null) => {
    const data = await req.store.dashboard();
    const storedJob = (data.aiJobs || []).find(item => item.id === job.id) || job;
    const sourcePost = post || (data.sourcePosts || []).find(item => item.id === storedJob.sourcePostId) || null;
    storedJob.copyrightAssets = { ...defaultCopyrightAssets(), ...(storedJob.copyrightAssets || {}) };
    const previousScripts = [
      ...(data.aiJobs || []).filter(item => item.id !== storedJob.id).map(item => item.package?.script),
      ...data.videos.filter(item => item.aiJobId !== storedJob.id).map(item => item.script)
    ].filter(Boolean);
    const report = await buildCopyrightReport(req, candidateFromJob(storedJob, data.settings),
      sourcePost, storedJob.copyrightAssets, data.settings, previousScripts,
      { type: 'ai_job', id: storedJob.id });
    Object.assign(job, storedJob);
    return storeCopyrightOnJob(req, job, report);
  };
  const runCopyrightForVideo = async (req, videoInput) => {
    const data = await req.store.dashboard();
    const video = data.videos.find(item => item.id === videoInput.id) || videoInput;
    const job = (data.aiJobs || []).find(item => item.id === video.aiJobId || item.videoId === video.id) || null;
    const sourcePost = (data.sourcePosts || []).find(item =>
      item.id === video.sourcePostId || item.id === job?.sourcePostId) || null;
    video.copyrightAssets = {
      ...defaultCopyrightAssets(), ...(job?.copyrightAssets || {}), ...(video.copyrightAssets || {})
    };
    const previousScripts = [
      ...data.videos.filter(item => item.id !== video.id).map(item => item.script),
      ...(data.aiJobs || []).filter(item => item.id !== job?.id).map(item => item.package?.script)
    ].filter(Boolean);
    const report = await buildCopyrightReport(req, candidateFromVideo(video, data.settings, job),
      sourcePost, video.copyrightAssets, data.settings, previousScripts,
      { type: 'video', id: video.id, aiJobId: job?.id || null });
    video.copyrightReport = report;
    video.copyrightHistory = [...(video.copyrightHistory || []), report].slice(-20);
    await req.store.saveVideo(video);
    if (job) {
      job.copyrightReport = report;
      job.copyrightHistory = video.copyrightHistory;
      job.copyrightAssets = video.copyrightAssets;
      job.copyrightOverride = video.copyrightOverride || job.copyrightOverride || null;
      await req.store.saveAiJob(job);
    }
    Object.assign(videoInput, {
      copyrightReport: video.copyrightReport, copyrightHistory: video.copyrightHistory,
      copyrightAssets: video.copyrightAssets, copyrightOverride: video.copyrightOverride || null
    });
    await event(req, video.id, 'copyright_checked',
      `Video risk ${report.score}/100 (${report.level}); provider ${report.provider.status}.`);
    return report;
  };
  const recordCopyrightOverride = async (req, subject, report, acknowledgement) => {
    const override = {
      acknowledgedAt: now(), score: report.score, level: report.level,
      reportHash: report.reportHash,
      acknowledgement: typeof acknowledgement === 'string'
        ? acknowledgement : 'User explicitly acknowledged the copyright risk override.'
    };
    subject.copyrightOverride = override;
    await event(req, subject.videoId || subject.id || null, 'copyright_override',
      `Override acknowledged for risk ${report.score}/100 (${report.level}).`);
    return override;
  };
  const gateCopyrightReport = async (req, subject, report, settings, options = {}) => {
    const storedOverride = subject.copyrightOverride?.reportHash === report.reportHash;
    if (options.automatic && storedOverride) return null;
    const acknowledgement = options.copyrightOverrideAcknowledgement;
    const acknowledged = acknowledgement === true || (typeof acknowledgement === 'string' && acknowledgement.trim());
    const blocker = copyrightGate(report, settings, {
      automatic: Boolean(options.automatic), overrideAcknowledged: acknowledged
    });
    if (blocker) return blocker;
    if (!options.automatic && acknowledged &&
        (report.score > Number(settings.copyrightMaxAllowedRisk ?? 69) ||
         ['high', 'blocked'].includes(report.level))) {
      await recordCopyrightOverride(req, subject, report, acknowledgement);
    }
    return null;
  };
  const approveVideo = async (req, video, data, schedule = true, options = {}) => {
    if (video.publishAt && new Date(video.publishAt) <= new Date()) video.publishAt = null; // Stale slot: assign a fresh one below.
    buildYouTubeMetadata(video, data.settings); // Validate before approval unlocks anything.
    const report = await runCopyrightForVideo(req, video);
    const blocker = await gateCopyrightReport(req, video, report, data.settings, options);
    if (blocker) throw fail(blocker, 423);
    if (video.copyrightOverride) await req.store.saveVideo(video);
    video.status = schedule ? 'scheduled' : 'approved';
    video.approvedAt = now(); video.error = null;
    if (schedule && !video.publishAt) {
      video.privacy = 'private';
      video.publishAt = nextDailySlot(data.videos, data.settings.dailyTime, new Date(), data.settings.timezone, data.settings.skipWeekdays || []);
      data.videos.push(video); // Reserve the slot during bulk actions.
    }
    await req.store.saveVideo(video);
    await event(req, video.id, 'approved', video.title);
    return enrichVideo(video);
  };

  app.get('/api/health', route(async (req, res) => {
    const message = baseStore.isMongo
      ? 'Shorts Factory backend is running with persistent storage.'
      : 'Demo mode: MongoDB is not connected yet, so data is temporary and can reset. Connect MongoDB in Setup for permanent storage.';
    if (!req.user) return res.json({ ok: true, message, system: await systemStatus(req) });
    const data = await dashboard(req);
    res.json({ ok: true, message, system: data.system, readiness: data.readiness });
  }));
  app.post('/api/auth/signup', route(async (req, res) => {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!name) throw new Error('Enter your name.');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Enter a valid email address.');
    if (name.length > 120) throw new Error('Name is too long.');
    if (email.length > 254) throw new Error('Email address is too long.');
    if (password.length < 8) throw new Error('Password must be at least 8 characters.');
    if (password.length > 200) throw new Error('Password must be 200 characters or fewer.');
    if (await baseStore.findUserByEmail(email)) throw fail('An account with this email already exists. Log in instead.', 409);
    const user = await baseStore.createUser({
      id: id('user'), name, email, passwordHash: await hashPassword(password),
      createdAt: now()
    });
    const token = await startSession(req, res, user);
    res.status(201).json({ ok: true, user: publicUser(user), token });
  }));
  app.post('/api/auth/login', route(async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const user = await baseStore.findUserByEmail(email);
    if (!user && !baseStore.isMongo) {
      throw Object.assign(
        fail('Account not found. Demo mode accounts are temporary and may have reset because the database is not connected. Create the account again, then connect MongoDB in Setup.', 401),
        { code: 'ACCOUNT_NOT_FOUND_DEMO' }
      );
    }
    if (!user || String(req.body.password || '').length > 200 ||
        !(await verifyPassword(String(req.body.password || ''), user.passwordHash))) {
      throw fail('Email or password is incorrect.', 401);
    }
    const token = await startSession(req, res, user);
    res.json({ ok: true, user: publicUser(user), token });
  }));
  app.post('/api/auth/logout', route(async (req, res) => {
    if (req.sessionTokenHash) await baseStore.deleteSession(req.sessionTokenHash);
    res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
    res.json({ ok: true });
  }));
  app.get('/api/auth/me', route(async (req, res) => {
    res.json({ ok: true, user: publicUser(req.user), system: await systemStatus(req) });
  }));
  app.put('/api/auth/profile', route(async (req, res) => {
    const name = String(req.body.name || '').trim();
    if (!name) throw new Error('Enter your name.');
    const user = await baseStore.updateUser(req.user.id, { name });
    await event(req, null, 'profile_updated', 'Profile name updated.');
    res.json({ ok: true, user: publicUser(user) });
  }));
  app.post('/api/auth/change-password', route(async (req, res) => {
    const current = String(req.body.currentPassword || '');
    const next = String(req.body.newPassword || '');
    if (!(await verifyPassword(current, req.user.passwordHash))) throw fail('Current password is incorrect.', 401);
    if (next.length < 8) throw new Error('New password must be at least 8 characters.');
    await baseStore.updateUser(req.user.id, { passwordHash: await hashPassword(next) });
    await baseStore.deleteUserSessions(req.user.id);
    const token = await startSession(req, res, req.user);
    await event(req, null, 'password_changed', 'Password changed. Other sessions were signed out.');
    res.json({ ok: true, token });
  }));
  app.delete('/api/auth/account', route(async (req, res) => {
    if (req.body.confirm !== 'DELETE') throw new Error('Type DELETE to confirm account deletion.');
    if (!(await verifyPassword(String(req.body.password || ''), req.user.passwordHash))) {
      throw fail('Password is incorrect.', 401);
    }
    await baseStore.deleteUser(req.user.id);
    res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
    res.json({ ok: true, deleted: true });
  }));
  app.get('/api/auth/export', route(async (req, res) => {
    const exported = buildWorkspaceExport(await req.store.dashboard(), req.user, now());
    res.json({
      ...exported,
      // Legacy top-level fields for older downloads and tools.
      videos: exported.workspace.videos, pipeline: exported.workspace.pipeline,
      settings: exported.workspace.settings, events: exported.workspace.events,
      sources: exported.workspace.sources, sourcePosts: exported.workspace.sourcePosts,
      aiJobs: exported.workspace.aiJobs
    });
  }));
  app.get('/api/workspace/export', route(async (req, res) => {
    res.json(buildWorkspaceExport(await req.store.dashboard(), req.user, now()));
  }));
  app.post('/api/workspace/import', route(async (req, res) => {
    const prepared = prepareWorkspaceImport(req.body, req.user.id);
    const settings = prepared.workspace.settings;
    // Repair a few settings instead of rejecting an otherwise valid backup.
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(settings.dailyTime)) settings.dailyTime = DEFAULT_SETTINGS.dailyTime;
    try { new Intl.DateTimeFormat('en-US', { timeZone: settings.timezone }); }
    catch { settings.timezone = DEFAULT_SETTINGS.timezone; }
    if (!['public', 'unlisted', 'private'].includes(settings.defaultPrivacy)) settings.defaultPrivacy = 'private';
    if (!['manual', 'safe_auto'].includes(settings.retryPolicy)) settings.retryPolicy = 'manual';
    if (!['template', 'openai', 'gemini', 'custom'].includes(settings.aiProvider)) settings.aiProvider = 'template';
    validateSettings(settings);
    await req.store.replaceWorkspace(prepared.workspace);
    await event(req, null, 'workspace_restored',
      `Workspace restored: ${prepared.counts.videos} videos, ${prepared.counts.pipeline} ideas, ` +
      `${prepared.counts.sources} watched accounts. Channel verification and test status were reset.`);
    res.json({
      ok: true, restored: true, counts: prepared.counts, skipped: prepared.skipped,
      note: 'Secrets, passwords, and YouTube tokens were not imported. Reconnect YouTube and rerun the private test before automation.'
    });
  }));

  // --- Secrets control (write-only, masked, audited without values) ---
  const validateSecretValue = (key, value) => {
    const clean = String(value || '').trim();
    if (!clean) throw new Error('Enter a value first.');
    if (key === 'GOOGLE_CLIENT_ID' && !/\.apps\.googleusercontent\.com$/.test(clean)) {
      throw new Error('Google Client ID should end with .apps.googleusercontent.com.');
    }
    if (key === 'MONGODB_URI' && !/^mongodb(\+srv)?:\/\//.test(clean)) {
      throw new Error('MongoDB URI must start with mongodb:// or mongodb+srv://.');
    }
    if (key === 'TOKEN_ENCRYPTION_KEY') {
      const ok = /^[a-f0-9]{64}$/i.test(clean) || Buffer.from(clean, 'base64').length === 32;
      if (!ok) throw new Error('Encryption key must be 32 bytes: 64 hex characters or base64 from the generator.');
    }
    if (key === 'RENDER_WORKER_URL' || key === 'COPYRIGHT_PROVIDER_URL' || key === 'AI_VIDEO_BASE_URL') {
      let url;
      try { url = new URL(clean); } catch { throw new Error('Provider URL is invalid.'); }
      if (url.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(url.hostname)) {
        throw new Error('Provider URL must use HTTPS.');
      }
    }
    if (key === 'CLOUDINARY_CLOUD_NAME' && !/^[a-z0-9][a-z0-9_-]*$/i.test(clean)) {
      throw new Error('Cloud Name looks wrong. Copy it from the Cloudinary dashboard home page.');
    }
    if (clean.length < 4) throw new Error('That value looks too short. Check and try again.');
    return clean;
  };
  app.get('/api/secrets', route(async (req, res) => {
    res.json({
      ok: true, secrets: await publicSecrets(req.user.id),
      persistent: secretsPersistent(),
      note: secretsPersistent()
        ? 'Secrets are encrypted in MongoDB and never shown again.'
        : 'Temporary demo storage: set MONGODB_URI and a bootstrap TOKEN_ENCRYPTION_KEY in Vercel so saved secrets persist.'
    });
  }));
  app.put('/api/secrets/:key', route(async (req, res) => {
    const key = req.params.key;
    if (!SECRET_KEYS.includes(key)) throw fail('Unknown secret name.', 404);
    if (req.body.confirm !== true) throw new Error('Confirm replacement before saving this secret.');
    const value = validateSecretValue(key, req.body.value);
    if (env.VERCEL && !secretsPersistent()) {
      throw new Error('Cannot persist secrets yet. Set MONGODB_URI and TOKEN_ENCRYPTION_KEY in Vercel first, redeploy, then save secrets here.');
    }
    // Changing the encryption key re-encrypts the YouTube refresh token safely.
    if (key === 'TOKEN_ENCRYPTION_KEY' && env.TOKEN_ENCRYPTION_KEY && value !== env.TOKEN_ENCRYPTION_KEY) {
      // The environment key wins at runtime, so re-encrypting with a saved
      // key would make the YouTube token undecryptable. Refuse honestly.
      throw new Error('TOKEN_ENCRYPTION_KEY is set in the Vercel environment and takes precedence. Change it there, redeploy, then reconnect YouTube. The saved value was not changed.');
    }
    if (key === 'TOKEN_ENCRYPTION_KEY') {
      const connection = await req.store.getYouTubeConnection();
      if (connection?.encryptedRefreshToken) {
        const { resolved } = await resolveEnv(req.user.id);
        let refreshToken;
        try {
          refreshToken = decryptToken(connection.encryptedRefreshToken, resolved.TOKEN_ENCRYPTION_KEY);
        } catch {
          throw new Error('Existing YouTube token cannot be decrypted with the current key. Reconnect YouTube before changing the key.');
        }
        connection.encryptedRefreshToken = encryptToken(refreshToken, value);
        await req.store.saveYouTubeConnection(connection);
      }
    }
    await req.store.saveSecret({
      id: `${req.user.id}:${key}`, key,
      encryptedValue: encryptToken(value, secretMasterKey()),
      maskedLast4: value.slice(-4), updatedAt: now()
    });
    await event(req, null, 'secret_saved', `${key} saved (value hidden).`);
    res.json({
      ok: true, secrets: await publicSecrets(req.user.id),
      note: key === 'MONGODB_URI'
        ? 'Saved. MongoDB URI changes need the same value in Vercel env and a redeploy to become the live database.'
        : env[key]
          ? 'Saved. Note: a Vercel environment value for this key exists and takes precedence until it is removed and redeployed.'
          : 'Secret saved. It will not be shown again.'
    });
  }));
  app.delete('/api/secrets/:key', route(async (req, res) => {
    const key = req.params.key;
    if (!SECRET_KEYS.includes(key)) throw fail('Unknown secret name.', 404);
    if (req.body.confirm !== true) throw new Error('Confirm deletion before removing this secret.');
    await req.store.deleteSecret(key);
    await event(req, null, 'secret_deleted', `${key} deleted (value hidden).`);
    res.json({ ok: true, secrets: await publicSecrets(req.user.id) });
  }));
  app.post('/api/secrets/:key/test', route(async (req, res) => {
    const key = req.params.key;
    if (!SECRET_KEYS.includes(key)) throw fail('Unknown secret name.', 404);
    let value = req.body.value ? validateSecretValue(key, req.body.value) : '';
    if (!value) {
      const { resolved } = await resolveEnv(req.user.id);
      value = resolved[key] || '';
      if (!value) throw new Error(`${key} is not configured yet.`);
    }
    if (key === 'MONGODB_URI') {
      const mongoose = (await import('mongoose')).default;
      const connection = mongoose.createConnection(value, { serverSelectionTimeoutMS: 5000 });
      try {
        await connection.asPromise();
        await connection.close();
        return res.json({ ok: true, result: 'MongoDB connection works.' });
      } catch {
        await connection.close().catch(() => null);
        throw new Error('MongoDB connection failed. Check the URI, database user, password, and Atlas network access.');
      }
    }
    if (key === 'GOOGLE_CLIENT_ID') return res.json({ ok: true, result: 'Client ID format looks correct. Full proof happens during Connect YouTube.' });
    if (key === 'GOOGLE_CLIENT_SECRET') return res.json({ ok: true, result: 'Client secret is present. It is verified during Connect YouTube.' });
    if (key === 'TOKEN_ENCRYPTION_KEY') {
      const probe = decryptToken(encryptToken('probe', value), value);
      return res.json({ ok: probe === 'probe', result: 'Encryption key works for AES-256-GCM.' });
    }
    if (CLOUDINARY_KEYS.includes(key)) {
      const { resolved } = await resolveEnv(req.user.id);
      const merged = { ...resolved, [key]: value };
      return res.json({ ok: true, result: await pingCloudinary(merged, fetchImpl) });
    }
    if (key === 'BLOB_READ_WRITE_TOKEN') return res.json({ ok: true, result: 'Storage token is present. It is verified on first file upload.' });
    if (key === 'RENDER_WORKER_URL') return res.json({ ok: true, result: 'Render worker URL format looks correct. It is verified when a job is sent.' });
    if (key === 'COPYRIGHT_PROVIDER_URL') return res.json({ ok: true, result: 'Copyright provider URL format looks correct. It is verified on the next copyright check.' });
    if (key === 'COPYRIGHT_PROVIDER_API_KEY') return res.json({ ok: true, result: 'Copyright provider API key is present and will be sent as a Bearer token.' });
    if (key === 'AI_API_KEY') return res.json({ ok: true, result: 'AI API key is present. It is verified on first AI generation.' });
    if (key === 'AI_VIDEO_API_KEY') return res.json({ ok: true, result: 'AI video key is present. It is verified on first video generation.' });
    if (key === 'AI_VIDEO_BASE_URL') return res.json({ ok: true, result: 'AI video base URL format looks correct.' });
    if (key.startsWith('META_')) return res.json({ ok: true, result: 'Meta value is present. It is verified on first Facebook/Instagram check.' });
    if (key.startsWith('TIKTOK_')) return res.json({ ok: true, result: 'TikTok value is present. It is verified on first authorized account check.' });
    if (key === 'YOUTUBE_API_KEY') return res.json({ ok: true, result: 'YouTube API key is present. It is verified on first channel check.' });
    if (key === 'RENDER_WORKER_SECRET') return res.json({ ok: true, result: 'Render worker secret is present and will be sent as a Bearer token.' });
    return res.json({ ok: true, result: 'Cron secret is present. Vercel Cron must send it as a Bearer token.' });
  }));
  app.get('/api/system', route(async (req, res) => res.json({ ok: true, system: await systemStatus(req) })));
  app.get('/api/dashboard', route(async (req, res) => res.json({ ok: true, ...(await dashboard(req)) })));
  app.get('/api/calendar', route(async (req, res) => {
    const data = await dashboard(req);
    res.json({ ok: true, calendar: data.calendar, coverage: data.coverage });
  }));

  // --- Creator tools (logic server-side; frontend is interface-only) ---
  app.post('/api/tools/metadata-score', route(async (req, res) => {
    res.json({ ok: true, ...metadataScore(req.body || {}) });
  }));
  app.post('/api/tools/bulk-validate', route(async (req, res) => {
    res.json({ ok: true, ...bulkValidate(req.body || {}) });
  }));

  app.post('/api/videos', route(async (req, res) => {
    const data = await req.store.dashboard();
    const clean = validateVideo({
      fileName: '', filePath: '', description: '', tags: [], privacy: data.settings.defaultPrivacy,
      publishAt: null, notes: '', category: 'Science', format: 'Why?', thumbnailText: '',
      script: '', source1: '', source2: '', ...req.body
    });
    const video = {
      ...clean, id: id('video'), status: 'draft', youtubeId: null, youtubeUrl: null,
      error: null, views: null, createdAt: now(), approvedAt: null, uploadedAt: null,
      category: CATEGORIES.includes(clean.category) ? clean.category : 'Science',
      format: FORMATS.includes(clean.format) ? clean.format : 'Why?',
      factCheckStatus: factStatus(clean.source1, clean.source2, clean.factCheckStatus),
      scores: scoreIdea(clean), checklist: cleanChecklist(clean.checklist)
    };
    video.reference = videoReference(video);
    const existing = data.videos.find(item => item.reference === video.reference);
    if (existing) return res.json({ ok: true, alreadyExists: true, video: enrichVideo(existing) });
    await req.store.saveVideo(video);
    await event(req, video.id, 'draft_created', video.title);
    return res.status(201).json({ ok: true, video: enrichVideo(video) });
  }));

  app.put('/api/videos/:id', route(async (req, res) => {
    const { data, video } = await findVideo(req, req.params.id);
    const updated = validateVideo({ ...video, ...req.body, id: video.id, status: video.status });
    updated.reference = videoReference(updated);
    if (data.videos.some(item => item.id !== video.id && item.reference === updated.reference)) {
      throw fail('Another video already has this title and file name. Change one of them.', 409);
    }
    updated.scores = scoreIdea(updated);
    updated.checklist = cleanChecklist(req.body.checklist, video.checklist);
    updated.factCheckStatus = factStatus(updated.source1, updated.source2, updated.factCheckStatus);
    await req.store.saveVideo(updated);
    await event(req, video.id, 'video_updated', updated.title);
    res.json({ ok: true, video: enrichVideo(updated) });
  }));
  app.delete('/api/videos/:id', route(async (req, res) => {
    const { video } = await findVideo(req, req.params.id);
    await req.store.deleteVideo(video.id);
    await event(req, video.id, 'video_deleted', video.title);
    res.json({ ok: true });
  }));
  app.post('/api/videos/bulk', route(async (req, res) => {
    const ids = Array.isArray(req.body.ids) ? [...new Set(req.body.ids.map(String))] : [];
    if (!ids.length) throw new Error('Select at least one video.');
    const action = req.body.action;
    if (!['approve_schedule', 'approve', 'back_to_draft', 'delete', 'retry_failed'].includes(action)) throw new Error('Invalid bulk action.');
    const data = await req.store.dashboard();
    const results = [];
    for (const videoId of ids) {
      const video = data.videos.find(item => item.id === videoId);
      if (!video) { results.push({ id: videoId, ok: false, error: 'Not found.' }); continue; }
      if (action === 'delete') {
        await req.store.deleteVideo(video.id); await event(req, video.id, 'video_deleted', video.title);
        results.push({ id: videoId, ok: true });
      } else if (action === 'back_to_draft') {
        Object.assign(video, { status: 'draft', publishAt: null, approvedAt: null, error: null });
        await req.store.saveVideo(video); await event(req, video.id, 'back_to_draft', video.title);
        results.push({ id: videoId, ok: true, video: enrichVideo(video) });
      } else if (action === 'retry_failed') {
        // Only clear failures retry. Uncertain uploads need Studio inspection.
        if (video.status === 'needs_check' || video.status === 'uploading') {
          results.push({ id: videoId, ok: false, error: 'Uncertain upload. Check YouTube Studio first; never blind-retry.' });
        } else if (video.status !== 'failed') {
          results.push({ id: videoId, ok: false, error: 'Only failed videos can be retried.' });
        } else {
          video.status = video.publishAt && new Date(video.publishAt) > new Date() ? 'scheduled' : 'approved';
          video.publishAt = video.status === 'scheduled' ? video.publishAt : null;
          video.error = null; video.claimId = null;
          await req.store.saveVideo(video); await event(req, video.id, 'retry_queued', video.title);
          results.push({ id: videoId, ok: true, video: enrichVideo(video) });
        }
      } else if (video.status !== 'draft') {
        results.push({ id: videoId, ok: false, error: 'Only drafts can be bulk approved.' });
      } else {
        try {
          results.push({ id: videoId, ok: true, video: await approveVideo(req, video, data,
            action === 'approve_schedule', { copyrightOverrideAcknowledgement: req.body.copyrightOverrideAcknowledgement }) });
        } catch (error) { results.push({ id: videoId, ok: false, error: error.message }); }
      }
    }
    res.json({ ok: true, results });
  }));

  // --- Bulk import and auto-scheduler ---
  const importRows = async (req, rows, dryRunOnly) => {
    const data = await req.store.dashboard();
    const seen = new Set(data.videos.map(v => v.reference));
    const results = [];
    for (const [index, row] of rows.entries()) {
      try {
        // Shared with /api/tools/bulk-validate so preview matches import.
        const { coverText, reference, ...clean } = normalizeBulkRow(row, { forcePrivate: true });
        const video = {
          ...clean, id: id('video'), status: 'draft', youtubeId: null, youtubeUrl: null,
          error: null, views: null, createdAt: now(), approvedAt: null, uploadedAt: null,
          factCheckStatus: factStatus(clean.source1, clean.source2), scores: scoreIdea(clean),
          checklist: cleanChecklist(row.checklist)
        };
        video.reference = videoReference(video);
        if (seen.has(video.reference)) {
          results.push({ row: index + 1, ok: false, duplicate: true, title: video.title, error: 'Duplicate of an existing video.' });
          continue;
        }
        seen.add(video.reference);
        if (!dryRunOnly) {
          await req.store.saveVideo(video);
          await event(req, video.id, 'bulk_imported', video.title);
        }
        results.push({ row: index + 1, ok: true, title: video.title, video: dryRunOnly ? null : enrichVideo(video) });
      } catch (error) {
        results.push({ row: index + 1, ok: false, title: row?.title || '', error: error.message });
      }
    }
    return results;
  };
  app.post('/api/videos/import', route(async (req, res) => {
    let rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    let validationErrors = [];
    if (req.body.csv) rows = parseCsv(req.body.csv);
    if (req.body.json) {
      try { rows = JSON.parse(req.body.json); } catch { throw new Error('JSON import is not valid JSON.'); }
      if (!Array.isArray(rows)) throw new Error('JSON import must be an array of video objects.');
    }
    // {text, format} fallback: parse server-side with the same logic as
    // /api/tools/bulk-validate, then import the normalized rows.
    if (typeof req.body.text === 'string' && req.body.text.trim()) {
      const validated = bulkValidate({ text: req.body.text, format: req.body.format });
      rows = validated.rows;
      validationErrors = validated.errors;
    }
    if (!rows.length && !validationErrors.length) throw new Error('Add at least one video row to import.');
    if (rows.length > 200) throw new Error('Bulk import limit is 200 videos at a time.');
    const dryRunOnly = Boolean(req.body.dryRun);
    const imported = await importRows(req, rows, dryRunOnly);
    const results = [
      ...validationErrors.map(({ row, message }) => ({ row, ok: false, error: message })),
      ...imported
    ];
    const created = dryRunOnly ? 0 : imported.filter(r => r.ok).length;
    const skipped = results.filter(r => !r.ok).length;
    res.json({
      ok: true, dryRun: dryRunOnly, results, validationErrors,
      saved: created, created, skipped, errors: skipped
    });
  }));
  const schedulePlan = async (req, ids, rules = {}) => {
    const data = await req.store.dashboard();
    let videos = ids.map(videoId => data.videos.find(v => v.id === videoId)).filter(Boolean);
    if (!videos.length) throw fail('Select at least one video to schedule. The selected videos may no longer exist; refresh and try again.', 400);
    const blocked = videos.filter(v => ['uploaded', 'uploading', 'needs_check'].includes(v.status));
    if (blocked.length) throw new Error(`Cannot schedule uncertain or uploaded videos: ${blocked.map(v => v.title).join(', ')}`);
    if (rules.shuffle) videos = [...videos].sort(() => Math.random() - 0.5);
    const others = data.videos.filter(v => !ids.includes(v.id));
    const slots = assignSlots(others, videos.length, {
      dailyTime: rules.dailyTime || data.settings.dailyTime,
      startDate: rules.startDate || data.settings.scheduleStartDate || '',
      postsPerDay: rules.postsPerDay || data.settings.postsPerDay || 1,
      spacingHours: rules.spacingHours || data.settings.spacingHours || 4,
      timezone: rules.timezone || data.settings.timezone || 'Asia/Karachi',
      skipWeekdays: rules.skipWeekdays ?? data.settings.skipWeekdays ?? []
    });
    return { data, plan: videos.map((video, index) => ({ video, publishAt: slots[index] })) };
  };
  app.post('/api/videos/schedule-preview', route(async (req, res) => {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : [];
    const rules = req.body.rules || {};
    const { data, plan } = await schedulePlan(req, ids, rules);
    // Label timezone must match the timezone the slots were computed in.
    const labelTimeZone = rules.timezone || data.settings.timezone || 'Asia/Karachi';
    const preview = plan.map(({ video, publishAt }) => ({
      id: video.id, title: video.title, status: video.status, publishAt,
      label: new Date(publishAt).toLocaleString('en-GB', { timeZone: labelTimeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    }));
    // Each slot carries the ISO publishAt plus a human label in the slot timezone.
    res.json({ ok: true, preview, slots: preview });
  }));
  app.post('/api/videos/auto-schedule', route(async (req, res) => {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : [];
    const rules = req.body.rules || {};
    const { data, plan } = await schedulePlan(req, ids, rules);
    const drafts = plan.filter(({ video }) => video.status === 'draft');
    if (drafts.length && data.settings.approvalRequired !== false && req.body.approve !== true) {
      throw new Error('Approval is required. Confirm approval to auto-schedule drafts.');
    }
    for (const { video } of plan) {
      const report = await runCopyrightForVideo(req, video);
      const blocker = await gateCopyrightReport(req, video, report, data.settings,
        { copyrightOverrideAcknowledgement: req.body.copyrightOverrideAcknowledgement });
      if (blocker) throw fail(`${video.title}: ${blocker}`, 423);
      if (video.copyrightOverride) await req.store.saveVideo(video);
    }
    const batchId = id('batch');
    const scheduled = [];
    for (const { video, publishAt } of plan) {
      buildYouTubeMetadata({ ...video, privacy: 'private', publishAt }, data.settings);
      Object.assign(video, {
        status: 'scheduled', privacy: 'private', publishAt,
        approvedAt: video.approvedAt || now(), error: null, claimId: null,
        scheduleBatchId: batchId,
        scheduleRule: {
          dailyTime: rules.dailyTime || data.settings.dailyTime, postsPerDay: Number(rules.postsPerDay || 1),
          spacingHours: Number(rules.spacingHours || 4), startDate: rules.startDate || '', shuffle: Boolean(rules.shuffle)
        }
      });
      video.reference = videoReference(video);
      await req.store.saveVideo(video);
      await event(req, video.id, 'auto_scheduled', `${video.title} -> ${publishAt}`);
      scheduled.push(enrichVideo(video));
    }
    res.json({ ok: true, batchId, scheduled });
  }));

  app.post('/api/videos/export', route(async (req, res) => {
    const data = await req.store.dashboard();
    const ids = Array.isArray(req.body.ids) && req.body.ids.length ? req.body.ids : data.videos.map(v => v.id);
    const packs = ids.map(videoId => data.videos.find(v => v.id === videoId)).filter(Boolean).map(v => metadataPack(v, data.settings));
    if (!packs.length) throw fail('No videos found to export. The selected videos may no longer exist; refresh and try again.', 400);
    res.json({ ok: true, pack: { exportedAt: now(), count: packs.length, videos: packs } });
  }));
  app.get('/api/videos/:id/export', route(async (req, res) => {
    const { data, video } = await findVideo(req, req.params.id);
    res.json({ ok: true, pack: metadataPack(video, data.settings) });
  }));
  app.post('/api/videos/:id/approve', route(async (req, res) => {
    const { data, video } = await findVideo(req, req.params.id);
    res.json({ ok: true, video: await approveVideo(req, video, data, req.body.schedule !== false, { copyrightOverrideAcknowledgement: req.body.copyrightOverrideAcknowledgement }) });
  }));
  app.post('/api/videos/:id/schedule', route(async (req, res) => {
    const { data, video } = await findVideo(req, req.params.id);
    if (!['approved', 'scheduled'].includes(video.status)) throw new Error('Approve the video before scheduling it.');
    video.privacy = 'private';
    video.publishAt = nextDailySlot(data.videos.filter(item => item.id !== video.id), data.settings.dailyTime, new Date(), data.settings.timezone, data.settings.skipWeekdays || []);
    video.status = 'scheduled';
    await req.store.saveVideo(video); await event(req, video.id, 'scheduled', video.publishAt);
    res.json({ ok: true, video: enrichVideo(video) });
  }));
  app.post('/api/videos/:id/reschedule', route(async (req, res) => {
    const { data, video } = await findVideo(req, req.params.id);
    if (!['approved', 'scheduled'].includes(video.status)) throw new Error('Only approved videos can be rescheduled.');
    // Frontend sends wall-clock publishAtLocal + IANA timezone; the stored
    // publishAt stays UTC ISO. Legacy UTC {publishAt} is still accepted.
    const publishAt = req.body.publishAtLocal
      ? zonedLocalToUtc(req.body.publishAtLocal, req.body.timezone || data.settings.timezone || 'Asia/Karachi').toISOString()
      : req.body.publishAt
        ? (() => { const when = new Date(req.body.publishAt); if (Number.isNaN(when.getTime())) throw new Error('Publish time is invalid.'); return when.toISOString(); })()
        : nextDailySlot(data.videos.filter(v => v.id !== video.id), data.settings.dailyTime, new Date(), data.settings.timezone, data.settings.skipWeekdays || []);
    if (new Date(publishAt) <= new Date()) throw new Error('Publish time must be in the future.');
    const clash = data.videos.some(v => v.id !== video.id && v.publishAt && new Date(v.publishAt).toISOString() === publishAt);
    if (clash) throw new Error('That publish slot is already occupied.');
    Object.assign(video, validateVideo({ ...video, privacy: 'private', publishAt }), { status: 'scheduled' });
    video.reference = videoReference(video);
    await req.store.saveVideo(video); await event(req, video.id, 'rescheduled', publishAt);
    res.json({ ok: true, video: enrichVideo(video) });
  }));
  app.post('/api/calendar/fill', route(async (req, res) => {
    const data = await req.store.dashboard();
    const video = req.body.videoId
      ? data.videos.find(v => v.id === req.body.videoId)
      : data.videos.find(v => v.status === 'draft');
    if (!video) throw fail('No draft is available to fill the next slot. Create or restore a draft first.', 400);
    if (video.status !== 'draft') throw new Error('Only a draft can fill an empty slot through approval.');
    const approved = await approveVideo(req, video, data, true);
    res.json({ ok: true, video: approved, calendar: buildCalendar((await req.store.dashboard()).videos, data.settings.dailyTime, 14, new Date(), data.settings.timezone) });
  }));
  app.post('/api/videos/:id/back-to-draft', route(async (req, res) => {
    const { video } = await findVideo(req, req.params.id);
    Object.assign(video, { status: 'draft', publishAt: null, approvedAt: null, error: null });
    await req.store.saveVideo(video); await event(req, video.id, 'back_to_draft', video.title);
    res.json({ ok: true, video: enrichVideo(video) });
  }));
  app.post('/api/videos/:id/duplicate', route(async (req, res) => {
    const { video } = await findVideo(req, req.params.id);
    const copy = {
      ...video, id: id('video'), title: `${video.title} (copy)`.slice(0, 100), status: 'draft',
      publishAt: null, youtubeId: null, youtubeUrl: null, approvedAt: null, uploadedAt: null, createdAt: now(), copyrightOverride: null, youtubeClaimStatus: 'not_checked', youtubeClaimDetail: '', youtubeClaimCheckedAt: null
    };
    copy.reference = videoReference(copy);
    await req.store.saveVideo(copy); await event(req, copy.id, 'draft_created', copy.title);
    res.status(201).json({ ok: true, video: enrichVideo(copy) });
  }));
  app.post('/api/videos/:id/result', route(async (req, res) => {
    const { video } = await findVideo(req, req.params.id);
    const { status, youtubeId, youtubeUrl, error } = req.body;
    if (!['uploaded', 'failed', 'needs_check'].includes(status)) throw new Error('Invalid upload result.');
    if (status === 'uploaded' && (!youtubeId || !youtubeUrl)) throw new Error('Record the verified YouTube ID and URL before marking uploaded.');
    Object.assign(video, {
      status, youtubeId: youtubeId || null, youtubeUrl: youtubeUrl || null,
      error: error || null, uploadedAt: status === 'uploaded' ? now() : null,
      youtubeClaimStatus: status === 'uploaded' ? 'not_checked' : video.youtubeClaimStatus,
      youtubeClaimDetail: status === 'uploaded'
        ? 'Uploaded. Content ID/claim status is not known until YouTube reports it; check Studio or update it here.' : video.youtubeClaimDetail
    });
    await req.store.saveVideo(video); await event(req, video.id, status, youtubeUrl || error || video.title);
    res.json({ ok: true, video: enrichVideo(video) });
  }));

  // --- Source Watcher + AI Video Factory ---
  const findSource = async (req, sourceId) => {
    const data = await req.store.dashboard();
    const source = (data.sources || []).find(item => item.id === sourceId);
    if (!source) throw fail('Source account not found.', 404);
    return { data, source };
  };
  const findPost = async (req, postId) => {
    const data = await req.store.dashboard();
    const post = (data.sourcePosts || []).find(item => item.id === postId);
    if (!post) throw fail('Source post not found.', 404);
    return { data, post };
  };
  const findJob = async (req, jobId) => {
    const data = await req.store.dashboard();
    const job = (data.aiJobs || []).find(item => item.id === jobId);
    if (!job) throw fail('AI job not found.', 404);
    const post = (data.sourcePosts || []).find(item => item.id === job.sourcePostId) || null;
    const source = (data.sources || []).find(item => item.id === job.sourceId) || null;
    return { data, job, post, source };
  };
  const transitionJob = async (req, job, stage, detail = '') => {
    job.stage = stage;
    job.history = [...(job.history || []), { stage, detail, at: now() }];
    job.updatedAt = now();
    await req.store.saveAiJob(job);
    return job;
  };
  const createJobForPost = async (req, post, source = null) => {
    const data = await req.store.dashboard();
    const existing = (data.aiJobs || []).find(job => job.sourcePostId === post.id);
    if (existing) return { job: existing, alreadyExists: true };
    const job = {
      id: id('aijob'), ownerId: req.user.id, sourceId: source?.id || post.sourceId || null,
      sourcePostId: post.id, platform: post.platform, stage: 'fetched',
      package: null, history: [{ stage: 'fetched', detail: 'Post fetched and queued for original transformation.', at: now() }],
      source1: '', source2: '', factCheckStatus: 'not_started',
      checklist: cleanChecklist(), externalRenderId: '', renderedFileUrl: '',
      videoId: null, error: null, renderDetail: '', copyrightAssets: defaultCopyrightAssets(),
      copyrightReport: null, copyrightHistory: [], copyrightOverride: null,
      createdAt: now(), updatedAt: now()
    };
    await req.store.saveAiJob(job);
    post.status = 'job_created'; post.aiJobId = job.id;
    await req.store.saveSourcePost(post);
    await event(req, null, 'ai_job_created', `${post.platform}: ${post.title}`);
    return { job, alreadyExists: false };
  };
  const factGate = (job, settings) => {
    const required = Number(settings.factCheckSourcesRequired ?? 2);
    if (settings.watcherRequireFactCheck === false || required <= 0) return null;
    const count = [job.source1, job.source2].filter(Boolean).length;
    if (count < required) return `Fact-check gate: add ${required} reliable source${required === 1 ? '' : 's'} before approval.`;
    return null;
  };
  const createDraftFromJob = async (req, job, post) => {
    const data = await req.store.dashboard();
    const existing = data.videos.find(video => video.aiJobId === job.id || video.id === job.videoId);
    if (existing) {
      existing.copyrightAssets = job.copyrightAssets || existing.copyrightAssets;
      existing.copyrightReport = job.copyrightReport || existing.copyrightReport;
      existing.copyrightHistory = job.copyrightHistory || existing.copyrightHistory;
      existing.copyrightOverride = job.copyrightOverride || existing.copyrightOverride;
      existing.sourceAttribution = existing.sourceAttribution || job.package?.sourceAttribution || '';
      await req.store.saveVideo(existing);
      return existing;
    }
    if (!job.package) throw new Error('Generate the AI/template package before creating a draft.');
    const attribution = job.package.sourceAttribution || `Source post: ${post?.url || ''}`;
    const description = [job.package.description, attribution].filter(Boolean).join('\n\n');
    const video = validateVideo({
      id: id('video'), fileName: job.renderedFileUrl ? 'ai-rendered-short.mp4' : '',
      filePath: '', fileUrl: job.renderedFileUrl || '', blobUrl: '',
      title: job.package.title, description,
      tags: job.package.tags?.length ? job.package.tags : data.settings.defaultTags,
      privacy: 'private', publishAt: null, status: 'draft',
      youtubeId: null, youtubeUrl: null, error: null, views: null,
      category: 'Science', format: 'Why?', thumbnailText: job.package.thumbnailText,
      script: job.package.script, source1: job.source1 || '', source2: job.source2 || '',
      factCheckStatus: job.factCheckStatus || 'not_started',
      checklist: cleanChecklist(job.checklist),
      notes: `AI Video Factory job ${job.id}. ${attribution}`,
      sourcePostId: post?.id || job.sourcePostId, aiJobId: job.id,
      sourceAttribution: attribution, pinnedComment: job.package.pinnedComment || '',
      copyrightAssets: job.copyrightAssets || defaultCopyrightAssets(),
      copyrightReport: job.copyrightReport || null, copyrightHistory: job.copyrightHistory || [],
      copyrightOverride: job.copyrightOverride || null,
      youtubeClaimStatus: 'not_checked', youtubeClaimDetail: '', youtubeClaimCheckedAt: null,
      createdAt: now(), approvedAt: null, uploadedAt: null
    });
    video.reference = videoReference(video);
    const duplicate = data.videos.find(entry => entry.reference === video.reference);
    if (duplicate) {
      job.videoId = duplicate.id;
      await req.store.saveAiJob(job);
      return duplicate;
    }
    await req.store.saveVideo(video);
    job.videoId = video.id;
    await req.store.saveAiJob(job);
    await event(req, video.id, 'ai_draft_created', video.title);
    return video;
  };
  const maybeAutoApproveJob = async (req, job, post, source) => {
    const data = await req.store.dashboard();
    const enabled = source ? source.autoApprove : data.settings.watcherAutoApprove;
    if (!enabled || job.stage !== 'rendered' || !job.renderedFileUrl) return job;
    const blocker = factGate(job, data.settings);
    if (blocker) {
      job.renderDetail = blocker;
      await transitionJob(req, job, 'approval', blocker);
      return job;
    }
    const report = await runCopyrightForJob(req, job, post);
    const copyrightBlocker = await gateCopyrightReport(req, job, report, data.settings, { automatic: true });
    if (copyrightBlocker) {
      job.renderDetail = copyrightBlocker;
      await transitionJob(req, job, 'approval', copyrightBlocker);
      return job;
    }
    const video = await createDraftFromJob(req, job, post);
    const fresh = await req.store.dashboard();
    await approveVideo(req, { ...video }, fresh, true);
    await transitionJob(req, job, 'scheduled', 'Auto-approved and assigned the next scheduler slot.');
    return job;
  };
  const finishRenderedJob = async (req, job, post, source, fileUrl, detail, assetLicences = null) => {
    job.renderedFileUrl = fileUrl;
    job.error = null;
    job.copyrightAssets = {
      ...defaultCopyrightAssets(), ...(job.copyrightAssets || {}), ...(assetLicences || {})
    };
    await transitionJob(req, job, 'rendered', detail || 'Rendered MP4 is ready.');
    await runCopyrightForJob(req, job, post);
    await createDraftFromJob(req, job, post);
    return maybeAutoApproveJob(req, job, post, source);
  };
  const generateJob = async (req, job, post, source) => {
    const data = await req.store.dashboard();
    const { resolved } = await resolveEnv(req.user.id);
    await transitionJob(req, job, 'analyzing', 'Creating an original concept from the post topic.');
    try {
      job.package = await generateAiPackage(post, data.settings, resolved, fetchImpl);
    } catch (error) {
      job.error = error.message;
      await transitionJob(req, job, 'failed', error.message);
      throw error;
    }
    job.error = null;
    job.checklist = cleanChecklist({ ...job.checklist, script: true, visuals: true, voice: true, captions: true });
    await transitionJob(req, job, 'script_ready',
      job.package.generatedBy === 'template' ? 'Local template draft created. This is not AI-generated.' : `AI package created with ${job.package.generatedBy}.`);
    await transitionJob(req, job, 'visuals_ready', 'Scene visual prompts are ready. No source media is reused.');
    await transitionJob(req, job, 'voice_ready', 'Voice script and caption SRT are ready for the render worker.');
    const report = await runCopyrightForJob(req, job, post);
    if (['high', 'blocked'].includes(report.level)) {
      job.renderDetail = `Copyright gate blocked rendering: risk ${report.score}/100 (${report.level}). Fix the findings and regenerate or edit before approval.`;
      await transitionJob(req, job, 'approval', job.renderDetail);
      return job;
    }
    await transitionJob(req, job, 'render_queued',
      `Copyright risk ${report.score}/100 (${report.level}). Waiting for a render worker or manual rendered file.`);
    const aiVideoJob = await runAiVideoForJob(req, job, post, source);
    if (aiVideoJob) return aiVideoJob;
    if (resolved.RENDER_WORKER_URL) return sendJobToRender(req, job, post, source);
    job.generation = { state: 'waiting', queuedAt: job.generation?.queuedAt || now() };
    job.renderDetail = 'Waiting for Muse extension to generate the video. Add AI video key in Setup, or connect the extension.';
    await req.store.saveAiJob(job);
    return job;
  };
  const sendJobToRender = async (req, job, post, source) => {
    if (!job.package) throw new Error('Generate the package before sending it to render.');
    const { resolved } = await resolveEnv(req.user.id);
    const callbackUrl = `${requestOrigin(req)}/api/render/callback`;
    try {
      const result = await requestRender(job, post, resolved, fetchImpl, callbackUrl);
      job.externalRenderId = result.externalJobId || job.externalRenderId || '';
      job.renderDetail = result.detail;
      if (result.status === 'rendered' && result.renderedFileUrl) {
        return finishRenderedJob(req, job, post, source, result.renderedFileUrl, result.detail, result.assetLicences);
      }
      await transitionJob(req, job, result.status === 'rendering' ? 'rendering' : 'render_queued', result.detail);
      return job;
    } catch (error) {
      job.error = error.message;
      await transitionJob(req, job, 'failed', error.message);
      throw error;
    }
  };
  // AI video provider: submit once, poll until the file is ready, store it
  // in Cloudinary when connected. Returns null when not configured.
  const runAiVideoForJob = async (req, job, post, source) => {
    const data = await req.store.dashboard();
    const settings = { ...DEFAULT_SETTINGS, ...data.settings };
    const { resolved } = await resolveEnv(req.user.id);
    if (!aiVideoConfig(settings, resolved).configured) return null;
    if (!job.package) throw new Error('Generate the package before AI video generation.');
    let result;
    if (job.aiVideo?.externalId && job.aiVideo.status !== 'failed') {
      result = await pollAiVideo({ settings, resolved, externalId: job.aiVideo.externalId, fetchImpl });
    } else {
      result = await submitAiVideo({
        settings, resolved, pack: job.package,
        sourceSeo: extractSourceSeo(post || {}), fetchImpl
      });
    }
    job.aiVideo = {
      provider: result.provider, externalId: result.externalId,
      status: result.status, detail: result.detail, updatedAt: now()
    };
    job.renderDetail = result.detail;
    if (result.status === 'failed') {
      job.error = result.detail;
      await transitionJob(req, job, 'failed', result.detail);
      return job;
    }
    if (result.status !== 'completed' || !result.videoUrl) {
      job.error = null;
      await transitionJob(req, job, 'rendering', result.detail);
      return job;
    }
    let fileUrl = result.videoUrl;
    if (storageStatus(resolved).configured) {
      try {
        const media = await downloadMediaBuffer(result.videoUrl, fetchImpl);
        const stored = await storeBuffer(
          { buffer: media.buffer, fileName: media.fileName, contentType: media.contentType, userId: req.user.id },
          resolved, fetchImpl);
        if (stored) fileUrl = stored.url;
      } catch { /* Provider URL still works for upload; keep it. */ }
    }
    return finishRenderedJob(req, job, post, source, fileUrl,
      `AI video generated with ${result.provider}.`,
      {
        visuals: `Original AI-generated video from ${result.provider}; no source footage reused.`,
        music: `Generated inside the ${result.provider} AI video; provider terms apply.`,
        voice: `Generated inside the ${result.provider} AI video; provider terms apply.`,
        fonts: 'No external fonts used.'
      });
  };
  const ingestPosts = async (req, source, posts, { manual = false, createJobs = true } = {}) => {
    const data = await req.store.dashboard();
    const existingByKey = new Map((data.sourcePosts || []).map(post => [post.dedupeKey, post]));
    const saved = [];
    const jobs = [];
    let duplicates = 0;
    for (const input of posts) {
      const post = normalizePost(input, source);
      post.id = id('post');
      post.ownerId = req.user.id;
      post.dedupeKey = postDedupeKey(req.user.id, post);
      const existing = existingByKey.get(post.dedupeKey);
      if (existing) {
        // Dedupe: refresh display metadata, never reset processing markers,
        // so nothing is queued or posted twice.
        duplicates += 1;
        Object.assign(existing, {
          title: post.title, caption: post.caption, description: post.description,
          author: post.author, publishedAt: post.publishedAt || existing.publishedAt,
          thumbnailUrl: post.thumbnailUrl || existing.thumbnailUrl,
          mediaUrl: post.mediaUrl || existing.mediaUrl,
          metrics: { ...(existing.metrics || {}), ...(post.metrics || {}) },
          sourceId: existing.sourceId || post.sourceId,
          processingState: existing.processingState || 'loaded'
        });
        await req.store.saveSourcePost(existing);
        continue;
      }
      existingByKey.set(post.dedupeKey, post);
      try {
        await req.store.saveSourcePost(post);
      } catch (error) {
        if (error.code === 11000) { duplicates += 1; continue; } // Concurrent import won the race.
        throw error;
      }
      saved.push(post);
      const shouldCreate = createJobs && (manual ? true : (source ? source.autoCreateDraft : data.settings.watcherAutoCreateDraft !== false));
      if (shouldCreate) {
        const created = await createJobForPost(req, post, source);
        jobs.push(created.job);
        if (data.settings.watcherAutoGenerate !== false) {
          try { await generateJob(req, created.job, post, source); }
          catch { /* Job records the exact failure; ingestion still succeeds. */ }
        }
      }
    }
    return { saved, jobs, duplicates };
  };
  const checkSource = async (req, source) => {
    const { resolved } = await resolveEnv(req.user.id);
    const blocker = sourceCheckBlocker(source, resolved);
    if (ytdlpRunner && !(source.platform === 'youtube' && resolved.YOUTUBE_API_KEY)) {
      // System lists the account itself with yt-dlp; dedupe appends only new.
      const { result, ingest } = await loadIntoSource(req, source, { limit: 1000 });
      return { source, fetched: result.posts.length, newPosts: ingest.saved.length,
        duplicates: ingest.duplicates, jobs: 0, limited: Boolean(result.limited),
        needsVideoLinks: Boolean(result.needsVideoLinks), note: result.note, message: result.note,
        hasMore: result.hasMore };
    }
    if (blocker && !source.fullAuto) {
      // Public account: best-effort auto-load, silent paste-links fallback.
      const { result, ingest } = await loadIntoSource(req, source, { limit: 50 });
      return { source, fetched: result.posts.length, newPosts: ingest.saved.length,
        duplicates: ingest.duplicates, jobs: 0, limited: Boolean(result.limited),
        needsVideoLinks: Boolean(result.needsVideoLinks), note: result.note, message: result.note };
    }
    try {
      if (source.fullAuto) {
        const { result, ingest } = await loadIntoSource(req, source, { limit: 1000 });
        await event(req, null, 'source_checked',
          `${source.platform} ${source.handle || source.accountId}: ${ingest.saved.length} new, ${ingest.duplicates} duplicates.`);
        return { source, fetched: result.posts.length, newPosts: ingest.saved.length, duplicates: ingest.duplicates, jobs: 0, note: result.note, hasMore: result.hasMore };
      }
      const posts = await fetchSourcePosts(source, resolved, fetchImpl);
      const result = await ingestPosts(req, source, posts);
      if (source.managementEnabled || source.fullAuto) await syncManagementItems(req);
      source.lastCheckedAt = now();
      source.failureCount = 0;
      source.lastError = '';
      source.nextCheckAt = nextSourceCheck(source, false);
      await req.store.saveSource(source);
      await event(req, null, 'source_checked',
        `${source.platform} ${source.handle || source.accountId}: ${result.saved.length} new, ${result.duplicates} duplicates.`);
      return { source, fetched: posts.length, newPosts: result.saved.length, duplicates: result.duplicates, jobs: result.jobs.length };
    } catch (error) {
      source.lastCheckedAt = now();
      source.lastError = error.message;
      source.nextCheckAt = nextSourceCheck(source, true); // Uses pre-increment failureCount.
      source.failureCount = Number(source.failureCount || 0) + 1;
      await req.store.saveSource(source);
      await event(req, null, 'source_check_failed', `${source.platform}: ${error.message}`);
      throw error;
    }
  };

  // --- Channel loading + Full Auto queue ---
  const postTime = post => new Date(post.publishedAt || post.fetchedAt || 0).getTime() || 0;
  const oldestFirst = posts => [...posts].sort((a, b) => postTime(a) - postTime(b) || String(a.id).localeCompare(String(b.id)));
  const newestFirst = posts => [...posts].sort((a, b) => postTime(b) - postTime(a) || String(b.id).localeCompare(String(a.id)));
  const QUEUE_STATES = ['loaded', 'queued', 'ai_done', 'copyright_checked', 'scheduled', 'posted', 'failed', 'needs_check', 'held'];
  const setPostState = async (req, post, state, reason = '') => {
    post.processingState = state;
    post.processingReason = reason;
    post.checkedAt = now();
    if (['scheduled', 'posted', 'failed', 'needs_check', 'held'].includes(state)) post.processedAt = now();
    await req.store.saveSourcePost(post);
    return post;
  };
  const queueLoadedPosts = async (req, source) => {
    const data = await req.store.dashboard();
    let queued = 0;
    for (const post of (data.sourcePosts || []).filter(p => p.sourceId === source.id)) {
      if (!post.processingState || post.processingState === 'loaded') {
        await setPostState(req, post, 'queued', '');
        queued += 1;
      }
    }
    return queued;
  };
  // --- Full Auto logic: one press queues everything, oldest-first ---
  // Config lives on the account; slots are assigned up front and continue
  // after the account's last slot, so new videos append to the end.
  const normalizeFullAutoConfig = (input = {}, settings = {}, existing = {}) => {
    const perDay = Math.max(1, Math.min(10,
      Math.round(Number(input.perDay ?? existing.perDay ?? settings.postsPerDay) || 1)));
    const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(input.time || ''))
      ? String(input.time)
      : (existing.time || settings.dailyTime || '19:00');
    const timezone = String(input.timezone || existing.timezone || settings.timezone || 'Asia/Karachi');
    try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); }
    catch { throw fail('Timezone is invalid. Use e.g. Asia/Karachi.', 400); }
    const route = input.route ?? existing.route ?? settings.generationRoute ?? 'extension';
    if (!['extension', 'ai_api'].includes(route)) {
      throw fail('Generation route must be extension or ai_api.', 400);
    }
    return {
      enabled: true, paused: false, perDay, time, timezone, route,
      watchNew: input.watchNew === undefined ? existing.watchNew !== false : Boolean(input.watchNew),
      startedAt: existing.startedAt || now(), updatedAt: now()
    };
  };
  const fullAutoConfigOf = (source, settings = {}) => source?.fullAutoConfig?.enabled
    ? source.fullAutoConfig
    : (source?.fullAuto ? normalizeFullAutoConfig({}, settings) : null);
  // Ensure one management item per saved post (dedupe by sourcePostId) and
  // give every unplanned item the next schedule slot after the last one.
  const queueFullAutoAccount = async (req, source) => {
    const data = await req.store.dashboard();
    const settings = { ...DEFAULT_SETTINGS, ...data.settings };
    const config = fullAutoConfigOf(source, settings);
    if (!config || config.paused) return { queued: 0, planned: 0 };
    const posts = oldestFirst((data.sourcePosts || []).filter(post => post.sourceId === source.id));
    const items = await req.store.listManagement();
    const byPostId = new Map(items.map(item => [item.sourcePostId, item]));
    let queued = 0;
    for (const post of posts) {
      if (byPostId.has(post.id)) continue;
      const item = {
        id: id('management'), ownerId: req.user.id,
        sourceId: source.id, sourcePostId: post.id, platform: post.platform,
        stage: 'loaded', reason: '', resumeStage: '', retryCount: 0, nextRetryAt: null,
        history: [{ stage: 'loaded', detail: 'Full Auto queued this video oldest-first.', at: now() }],
        sourceSeo: extractSourceSeo(post),
        generatedSeo: { title: '', description: '', tags: [], hashtags: [], pinnedComment: '', generatedBy: '' },
        download: { status: 'pending', url: '', publicId: '', storage: '', size: 0, note: '' },
        aiJobId: post.aiJobId || null, videoId: null,
        copyright: { score: null, level: '' },
        origin: 'full_auto', plannedPublishAt: null, schedulePlan: null,
        scheduledAt: null, youtubeUrl: '', createdAt: now(), updatedAt: now()
      };
      try { await req.store.saveManagement(item); }
      catch (error) { if (error.code !== 11000) throw error; continue; }
      byPostId.set(post.id, item);
      queued += 1;
    }
    const own = posts.map(post => byPostId.get(post.id)).filter(Boolean);
    const needSlot = own.filter(item => !item.plannedPublishAt && !item.scheduledAt &&
      item.stage !== 'uploaded');
    let planned = 0;
    if (needSlot.length) {
      const occupied = new Set();
      for (const item of byPostId.values()) {
        for (const value of [item.plannedPublishAt, item.scheduledAt]) {
          if (value) occupied.add(new Date(value).toISOString());
        }
      }
      for (const video of data.videos || []) {
        if (video.publishAt) occupied.add(new Date(video.publishAt).toISOString());
      }
      const ownSlots = own
        .map(item => item.plannedPublishAt || item.scheduledAt)
        .filter(Boolean).map(value => new Date(value).getTime());
      const lastSlot = ownSlots.length ? Math.max(...ownSlots) : 0;
      const candidates = planSlots({
        count: Math.min(1000, needSlot.length + occupied.size + 10),
        perDay: config.perDay, times: [config.time], timezone: config.timezone
      }).filter(slot => new Date(slot).getTime() > lastSlot && !occupied.has(slot));
      for (const [index, item] of needSlot.entries()) {
        if (!candidates[index]) break;
        item.plannedPublishAt = candidates[index];
        item.schedulePlan = {
          perDay: config.perDay, times: [config.time], timezone: config.timezone,
          fullAuto: true, createdAt: now()
        };
        item.updatedAt = now();
        await req.store.saveManagement(item);
        planned += 1;
      }
    }
    return { queued, planned };
  };
  const fullAutoSummary = async (req, source) => {
    const data = await req.store.dashboard();
    const settings = { ...DEFAULT_SETTINGS, ...data.settings };
    const config = fullAutoConfigOf(source, settings);
    const posts = (data.sourcePosts || []).filter(post => post.sourceId === source.id);
    const items = (await req.store.listManagement()).filter(item => item.sourceId === source.id);
    const counts = overviewCounts(items);
    const done = counts.uploaded || 0;
    const upcoming = items
      .filter(item => item.stage !== 'uploaded')
      .map(item => item.scheduledAt || item.plannedPublishAt)
      .filter(Boolean).sort();
    const future = upcoming.filter(value => new Date(value).getTime() > Date.now());
    return {
      sourceId: source.id, platform: source.platform,
      handle: source.handle || '', name: source.name || source.handle || source.accountId || '',
      profileUrl: source.profileUrl || '',
      enabled: Boolean(config), paused: Boolean(config?.paused),
      watching: Boolean(config && !config.paused && config.watchNew !== false),
      config,
      totalVideos: posts.length,
      queued: items.filter(item => item.stage !== 'uploaded').length,
      done, held: counts.held || 0, failed: counts.failed || 0,
      counts,
      nextUploadAt: future[0] || upcoming[0] || null,
      lastSlotAt: upcoming[upcoming.length - 1] || null
    };
  };
  const startFullAuto = async (req, source, input = {}) => {
    const data = await req.store.dashboard();
    const settings = { ...DEFAULT_SETTINGS, ...data.settings };
    const config = normalizeFullAutoConfig(input, settings, source.fullAutoConfig || {});
    source.fullAutoConfig = config;
    source.fullAuto = true;
    source.managementEnabled = true;
    source.schedulePlan = {
      perDay: config.perDay, times: [config.time], timezone: config.timezone,
      fullAuto: true, selectedOnly: false, createdAt: now()
    };
    source.updatedAt = now();
    await req.store.saveSource(source);
    // The pipeline reads route/cadence from settings; keep them in step.
    await req.store.saveSettings({
      ...settings, id: 'settings', generationRoute: config.route,
      postsPerDay: config.perDay, dailyTime: config.time, timezone: config.timezone
    });
    await queueLoadedPosts(req, source);
    const { queued, planned } = await queueFullAutoAccount(req, source);
    await event(req, null, 'full_auto_started',
      `${source.platform} ${source.handle || source.accountId}: ${config.perDay}/day at ${config.time} ${config.timezone}.`);
    let summary = null;
    if (input.runNow !== false) {
      summary = await runManagement(req, { maxItems: Math.min(config.perDay, 5) });
    }
    const status = await fullAutoSummary(req, source);
    return {
      ...status, queuedNow: queued, plannedNow: planned, summary,
      note: `Full Auto is on for ${status.name || 'this account'}: ${status.totalVideos} videos, ` +
        `${config.perDay} per day at ${config.time}. Everything else is automatic.`
    };
  };

  const fullAutoBlockers = async (req, data) => {
    const { resolved } = await resolveEnv(req.user.id);
    const settings = data.settings;
    const connection = await req.store.getYouTubeConnection();
    const blockers = [];
    if (!resolved.AI_API_KEY || !settings.aiProvider || settings.aiProvider === 'template' || !settings.aiModel) {
      blockers.push('AI provider not configured: add AI_API_KEY and choose provider/model. Template drafts wait, never auto-post.');
    }
    if (!resolved.RENDER_WORKER_URL && !aiVideoConfig(settings, resolved).configured) {
      blockers.push('Add AI video key in Setup, or a render worker. Jobs wait.');
    }
    if (!connection || connection.status === 'needs_reconnect') {
      blockers.push('YouTube channel not connected: connect it once in Setup. Jobs wait before scheduling.');
    } else if (!settings.channelConfirmed) {
      blockers.push('Connected channel not confirmed in Setup. Jobs wait before scheduling.');
    } else if (settings.testUploadStatus !== 'passed') {
      blockers.push('Private test upload not passed yet. Jobs wait before scheduling.');
    }
    if (settings.watcherRequireFactCheck !== false && Number(settings.factCheckSourcesRequired ?? 2) > 0) {
      blockers.push(`Fact-check gate on: each job needs ${settings.factCheckSourcesRequired} reliable sources recorded, otherwise it is held.`);
    }
    if (settings.automationPaused) blockers.push('Automation is paused in settings.');
    return blockers;
  };
  const queueSummary = async (req, source) => {
    const data = await req.store.dashboard();
    const posts = oldestFirst((data.sourcePosts || []).filter(p => p.sourceId === source.id));
    const counts = Object.fromEntries(QUEUE_STATES.map(state => [state, 0]));
    for (const post of posts) counts[QUEUE_STATES.includes(post.processingState) ? post.processingState : 'loaded'] += 1;
    const nextVideo = posts.find(p => ['queued', 'ai_done', 'copyright_checked'].includes(p.processingState)) || null;
    return {
      source, counts, total: posts.length, posted: counts.posted, held: counts.held,
      nextVideo, blockers: await fullAutoBlockers(req, data),
      hasMore: Boolean(source.hasMore), note: source.loadNote || ''
    };
  };
  // Load a batch into a source: deduped ingest, no jobs created for browsing.
  const loadIntoSource = async (req, source, { limit = 50, pageToken = '' } = {}) => {
    const { resolved } = await resolveEnv(req.user.id);
    const result = await loadChannelPosts(source, resolved, fetchImpl, { limit, pageToken, runner: ytdlpRunner });
    const ingest = await ingestPosts(req, source, result.posts, { createJobs: false });
    Object.assign(source, {
      accountId: result.channelId || source.accountId,
      name: result.channelTitle || source.name,
      uploadsPlaylistId: result.uploadsPlaylistId || source.uploadsPlaylistId || '',
      nextPageToken: result.nextPageToken || '', hasMore: Boolean(result.hasMore),
      loadRoute: result.loadRoute || source.loadRoute || '', loadNote: result.note || '',
      lastLoadedAt: now(), lastCheckedAt: now(),
      lastError: '',
      failureCount: result.limited ? Number(source.failureCount || 0) : 0,
      nextCheckAt: nextSourceCheck(source, false), updatedAt: now()
    });
    await req.store.saveSource(source);
    if (source.fullAuto) await queueLoadedPosts(req, source);
    if (source.managementEnabled || source.fullAuto) await syncManagementItems(req);
    if (source.fullAutoConfig?.enabled && !source.fullAutoConfig.paused &&
        source.fullAutoConfig.watchNew !== false) {
      await queueFullAutoAccount(req, source);
    }
    await event(req, null, 'channel_loaded',
      `${source.platform} ${source.handle || source.accountId}: ${ingest.saved.length} new, ${ingest.duplicates} already loaded.`);
    return { result, ingest };
  };
  const syncPostFromVideo = async (req, video) => {
    if (!video?.sourcePostId) return null;
    const data = await req.store.dashboard();
    const post = (data.sourcePosts || []).find(p => p.id === video.sourcePostId);
    if (!post) return null;
    if (video.status === 'uploaded') await setPostState(req, post, 'posted', video.youtubeUrl || 'Uploaded.');
    else if (['needs_check', 'uploading'].includes(video.status)) {
      await setPostState(req, post, 'needs_check', 'Upload result uncertain. Check YouTube Studio; never blind-retry.');
    } else if (['scheduled', 'approved'].includes(video.status) && video.publishAt) {
      await setPostState(req, post, 'scheduled', `Scheduled for ${video.publishAt}.`);
    } else if (video.status === 'failed') {
      await setPostState(req, post, 'failed', video.error || 'Upload failed.');
    }
    return post;
  };
  // Advance one Full Auto post as far as gates allow. Held items stop here;
  // waiting items keep their state + reason and retry on the next advance.
  const advanceFullAutoPost = async (req, source, post) => {
    const data = await req.store.dashboard();
    const settings = data.settings;
    const { resolved } = await resolveEnv(req.user.id);
    let job = (data.aiJobs || []).find(item => item.sourcePostId === post.id) || null;
    let video = (job?.videoId && data.videos.find(v => v.id === job.videoId)) ||
      data.videos.find(v => v.sourcePostId === post.id) || null;
    if (video && ['uploaded', 'needs_check', 'uploading', 'failed'].includes(video.status)) {
      await syncPostFromVideo(req, video);
      return { post, state: post.processingState, reason: post.processingReason, waiting: video.status !== 'uploaded' };
    }
    if (video && ['scheduled', 'approved'].includes(video.status) && video.publishAt) {
      await syncPostFromVideo(req, video);
      return { post, state: 'scheduled', reason: post.processingReason, video };
    }
    if (!job) job = (await createJobForPost(req, post, source)).job;
    const aiConfigured = Boolean(resolved.AI_API_KEY && settings.aiProvider &&
      settings.aiProvider !== 'template' && settings.aiModel);
    if (!job.package || (job.package.generatedBy === 'template' && !job.renderedFileUrl)) {
      try {
        job.package = await generateAiPackage(post, settings, resolved, fetchImpl);
      } catch (error) {
        job.error = error.message;
        await transitionJob(req, job, 'failed', error.message);
        await setPostState(req, post, 'failed', `AI package failed: ${error.message}`);
        return { post, state: 'failed', reason: post.processingReason };
      }
      job.error = null;
      job.checklist = cleanChecklist({ ...job.checklist, script: true, visuals: true, voice: true, captions: true });
      await transitionJob(req, job, 'voice_ready',
        job.package.generatedBy === 'template'
          ? 'Local template draft created. This is not AI-generated.'
          : `AI package created with ${job.package.generatedBy}.`);
    }
    await setPostState(req, post, 'ai_done',
      job.package.generatedBy === 'template' ? 'Template draft only (not AI).' : '');
    if (!aiConfigured || job.package.generatedBy === 'template') {
      const reason = 'Waiting for AI provider: template draft only (not AI). Add AI_API_KEY and choose provider/model; this job will regenerate before posting.';
      await setPostState(req, post, 'ai_done', reason);
      return { post, state: 'ai_done', reason, waiting: true };
    }
    let report = await runCopyrightForJob(req, job, post);
    if (['high', 'blocked'].includes(report.level)) {
      const reason = `Copyright gate held this item: risk ${report.riskScore}/100 (${report.level}). Fix findings or override manually; it was not posted.`;
      await setPostState(req, post, 'held', reason);
      return { post, state: 'held', reason };
    }
    const factBlocker = factGate(job, settings);
    if (factBlocker) {
      await setPostState(req, post, 'held', `${factBlocker} Held, not posted.`);
      return { post, state: 'held', reason: post.processingReason };
    }
    if (!job.renderedFileUrl) {
      if (!resolved.RENDER_WORKER_URL && !aiVideoConfig(settings, resolved).configured) {
        job.generation = { state: 'waiting', queuedAt: job.generation?.queuedAt || now() };
        await req.store.saveAiJob(job);
        const reason = 'Waiting for Muse extension to generate the video. Add AI video key in Setup, or connect the extension.';
        await setPostState(req, post, 'ai_done', reason);
        return { post, state: 'ai_done', reason, waiting: true };
      }
      try {
        if (aiVideoConfig(settings, resolved).configured) {
          job = await runAiVideoForJob(req, job, post, source);
          if (job.stage === 'failed') {
            await setPostState(req, post, 'failed', job.error || 'AI video failed.');
            return { post, state: 'failed', reason: post.processingReason };
          }
          if (!job.renderedFileUrl) {
            const reason = job.renderDetail || 'AI video is generating.';
            await setPostState(req, post, 'ai_done', reason);
            return { post, state: 'ai_done', reason, waiting: true };
          }
        } else {
        if (job.externalRenderId) {
          const polled = await pollRender(job, resolved, fetchImpl);
          job.renderDetail = polled.detail;
          if (polled.status === 'rendered' && polled.renderedFileUrl) {
            job = await finishRenderedJob(req, job, post, source, polled.renderedFileUrl, polled.detail, polled.assetLicences);
          } else if (polled.status === 'needs_check') {
            await transitionJob(req, job, 'needs_check', polled.detail);
            await setPostState(req, post, 'needs_check', polled.detail);
            return { post, state: 'needs_check', reason: polled.detail, waiting: true };
          } else if (polled.status === 'failed') {
            await transitionJob(req, job, 'failed', polled.detail);
            await setPostState(req, post, 'failed', polled.detail);
            return { post, state: 'failed', reason: polled.detail };
          } else {
            await transitionJob(req, job, polled.status, polled.detail);
            await setPostState(req, post, 'ai_done', `Waiting for render: ${polled.detail}`);
            return { post, state: 'ai_done', reason: post.processingReason, waiting: true };
          }
        } else {
          job = await sendJobToRender(req, job, post, source);
        }
        }
      } catch (error) {
        await setPostState(req, post, 'failed', `Render failed: ${error.message}`);
        return { post, state: 'failed', reason: post.processingReason };
      }
      const fresh = await req.store.dashboard();
      video = (job.videoId && fresh.videos.find(v => v.id === job.videoId)) || null;
      if (video && ['scheduled', 'approved', 'uploaded', 'needs_check'].includes(video.status)) {
        await syncPostFromVideo(req, video);
        return { post, state: post.processingState, reason: post.processingReason, video };
      }
      if (!job.renderedFileUrl) {
        const reason = `Waiting for render: ${job.renderDetail || 'render worker has not returned a file yet.'}`;
        await setPostState(req, post, 'ai_done', reason);
        return { post, state: 'ai_done', reason, waiting: true };
      }
    }
    report = await runCopyrightForJob(req, job, post);
    await setPostState(req, post, 'copyright_checked', `Copyright risk ${report.riskScore}/100 (${report.level}).`);
    const copyrightBlocker = await gateCopyrightReport(req, job, report, settings, { automatic: true });
    if (copyrightBlocker) {
      await setPostState(req, post, 'held', `${copyrightBlocker} Held, not posted.`);
      return { post, state: 'held', reason: post.processingReason };
    }
    const connection = await req.store.getYouTubeConnection();
    if (!connection || connection.status === 'needs_reconnect' || !settings.channelConfirmed ||
        settings.testUploadStatus !== 'passed') {
      const reason = 'Waiting for linked channel: connect YouTube once, confirm the channel, and pass the private test upload. Nothing was scheduled or posted.';
      await setPostState(req, post, 'copyright_checked', reason);
      return { post, state: 'copyright_checked', reason, waiting: true };
    }
    video = await createDraftFromJob(req, job, post);
    if (['uploaded', 'needs_check', 'uploading'].includes(video.status)) {
      await syncPostFromVideo(req, video);
      return { post, state: post.processingState, reason: post.processingReason, video, waiting: true };
    }
    const fresh = await req.store.dashboard();
    const approved = await approveVideo(req, { ...video }, fresh, false);
    const slot = assignSlots(fresh.videos.filter(v => v.id !== approved.id), 1, {
      dailyTime: settings.dailyTime, postsPerDay: settings.postsPerDay || 1,
      spacingHours: settings.spacingHours || 4, timezone: settings.timezone || 'Asia/Karachi',
      skipWeekdays: settings.skipWeekdays || [], startDate: settings.scheduleStartDate || ''
    })[0];
    Object.assign(video, approved, { status: 'scheduled', privacy: 'private', publishAt: slot });
    video.reference = videoReference(video);
    await req.store.saveVideo(video);
    await transitionJob(req, job, 'scheduled', `Full Auto approved and scheduled for ${slot}.`);
    await setPostState(req, post, 'scheduled', `Scheduled for ${slot} (${settings.timezone || 'Asia/Karachi'} cadence). Upload runs at the slot via auto-check.`);
    await event(req, video.id, 'full_auto_scheduled', `${video.title} -> ${slot}`);
    return { post, state: 'scheduled', reason: post.processingReason, video: enrichVideo(video) };
  };
  const nextQueuePost = async (req, source) => {
    const data = await req.store.dashboard();
    return oldestFirst((data.sourcePosts || []).filter(p => p.sourceId === source.id))
      .find(p => ['queued', 'ai_done', 'copyright_checked'].includes(p.processingState)) || null;
  };
  const advanceFullAutoSource = async (req, source, { maxScheduled = 1 } = {}) => {
    const results = [];
    let scheduled = 0;
    for (let step = 0; step < 10 && scheduled < maxScheduled; step += 1) {
      const post = await nextQueuePost(req, source);
      if (!post) break;
      const result = await advanceFullAutoPost(req, source, post);
      results.push({ postId: post.id, title: post.title, state: result.state, reason: result.reason || '' });
      if (result.state === 'scheduled' || result.state === 'posted') scheduled += 1;
      if (result.waiting) break; // Global blocker: oldest-first queue waits here.
      // held/failed: queue moves on to the next oldest item.
    }
    return results;
  };
  const runFullAutoQueues = async req => {
    const data = await req.store.dashboard();
    if (data.settings.automationPaused) return { advanced: [], skipped: 'Automation is paused.' };
    const advanced = [];
    for (const source of (data.sources || []).filter(s => s.fullAuto && s.enabled !== false)) {
      const maxScheduled = Math.max(1, Math.min(6, Number(data.settings.postsPerDay || 1)));
      advanced.push({ sourceId: source.id, results: await advanceFullAutoSource(req, source, { maxScheduled }) });
    }
    return { advanced };
  };


  // --- Management System: self-managing pipeline ---
  // Every post from a managementEnabled (or fullAuto) account enters
  // oldest-first: source file stored for reference when a direct file URL
  // exists, SEO extracted, AI recreates an original package (never reusing
  // source media/wording), render worker renders, copyright + fact gates
  // run, then the video is scheduled at the user's cadence and uploaded by
  // auto-check at its slot. Waiting states name the missing setup; held
  // states name the gate; transient failures back off and resume.
  const managementEligibleSource = source =>
    Boolean(source && source.enabled !== false && (source.managementEnabled || source.fullAuto) &&
      !source.fullAutoConfig?.paused &&
      !(source.fullAutoConfig?.enabled && source.fullAutoConfig?.watchNew === false));
  const managementSortTime = item =>
    new Date(item.sourceSeo?.publishedAt || item.createdAt || 0).getTime() || 0;
  const oldestManagementFirst = items => [...items].sort((a, b) =>
    managementSortTime(a) - managementSortTime(b) ||
    String(a.createdAt || '').localeCompare(String(b.createdAt || '')) ||
    String(a.id).localeCompare(String(b.id)));
  const setManagementStage = async (req, item, stage, detail = '', waiting = false) => {
    item.stage = stage;
    item.reason = waiting || ['held', 'failed', 'needs_check'].includes(stage) ? detail : '';
    item.history = item.history || [];
    const last = item.history[item.history.length - 1];
    if (!last || last.stage !== stage || last.detail !== detail) {
      item.history = [...item.history, { stage, detail, at: now() }].slice(-100);
    }
    item.updatedAt = now();
    await req.store.saveManagement(item);
    return item;
  };
  const syncManagementItems = async (req, { sourceId = '' } = {}) => {
    const data = await req.store.dashboard();
    const existing = await req.store.listManagement();
    const byPostId = new Map(existing.map(item => [item.sourcePostId, item]));
    let created = 0;
    for (const source of (data.sources || []).filter(managementEligibleSource)) {
      if (sourceId && source.id !== sourceId) continue;
      const posts = oldestFirst((data.sourcePosts || []).filter(post => post.sourceId === source.id));
      for (const post of posts) {
        if (byPostId.has(post.id)) continue; // Dedupe: one item per source post.
        const item = {
          id: id('management'), ownerId: req.user.id,
          sourceId: source.id, sourcePostId: post.id, platform: post.platform,
          stage: 'loaded', reason: '', resumeStage: '', retryCount: 0, nextRetryAt: null,
          history: [{ stage: 'loaded', detail: `Loaded from ${source.platform} ${source.handle || source.accountId || ''}; queued oldest-first.`.trim(), at: now() }],
          sourceSeo: extractSourceSeo(post),
          generatedSeo: { title: '', description: '', tags: [], hashtags: [], pinnedComment: '', generatedBy: '' },
          download: { status: 'pending', url: '', publicId: '', storage: '', size: 0, note: '' },
          aiJobId: post.aiJobId || null, videoId: null,
          copyright: { score: null, level: '' },
          scheduledAt: null, youtubeUrl: '',
          createdAt: now(), updatedAt: now()
        };
        try {
          await req.store.saveManagement(item);
        } catch (error) {
          if (error.code === 11000) continue; // Concurrent sync won the race.
          throw error;
        }
        byPostId.set(post.id, item);
        created += 1;
      }
    }
    const items = oldestManagementFirst([...byPostId.values()]);
    return { created, total: items.length, items };
  };
  // Reflect the linked video's real status. Uncertain uploads are never
  // blind-retried and an existing video is never uploaded twice.
  const syncManagementFromVideo = async (req, item, post, video, { skipFailed = false } = {}) => {
    if (!video) return false;
    item.videoId = video.id;
    if (video.youtubeUrl) item.youtubeUrl = video.youtubeUrl;
    if (video.status === 'uploaded') {
      item.resumeStage = ''; item.nextRetryAt = null;
      item.scheduledAt = video.publishAt || item.scheduledAt || null;
      await setManagementStage(req, item, 'uploaded', video.youtubeUrl || 'Uploaded to YouTube.');
      if (post) await setPostState(req, post, 'posted', video.youtubeUrl || 'Uploaded.');
      return true;
    }
    if (['needs_check', 'uploading'].includes(video.status)) {
      item.resumeStage = 'scheduled';
      await setManagementStage(req, item, 'needs_check',
        'Upload result uncertain. Check YouTube Studio; never blind-retry.');
      if (post) await setPostState(req, post, 'needs_check', item.reason);
      return true;
    }
    if (video.status === 'failed' && !skipFailed) {
      if (item.stage !== 'failed') {
        item.retryCount = Number(item.retryCount || 0) + 1;
        item.nextRetryAt = new Date(Date.now() + backoffMs(item.retryCount)).toISOString();
      }
      item.resumeStage = 'copyright_check';
      await setManagementStage(req, item, 'failed', video.error || 'Upload failed.');
      if (post) await setPostState(req, post, 'failed', item.reason);
      return true;
    }
    if (['scheduled', 'approved'].includes(video.status) && video.publishAt) {
      item.scheduledAt = video.publishAt;
      item.resumeStage = ''; item.nextRetryAt = null;
      await setManagementStage(req, item, 'scheduled',
        `Scheduled for ${video.publishAt}. Upload runs at the slot via auto-check.`);
      if (post) await setPostState(req, post, 'scheduled', item.history[item.history.length - 1]?.detail || '');
      return true;
    }
    return false;
  };
  const managementVideoFor = (data, item, job) =>
    (item.videoId && data.videos.find(video => video.id === item.videoId)) ||
    (job?.videoId && data.videos.find(video => video.id === job.videoId)) ||
    data.videos.find(video => video.sourcePostId === item.sourcePostId) || null;
  // Cheap status sync for scheduled items (no external calls).
  const syncManagementVideoStates = async (req, items) => {
    const data = await req.store.dashboard();
    let synced = 0;
    for (const item of items.filter(entry => entry.stage === 'scheduled')) {
      const job = (data.aiJobs || []).find(entry => entry.id === item.aiJobId) || null;
      const video = managementVideoFor(data, item, job);
      const post = (data.sourcePosts || []).find(entry => entry.id === item.sourcePostId) || null;
      if (video && ['uploaded', 'needs_check', 'uploading', 'failed', 'scheduled', 'approved'].includes(video.status)) {
        if (await syncManagementFromVideo(req, item, post, video)) synced += 1;
      }
    }
    return synced;
  };
  const holdManagementItem = async (req, item, post, reason, resumeStage = 'copyright_check') => {
    item.resumeStage = resumeStage;
    item.nextRetryAt = null;
    await setManagementStage(req, item, 'held', reason);
    if (post) await setPostState(req, post, 'held', reason);
    return item;
  };
  const advanceManagementItem = async (req, itemInput) => {
    const stored = (await req.store.listManagement()).find(entry => entry.id === itemInput.id);
    const item = stored || itemInput;
    let data = await req.store.dashboard();
    const settings = { ...DEFAULT_SETTINGS, ...data.settings };
    const { resolved } = await resolveEnv(req.user.id);
    const post = (data.sourcePosts || []).find(entry => entry.id === item.sourcePostId) || null;
    const source = (data.sources || []).find(entry => entry.id === item.sourceId) || null;
    if (!post) {
      return holdManagementItem(req, item, null,
        'Source post no longer exists. Restore it or delete this management item.', item.resumeStage || 'loaded');
    }
    if (item.stage === 'held' || item.stage === 'uploaded') return item;
    const resumingFailed = item.stage === 'failed';
    if (resumingFailed) item.stage = item.resumeStage || 'loaded';
    let job = (data.aiJobs || []).find(entry => entry.id === item.aiJobId) ||
      (data.aiJobs || []).find(entry => entry.sourcePostId === post.id) || null;
    let video = managementVideoFor(data, item, job);
    if (video && await syncManagementFromVideo(req, item, post, video, { skipFailed: resumingFailed })) {
      return item;
    }
    // Uncertain upload: never blind-retry. A render needs_check is different:
    // an explicit retry resumes polling the render worker.
    if (item.stage === 'needs_check' && item.resumeStage !== 'rendering') return item;
    let attemptedStage = item.stage || 'loaded';
    try {
      // 1) Download the source file for reference: direct file URL, else
      // yt-dlp downloads the post video itself. Stored in Cloudinary for
      // reference/processing only; recreate never reuses or posts it as-is.
      if (!['stored', 'unavailable'].includes(item.download?.status)) {
        attemptedStage = 'downloading';
        const mediaUrl = String(post.mediaUrl || '').trim();
        const directFile = /^https:\/\//i.test(mediaUrl) && /\.(mp4|mov|webm|mkv)(\?|#|$)/i.test(mediaUrl);
        const canYtdlp = Boolean(ytdlpRunner && resolved.YTDLP_ENABLED !== 'false' && post.url);
        if (!directFile && !canYtdlp) {
          item.download = {
            status: 'unavailable', url: '', publicId: '', storage: '', size: 0,
            note: mediaUrl
              ? 'Source media URL is not a direct video file, so nothing was downloaded. AI recreate uses the topic and SEO only and never reuses source media.'
              : 'No direct source file URL was provided by the platform, so nothing was downloaded. AI recreate uses the topic and SEO only and never reuses source media.'
          };
          await setManagementStage(req, item, 'downloading', 'Checking for a direct source file to store for reference.');
          await setManagementStage(req, item, 'downloaded', item.download.note);
        } else if (!storageStatus(resolved).configured) {
          item.download = {
            status: 'unavailable', url: '', publicId: '', storage: '', size: 0,
            note: 'Storage not connected (Cloudinary or Blob), so the source file was not stored. AI recreate proceeds from topic and SEO only.'
          };
          await setManagementStage(req, item, 'downloading', 'Source file found, but storage is not connected.');
          await setManagementStage(req, item, 'downloaded', item.download.note);
        } else {
          item.download = { ...(item.download || {}), status: 'downloading', note: '' };
          await setManagementStage(req, item, 'downloading', 'Downloading the source file to storage for reference only.');
          let media = null;
          if (directFile) {
            media = await downloadMediaBuffer(mediaUrl, fetchImpl);
          } else {
            try {
              media = await downloadWithYtdlp(post.url, { env: resolved, runner: ytdlpRunner });
            } catch {
              item.download = {
                status: 'unavailable', url: '', publicId: '', storage: '', size: 0,
                note: 'yt-dlp could not download this source video. AI recreate proceeds from topic and SEO only and never reuses source media.'
              };
              await setManagementStage(req, item, 'downloaded', item.download.note);
            }
          }
          if (media) {
          const storedFile = await storeBuffer(
            { buffer: media.buffer, fileName: media.fileName, contentType: media.contentType, userId: req.user.id },
            resolved, fetchImpl);
          if (!storedFile) {
            item.download = {
              status: 'unavailable', url: '', publicId: '', storage: '', size: 0,
              note: 'Storage not connected (Cloudinary or Blob), so the source file was not stored. AI recreate proceeds from topic and SEO only.'
            };
          } else {
            item.download = {
              status: 'stored', url: storedFile.url, publicId: storedFile.publicId || '',
              storage: storedFile.storage, size: media.buffer.length,
              note: 'Source file stored for reference only. AI recreate never reuses it.'
            };
          }
          await setManagementStage(req, item, 'downloaded', item.download.note);
          }
        }
      } else if (['loaded', 'downloading'].includes(item.stage)) {
        await setManagementStage(req, item, 'downloaded', item.download.note || 'Source download step already done.');
      }
      // 2) Extract the source SEO detail.
      if (!item.sourceSeo?.title || item.stage === 'downloaded') {
        attemptedStage = 'seo_extracted';
        item.sourceSeo = extractSourceSeo(post);
        await setManagementStage(req, item, 'seo_extracted',
          `SEO extracted: title, description, ${item.sourceSeo.hashtags.length} hashtag${item.sourceSeo.hashtags.length === 1 ? '' : 's'}` +
          `${item.sourceSeo.views !== null ? `, ${item.sourceSeo.views} views` : ''}` +
          `${item.sourceSeo.durationSeconds !== null ? `, ${item.sourceSeo.durationSeconds}s` : ''}.`);
      }
      // 3) AI recreates an original package from the topic/SEO.
      attemptedStage = 'ai_recreating';
      if (!job) job = (await createJobForPost(req, post, source)).job;
      item.aiJobId = job.id;
      const aiConfigured = Boolean(resolved.AI_API_KEY && settings.aiProvider &&
        settings.aiProvider !== 'template' && settings.aiModel);
      if (!job.package || (job.package.generatedBy === 'template' && aiConfigured)) {
        await setManagementStage(req, item, 'ai_recreating',
          'AI is recreating an original package from the topic and SEO. Source media and wording are not reused.');
        job.package = await generateAiPackage(post, settings, resolved, fetchImpl);
        job.error = null;
        job.checklist = cleanChecklist({ ...job.checklist, script: true, visuals: true, voice: true, captions: true });
        await transitionJob(req, job, 'voice_ready',
          job.package.generatedBy === 'template'
            ? 'Local template draft created. This is not AI-generated.'
            : `AI package created with ${job.package.generatedBy}.`);
      }
      item.generatedSeo = adaptGeneratedSeo(item.sourceSeo, job.package);
      await req.store.saveManagement(item);
      const extensionConnected = Boolean(await req.store.getSecret('EXTENSION_TOKEN_HASH'));
      const generationRoute = resolveGenerationRoute(settings, resolved);
      if ((!aiConfigured || job.package.generatedBy === 'template') &&
          generationRoute === 'extension' && !extensionConnected) {
        item.resumeStage = 'ai_recreating';
        await setManagementStage(req, item, 'ai_recreating',
          'Waiting for AI provider: template draft only (not AI-generated). Add AI_API_KEY and choose provider/model; adapted SEO is ready and this item will recreate automatically.', true);
        return item;
      }
      await setManagementStage(req, item, 'ai_recreating',
        job.package.generatedBy === 'template'
          ? 'Script package ready. Muse extension will generate the new video.'
          : `Original AI package recreated with ${job.package.generatedBy}; SEO adapted in original wording.`);
      // 4) Render worker renders the recreated package.
      attemptedStage = 'rendering';
      if (!job.renderedFileUrl) {
        if (settings.generationRoute === 'extension' ||
            (!resolved.RENDER_WORKER_URL && !aiVideoConfig(settings, resolved).configured)) {
          item.resumeStage = 'rendering';
          job.generation = job.generation?.state === 'done' ? job.generation
            : { state: 'waiting', queuedAt: job.generation?.queuedAt || now() };
          await req.store.saveAiJob(job);
          await setManagementStage(req, item, 'rendering',
            extensionConnected
              ? 'Waiting for Muse extension to generate the video.'
              : 'Waiting for Muse extension. Connect the extension in Setup.', true);
          return item;
        }
        if (generationRoute === 'ai_api' && !aiVideoConfig(settings, resolved).configured) {
          item.resumeStage = 'rendering';
          job.generation = { state: 'api_waiting', queuedAt: job.generation?.queuedAt || now() };
          await req.store.saveAiJob(job);
          await setManagementStage(req, item, 'rendering',
            `Waiting for AI API: ${aiVideoWaitReason(settings, resolved)}`, true);
          return item;
        }
        if (aiVideoConfig(settings, resolved).configured) {
          await setManagementStage(req, item, 'rendering', 'AI video is generating.');
          const safeSourceAi = source ? { ...source, autoApprove: false } : null;
          job = await runAiVideoForJob(req, job, post, safeSourceAi);
          item.aiJobId = job.id;
          if (job.stage === 'failed') throw new Error(job.error || 'AI video generation failed.');
          const freshAi = await req.store.dashboard();
          job = (freshAi.aiJobs || []).find(entry => entry.id === job.id) || job;
          video = managementVideoFor(freshAi, item, job);
          if (video && await syncManagementFromVideo(req, item, post, video, { skipFailed: true })) return item;
          if (!job.renderedFileUrl) {
            item.resumeStage = 'rendering';
            await setManagementStage(req, item, 'rendering',
              job.renderDetail || 'AI video is generating.', true);
            return item;
          }
        } else {
        // Management schedules through its own gates; never let the render
        // finish path auto-approve around them.
        const safeSource = source ? { ...source, autoApprove: false } : null;
        if (job.externalRenderId && job.stage !== 'failed') {
          await setManagementStage(req, item, 'rendering', 'Render worker is rendering the recreated video.');
          const polled = await pollRender(job, resolved, fetchImpl);
          job.renderDetail = polled.detail;
          if (polled.status === 'rendered' && polled.renderedFileUrl) {
            job = await finishRenderedJob(req, job, post, safeSource, polled.renderedFileUrl, polled.detail, polled.assetLicences);
          } else if (polled.status === 'needs_check') {
            item.resumeStage = 'rendering';
            await setManagementStage(req, item, 'needs_check', polled.detail);
            return item;
          } else if (polled.status === 'failed') {
            job.externalRenderId = '';
            await req.store.saveAiJob(job);
            throw new Error(polled.detail || 'Render worker failed.');
          } else {
            item.resumeStage = 'rendering';
            await setManagementStage(req, item, 'rendering', `Waiting for render worker: ${polled.detail}`, true);
            return item;
          }
        } else {
          if (job.stage === 'failed') job.externalRenderId = '';
          await setManagementStage(req, item, 'rendering', 'Sending the recreated package to the render worker.');
          job = await sendJobToRender(req, job, post, safeSource);
        }
        data = await req.store.dashboard();
        job = (data.aiJobs || []).find(entry => entry.id === job.id) || job;
        item.aiJobId = job.id;
        video = managementVideoFor(data, item, job);
        if (video && await syncManagementFromVideo(req, item, post, video, { skipFailed: true })) return item;
        if (!job.renderedFileUrl) {
          item.resumeStage = 'rendering';
          await setManagementStage(req, item, 'rendering',
            `Waiting for render worker: ${job.renderDetail || 'no rendered file returned yet.'}`, true);
          return item;
        }
        }
      }
      await setManagementStage(req, item, 'rendering', 'New AI video is ready.');
      // 5) Copyright + fact-check gates. High/blocked/fact holds the item.
      attemptedStage = 'copyright_check';
      await setManagementStage(req, item, 'copyright_check', 'Running copyright and fact-check gates.');
      const report = await runCopyrightForJob(req, job, post);
      item.copyright = { score: report.riskScore ?? report.score, level: report.level };
      await req.store.saveManagement(item);
      if (['high', 'blocked'].includes(report.level)) {
        return holdManagementItem(req, item, post,
          `Copyright gate held this item: risk ${item.copyright.score}/100 (${report.level}). Fix the findings or override manually; it was not posted.`);
      }
      const factBlocker = factGate(job, settings);
      if (factBlocker) return holdManagementItem(req, item, post, `${factBlocker} Held, not posted.`);
      const copyrightBlocker = await gateCopyrightReport(req, job, report, settings, { automatic: true });
      if (copyrightBlocker) return holdManagementItem(req, item, post, `${copyrightBlocker} Held, not posted.`);
      const connection = await req.store.getYouTubeConnection();
      if (!connection || connection.status === 'needs_reconnect' || !settings.channelConfirmed ||
          settings.testUploadStatus !== 'passed') {
        item.resumeStage = 'copyright_check';
        await setManagementStage(req, item, 'copyright_check',
          `Copyright risk ${item.copyright.score}/100 (${report.level}) passed. Waiting for linked channel: connect YouTube once, confirm the channel, and pass the private test upload. Nothing was scheduled or posted.`, true);
        return item;
      }
      // 6) Draft (deduped) + approve + cadence slot. Upload itself runs at
      // the slot via auto-check with its claim, so nothing posts twice.
      attemptedStage = 'scheduled';
      video = await createDraftFromJob(req, job, post);
      item.videoId = video.id;
      if (['uploaded', 'needs_check', 'uploading'].includes(video.status) ||
          (['scheduled', 'approved'].includes(video.status) && video.publishAt)) {
        await syncManagementFromVideo(req, item, post, video);
        return item;
      }
      if (['draft', 'failed'].includes(video.status) && item.generatedSeo?.title) {
        const attribution = video.sourceAttribution || job.package.sourceAttribution || '';
        const candidate = {
          ...video,
          title: item.generatedSeo.title,
          description: [item.generatedSeo.description, attribution].filter(Boolean).join('\n\n'),
          tags: item.generatedSeo.tags?.length ? item.generatedSeo.tags : video.tags,
          pinnedComment: item.generatedSeo.pinnedComment || video.pinnedComment
        };
        candidate.reference = videoReference(candidate);
        const clash = (await req.store.dashboard()).videos
          .some(entry => entry.id !== video.id && entry.reference === candidate.reference);
        if (!clash) Object.assign(video, candidate);
      }
      const fresh = await req.store.dashboard();
      const approved = await approveVideo(req, { ...video }, fresh, false);
      const slot = item.plannedPublishAt
        ? new Date(Math.max(new Date(item.plannedPublishAt).getTime(), Date.now() + 60 * 1000)).toISOString()
        : assignSlots(fresh.videos.filter(entry => entry.id !== approved.id), 1, {
          dailyTime: settings.dailyTime, postsPerDay: settings.postsPerDay || 1,
          spacingHours: settings.spacingHours || 4, timezone: settings.timezone || 'Asia/Karachi',
          skipWeekdays: settings.skipWeekdays || [], startDate: settings.scheduleStartDate || ''
        })[0];
      Object.assign(video, approved, { status: 'scheduled', privacy: 'private', publishAt: slot });
      video.reference = videoReference(video);
      await req.store.saveVideo(video);
      await transitionJob(req, job, 'scheduled', `Management System approved and scheduled for ${slot}.`);
      item.videoId = video.id;
      item.scheduledAt = slot;
      item.resumeStage = '';
      item.nextRetryAt = null;
      await setManagementStage(req, item, 'scheduled',
        `Scheduled for ${slot} (${settings.timezone || 'Asia/Karachi'} cadence). Upload runs at the slot via auto-check.`);
      await setPostState(req, post, 'scheduled', item.history[item.history.length - 1].detail);
      await event(req, video.id, 'management_scheduled', `${video.title} -> ${slot}`);
      return item;
    } catch (error) {
      if (error.status === 423 && /copyright|fact-check/i.test(error.message)) {
        return holdManagementItem(req, item, post, `${error.message} Held, not posted.`);
      }
      item.retryCount = Number(item.retryCount || 0) + 1;
      item.resumeStage = attemptedStage;
      item.nextRetryAt = new Date(Date.now() + backoffMs(item.retryCount)).toISOString();
      await setManagementStage(req, item, 'failed', error.message);
      await setPostState(req, post, 'failed', error.message);
      return item;
    }
  };
  const runManagement = async (req, { maxItems, budgetUsed = 0 } = {}) => {
    const sync = await syncManagementItems(req);
    const data = await req.store.dashboard();
    const settings = { ...DEFAULT_SETTINGS, ...data.settings };
    const managementPaused = Boolean(settings.managementPaused);
    const automationPaused = Boolean(settings.automationPaused);
    const paused = managementPaused || automationPaused;
    const requested = maxItems === undefined || maxItems === null || maxItems === ''
      ? (Number(settings.managementMaxPerRun) > 0
        ? Number(settings.managementMaxPerRun)
        : Number(settings.postsPerDay || 1))
      : Number(maxItems);
    const cap = Math.max(1, Math.min(20, Math.round(requested) || 1));
    const effectiveCap = Math.max(0, cap - Math.max(0, Number(budgetUsed) || 0));
    const summary = {
      paused, managementPaused, automationPaused,
      created: sync.created, total: sync.total, cap, effectiveCap,
      processed: 0, synced: 0, advanced: [], counts: overviewCounts(sync.items)
    };
    if (paused) {
      summary.skipped = managementPaused
        ? 'Management System is paused. Nothing was advanced.'
        : 'Automation is paused. Nothing was advanced.';
      return summary;
    }
    summary.synced = await syncManagementVideoStates(req, sync.items);
    const nowMs = Date.now();
    const pausedSources = new Set((data.sources || [])
      .filter(source => source.fullAutoConfig?.paused).map(source => source.id));
    const eligible = sync.items.filter(item =>
      !pausedSources.has(item.sourceId) &&
      ['loaded', 'downloading', 'downloaded', 'seo_extracted', 'ai_recreating', 'rendering', 'copyright_check', 'failed']
        .includes(item.stage) &&
      !(item.nextRetryAt && new Date(item.nextRetryAt).getTime() > nowMs));
    for (const item of eligible.slice(0, effectiveCap)) {
      const result = await advanceManagementItem(req, item);
      summary.processed += 1;
      summary.advanced.push({
        itemId: result.id, sourcePostId: result.sourcePostId,
        title: result.generatedSeo?.title || result.sourceSeo?.title || '',
        stage: result.stage, reason: result.reason || ''
      });
    }
    summary.counts = overviewCounts(await req.store.listManagement());
    return summary;
  };
  const managementNextAction = item => {
    switch (item.stage) {
      case 'loaded': return 'Download source file (reference only) and extract SEO.';
      case 'downloading': return 'Finish storing the source file for reference.';
      case 'downloaded': return 'Extract source SEO.';
      case 'seo_extracted': return 'AI recreates an original package.';
      case 'ai_recreating': return item.reason || 'AI recreates an original package.';
      case 'rendering': return item.reason || 'Render worker renders the recreated video.';
      case 'copyright_check': return item.reason || 'Run copyright and fact-check gates, then schedule.';
      case 'scheduled': return `Upload at ${item.scheduledAt || 'the scheduled slot'} via auto-check.`;
      case 'held': return `Review held item: ${item.reason || 'a gate held it.'}`;
      case 'failed': return `Retry ${item.resumeStage || 'the failed stage'}${item.nextRetryAt ? ` after ${item.nextRetryAt}` : ''}.`;
      case 'needs_check': return 'Check YouTube Studio. Do not blind-retry an uncertain upload.';
      default: return '';
    }
  };
  const buildManagementOverview = async req => {
    const sync = await syncManagementItems(req);
    await syncManagementVideoStates(req, sync.items);
    const items = oldestManagementFirst(await req.store.listManagement());
    const data = await req.store.dashboard();
    const settings = { ...DEFAULT_SETTINGS, ...data.settings };
    const activeAccounts = (data.sources || []).filter(managementEligibleSource).map(source => {
      const own = items.filter(item => item.sourceId === source.id);
      return {
        sourceId: source.id, platform: source.platform,
        handle: source.handle || '', name: source.name || '',
        managementEnabled: Boolean(source.managementEnabled), fullAuto: Boolean(source.fullAuto),
        total: own.length, counts: overviewCounts(own)
      };
    });
    const blockers = activeAccounts.length
      ? [...(settings.managementPaused ? ['Management System is paused. Resume it to keep the pipeline moving.'] : []),
        ...(await fullAutoBlockers(req, data))]
      : ['No account has Management or Full Auto enabled yet. Enable Management on a watched account to start the pipeline.'];
    return {
      paused: Boolean(settings.managementPaused || settings.automationPaused),
      managementPaused: Boolean(settings.managementPaused),
      automationPaused: Boolean(settings.automationPaused),
      counts: overviewCounts(items), total: items.length,
      activeAccounts,
      nextActions: items.filter(item => item.stage !== 'uploaded').slice(0, 10).map(item => ({
        itemId: item.id,
        title: item.generatedSeo?.title || item.sourceSeo?.title || '',
        stage: item.stage, action: managementNextAction(item)
      })),
      blockers: [...new Set(blockers)]
    };
  };

  app.get('/api/management/overview', route(async (req, res) => {
    res.json({ ok: true, ...(await buildManagementOverview(req)) });
  }));
  app.get('/api/management/pipeline', route(async (req, res) => {
    const sync = await syncManagementItems(req);
    await syncManagementVideoStates(req, sync.items);
    let items = oldestManagementFirst(await req.store.listManagement());
    const counts = overviewCounts(items);
    const stage = String(req.query.stage || '');
    if (stage) {
      if (!MANAGEMENT_STAGES.includes(stage)) throw fail(`Stage must be one of: ${MANAGEMENT_STAGES.join(', ')}.`, 400);
      items = items.filter(item => item.stage === stage);
    }
    const sourceId = String(req.query.sourceId || '');
    if (sourceId) items = items.filter(item => item.sourceId === sourceId);
    const query = String(req.query.q || '').trim().toLowerCase();
    if (query) {
      items = items.filter(item => [
        item.sourceSeo?.title, item.generatedSeo?.title, item.sourceSeo?.author,
        item.platform, item.stage, item.reason
      ].join(' ').toLowerCase().includes(query));
    }
    const sort = String(req.query.sort || 'oldest');
    if (!['oldest', 'newest'].includes(sort)) throw fail('Sort must be oldest or newest.', 400);
    if (sort === 'newest') items = [...items].reverse();
    res.json({ ok: true, items, total: items.length, counts });
  }));
  app.post('/api/management/run-now', route(async (req, res) => {
    const maxItems = req.body?.maxItems;
    if (maxItems !== undefined && (!Number.isFinite(Number(maxItems)) || Number(maxItems) < 1)) {
      throw fail('maxItems must be a positive number.', 400);
    }
    const summary = await runManagement(req, { maxItems });
    res.json({ ok: true, summary, overview: await buildManagementOverview(req) });
  }));
  const setManagementPaused = paused => route(async (req, res) => {
    const data = await req.store.dashboard();
    const settings = { ...DEFAULT_SETTINGS, ...data.settings, id: 'settings', managementPaused: paused };
    await req.store.saveSettings(settings);
    await event(req, null, paused ? 'management_paused' : 'management_resumed',
      paused ? 'Management System paused by user.' : 'Management System resumed by user.');
    res.json({ ok: true, paused });
  });
  app.post('/api/management/pause', setManagementPaused(true));
  app.post('/api/management/resume', setManagementPaused(false));
  app.post('/api/management/items/:id/retry', route(async (req, res) => {
    const item = (await req.store.listManagement()).find(entry => entry.id === req.params.id);
    if (!item) throw fail('Management item not found.', 404);
    if (item.stage === 'uploaded') return res.json({ ok: true, item });
    if (['failed', 'held'].includes(item.stage)) item.stage = item.resumeStage || 'loaded';
    if (item.stage === 'needs_check' && item.resumeStage === 'rendering') item.stage = 'rendering';
    item.nextRetryAt = null;
    await req.store.saveManagement(item);
    // A failed render job must be re-sent, not polled forever.
    const data = await req.store.dashboard();
    const job = (data.aiJobs || []).find(entry => entry.id === item.aiJobId);
    if (job && job.stage === 'failed' && job.externalRenderId) {
      job.externalRenderId = '';
      await req.store.saveAiJob(job);
    }
    const advanced = await advanceManagementItem(req, item);
    return res.json({ ok: true, item: advanced });
  }));
  app.put('/api/sources/:id/management', route(async (req, res) => {
    const { source } = await findSource(req, req.params.id);
    if (typeof req.body.enabled !== 'boolean') throw fail('Send enabled as true or false.', 400);
    source.managementEnabled = req.body.enabled;
    source.updatedAt = now();
    await req.store.saveSource(source);
    let created = 0;
    if (req.body.enabled) created = (await syncManagementItems(req, { sourceId: source.id })).created;
    const queued = (await req.store.listManagement())
      .filter(item => item.sourceId === source.id).length;
    await event(req, null, req.body.enabled ? 'management_enabled' : 'management_disabled',
      `${source.platform}: ${source.handle || source.accountId}`);
    const message = req.body.enabled
      ? `Management is on for this account. ${queued} video${queued === 1 ? '' : 's'} in the pipeline, oldest first; the system downloads, extracts SEO, recreates with AI, renders, checks copyright, schedules, and uploads by itself.`
      : 'Management is off for this account. Pipeline items are kept; nothing will advance for it.';
    res.json({ ok: true, source, queued, created, message });
  }));

  // --- New system: reference video, bulk schedule plan, queue ---
  const ensureManagementItem = async (req, post, { origin = 'account', plannedPublishAt = null, download = null } = {}) => {
    const existing = (await req.store.listManagement()).find(item => item.sourcePostId === post.id);
    if (existing) {
      if (plannedPublishAt) existing.plannedPublishAt = plannedPublishAt;
      if (download && existing.download?.status !== 'stored') existing.download = download;
      existing.updatedAt = now();
      await req.store.saveManagement(existing);
      return existing;
    }
    const item = {
      id: id('management'), ownerId: req.user.id,
      sourceId: post.sourceId || null, sourcePostId: post.id, platform: post.platform,
      stage: 'loaded', reason: '', resumeStage: '', retryCount: 0, nextRetryAt: null,
      history: [{ stage: 'loaded', detail: origin === 'reference'
        ? 'Reference video received. AI will make a new original video.'
        : 'Queued oldest-first.', at: now() }],
      sourceSeo: extractSourceSeo(post),
      generatedSeo: { title: '', description: '', tags: [], hashtags: [], pinnedComment: '', generatedBy: '' },
      download: download || { status: 'pending', url: '', publicId: '', storage: '', size: 0, note: '' },
      aiJobId: post.aiJobId || null, videoId: null,
      copyright: { score: null, level: '' },
      origin, plannedPublishAt, schedulePlan: null,
      scheduledAt: null, youtubeUrl: '',
      createdAt: now(), updatedAt: now()
    };
    await req.store.saveManagement(item);
    return item;
  };
  const parsePublishAt = value => {
    if (!value || value === 'now') return new Date(Date.now() + 60 * 1000).toISOString();
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw fail('Publish time is invalid.', 400);
    return date.toISOString();
  };
  // Flow 1: reference link -> new AI video -> gates -> post/schedule.
  app.post('/api/reference', route(async (req, res) => {
    const url = String(req.body.url || req.body.link || '').trim();
    if (!url) throw fail('Paste a reference video link.', 400);
    const { resolved } = await resolveEnv(req.user.id);
    const fetched = await fetchManualPost(url, resolved, fetchImpl, null);
    if (req.body.title) fetched.post.title = String(req.body.title).slice(0, 300);
    const ingest = await ingestPosts(req, null, [fetched.post], { createJobs: false });
    const data = await req.store.dashboard();
    const post = ingest.saved[0] ||
      (data.sourcePosts || []).find(entry =>
        entry.dedupeKey === postDedupeKey(req.user.id, fetched.post));
    if (!post) throw fail('Reference video could not be loaded.', 400);
    const item = await ensureManagementItem(req, post, {
      origin: 'reference', plannedPublishAt: parsePublishAt(req.body.publishAt)
    });
    const advanced = await advanceManagementItem(req, item);
    res.status(201).json({ ok: true, post, item: advanced, note: advanced.reason || 'Reference video is in the queue.' });
  }));
  // Flow 1 (upload): reference file -> stored -> new AI video -> post.
  app.post('/api/reference/upload', rawMediaBody, route(async (req, res) => {
    let headerName = '';
    try { headerName = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch { headerName = ''; }
    const fileName = String(req.query.filename || headerName || '').split(/[\\/]/).pop().trim();
    if (!/\.(mp4|mov|webm)$/i.test(fileName)) throw fail('Use an MP4, MOV, or WebM file.', 400);
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
    if (!buffer.length) throw fail('No file data received.', 400);
    if (buffer.length > 256 * 1024 * 1024) throw fail('Video file is too large (256 MB limit).', 413);
    const { resolved } = await resolveEnv(req.user.id);
    const extension = fileName.split('.').pop().toLowerCase();
    const contentType = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' }[extension];
    const stored = await storeBuffer(
      { buffer, fileName: fileName.replace(/[^a-zA-Z0-9._-]+/g, '-'), contentType, userId: req.user.id },
      resolved, fetchImpl);
    if (!stored) {
      return res.status(501).json({ ok: false, code: 'STORAGE_NOT_CONFIGURED', error: 'Storage not connected.' });
    }
    const title = String(req.query.title || fileName.replace(/\.[^.]+$/, '')).slice(0, 300);
    const post = {
      id: id('post'), ownerId: req.user.id, sourceId: null, platform: 'upload',
      externalId: stored.publicId || fileName, dedupeKey: postDedupeKey(req.user.id,
        { platform: 'upload', externalId: `${stored.url}|${Date.now()}` }),
      url: stored.url, title, caption: title, description: '', author: '',
      publishedAt: now(), thumbnailUrl: '', mediaUrl: stored.url,
      metrics: {}, raw: {}, fetchedAt: now(), status: 'loaded',
      processingState: 'loaded', processingReason: ''
    };
    await req.store.saveSourcePost(post);
    const item = await ensureManagementItem(req, post, {
      origin: 'reference', plannedPublishAt: parsePublishAt(req.query.publishAt),
      download: {
        status: 'stored', url: stored.url, publicId: stored.publicId || '',
        storage: stored.storage, size: buffer.length,
        note: 'Reference file stored. AI makes a new original video; this file is never posted as-is.'
      }
    });
    const advanced = await advanceManagementItem(req, item);
    return res.status(201).json({ ok: true, post, item: advanced, note: advanced.reason || 'Reference video is in the queue.' });
  }));
  // Flow 2: bulk schedule plan for fetched account videos, oldest-first.
  app.post('/api/sources/:id/schedule-plan', route(async (req, res) => {
    const { source } = await findSource(req, req.params.id);
    const data = await req.store.dashboard();
    const settings = { ...DEFAULT_SETTINGS, ...data.settings };
    const selectedIds = Array.isArray(req.body.postIds) ? req.body.postIds.map(String) : [];
    let posts = oldestFirst((data.sourcePosts || []).filter(post => post.sourceId === source.id));
    if (selectedIds.length) posts = posts.filter(post => selectedIds.includes(post.id));
    if (!posts.length) throw fail('No videos selected. Fetch the account first.', 400);
    const perDay = Math.max(1, Math.min(10, Math.round(Number(req.body.perDay) || 1)));
    const times = Array.isArray(req.body.times) ? req.body.times : [req.body.time || settings.dailyTime || '19:00'];
    const timezone = String(req.body.timezone || settings.timezone || 'Asia/Karachi');
    const slots = planSlots({
      count: posts.length, startDate: req.body.startDate, perDay, times, timezone
    });
    // Selected-only plan queues only the selected videos. Enabling
    // management would auto-queue every saved video on the next sync.
    if (!selectedIds.length) source.managementEnabled = true;
    source.schedulePlan = {
      perDay, times, timezone, startDate: req.body.startDate || '',
      total: posts.length, selectedOnly: Boolean(selectedIds.length), createdAt: now()
    };
    source.updatedAt = now();
    await req.store.saveSource(source);
    let planned = 0;
    for (const [index, post] of posts.entries()) {
      const item = await ensureManagementItem(req, post, {
        origin: 'account', plannedPublishAt: slots[index]
      });
      item.schedulePlan = source.schedulePlan;
      await req.store.saveManagement(item);
      planned += 1;
    }
    await event(req, null, 'schedule_plan_created',
      `${source.platform} ${source.handle || source.accountId}: ${planned} videos, ${perDay}/day.`);
    let summary = null;
    if (req.body.runNow !== false) {
      summary = await runManagement(req, { maxItems: Math.min(perDay, 5) });
    }
    res.status(201).json({
      ok: true, planned, perDay, timezone,
      firstSlot: slots[0], lastSlot: slots[slots.length - 1],
      slots: slots.slice(0, 20), summary,
      note: `${planned} videos planned, ${perDay} per day, oldest first.`
    });
  }));
  // Steps 4-6: queue shows copyright result, schedule slot, upload state.
  const queuePayload = async req => {
    const sync = await syncManagementItems(req);
    await syncManagementVideoStates(req, sync.items);
    const items = oldestManagementFirst(await req.store.listManagement());
    const data = await req.store.dashboard();
    const settings = { ...DEFAULT_SETTINGS, ...data.settings };
    const { resolved } = await resolveEnv(req.user.id);
    const extensionConnected = Boolean(await req.store.getSecret('EXTENSION_TOKEN_HASH'));
    const postsById = new Map((data.sourcePosts || []).map(post => [post.id, post]));
    const jobsById = new Map((data.aiJobs || []).map(job => [job.id, job]));
    const queue = items.map(item => {
      const post = postsById.get(item.sourcePostId) || {};
      const job = jobsById.get(item.aiJobId) || {};
      const report = job.copyrightReport || {};
      const score = item.copyright?.score ?? report.riskScore ?? report.score ?? null;
      const level = item.copyright?.level || report.level || '';
      return {
        ...item,
        thumbnailUrl: post.thumbnailUrl || '',
        sourceTitle: post.title || item.sourceSeo?.title || '',
        sourceUrl: post.url || item.sourceSeo?.url || '',
        copyright: {
          score, level,
          passed: score !== null && !['high', 'blocked'].includes(level),
          held: item.stage === 'held' && /copyright/i.test(item.reason || '')
        },
        plannedAt: item.scheduledAt || item.plannedPublishAt || null
      };
    }).sort((a, b) =>
      String(a.plannedAt || '9999').localeCompare(String(b.plannedAt || '9999')));
    const connection = await req.store.getYouTubeConnection();
    const blockers = [];
    if (!connection || connection.status === 'needs_reconnect') blockers.push('YouTube channel not connected.');
    else if (!settings.channelConfirmed) blockers.push('Channel not confirmed in Setup.');
    else if (settings.testUploadStatus !== 'passed') blockers.push('Private test upload not passed.');
    const route = generationRouteInfo(settings, resolved, extensionConnected);
    if (!route.ready) blockers.push(route.waitReason);
    if (settings.managementPaused || settings.automationPaused) blockers.push('Queue is paused.');
    const counts = overviewCounts(items);
    return {
      items: queue, total: queue.length, counts,
      scheduled: counts.scheduled || 0, uploaded: counts.uploaded || 0,
      held: counts.held || 0, failed: counts.failed || 0,
      nextUploadAt: queue.find(item => item.stage === 'scheduled')?.plannedAt || null,
      generationRoute: route, blockers,
      paused: Boolean(settings.managementPaused || settings.automationPaused)
    };
  };
  app.get('/api/queue', route(async (req, res) => {
    res.json({ ok: true, ...(await queuePayload(req)) });
  }));
  app.post('/api/queue/run-now', route(async (req, res) => {
    const summary = await runManagement(req, { maxItems: req.body?.maxItems });
    // Step 6: also upload anything whose schedule slot is due now.
    const upload = await runAutoCheck(req, true);
    res.json({ ok: true, summary, upload, ...(await queuePayload(req)) });
  }));
  // Home summary for the Create page: whole 6-step system at a glance.
  app.get('/api/home', route(async (req, res) => {
    const data = await req.store.dashboard();
    const queue = await queuePayload(req);
    const jobs = await generationJobs(req);
    res.json({
      ok: true,
      accounts: (data.sources || []).length,
      savedVideos: (data.sourcePosts || []).length,
      inQueue: queue.total, scheduled: queue.scheduled, uploaded: queue.uploaded,
      held: queue.held, failed: queue.failed,
      waitingGeneration: jobs.filter(job => job.state === 'waiting').length,
      nextUploadAt: queue.nextUploadAt,
      generationRoute: queue.generationRoute,
      channelConnected: !queue.blockers.some(text => /YouTube|Channel|test upload/.test(text)),
      blockers: queue.blockers
    });
  }));

  // --- Muse extension generation queue ---
  // Muse (via the Chrome extension) generates the new video. Jobs wait
  // here with reference + SEO + script package; submit continues the
  // pipeline to copyright gate, schedule, and post automatically.
  const generationJobs = async req => {
    const data = await req.store.dashboard();
    const items = await req.store.listManagement();
    const postsById = new Map((data.sourcePosts || []).map(post => [post.id, post]));
    return (data.aiJobs || [])
      .filter(job => job.package && !job.renderedFileUrl &&
        ['waiting', 'claimed', 'generating', 'failed'].includes(job.generation?.state || 'waiting') &&
        ['render_queued', 'rendering', 'voice_ready', 'failed'].includes(job.stage))
      .map(job => {
        const post = postsById.get(job.sourcePostId) || {};
        const item = items.find(entry => entry.aiJobId === job.id || entry.sourcePostId === job.sourcePostId) || null;
        return {
          id: job.id, state: job.generation?.state || 'waiting',
          claimedBy: job.generation?.claimedBy || '', claimedAt: job.generation?.claimedAt || null,
          queuedAt: job.generation?.queuedAt || job.createdAt,
          reference: {
            title: post.title || '', url: post.url || '', thumbnailUrl: post.thumbnailUrl || '',
            mediaUrl: post.mediaUrl || '', platform: post.platform || '',
            downloadUrl: item?.download?.status === 'stored' ? item.download.url : ''
          },
          sourceSeo: item?.sourceSeo || extractSourceSeo(post),
          generatedSeo: item?.generatedSeo || null,
          package: job.package,
          plannedPublishAt: item?.plannedPublishAt || null,
          managementItemId: item?.id || null
        };
      })
      .sort((a, b) => String(a.queuedAt).localeCompare(String(b.queuedAt)));
  };
  app.get('/api/extension/status', route(async (req, res) => {
    const record = await req.store.getSecret('EXTENSION_TOKEN_HASH');
    const jobs = await generationJobs(req);
    res.json({
      ok: true, connected: Boolean(record),
      createdAt: record?.updatedAt || null,
      pending: jobs.filter(job => job.state === 'waiting').length,
      jobs: jobs.length
    });
  }));
  app.post('/api/extension/token', route(async (req, res) => {
    const token = `ext_${crypto.randomBytes(32).toString('base64url')}`;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    // Only the hash is stored; the token is shown once.
    await req.store.saveSecret({
      id: `${req.user.id}:EXTENSION_TOKEN_HASH`, key: 'EXTENSION_TOKEN_HASH',
      encryptedValue: tokenHash, maskedLast4: token.slice(-4), updatedAt: now()
    });
    await event(req, null, 'extension_token_created', 'Extension token created (value hidden).');
    res.status(201).json({ ok: true, token, note: 'Copy this token now. It will not be shown again.' });
  }));
  app.delete('/api/extension/token', route(async (req, res) => {
    await req.store.deleteSecret('EXTENSION_TOKEN_HASH');
    await event(req, null, 'extension_token_revoked', 'Extension token revoked.');
    res.json({ ok: true, connected: false });
  }));
  app.get('/api/extension/jobs', route(async (req, res) => {
    let jobs = await generationJobs(req);
    const state = String(req.query.state || '');
    if (state) jobs = jobs.filter(job => job.state === state);
    res.json({ ok: true, jobs, total: jobs.length });
  }));
  app.get('/api/extension/jobs/:id', route(async (req, res) => {
    const job = (await generationJobs(req)).find(entry => entry.id === req.params.id);
    if (!job) throw fail('Generation job not found.', 404);
    res.json({ ok: true, job });
  }));
  const findGenerationJob = async (req, jobId) => {
    const { job, post, source } = await findJob(req, jobId);
    if (!job.package || job.renderedFileUrl) throw fail('Generation job not found.', 404);
    return { job, post, source };
  };
  app.post('/api/extension/jobs/:id/claim', route(async (req, res) => {
    const { job } = await findGenerationJob(req, req.params.id);
    const worker = String(req.body.worker || 'muse-extension').slice(0, 80);
    const claimedAt = job.generation?.claimedAt ? new Date(job.generation.claimedAt).getTime() : 0;
    const stale = Date.now() - claimedAt > 30 * 60 * 1000;
    if (['claimed', 'generating'].includes(job.generation?.state) &&
        job.generation.claimedBy !== worker && !stale) {
      throw fail('Job already claimed.', 409);
    }
    job.generation = { ...(job.generation || {}), state: 'claimed', claimedBy: worker, claimedAt: now() };
    await transitionJob(req, job, 'rendering', `Claimed by ${worker} for AI generation.`);
    const detail = (await generationJobs(req)).find(entry => entry.id === job.id);
    res.json({ ok: true, job: detail });
  }));
  app.post('/api/extension/jobs/:id/heartbeat', route(async (req, res) => {
    const { job } = await findGenerationJob(req, req.params.id);
    job.generation = { ...(job.generation || {}), state: 'generating', claimedAt: now() };
    await req.store.saveAiJob(job);
    res.json({ ok: true, state: 'generating' });
  }));
  const submitGeneratedVideo = async (req, job, post, source, fileUrl, metadata = {}) => {
    if (metadata.title) job.package.title = String(metadata.title).slice(0, 100);
    if (metadata.description) job.package.description = String(metadata.description).slice(0, 5000);
    if (Array.isArray(metadata.tags) && metadata.tags.length) {
      job.package.tags = metadata.tags.map(String).slice(0, 15);
    }
    job.generation = { ...(job.generation || {}), state: 'done', submittedAt: now() };
    const safeSource = source ? { ...source, autoApprove: false } : null;
    const finished = await finishRenderedJob(req, job, post, safeSource, fileUrl,
      'New video generated by Muse extension.',
      {
        visuals: 'Original AI-generated video by Muse; no source footage reused.',
        music: 'Generated with the video; provider terms apply.',
        voice: 'Generated with the video; provider terms apply.',
        fonts: 'No external fonts used.'
      });
    // Continue automatically: copyright gate -> schedule -> post at slot.
    const item = (await req.store.listManagement())
      .find(entry => entry.aiJobId === job.id || entry.sourcePostId === job.sourcePostId);
    let advanced = null;
    if (item && item.stage !== 'uploaded') {
      if (['held', 'failed'].includes(item.stage)) item.stage = 'rendering';
      item.nextRetryAt = null;
      await req.store.saveManagement(item);
      advanced = await advanceManagementItem(req, item);
    }
    return { job: finished, item: advanced };
  };
  app.post('/api/extension/jobs/:id/submit', route(async (req, res) => {
    const { job, post, source } = await findGenerationJob(req, req.params.id);
    const fileUrl = String(req.body.fileUrl || req.body.url || '').trim();
    let url;
    try { url = new URL(fileUrl); } catch { throw fail('Generated video URL is invalid.', 400); }
    if (url.protocol !== 'https:') throw fail('Generated video URL must use HTTPS.', 400);
    const result = await submitGeneratedVideo(req, job, post, source, fileUrl, req.body);
    res.json({ ok: true, ...result, note: result.item?.reason || 'Video received. Pipeline continues.' });
  }));
  app.post('/api/extension/jobs/:id/upload', rawMediaBody, route(async (req, res) => {
    const { job, post, source } = await findGenerationJob(req, req.params.id);
    const fileName = String(req.query.filename || 'generated.mp4').split(/[\\/]/).pop().trim();
    if (!/\.(mp4|mov|webm)$/i.test(fileName)) throw fail('Use an MP4, MOV, or WebM file.', 400);
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
    if (!buffer.length) throw fail('No file data received.', 400);
    if (buffer.length > 256 * 1024 * 1024) throw fail('Video file is too large (256 MB limit).', 413);
    const { resolved } = await resolveEnv(req.user.id);
    const extension = fileName.split('.').pop().toLowerCase();
    const contentType = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' }[extension];
    const stored = await storeBuffer(
      { buffer, fileName: fileName.replace(/[^a-zA-Z0-9._-]+/g, '-'), contentType, userId: req.user.id },
      resolved, fetchImpl);
    if (!stored) {
      return res.status(501).json({ ok: false, code: 'STORAGE_NOT_CONFIGURED', error: 'Storage not connected.' });
    }
    const result = await submitGeneratedVideo(req, job, post, source, stored.url, {
      title: req.query.title, description: req.query.description
    });
    return res.json({ ok: true, fileUrl: stored.url, ...result, note: result.item?.reason || 'Video received. Pipeline continues.' });
  }));
  app.post('/api/extension/jobs/:id/fail', route(async (req, res) => {
    const { job, post } = await findGenerationJob(req, req.params.id);
    const error = String(req.body.error || 'Generation failed.').slice(0, 300);
    job.generation = { ...(job.generation || {}), state: 'failed', error, failedAt: now() };
    job.error = error;
    await transitionJob(req, job, 'failed', error);
    const item = (await req.store.listManagement())
      .find(entry => entry.aiJobId === job.id || entry.sourcePostId === job.sourcePostId);
    if (item) {
      item.retryCount = Number(item.retryCount || 0) + 1;
      item.resumeStage = 'rendering';
      item.nextRetryAt = new Date(Date.now() + backoffMs(item.retryCount)).toISOString();
      await setManagementStage(req, item, 'failed', error);
      if (post) await setPostState(req, post, 'failed', error);
    }
    res.json({ ok: true, state: 'failed' });
  }));

  app.get('/api/watcher', route(async (req, res) => {
    const data = await dashboard(req);
    res.json({
      ok: true, sources: data.sources || [], posts: data.sourcePosts || [],
      jobs: data.aiJobs || [], stats: data.watcher, system: data.system
    });
  }));
  app.post('/api/sources', route(async (req, res) => {
    const data = await req.store.dashboard();
    const cleanSource = validateSource(req.body, data.settings);
    const existingSource = (data.sources || []).find(item => item.platform === cleanSource.platform &&
      ((cleanSource.handle && item.handle === cleanSource.handle) ||
       (cleanSource.accountId && item.accountId === cleanSource.accountId) ||
       (cleanSource.profileUrl && item.profileUrl === cleanSource.profileUrl)));
    if (existingSource) return res.json({ ok: true, alreadyExists: true, source: existingSource });
    const source = {
      id: id('source'), ownerId: req.user.id, ...cleanSource,
      lastCheckedAt: null, nextCheckAt: now(), lastError: '', failureCount: 0,
      createdAt: now(), updatedAt: now()
    };
    await req.store.saveSource(source);
    await event(req, null, 'source_added', `${source.platform}: ${source.handle || source.accountId || source.profileUrl}`);
    res.status(201).json({ ok: true, source });
  }));
  app.put('/api/sources/:id', route(async (req, res) => {
    const { data, source } = await findSource(req, req.params.id);
    const updated = {
      ...source, ...validateSource({ ...source, ...req.body }, data.settings),
      id: source.id, ownerId: req.user.id, updatedAt: now()
    };
    await req.store.saveSource(updated);
    await event(req, null, 'source_updated', `${updated.platform}: ${updated.handle || updated.accountId}`);
    res.json({ ok: true, source: updated });
  }));
  app.delete('/api/sources/:id', route(async (req, res) => {
    const { source } = await findSource(req, req.params.id);
    await req.store.deleteSource(source.id);
    await event(req, null, 'source_deleted', `${source.platform}: ${source.handle || source.accountId}`);
    res.json({ ok: true });
  }));
  app.post('/api/sources/:id/check', route(async (req, res) => {
    const { source } = await findSource(req, req.params.id);
    if (source.enabled === false) throw new Error('This source is paused. Enable it before checking.');
    res.json({ ok: true, ...(await checkSource(req, source)) });
  }));
  app.post('/api/sources/check-all', route(async (req, res) => {
    const data = await req.store.dashboard();
    const results = [];
    for (const source of (data.sources || []).filter(item => item.enabled !== false)) {
      try { results.push({ sourceId: source.id, ok: true, ...(await checkSource(req, source)) }); }
      catch (error) { results.push({ sourceId: source.id, ok: false, error: error.message }); }
    }
    res.json({ ok: true, results });
  }));
  // --- Channel-link loading: paste a link, see that account's videos here ---
  const loadAccountByUrl = async (req, url, limitInput) => {
    const parsed = parseChannelUrl(url || '');
    const data = await req.store.dashboard();
    const { resolved } = await resolveEnv(req.user.id);
    let { handle, accountId, profileUrl } = parsed;
    let name = handle || accountId || parsed.platform;
    if (parsed.platform === 'youtube' && parsed.kind === 'post') {
      const channel = await resolveYouTubeVideoChannel(parsed.externalId, resolved, fetchImpl);
      accountId = channel.channelId;
      name = channel.channelTitle || name;
      profileUrl = `https://www.youtube.com/channel/${accountId}`;
    } else if (parsed.platform === 'youtube' && !(ytdlpRunner && !resolved.YOUTUBE_API_KEY)) {
      // Resolve handle -> channel ID up front (423 with clear guidance when
      // no API key), so dedupe matches channel-ID loads of the same account.
      // With yt-dlp the system lists the @handle channel itself, no key.
      accountId = await resolveYouTubeChannelId({ handle, accountId, profileUrl }, resolved, fetchImpl);
    }
    let source = (data.sources || []).find(item => item.platform === parsed.platform &&
      ((accountId && item.accountId === accountId) ||
       (handle && item.handle && item.handle.toLowerCase() === handle.toLowerCase()) ||
       (profileUrl && item.profileUrl === profileUrl)));
    if (!source) {
      const cleanSource = validateSource({
        platform: parsed.platform, handle, accountId, profileUrl: profileUrl || parsed.postUrl,
        name, maxPostsPerCheck: 50
      }, data.settings);
      source = {
        id: id('source'), ownerId: req.user.id, ...cleanSource,
        lastCheckedAt: null, nextCheckAt: now(), lastError: '', failureCount: 0,
        nextPageToken: '', uploadsPlaylistId: '', loadRoute: '', loadNote: '',
        hasMore: false, lastLoadedAt: null, createdAt: now(), updatedAt: now()
      };
      await req.store.saveSource(source);
      await event(req, null, 'source_added', `${source.platform}: ${source.handle || source.accountId || source.profileUrl}`);
    } else {
      // Fill in identity learned from this link without resetting the source.
      source.accountId = source.accountId || accountId;
      source.handle = source.handle || handle;
      source.profileUrl = source.profileUrl || profileUrl;
      await req.store.saveSource(source);
    }
    // Load ALL account videos by default (bounded at 1000).
    const limit = Math.max(1, Math.min(1000, Number(limitInput) || 1000));
    let note = '';
    let limited = false;
    let needsVideoLinks = false;
    let added = 0;
    let duplicates = 0;
    if (parsed.kind === 'post' && parsed.platform !== 'youtube') {
      const fetched = await fetchManualPost(parsed.postUrl, resolved, fetchImpl, source);
      const ingest = await ingestPosts(req, source, [fetched.post], { createJobs: false });
      added = ingest.saved.length;
      duplicates = ingest.duplicates;
      if (source.fullAuto) await queueLoadedPosts(req, source);
      if (source.managementEnabled || source.fullAuto) await syncManagementItems(req);
      note = 'Loaded this post.';
      limited = parsed.platform !== 'youtube';
      needsVideoLinks = limited;
      Object.assign(source, { loadNote: note, loadRoute: 'manual_post', hasMore: false, lastLoadedAt: now(), updatedAt: now() });
      await req.store.saveSource(source);
    } else {
      const loaded = await loadIntoSource(req, source, { limit });
      added = loaded.ingest.saved.length;
      duplicates = loaded.ingest.duplicates;
      note = loaded.result.note;
      limited = Boolean(loaded.result.limited);
      needsVideoLinks = Boolean(loaded.result.needsVideoLinks);
      if (parsed.kind === 'post') {
        // Ensure the pasted video itself is present even if it is old.
        const fetched = await fetchManualPost(parsed.postUrl, resolved, fetchImpl, source).catch(() => null);
        if (fetched) {
          const ingest = await ingestPosts(req, source, [fetched.post], { createJobs: false });
          added += ingest.saved.length;
          duplicates += ingest.duplicates;
          if (source.fullAuto) await queueLoadedPosts(req, source);
          if (source.managementEnabled || source.fullAuto) await syncManagementItems(req);
        }
      }
    }
    const fresh = await req.store.dashboard();
    const all = newestFirst((fresh.sourcePosts || []).filter(p => p.sourceId === source.id));
    const posts = all.slice(0, 200);
    return {
      ok: true, source, posts, count: posts.length, total: all.length,
      added, duplicates, hasMore: Boolean(source.hasMore), limited, needsVideoLinks, note, message: note
    };
  };
  app.post('/api/channels/load', route(async (req, res) => {
    res.json(await loadAccountByUrl(req, req.body.url || req.body.link || '', req.body.limit));
  }));
  // --- Full Auto: one press, system does everything ---
  app.post('/api/full-auto/start', route(async (req, res) => {
    let source;
    if (req.body.sourceId) {
      ({ source } = await findSource(req, req.body.sourceId));
      // Refresh the account so every current video is saved before queueing.
      await loadIntoSource(req, source, { limit: 1000 }).catch(() => null);
    } else {
      const loaded = await loadAccountByUrl(req, req.body.url || req.body.link || '', 1000);
      source = loaded.source;
    }
    const result = await startFullAuto(req, source, req.body);
    res.status(201).json({ ok: true, ...result, message: result.note });
  }));
  app.get('/api/full-auto', route(async (req, res) => {
    const data = await req.store.dashboard();
    const accounts = [];
    for (const source of data.sources || []) {
      if (source.fullAuto || source.fullAutoConfig?.enabled) {
        accounts.push(await fullAutoSummary(req, source));
      }
    }
    res.json({ ok: true, accounts });
  }));
  app.get('/api/sources/:id/full-auto', route(async (req, res) => {
    const { source } = await findSource(req, req.params.id);
    res.json({ ok: true, ...(await fullAutoSummary(req, source)) });
  }));
  app.post('/api/sources/:id/full-auto/pause', route(async (req, res) => {
    const { source } = await findSource(req, req.params.id);
    if (!source.fullAutoConfig?.enabled && !source.fullAuto) {
      throw fail('Full Auto is not on for this account.', 400);
    }
    const data = await req.store.dashboard();
    const settings = { ...DEFAULT_SETTINGS, ...data.settings };
    source.fullAutoConfig = {
      ...normalizeFullAutoConfig({}, settings, source.fullAutoConfig || {}),
      ...(source.fullAutoConfig || {}), enabled: true, paused: true, updatedAt: now()
    };
    source.updatedAt = now();
    await req.store.saveSource(source);
    await event(req, null, 'full_auto_paused', `${source.platform}: ${source.handle || source.accountId}`);
    const status = await fullAutoSummary(req, source);
    res.json({ ok: true, ...status, note: 'Full Auto paused. Nothing new will queue or upload.', message: 'Full Auto paused.' });
  }));
  app.post('/api/sources/:id/full-auto/resume', route(async (req, res) => {
    const { source } = await findSource(req, req.params.id);
    const result = await startFullAuto(req, source, { ...(source.fullAutoConfig || {}), ...req.body });
    res.json({ ok: true, ...result, message: result.note });
  }));
  app.post('/api/sources/:id/full-auto/watch', route(async (req, res) => {
    const { source } = await findSource(req, req.params.id);
    if (typeof req.body.watchNew !== 'boolean') throw fail('Send watchNew as true or false.', 400);
    if (!source.fullAutoConfig?.enabled) throw fail('Start Full Auto first.', 400);
    source.fullAutoConfig = { ...source.fullAutoConfig, watchNew: req.body.watchNew, updatedAt: now() };
    source.updatedAt = now();
    await req.store.saveSource(source);
    if (req.body.watchNew && !source.fullAutoConfig.paused) {
      await queueFullAutoAccount(req, source);
    }
    const status = await fullAutoSummary(req, source);
    const note = req.body.watchNew
      ? 'Watching this account: new videos add automatically.'
      : 'Not watching: new videos will not add automatically.';
    res.json({ ok: true, ...status, note, message: note });
  }));
  // Step 2: saved videos, server-side sort / search / state filter.
  app.get('/api/source-posts', route(async (req, res) => {
    const data = await req.store.dashboard();
    let posts = [...(data.sourcePosts || [])];
    const sourceId = String(req.query.sourceId || '');
    if (sourceId) {
      if (!(data.sources || []).some(source => source.id === sourceId)) {
        throw fail('Source account not found.', 404);
      }
      posts = posts.filter(post => post.sourceId === sourceId);
    }
    const itemsByPost = new Map((await req.store.listManagement())
      .map(item => [item.sourcePostId, item]));
    const savedState = post => {
      const item = itemsByPost.get(post.id);
      if (item?.stage === 'uploaded' || ['posted', 'uploaded', 'done'].includes(post.processingState)) return 'done';
      if (item || ['queued', 'ai_done', 'copyright_checked', 'scheduled', 'held', 'failed', 'needs_check']
        .includes(post.processingState)) return 'queued';
      return 'new';
    };
    const enrich = post => ({
      ...post,
      savedState: savedState(post),
      views: Number(post.metrics?.views || 0),
      likes: Number(post.metrics?.likes || 0),
      durationSeconds: Number(post.durationSeconds || post.metrics?.durationSeconds || 0),
      queueStage: itemsByPost.get(post.id)?.stage || ''
    });
    posts = posts.map(enrich);
    const counts = { all: posts.length, new: 0, queued: 0, done: 0 };
    for (const post of posts) counts[post.savedState] += 1;
    const search = String(req.query.search || req.query.q || '').trim().toLowerCase();
    if (search) {
      posts = posts.filter(post =>
        `${post.title || ''} ${post.caption || ''} ${post.author || ''}`.toLowerCase().includes(search));
    }
    const state = String(req.query.state || 'all').toLowerCase();
    if (!['all', 'new', 'queued', 'done'].includes(state)) {
      throw fail('State must be all, new, queued, or done.', 400);
    }
    if (state !== 'all') posts = posts.filter(post => post.savedState === state);
    const sort = String(req.query.sort || 'all');
    const sorts = ['all', 'newest', 'oldest', 'views', 'least_views', 'longest', 'shortest', 'most_liked'];
    if (!sorts.includes(sort)) throw fail(`Sort must be one of: ${sorts.join(', ')}.`, 400);
    const by = key => (a, b) => Number(b[key] || 0) - Number(a[key] || 0) || postTime(b) - postTime(a);
    posts = sort === 'all'
      ? [...posts].sort((a, b) => new Date(a.fetchedAt || 0) - new Date(b.fetchedAt || 0) || String(a.id).localeCompare(String(b.id)))
      : sort === 'oldest' ? oldestFirst(posts)
      : sort === 'views' ? [...posts].sort(by('views'))
      : sort === 'least_views' ? [...posts].sort((a, b) => a.views - b.views || postTime(b) - postTime(a))
      : sort === 'longest' ? [...posts].sort(by('durationSeconds'))
      : sort === 'shortest' ? [...posts].sort((a, b) =>
          (a.durationSeconds || Infinity) - (b.durationSeconds || Infinity) || postTime(b) - postTime(a))
      : sort === 'most_liked' ? [...posts].sort(by('likes'))
      : newestFirst(posts);
    const total = posts.length;
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    res.json({
      ok: true, posts: posts.slice(offset, offset + limit), total, counts,
      limit, offset, sort, state, search,
      hasMore: offset + limit < total, nextOffset: offset + limit < total ? offset + limit : null
    });
  }));
  app.post('/api/sources/:id/load-more', route(async (req, res) => {
    const { source } = await findSource(req, req.params.id);
    const limit = Math.max(1, Math.min(200, Number(req.body.limit) || 50));
    if (source.platform === 'youtube' && source.loadRoute === 'youtube_data_api' && !source.nextPageToken && source.lastLoadedAt) {
      const data = await req.store.dashboard();
      const total = (data.sourcePosts || []).filter(p => p.sourceId === source.id).length;
      const note = 'All videos returned by the YouTube Data API are already loaded. Refresh the source to check for new uploads.';
      return res.json({ ok: true, source, added: 0, total, hasMore: false, note, message: note });
    }
    // yt-dlp has no page token: re-list with a larger bound, dedupe appends
    // only the older/new videos not already loaded.
    const existing = (await req.store.dashboard()).sourcePosts
      ?.filter(p => p.sourceId === source.id).length || 0;
    const { result, ingest } = await loadIntoSource(req, source, {
      limit: source.loadRoute === 'ytdlp_flat_playlist'
        ? Math.min(1000, existing + limit) : limit,
      pageToken: source.nextPageToken || ''
    });
    const data = await req.store.dashboard();
    const total = (data.sourcePosts || []).filter(p => p.sourceId === source.id).length;
    const posts = newestFirst((data.sourcePosts || []).filter(p => p.sourceId === source.id)).slice(0, 200);
    return res.json({
      ok: true, source, posts, added: ingest.saved.length, duplicates: ingest.duplicates,
      total, hasMore: Boolean(result.hasMore), note: result.note, message: result.note
    });
  }));

  // --- Full Auto per watched account ---
  app.put('/api/sources/:id/full-auto', route(async (req, res) => {
    const { source } = await findSource(req, req.params.id);
    if (typeof req.body.enabled !== 'boolean') {
      throw fail('Send enabled as true or false.', 400);
    }
    if (!req.body.enabled) {
      source.fullAuto = false;
      if (source.fullAutoConfig) {
        source.fullAutoConfig = { ...source.fullAutoConfig, enabled: false, paused: false, updatedAt: now() };
      }
      source.updatedAt = now();
      await req.store.saveSource(source);
      await event(req, null, 'full_auto_disabled', `${source.platform}: ${source.handle || source.accountId}`);
      const summary = await queueSummary(req, source);
      const note = 'Full Auto is off for this account. Loaded videos and queue markers are kept; nothing will auto-post.';
      return res.json({ ok: true, ...summary, note, message: note });
    }
    source.fullAuto = true;
    source.updatedAt = now();
    await req.store.saveSource(source);
    await queueLoadedPosts(req, source);
    let note = '';
    try {
      // Load ALL account videos oldest-to-latest queue (API pagination to
      // the end; RSS/other platforms stay honestly limited).
      const loaded = await loadIntoSource(req, source, { limit: 1000 });
      note = loaded.result.note;
    } catch (error) {
      source.fullAuto = false;
      source.lastError = error.message;
      await req.store.saveSource(source);
      throw error;
    }
    await event(req, null, 'full_auto_enabled', `${source.platform}: ${source.handle || source.accountId}`);
    const summary = await queueSummary(req, source);
    const message = `Full Auto is on. Videos queue oldest-first and post at your cadence when AI, render, copyright, fact-check, and channel gates pass. ${note}`;
    return res.json({ ok: true, ...summary, note: message, message });
  }));
  app.get('/api/sources/:id/queue', route(async (req, res) => {
    const { source } = await findSource(req, req.params.id);
    res.json({ ok: true, ...(await queueSummary(req, source)) });
  }));
  app.post('/api/sources/:id/queue/run', route(async (req, res) => {
    const { source } = await findSource(req, req.params.id);
    if (!source.fullAuto) {
      throw fail('Full Auto is off for this account. Enable it before running the queue.', 423);
    }
    const post = await nextQueuePost(req, source);
    if (!post) {
      const summary = await queueSummary(req, source);
      const note = 'Queue is empty: no queued videos are waiting. Refresh the source to append new uploads.';
      return res.json({ ok: true, advanced: null, ...summary, note, message: note });
    }
    const result = await advanceFullAutoPost(req, source, post);
    const summary = await queueSummary(req, source);
    return res.json({
      ok: true,
      advanced: { postId: post.id, title: post.title, state: result.state, reason: result.reason || '' },
      ...(result.video ? { video: result.video } : {}),
      ...summary, note: result.reason || '', message: result.reason || ''
    });
  }));
  app.post('/api/source-posts/import', route(async (req, res) => {
    const urls = Array.isArray(req.body.urls) ? req.body.urls
      : String(req.body.urls || req.body.url || '').split(/\s+/).filter(Boolean);
    if (!urls.length) throw new Error('Paste at least one TikTok, YouTube, Instagram, or Facebook post URL.');
    if (urls.length > 100) throw new Error('Import up to 100 post URLs at a time.');
    let source = null;
    if (req.body.sourceId) source = (await findSource(req, req.body.sourceId)).source;
    const { resolved } = await resolveEnv(req.user.id);
    const posts = [];
    const warnings = [];
    const errors = [];
    for (const url of urls) {
      try {
        const fetched = await fetchManualPost(url, resolved, fetchImpl, source);
        if (source && fetched.post.platform !== source.platform) {
          throw new Error(`URL is ${fetched.post.platform}, but the selected source is ${source.platform}.`);
        }
        posts.push(fetched.post);
        if (fetched.warning) warnings.push(fetched.warning);
      } catch (error) { errors.push({ url, error: error.message }); }
    }
    const result = await ingestPosts(req, source, posts, { manual: req.body.autoCreateDraft !== false, createJobs: req.body.autoCreateDraft !== false });
    res.status(201).json({
      ok: true, imported: result.saved.length, duplicates: result.duplicates,
      jobs: result.jobs.length, posts: result.saved, warnings, errors
    });
  }));
  app.delete('/api/source-posts/:id', route(async (req, res) => {
    const { post } = await findPost(req, req.params.id);
    await req.store.deleteSourcePost(post.id);
    res.json({ ok: true });
  }));
  app.post('/api/source-posts/:id/create-job', route(async (req, res) => {
    const { data, post } = await findPost(req, req.params.id);
    const source = (data.sources || []).find(item => item.id === post.sourceId) || null;
    const created = await createJobForPost(req, post, source);
    if (req.body.generate !== false && !created.job.package) {
      await generateJob(req, created.job, post, source);
    }
    res.status(created.alreadyExists ? 200 : 201).json({ ok: true, ...created });
  }));
  app.get('/api/ai-jobs/:id/package', route(async (req, res) => {
    const { job, post } = await findJob(req, req.params.id);
    if (!job.package) throw new Error('Generate the package first.');
    res.json({ ok: true, package: productionPackage(job, post || {}) });
  }));
  app.post('/api/ai-jobs/:id/generate', route(async (req, res) => {
    const { job, post, source } = await findJob(req, req.params.id);
    res.json({ ok: true, job: await generateJob(req, job, post, source) });
  }));
  app.post('/api/ai-jobs/:id/render', route(async (req, res) => {
    const { job, post, source } = await findJob(req, req.params.id);
    const aiVideoJob = await runAiVideoForJob(req, job, post, source);
    if (aiVideoJob) return res.json({ ok: true, job: aiVideoJob });
    return res.json({ ok: true, job: await sendJobToRender(req, job, post, source) });
  }));
  app.post('/api/ai-jobs/:id/poll-render', route(async (req, res) => {
    const { job, post, source } = await findJob(req, req.params.id);
    if (job.aiVideo?.externalId && !job.renderedFileUrl) {
      const aiVideoJob = await runAiVideoForJob(req, job, post, source);
      if (aiVideoJob) return res.json({ ok: true, job: aiVideoJob });
    }
    const { resolved } = await resolveEnv(req.user.id);
    const result = await pollRender(job, resolved, fetchImpl);
    job.renderDetail = result.detail;
    if (result.status === 'rendered' && result.renderedFileUrl) {
      return res.json({ ok: true, job: await finishRenderedJob(req, job, post, source, result.renderedFileUrl, result.detail, result.assetLicences) });
    }
    if (result.status === 'failed' || result.status === 'needs_check') job.error = result.detail;
    await transitionJob(req, job, result.status, result.detail);
    return res.json({ ok: true, job });
  }));
  app.post('/api/ai-jobs/:id/attach-file', route(async (req, res) => {
    const { job, post, source } = await findJob(req, req.params.id);
    const fileUrl = String(req.body.fileUrl || '').trim();
    let url;
    try { url = new URL(fileUrl); } catch { throw new Error('Rendered file URL is invalid.'); }
    if (url.protocol !== 'https:') throw new Error('Rendered file URL must use HTTPS.');
    if (!/\.(mp4|mov|webm)(\?|$)/i.test(fileUrl)) throw new Error('Attach an MP4, MOV, or WebM rendered file URL.');
    res.json({ ok: true, job: await finishRenderedJob(req, job, post, source, fileUrl, 'Rendered file attached manually.', req.body.assetLicences || req.body.copyrightAssets) });
  }));
  app.put('/api/ai-jobs/:id/fact-check', route(async (req, res) => {
    const { job } = await findJob(req, req.params.id);
    job.source1 = String(req.body.source1 ?? job.source1 ?? '').trim();
    job.source2 = String(req.body.source2 ?? job.source2 ?? '').trim();
    job.factCheckStatus = factStatus(job.source1, job.source2, req.body.factCheckStatus);
    job.checklist = cleanChecklist({
      ...job.checklist, ...(req.body.checklist || {}),
      sources: Boolean(job.source1 && job.source2)
    });
    await req.store.saveAiJob(job);
    if (job.videoId) {
      const { video } = await findVideo(req, job.videoId);
      Object.assign(video, {
        source1: job.source1, source2: job.source2,
        factCheckStatus: job.factCheckStatus, checklist: job.checklist
      });
      await req.store.saveVideo(video);
    }
    res.json({ ok: true, job });
  }));
  app.post('/api/ai-jobs/:id/create-draft', route(async (req, res) => {
    const { job, post } = await findJob(req, req.params.id);
    const video = await createDraftFromJob(req, job, post);
    if (job.stage !== 'scheduled' && job.stage !== 'uploaded') {
      await transitionJob(req, job, 'approval', 'Draft is in Publish Control for review.');
    }
    res.json({ ok: true, job, video: enrichVideo(video) });
  }));
  app.post('/api/ai-jobs/:id/approve', route(async (req, res) => {
    const { data, job, post } = await findJob(req, req.params.id);
    const blocker = factGate(job, data.settings);
    if (blocker) throw fail(blocker, 423);
    if (!job.renderedFileUrl) throw fail('Attach or render the MP4 before approval.', 423);
    const report = await runCopyrightForJob(req, job, post);
    const copyrightBlocker = await gateCopyrightReport(req, job, report, data.settings,
      { copyrightOverrideAcknowledgement: req.body.copyrightOverrideAcknowledgement });
    if (copyrightBlocker) throw fail(copyrightBlocker, 423);
    if (job.copyrightOverride) await req.store.saveAiJob(job);
    const video = await createDraftFromJob(req, job, post);
    const fresh = await req.store.dashboard();
    const approved = await approveVideo(req, { ...video }, fresh, req.body.schedule !== false,
      { copyrightOverrideAcknowledgement: req.body.copyrightOverrideAcknowledgement });
    await transitionJob(req, job, approved.status === 'scheduled' ? 'scheduled' : 'approval',
      'Approved by user and handed to the bulk scheduler.');
    res.json({ ok: true, job, video: approved });
  }));
  app.post('/api/ai-jobs/:id/copyright-check', route(async (req, res) => {
    const { job, post } = await findJob(req, req.params.id);
    const report = await runCopyrightForJob(req, job, post);
    res.json({ ok: true, job, report });
  }));
  app.put('/api/ai-jobs/:id/copyright-assets', route(async (req, res) => {
    const { job, post } = await findJob(req, req.params.id);
    job.copyrightAssets = {
      ...defaultCopyrightAssets(), ...(job.copyrightAssets || {}),
      ...(req.body.copyrightAssets || req.body)
    };
    await req.store.saveAiJob(job);
    const report = await runCopyrightForJob(req, job, post);
    res.json({ ok: true, job, report });
  }));
  app.post('/api/videos/:id/copyright-check', route(async (req, res) => {
    const { video } = await findVideo(req, req.params.id);
    const report = await runCopyrightForVideo(req, video);
    res.json({ ok: true, video: enrichVideo(video), report });
  }));
  app.put('/api/videos/:id/copyright-assets', route(async (req, res) => {
    const { video } = await findVideo(req, req.params.id);
    video.copyrightAssets = {
      ...defaultCopyrightAssets(), ...(video.copyrightAssets || {}),
      ...(req.body.copyrightAssets || req.body)
    };
    await req.store.saveVideo(video);
    const report = await runCopyrightForVideo(req, video);
    res.json({ ok: true, video: enrichVideo(video), report });
  }));
  app.put('/api/videos/:id/youtube-claim', route(async (req, res) => {
    const { video } = await findVideo(req, req.params.id);
    const status = String(req.body.status || '');
    if (!['not_checked', 'no_claim_reported', 'claim_reported', 'blocked', 'disputed', 'released'].includes(status)) {
      throw new Error('Invalid YouTube claim status.');
    }
    video.youtubeClaimStatus = status;
    video.youtubeClaimDetail = String(req.body.detail || '').trim();
    video.youtubeClaimCheckedAt = now();
    await req.store.saveVideo(video);
    await event(req, video.id, 'youtube_claim_updated',
      `${status}: ${video.youtubeClaimDetail || 'No detail recorded.'}`);
    res.json({ ok: true, video: enrichVideo(video) });
  }));

  // --- Copyright Testing tool (dedicated endpoints) ---
  // Video/job tests persist report + history like copyright-check does.
  // Ad-hoc tests persist nothing but an audit event with score metadata only.
  app.post('/api/copyright/test', route(async (req, res) => {
    const { videoId, jobId, adhoc, sourcePostId } = req.body || {};
    const modes = [videoId, jobId, adhoc, sourcePostId].filter(Boolean).length;
    if (modes !== 1) throw fail('Send exactly one of videoId, jobId, sourcePostId, or adhoc.', 400);
    if (sourcePostId) {
      // Run against the stored source post; candidate fields may ride along
      // at the top level ({sourcePostId, title, sourceTitle, sourceUrl, ...}).
      const { data, post } = await findPost(req, String(sourcePostId));
      const job = (data.aiJobs || []).find(item => item.sourcePostId === post.id) || null;
      const input = { ...(adhoc || {}), ...req.body };
      const { candidate, assets } = buildAdhocCopyrightInput({
        title: input.title || job?.package?.title || '',
        script: input.script || job?.package?.script || '',
        description: input.description || job?.package?.description || '',
        thumbnailUrl: input.thumbnailUrl || '', mediaUrl: input.mediaUrl || '',
        attribution: input.attribution || job?.package?.sourceAttribution || '',
        licenceNotes: input.licenceNotes || '',
        disclosure: input.disclosure ?? data.settings.syntheticMedia,
        originalAngleConfirmed: input.originalAngleConfirmed ?? job?.copyrightAssets?.originalAngleConfirmed,
        factCheckStatus: input.factCheckStatus || job?.factCheckStatus || 'not_started',
        assets: job?.copyrightAssets || input.assets
      });
      const source = {
        ...post,
        title: input.sourceTitle || post.title,
        url: input.sourceUrl || post.url,
        caption: input.sourceText || post.caption || post.description || ''
      };
      const previousScripts = [
        ...data.videos.map(item => item.script),
        ...(data.aiJobs || []).filter(item => item.id !== job?.id).map(item => item.package?.script)
      ].filter(Boolean);
      const report = await buildCopyrightReport(req, candidate, source, assets,
        data.settings, previousScripts, { type: 'source_post', id: post.id });
      await event(req, null, 'copyright_test_source_post',
        `Source post copyright test risk ${report.score}/100 (${report.level}); provider ${report.provider.status}.`);
      return res.json({ ok: true, report, gate: copyrightGateState(report, data.settings, job?.copyrightOverride || null) });
    }
    if (videoId) {
      const { data, video } = await findVideo(req, String(videoId));
      const report = await runCopyrightForVideo(req, video);
      return res.json({ ok: true, report, gate: copyrightGateState(report, data.settings, video.copyrightOverride) });
    }
    if (jobId) {
      const { data, job, post } = await findJob(req, String(jobId));
      const report = await runCopyrightForJob(req, job, post);
      return res.json({ ok: true, report, gate: copyrightGateState(report, data.settings, job.copyrightOverride) });
    }
    if (!adhoc || typeof adhoc !== 'object' || Array.isArray(adhoc)) {
      throw fail('adhoc must be an object with the package fields to test.', 400);
    }
    if (![adhoc.title, adhoc.script, adhoc.sourceTitle, adhoc.sourceText].some(v => String(v || '').trim())) {
      throw fail('Add at least a title, script, source title, or source text to test.', 400);
    }
    const data = await req.store.dashboard();
    const { candidate, source, assets } = buildAdhocCopyrightInput(adhoc);
    const previousScripts = [
      ...data.videos.map(item => item.script),
      ...(data.aiJobs || []).map(item => item.package?.script)
    ].filter(Boolean);
    const report = await buildCopyrightReport(req, candidate, source, assets,
      data.settings, previousScripts, { type: 'adhoc' });
    await event(req, null, 'copyright_test_adhoc',
      `Ad-hoc copyright test risk ${report.score}/100 (${report.level}); provider ${report.provider.status}.`);
    return res.json({ ok: true, report, gate: copyrightGateState(report, data.settings, null) });
  }));
  app.get('/api/copyright/history', route(async (req, res) => {
    const videoId = String(req.query.videoId || '');
    const jobId = String(req.query.jobId || '');
    if (!videoId && !jobId) throw fail('Send videoId or jobId to load copyright history.', 400);
    if (videoId && jobId) throw fail('Send either videoId or jobId, not both.', 400);
    const { data, subject } = videoId
      ? await findVideo(req, videoId).then(({ data, video }) => ({ data, subject: video }))
      : await findJob(req, jobId).then(({ data, job }) => ({ data, subject: job }));
    const stored = subject.copyrightHistory?.length
      ? subject.copyrightHistory
      : (subject.copyrightReport ? [subject.copyrightReport] : []);
    const history = stored.map(report => normalizeCopyrightReport(report));
    const latest = stored[stored.length - 1] || null;
    res.json({
      ok: true, history, override: subject.copyrightOverride || null,
      gate: latest ? copyrightGateState(normalizeCopyrightReport(latest), data.settings, subject.copyrightOverride) : null
    });
  }));
  app.post('/api/copyright/override', route(async (req, res) => {
    const { videoId, jobId, acknowledged, note } = req.body || {};
    if (acknowledged !== true) {
      throw fail('Set acknowledged to true to record a copyright risk override.', 400);
    }
    if (!videoId && !jobId) throw fail('Send videoId or jobId to override.', 400);
    if (videoId && jobId) throw fail('Send either videoId or jobId, not both.', 400);
    const isJob = Boolean(jobId);
    const { data, subject } = isJob
      ? await findJob(req, String(jobId)).then(({ data, job }) => ({ data, subject: job }))
      : await findVideo(req, String(videoId)).then(({ data, video }) => ({ data, subject: video }));
    // Override binds to the current report hash; approve/upload gates
    // re-run the check and respect it while the package is unchanged.
    let report = subject.copyrightReport;
    if (!report?.reportHash) {
      report = isJob
        ? await runCopyrightForJob(req, subject, (data.sourcePosts || []).find(p => p.id === subject.sourcePostId) || null)
        : await runCopyrightForVideo(req, subject);
    }
    const override = await recordCopyrightOverride(req, subject, report,
      typeof note === 'string' && note.trim() ? note.trim() : true);
    if (isJob) await req.store.saveAiJob(subject); else await req.store.saveVideo(subject);
    // Mirror onto the linked video/job so both gates see the override.
    const fresh = await req.store.dashboard();
    const linked = isJob
      ? fresh.videos.find(item => item.id === subject.videoId)
      : (fresh.aiJobs || []).find(item => item.id === subject.aiJobId || item.videoId === subject.id);
    if (linked) {
      linked.copyrightOverride = override;
      if (isJob) await req.store.saveVideo(linked); else await req.store.saveAiJob(linked);
    }
    res.json({
      ok: true, override, report: normalizeCopyrightReport(report),
      gate: copyrightGateState(normalizeCopyrightReport(report), data.settings, override)
    });
  }));
  app.post('/api/render/callback', route(async (req, res) => {
    const ownerId = String(req.body.ownerId || '');
    const jobId = String(req.body.jobId || '');
    if (!ownerId || !jobId) throw new Error('Callback needs ownerId and jobId.');
    const user = await baseStore.findUserById(ownerId);
    if (!user) throw fail('Callback owner not found.', 404);
    const scopedReq = { user, store: scopedStore(ownerId), protocol: req.protocol, get: name => req.get(name) };
    const { resolved } = await resolveEnv(ownerId);
    const provided = req.headers.authorization?.replace(/^Bearer\s+/i, '') || req.headers['x-render-secret'] || '';
    if (!resolved.RENDER_WORKER_SECRET || !timingSafeEqual(provided, resolved.RENDER_WORKER_SECRET)) {
      throw fail('Invalid render worker secret.', 401);
    }
    const { job, post, source } = await findJob(scopedReq, jobId);
    const fileUrl = String(req.body.fileUrl || req.body.renderedFileUrl || '');
    if (fileUrl) {
      const finished = await finishRenderedJob(scopedReq, job, post, source, fileUrl, req.body.detail || 'Render worker callback received.', req.body.assetLicences || req.body.copyrightAssets);
      return res.json({ ok: true, job: finished });
    }
    const status = ['rendering', 'failed', 'needs_check'].includes(req.body.status) ? req.body.status : 'rendering';
    job.error = status === 'rendering' ? null : String(req.body.error || req.body.detail || 'Render worker reported a problem.');
    job.renderDetail = String(req.body.detail || '');
    await transitionJob(scopedReq, job, status, job.renderDetail || job.error || 'Render worker update received.');
    return res.json({ ok: true, job });
  }));


  // --- YouTube OAuth connection ---
  const ytConfig = async req => youtubeConfig((await resolveEnv(req.user?.id)).resolved, requestOrigin(req));
  const testReadiness = async req => {
    const data = await req.store.dashboard();
    const connection = await req.store.getYouTubeConnection();
    const config = youtubeConfigStatus((await resolveEnv(req.user?.id)).resolved);
    const blockers = [];
    if (config.missing.length) blockers.push(`Missing environment variables: ${config.missing.join(', ')}.`);
    if (!connection) blockers.push('Connect the YouTube channel first.');
    if (connection?.status === 'needs_reconnect') blockers.push('YouTube access was revoked or expired. Reconnect the channel.');
    if (!data.videos.some(v => ['approved', 'scheduled'].includes(v.status) && v.privacy === 'private')) {
      blockers.push('Approve one exact video privately before the test upload.');
    }
    return {
      ready: blockers.length === 0, blockers,
      connected: Boolean(connection), channel: publicConnection(connection),
      testUploadStatus: data.settings.testUploadStatus,
      connectionStatus: data.settings.connectionStatus, config
    };
  };
  const freshAccessToken = async req => {
    const config = await ytConfig(req);
    const connection = await req.store.getYouTubeConnection();
    if (!connection?.encryptedRefreshToken) throw fail('Connect the YouTube channel first.', 423);
    try {
      const tokens = await refreshAccessToken(config, decryptToken(connection.encryptedRefreshToken, config.TOKEN_ENCRYPTION_KEY), fetchImpl);
      if (tokens.refresh_token) {
        connection.encryptedRefreshToken = encryptToken(tokens.refresh_token, config.TOKEN_ENCRYPTION_KEY);
      }
      connection.lastRefreshAt = now(); connection.status = 'connected';
      await req.store.saveYouTubeConnection(connection);
      return { config, connection, accessToken: tokens.access_token };
    } catch (error) {
      if (error.code === 'invalid_grant' || /revoked|expired/i.test(error.message)) {
        connection.status = 'needs_reconnect';
        await req.store.saveYouTubeConnection(connection);
        throw fail('YouTube access was revoked or expired. Reconnect the channel in Setup.', 423);
      }
      throw error;
    }
  };

  app.get('/api/youtube/status', route(async (req, res) => {
    const connection = await req.store.getYouTubeConnection();
    res.json({
      ok: true, config: youtubeConfigStatus((await resolveEnv(req.user?.id)).resolved, requestOrigin(req)),
      connected: Boolean(connection), channel: publicConnection(connection),
      test: await testReadiness(req)
    });
  }));
  app.get('/api/youtube/connect', route(async (req, res) => {
    const config = await ytConfig(req);
    if (!config.ready) {
      return res.status(400).json({
        ok: false, missing: config.missing, redirectUri: config.redirectUri,
        error: `Cannot connect yet. Add these Vercel environment variables first: ${config.missing.join(', ')}.`
      });
    }
    return res.json({ ok: true, url: buildAuthUrl(config, req.user.id), redirectUri: config.redirectUri, scopes: config.scopes });
  }));
  app.get('/api/youtube/callback', route(async (req, res) => {
    const statePayload = (() => {
      try { return JSON.parse(Buffer.from(String(req.query.state || '').split('.')[0], 'base64url')); }
      catch { return {}; }
    })();
    if (statePayload.userId) {
      req.user = await baseStore.findUserById(statePayload.userId);
      if (req.user) req.store = scopedStore(req.user.id);
    }
    const config = await ytConfig(req);
    const home = config.appUrl || requestOrigin(req);
    const back = params => res.redirect(`${home}/?view=setup&${params}`);
    if (req.query.error) return back(`youtube_error=${encodeURIComponent(`Google sign-in was cancelled or denied: ${req.query.error}`)}`);
    if (!config.ready) return back(`youtube_error=${encodeURIComponent(`Missing environment variables: ${config.missing.join(', ')}`)}`);
    if (!req.user || !verifyOAuthState(req.query.state, config.GOOGLE_CLIENT_SECRET)) {
      return back(`youtube_error=${encodeURIComponent('OAuth state check failed. Start Connect again from Setup.')}`);
    }
    if (!req.query.code) return back(`youtube_error=${encodeURIComponent('Google did not return an authorization code.')}`);
    try {
      const tokens = await exchangeCode(config, String(req.query.code), fetchImpl);
      const channel = await fetchChannel(tokens.access_token, fetchImpl);
      const existing = await req.store.getYouTubeConnection();
      const refreshToken = tokens.refresh_token ||
        (existing?.channelId === channel.channelId && existing.encryptedRefreshToken
          ? decryptToken(existing.encryptedRefreshToken, config.TOKEN_ENCRYPTION_KEY) : '');
      if (!refreshToken) {
        return back(`youtube_error=${encodeURIComponent('Google did not return a refresh token. Remove this app from Google Account permissions, then connect again and approve consent.')}`);
      }
      await req.store.saveYouTubeConnection({
        id: 'youtube', ...channel,
        encryptedRefreshToken: encryptToken(refreshToken, config.TOKEN_ENCRYPTION_KEY),
        scopes: config.scopes, status: 'connected', connectedAt: now(), lastRefreshAt: now()
      });
      const data = await req.store.dashboard();
      const sameChannel = data.settings.channelId === channel.channelId;
      await req.store.saveSettings({
        ...data.settings, id: 'settings',
        channelName: channel.channelTitle, channelHandle: channel.channelHandle || data.settings.channelHandle,
        channelUrl: channel.channelHandle ? `https://www.youtube.com/${channel.channelHandle}` : `https://www.youtube.com/channel/${channel.channelId}`,
        channelId: channel.channelId, channelConfirmed: true,
        connectionStatus: sameChannel && data.settings.testUploadStatus === 'passed' ? 'verified' : 'login_done',
        testUploadStatus: sameChannel ? data.settings.testUploadStatus : 'not_done'
      });
      await event(req, null, 'youtube_connected', `${channel.channelTitle} ${channel.channelHandle}`);
      return back('youtube=connected');
    } catch (error) {
      return back(`youtube_error=${encodeURIComponent(error.message)}`);
    }
  }));
  app.post('/api/youtube/refresh', route(async (req, res) => {
    const { connection, accessToken } = await freshAccessToken(req);
    const channel = await fetchChannel(accessToken, fetchImpl);
    const saved = await req.store.saveYouTubeConnection({ ...connection, ...channel, status: 'connected', lastRefreshAt: now() });
    await event(req, null, 'youtube_refreshed', channel.channelTitle);
    res.json({ ok: true, channel: publicConnection(saved) });
  }));
  app.post('/api/youtube/disconnect', route(async (req, res) => {
    const config = await ytConfig(req);
    const connection = await req.store.getYouTubeConnection();
    if (connection?.encryptedRefreshToken && config.TOKEN_ENCRYPTION_KEY) {
      try { await revokeToken(decryptToken(connection.encryptedRefreshToken, config.TOKEN_ENCRYPTION_KEY), fetchImpl); } catch { /* Still clear locally. */ }
    }
    await req.store.deleteYouTubeConnection();
    const data = await req.store.dashboard();
    await req.store.saveSettings({
      ...data.settings, id: 'settings', connectionStatus: 'not_connected',
      channelConfirmed: false, testUploadStatus: 'not_done'
    });
    await event(req, null, 'youtube_disconnected', connection?.channelTitle || 'No channel was connected.');
    res.json({ ok: true, connected: false });
  }));
  app.get('/api/youtube/test-readiness', route(async (req, res) => {
    res.json({ ok: true, test: await testReadiness(req) });
  }));

  // Shared upload path for browser file, stored URL, and Vercel Blob URL.
  const performUpload = async (req, video, buffer, contentType, isTest, options = {}) => {
    const data = await req.store.dashboard();
    if (data.settings.approvalRequired !== false && !['approved', 'scheduled', 'uploading'].includes(video.status)) {
      throw fail('Upload is locked until this exact video is approved.', 423);
    }
    const connection = await req.store.getYouTubeConnection();
    if (!connection || connection.status === 'needs_reconnect') throw fail('Connect the YouTube channel in Setup first.', 423);
    if (!data.settings.channelConfirmed) throw fail('Confirm the connected channel in Setup first.', 423);
    if (isTest && video.privacy !== 'private') throw fail('Test upload must start private.', 423);
    if (!isTest && data.settings.testUploadStatus !== 'passed') {
      throw fail('Run the private test upload before normal uploading.', 423);
    }
    const report = await runCopyrightForVideo(req, video);
    const copyrightBlocker = await gateCopyrightReport(req, video, report, data.settings, {
      automatic: Boolean(options.automatic),
      copyrightOverrideAcknowledgement: options.copyrightOverrideAcknowledgement
    });
    if (copyrightBlocker) {
      video.error = copyrightBlocker;
      await req.store.saveVideo(video);
      throw fail(copyrightBlocker, 423);
    }
    if (video.copyrightOverride) await req.store.saveVideo(video);
    if (!buffer?.length) throw fail('Attach a video file or add an accessible file URL first. File storage is not configured for this video.', 400);
    if (buffer.length > 256 * 1024 * 1024) throw fail('Video file is too large for this upload path (256 MB limit).', 413);
    const { accessToken } = await freshAccessToken(req);
    const metadata = buildYouTubeMetadata(isTest ? { ...video, privacy: 'private', publishAt: null } : video, data.settings);
    try {
      const result = await resumableUpload({ accessToken, metadata, buffer, contentType, fetchImpl });
      Object.assign(video, {
        status: 'uploaded', youtubeId: result.youtubeId, youtubeUrl: result.youtubeUrl,
        uploadedAt: now(), error: null, youtubeClaimStatus: 'not_checked',
        youtubeClaimDetail: 'Uploaded. Content ID/claim status is not known until YouTube reports it; check Studio or update it in Publish Control.',
        youtubeClaimCheckedAt: null
      });
      await req.store.saveVideo(video);
      if (isTest) {
        const fresh = await req.store.dashboard();
        await req.store.saveSettings({
          ...fresh.settings, id: 'settings', testUploadStatus: 'passed', connectionStatus: 'verified'
        });
      }
      if (video.aiJobId) {
        const fresh = await req.store.dashboard();
        const job = (fresh.aiJobs || []).find(item => item.id === video.aiJobId);
        if (job) await transitionJob(req, job, 'uploaded', `Uploaded to YouTube: ${result.youtubeUrl}. Claim status not checked yet.`);
      }
      await event(req, video.id, isTest ? 'test_upload_passed' : 'uploaded', result.youtubeUrl);
      return { video: enrichVideo(video), ...result };
    } catch (error) {
      // Uncertain results need Studio inspection, never a blind retry.
      Object.assign(video, { status: error.uncertain ? 'needs_check' : 'failed', error: error.message });
      await req.store.saveVideo(video);
      await event(req, video.id, video.status, error.message);
      throw fail(error.message, error.uncertain ? 502 : 400);
    }
  };
  const bufferFromUrl = async fileUrl => {
    let url;
    try { url = new URL(fileUrl); } catch { throw new Error('File URL is invalid.'); }
    if (url.protocol !== 'https:') throw new Error('File URL must use HTTPS.');
    if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[?::1\]?$)/.test(url.hostname) ||
        url.hostname.endsWith('.local') || url.hostname.endsWith('.internal')) {
      throw new Error('File URL must be publicly accessible, not a local address.');
    }
    const response = await fetchImpl(url);
    if (!response.ok) throw new Error(`Could not fetch the video file (${response.status}). Check the file URL.`);
    const declaredSize = Number(response.headers.get('content-length') || 0);
    if (declaredSize > 256 * 1024 * 1024) throw fail('Video file is too large for this upload path (256 MB limit).', 413);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > 256 * 1024 * 1024) throw fail('Video file is too large for this upload path (256 MB limit).', 413);
    return {
      buffer,
      contentType: response.headers.get('content-type') || 'video/mp4'
    };
  };

  app.post('/api/videos/:id/upload', route(async (req, res) => {
    const { video } = await findVideo(req, req.params.id);
    const fileUrl = req.body.fileUrl || video.fileUrl || video.blobUrl || '';
    if (!fileUrl) {
      const data = await req.store.dashboard();
      if (!['approved', 'scheduled'].includes(video.status)) {
        return res.status(423).json({ ok: false, error: 'Upload is locked until this exact video is approved.' });
      }
      if (!data.settings.channelConfirmed || data.settings.testUploadStatus !== 'passed') {
        return res.status(423).json({ ok: false, error: 'Upload is locked until the channel is connected and the private test upload passes.' });
      }
      return res.status(400).json({ ok: false, error: 'No video file is attached. Select a file in Publish Control or add an accessible HTTPS file URL.' });
    }
    const { buffer, contentType } = await bufferFromUrl(fileUrl);
    const result = await performUpload(req, video, buffer, contentType, Boolean(req.body.testUpload), { copyrightOverrideAcknowledgement: req.body.copyrightOverrideAcknowledgement });
    res.json({ ok: true, ...result });
  }));
  app.post('/api/videos/:id/upload-file', rawMediaBody, route(async (req, res) => {
    const { video } = await findVideo(req, req.params.id);
    const isTest = req.query.test === 'true';
    const result = await performUpload(req, video, req.body, req.headers['content-type'] || 'video/mp4', isTest);
    res.json({ ok: true, ...result });
  }));
  app.put('/api/videos/:id/file', route(async (req, res) => {
    const { video } = await findVideo(req, req.params.id);
    const { fileName, fileSize, fileType, fileUrl, blobUrl } = req.body;
    if (fileName && !/\.(mp4|mov|webm)$/i.test(fileName)) throw new Error('Use an MP4, MOV, or WebM video file.');
    if (fileSize && Number(fileSize) > 256 * 1024 * 1024) throw new Error('Video file is too large (256 MB limit).');
    if (fileUrl) await bufferFromUrl(fileUrl).then(({ buffer }) => {
      if (!buffer.length) throw new Error('File URL returned an empty file.');
    });
    Object.assign(video, {
      fileName: fileName || video.fileName || '', fileSize: Number(fileSize || video.fileSize || 0),
      fileType: fileType || video.fileType || '', fileUrl: fileUrl || video.fileUrl || '',
      blobUrl: blobUrl || video.blobUrl || ''
    });
    video.reference = videoReference(video);
    await req.store.saveVideo(video);
    await event(req, video.id, 'file_attached', video.fileName || video.fileUrl);
    res.json({ ok: true, video: enrichVideo(video) });
  }));
  // Backend-owned media storage: the frontend POSTs the raw file here and
  // never talks to storage directly. Stores server-side in Cloudinary (Blob fallback);
  // without one it answers an honest 501 naming the missing setup.
  function rawMediaBody(req, res, next) { express.raw({ type: () => true, limit: '256mb' })(req, res, error => {
    if (error?.type === 'entity.too.large') {
      return res.status(413).json({ ok: false, error: 'Video file is too large (256 MB limit).' });
    }
    return error ? next(error) : next();
  }); }
  app.post('/api/media/upload', rawMediaBody, route(async (req, res) => {
    let headerName = '';
    try { headerName = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch { headerName = String(req.headers['x-file-name'] || ''); }
    const fileName = String(req.query.filename || headerName || '').split(/[\\/]/).pop().trim();
    if (!/\.(mp4|mov|webm)$/i.test(fileName)) {
      throw fail('Use an MP4, MOV, or WebM video file (send ?filename=name.mp4).', 400);
    }
    const contentType = String(req.query.contentType || req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const allowedTypes = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };
    const extension = fileName.split('.').pop().toLowerCase();
    if (contentType && contentType !== 'application/octet-stream' && contentType !== allowedTypes[extension]) {
      throw fail(`Content type ${contentType} does not match a .${extension} video file.`, 400);
    }
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
    if (!buffer.length) throw fail('No file data received. POST the raw video file as the request body.', 400);
    if (buffer.length > 256 * 1024 * 1024) throw fail('Video file is too large (256 MB limit).', 413);
    // Optional attach target must belong to the owner before anything stores.
    const video = req.query.videoId ? (await findVideo(req, String(req.query.videoId))).video : null;
    const { resolved } = await resolveEnv(req.user.id);
    const safeName = fileName.replace(/[^a-zA-Z0-9._-]+/g, '-');
    const stored = await storeBuffer(
      { buffer, fileName: safeName, contentType: allowedTypes[extension], userId: req.user.id }, resolved, fetchImpl);
    if (!stored) {
      return res.status(501).json({
        ok: false, code: 'STORAGE_NOT_CONFIGURED', missing: [...CLOUDINARY_KEYS],
        error: 'Storage not connected.'
      });
    }
    if (video) {
      Object.assign(video, {
        fileName, fileSize: buffer.length, fileType: allowedTypes[extension],
        fileUrl: stored.url, blobUrl: stored.url,
        storageProvider: stored.storage, storagePublicId: stored.publicId || ''
      });
      video.reference = videoReference(video);
      await req.store.saveVideo(video);
      await event(req, video.id, 'file_attached', fileName);
    }
    res.status(201).json({
      ok: true, fileUrl: stored.url, storage: stored.storage, publicId: stored.publicId || '',
      fileName, size: buffer.length, contentType: allowedTypes[extension],
      ...(video ? { video: enrichVideo(video) } : {})
    });
  }));
  // --- ffmpeg media tool (backend-owned) ---
  // Downloads/processing are for the user's own or rendered files. Downloaded
  // source media is never posted as-is: it still goes through AI
  // transformation plus copyright/fact-check gates before any upload.
  const storeMediaBuffer = async (req, buffer, fileName, contentType) => {
    const { resolved } = await resolveEnv(req.user.id);
    return storeBuffer({ buffer, fileName, contentType, userId: req.user.id }, resolved, fetchImpl);
  };
  const storageMissing = res => res.status(501).json({
    ok: false, code: 'STORAGE_NOT_CONFIGURED', missing: [...CLOUDINARY_KEYS],
    error: 'Storage not connected.'
  });
  // Input is a pasted HTTPS file URL, or mediaId = one of the owner's videos.
  const mediaInput = async req => {
    let url = String(req.body?.url || '').trim();
    if (!url && req.body?.mediaId) {
      const { video } = await findVideo(req, String(req.body.mediaId));
      url = video.blobUrl || video.fileUrl || '';
      if (!url) throw fail('That video has no stored file URL yet. Paste an HTTPS file URL instead.', 400);
    }
    if (!url) throw fail('Paste an HTTPS video file URL.', 400);
    return downloadMediaBuffer(url, fetchImpl);
  };
  app.get('/api/media/tools/status', route(async (req, res) => {
    res.json({ ok: true, ...(await mediaToolsStatus(env)) });
  }));
  app.post('/api/media/download', route(async (req, res) => {
    const media = await mediaInput(req);
    const stored = await storeMediaBuffer(req, media.buffer, media.fileName, media.contentType);
    if (!stored) return storageMissing(res);
    const record = {
      id: mediaId(), fileName: media.fileName, fileUrl: stored.url, publicId: stored.publicId || '',
      size: media.buffer.length,
      contentType: media.contentType, sourceUrl: media.sourceUrl, storage: stored.storage,
      note: 'Downloaded for processing. Posting still needs AI transformation and copyright/fact-check gates.'
    };
    await event(req, null, 'media_downloaded', media.fileName);
    res.status(201).json({ ok: true, media: record });
  }));
  app.post('/api/media/tools/probe', route(async (req, res) => {
    const media = await mediaInput(req);
    const probe = await probeMedia(media.buffer, media.extension, env);
    res.json({ ok: true, fileName: media.fileName, probe });
  }));
  app.post('/api/media/tools/thumbnail', route(async (req, res) => {
    const media = await mediaInput(req);
    const image = await thumbnailMedia(media.buffer, media.extension, req.body?.atSeconds, env);
    const stored = await storeMediaBuffer(req, image, 'thumbnail.jpg', 'image/jpeg');
    res.json({
      ok: true, size: image.length, contentType: 'image/jpeg',
      ...(stored ? { fileUrl: stored.url, publicId: stored.publicId || '', storage: stored.storage }
        : { dataUrl: `data:image/jpeg;base64,${image.toString('base64')}`, storage: 'inline (storage not connected)' })
    });
  }));
  app.post('/api/media/tools/extract-audio', route(async (req, res) => {
    const media = await mediaInput(req);
    const audio = await extractAudioMedia(media.buffer, media.extension, env);
    const stored = await storeMediaBuffer(req, audio, 'audio.mp3', 'audio/mpeg');
    if (!stored) return storageMissing(res);
    res.status(201).json({ ok: true, fileUrl: stored.url, publicId: stored.publicId || '', fileName: 'audio.mp3', size: audio.length, contentType: 'audio/mpeg', storage: stored.storage });
  }));
  app.post('/api/media/tools/convert', route(async (req, res) => {
    const media = await mediaInput(req);
    const converted = await convertShortsMedia(media.buffer, media.extension, env);
    const stored = await storeMediaBuffer(req, converted, 'shorts-1080x1920.mp4', 'video/mp4');
    if (!stored) return storageMissing(res);
    await event(req, null, 'media_converted', media.fileName);
    res.status(201).json({
      ok: true, fileUrl: stored.url, publicId: stored.publicId || '', fileName: 'shorts-1080x1920.mp4', size: converted.length,
      contentType: 'video/mp4', storage: stored.storage, width: 1080, height: 1920
    });
  }));
  // Optional Vercel Blob client-upload token endpoint (API clients only;
  // the frontend uses POST /api/media/upload above).
  app.post('/api/blob/upload', route(async (req, res) => {
    const { resolved } = await resolveEnv(req.user.id);
    if (!resolved.BLOB_READ_WRITE_TOKEN) {
      return res.status(400).json({
        ok: false,
        error: 'Storage not connected.'
      });
    }
    const { handleUpload } = await import('@vercel/blob/client').catch(() => ({}));
    if (!handleUpload) return res.status(501).json({ ok: false, error: 'Blob client package is not installed in this deployment.' });
    const json = await handleUpload({
      body: req.body, request: req, token: resolved.BLOB_READ_WRITE_TOKEN,
      onBeforeGenerateToken: async pathname => {
        if (!/\.(mp4|mov|webm)$/i.test(pathname)) throw new Error('Use an MP4, MOV, or WebM video file.');
        return { allowedContentTypes: ['video/mp4', 'video/quicktime', 'video/webm'], maximumSizeInBytes: 256 * 1024 * 1024 };
      },
      onUploadCompleted: async () => {}
    });
    return res.json(json);
  }));

  const EDITABLE_SETTINGS = [
    'dailyTime', 'timezone', 'category', 'categoryId', 'language', 'defaultPrivacy',
    'madeForKids', 'syntheticMedia', 'paidPlacement', 'approvalRequired', 'automationPaused',
    'managementPaused', 'managementMaxPerRun',
    'channelName', 'channelHandle', 'channelUrl', 'postsPerDay', 'spacingHours',
    'scheduleStartDate', 'shuffleOrder', 'skipWeekdays', 'autoScheduleEnabled',
    'retryPolicy', 'maxUploadsPerRun', 'maxUploadsPerDay', 'autoCheckIntervalMinutes',
    'descriptionTemplate', 'defaultTags', 'titleTemplate', 'pinnedCommentTemplate',
    'contentCategories', 'contentFormats', 'targetDurationSeconds', 'wordsPerMinute',
    'minScenes', 'maxScenes', 'maxSceneSeconds', 'factCheckSourcesRequired',
    'qualityThreshold', 'notifyOnFailure', 'notifyOnUpload',
    'watcherEnabled', 'watcherCheckIntervalMinutes', 'watcherMaxPostsPerCheck',
    'watcherAutoCreateDraft', 'watcherAutoApprove', 'watcherRequireFactCheck',
    'watcherAutoGenerate', 'watcherVisualStyle', 'aiProvider', 'aiModel', 'aiBaseUrl',
    'aiTemperature', 'aiMaxTokens', 'generationRoute', 'aiVideoProvider', 'aiVideoModel', 'renderProvider', 'imageProvider', 'ttsProvider', 'voiceName',
    'copyrightMaxAllowedRisk', 'copyrightAutoApproveMaxRisk', 'copyrightRequireManualReview',
    'copyrightRequireLicenceNotes', 'copyrightRequireAttribution', 'copyrightRequireDisclosure'
  ];
  const validateSettings = settings => {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(settings.dailyTime)) throw new Error('Daily time must use HH:MM (00:00-23:59).');
    try { new Intl.DateTimeFormat('en-US', { timeZone: settings.timezone }); }
    catch { throw new Error('Timezone is invalid. Use an IANA name such as Asia/Karachi.'); }
    if (!['public', 'unlisted', 'private'].includes(settings.defaultPrivacy)) throw new Error('Default privacy is invalid.');
    if (!['manual', 'safe_auto'].includes(settings.retryPolicy)) throw new Error('Retry policy must be manual or safe_auto.');
    settings.postsPerDay = Math.max(1, Math.min(6, Number(settings.postsPerDay || 1)));
    settings.managementPaused = Boolean(settings.managementPaused);
    // 0 means: use the postsPerDay cadence as the per-run cap.
    settings.managementMaxPerRun = Math.max(0, Math.min(20, Math.round(Number(settings.managementMaxPerRun) || 0)));
    settings.spacingHours = Math.max(1, Math.min(12, Number(settings.spacingHours || 4)));
    settings.maxUploadsPerRun = Math.max(1, Math.min(20, Number(settings.maxUploadsPerRun || 3)));
    settings.maxUploadsPerDay = Math.max(1, Math.min(50, Number(settings.maxUploadsPerDay || 6)));
    settings.watcherCheckIntervalMinutes = Math.max(15, Math.min(10080, Number(settings.watcherCheckIntervalMinutes || 360)));
    settings.watcherMaxPostsPerCheck = Math.max(1, Math.min(50, Number(settings.watcherMaxPostsPerCheck || 10)));
    settings.copyrightMaxAllowedRisk = Math.max(0, Math.min(100, Number(settings.copyrightMaxAllowedRisk ?? 69)));
    settings.copyrightAutoApproveMaxRisk = Math.max(0, Math.min(100, Number(settings.copyrightAutoApproveMaxRisk ?? 29)));
    if (!['template', 'openai', 'gemini', 'custom'].includes(settings.aiProvider)) {
      throw new Error('AI provider must be template, OpenAI, Gemini, or custom.');
    }
    settings.generationRoute = String(settings.generationRoute || '').toLowerCase();
    if (!['', 'extension', 'ai_api'].includes(settings.generationRoute)) {
      throw new Error('Generation route must be Muse extension or AI API.');
    }
    settings.aiVideoProvider = String(settings.aiVideoProvider || '').toLowerCase();
    if (!['', 'runway', 'luma', 'kling', 'custom'].includes(settings.aiVideoProvider)) {
      throw new Error('AI video provider must be Runway, Luma, Kling, or custom.');
    }
    settings.aiVideoModel = String(settings.aiVideoModel || '').trim().slice(0, 120);
    settings.aiTemperature = Math.max(0, Math.min(2, Number(settings.aiTemperature ?? 0.7)));
    settings.aiMaxTokens = Math.max(256, Math.min(8000, Number(settings.aiMaxTokens || 1600)));
    if (settings.aiBaseUrl) {
      let aiUrl;
      try { aiUrl = new URL(settings.aiBaseUrl); } catch { throw new Error('AI base URL is invalid.'); }
      if (aiUrl.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(aiUrl.hostname)) {
        throw new Error('AI base URL must use HTTPS.');
      }
    }
    settings.skipWeekdays = Array.isArray(settings.skipWeekdays)
      ? [...new Set(settings.skipWeekdays.map(Number).filter(day => day >= 0 && day <= 6))] : [];
    settings.defaultTags = Array.isArray(settings.defaultTags)
      ? settings.defaultTags.map(String).map(t => t.trim()).filter(Boolean)
      : String(settings.defaultTags || '').split(',').map(t => t.trim()).filter(Boolean);
    for (const key of ['contentCategories', 'contentFormats']) {
      if (typeof settings[key] === 'string') settings[key] = settings[key].split(',').map(v => v.trim()).filter(Boolean);
    }
    return settings;
  };
  const saveSettingsWithAudit = async (req, next, label) => {
    const data = await req.store.dashboard();
    const changed = EDITABLE_SETTINGS.filter(key => JSON.stringify(data.settings[key]) !== JSON.stringify(next[key]));
    await req.store.saveSettings(next);
    await event(req, null, 'settings_updated', `${label}: ${changed.join(', ') || 'no changes'}`);
    return { settings: next, changed };
  };
  // Canonical defaults from utils; the frontend must not hardcode its own.
  app.get('/api/settings/defaults', route(async (req, res) => {
    res.json({ ok: true, defaults: structuredClone(DEFAULT_SETTINGS) });
  }));
  app.get('/api/settings/export', route(async (req, res) => {
    const data = await req.store.dashboard();
    const exported = Object.fromEntries(EDITABLE_SETTINGS.map(key => [key, data.settings[key] ?? DEFAULT_SETTINGS[key]]));
    res.json({ ok: true, settings: exported, exportedAt: now() });
  }));
  app.post('/api/settings/import', route(async (req, res) => {
    const incoming = req.body.settings || req.body;
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw new Error('Import must be a settings JSON object.');
    const unknown = Object.keys(incoming).filter(key => !EDITABLE_SETTINGS.includes(key));
    if (unknown.length) throw new Error(`Unknown or protected settings cannot be imported: ${unknown.join(', ')}`);
    const data = await req.store.dashboard();
    const settings = validateSettings({ ...DEFAULT_SETTINGS, ...data.settings, ...incoming, id: 'settings' });
    const result = await saveSettingsWithAudit(req, settings, 'Settings imported');
    res.json({ ok: true, ...result });
  }));
  app.post('/api/settings/reset', route(async (req, res) => {
    const data = await req.store.dashboard();
    const settings = validateSettings({
      ...data.settings, ...DEFAULT_SETTINGS, id: 'settings',
      channelName: data.settings.channelName, channelHandle: data.settings.channelHandle,
      channelUrl: data.settings.channelUrl, channelId: data.settings.channelId,
      connectionStatus: data.settings.connectionStatus, channelConfirmed: data.settings.channelConfirmed,
      testUploadStatus: data.settings.testUploadStatus
    });
    const result = await saveSettingsWithAudit(req, settings, 'Settings reset to defaults');
    res.json({ ok: true, ...result });
  }));
  app.put('/api/settings', route(async (req, res) => {
    const data = await req.store.dashboard();
    const settings = { ...DEFAULT_SETTINGS, ...data.settings, id: 'settings' };
    for (const key of EDITABLE_SETTINGS) if (key in req.body) settings[key] = req.body[key];
    validateSettings(settings);
    const result = await saveSettingsWithAudit(req, settings, 'Settings saved');
    res.json({ ok: true, ...result });
  }));
  app.put('/api/connection', route(async (req, res) => {
    const data = await req.store.dashboard();
    const settings = { channelConfirmed: false, ...data.settings, id: 'settings' };
    for (const key of ['channelName', 'channelHandle', 'channelUrl', 'connectionStatus', 'channelConfirmed', 'testUploadStatus']) {
      if (key in req.body) settings[key] = req.body[key];
    }
    if (!['not_connected', 'login_done', 'verified'].includes(settings.connectionStatus)) throw new Error('Invalid connection status.');
    if (!['not_done', 'passed', 'failed'].includes(settings.testUploadStatus)) throw new Error('Invalid test upload status.');
    // Verified status requires confirmation plus a passed test; no shortcuts.
    if (settings.connectionStatus === 'verified' && (!settings.channelConfirmed || settings.testUploadStatus !== 'passed')) {
      throw new Error('Channel cannot be verified before confirmation and the test upload pass.');
    }
    if (settings.channelConfirmed && settings.testUploadStatus === 'passed') settings.connectionStatus = 'verified';
    await req.store.saveSettings(settings);
    await event(req, null, 'connection_updated', `${settings.channelName} ${settings.channelHandle}`);
    res.json({ ok: true, settings });
  }));
  const runWatcherCron = async req => {
    const data = await req.store.dashboard();
    if (data.settings.watcherEnabled === false || data.settings.automationPaused) {
      return { checked: 0, newPosts: 0, errors: 0, polled: 0, skipped: 'Watcher disabled or automation paused.' };
    }
    const result = { checked: 0, newPosts: 0, errors: 0, polled: 0 };
    for (const source of dueSources(data.sources || [])) {
      result.checked += 1;
      try {
        const checked = await checkSource(req, source);
        result.newPosts += checked.newPosts;
      } catch { result.errors += 1; }
    }
    const fresh = await req.store.dashboard();
    for (const job of (fresh.aiJobs || []).filter(item => item.stage === 'rendering' && item.externalRenderId).slice(0, 10)) {
      try {
        const post = (fresh.sourcePosts || []).find(item => item.id === job.sourcePostId) || null;
        const source = (fresh.sources || []).find(item => item.id === job.sourceId) || null;
        const { resolved } = await resolveEnv(req.user.id);
        const polled = await pollRender(job, resolved, fetchImpl);
        result.polled += 1;
        job.renderDetail = polled.detail;
        if (polled.status === 'rendered' && polled.renderedFileUrl) {
          await finishRenderedJob(req, job, post, source, polled.renderedFileUrl, polled.detail, polled.assetLicences);
        } else {
          if (polled.status === 'failed' || polled.status === 'needs_check') job.error = polled.detail;
          await transitionJob(req, job, polled.status, polled.detail);
        }
      } catch (error) {
        result.errors += 1;
        job.error = error.message;
        await req.store.saveAiJob(job);
      }
    }
    return result;
  };
  const runAutoCheck = async (req, processDue = false) => {
    const data = await req.store.dashboard();
    const settings = { channelConfirmed: false, ...data.settings };
    const connection = await req.store.getYouTubeConnection();
    const nowMs = Date.now();
    const due = data.videos.filter(video =>
      ['approved', 'scheduled'].includes(video.status) && video.publishAt &&
      new Date(video.publishAt).getTime() <= nowMs + 2 * 60 * 60 * 1000
    );
    const result = { due: due.length, processed: 0, uploaded: 0, failed: 0, needsCheck: 0, skipped: 0, rescheduled: 0 };
    let summary;
    if (settings.automationPaused) summary = 'Automation is paused. Nothing was uploaded.';
    else if (!connection || connection.status === 'needs_reconnect') summary = 'YouTube channel is not connected. Nothing was uploaded.';
    else if (!settings.channelConfirmed) summary = 'Channel is not confirmed yet. Nothing was uploaded.';
    else if (settings.testUploadStatus !== 'passed') summary = 'Private test upload has not passed yet. Nothing was uploaded.';
    else if (!processDue) summary = `${due.length} due video${due.length === 1 ? '' : 's'} found. Cron will upload due items with durable file storage.`;
    else {
      const maxRun = Math.max(1, Number(settings.maxUploadsPerRun || 3));
      for (const candidate of due.slice(0, maxRun)) {
        // Missed slots move forward instead of uploading with a past publish time.
        if (new Date(candidate.publishAt).getTime() <= nowMs) {
          const fresh = await req.store.dashboard();
          candidate.publishAt = nextDailySlot(fresh.videos.filter(v => v.id !== candidate.id), settings.dailyTime, new Date(), settings.timezone, settings.skipWeekdays || []);
          candidate.status = 'scheduled';
          await req.store.saveVideo(candidate);
          await event(req, candidate.id, 'slot_missed_rescheduled', candidate.publishAt);
          result.rescheduled += 1;
          continue;
        }
        const fileUrl = candidate.fileUrl || candidate.blobUrl || '';
        if (!fileUrl) { result.skipped += 1; continue; } // Durable storage required for unattended upload.
        const claimed = await req.store.claimVideo(candidate.id, id('claim'));
        if (!claimed) { result.skipped += 1; continue; } // Another run already claimed it.
        result.processed += 1;
        try {
          const { buffer, contentType } = await bufferFromUrl(fileUrl);
          await performUpload(req, claimed, buffer, contentType, false, { automatic: true });
          await syncPostFromVideo(req, claimed);
          result.uploaded += 1;
        } catch (error) {
          const after = (await req.store.dashboard()).videos.find(v => v.id === candidate.id);
          if (after) await syncPostFromVideo(req, after);
          if (after?.status === 'needs_check') result.needsCheck += 1;
          else if (after?.status === 'uploading') {
            // File fetch failed before upload started: safe to requeue.
            after.status = 'scheduled'; after.claimId = null; after.error = error.message;
            await req.store.saveVideo(after);
            result.failed += 1;
          } else result.failed += 1;
        }
      }
      summary = `Auto-check processed ${result.processed}: ${result.uploaded} uploaded, ${result.failed} failed, ${result.needsCheck} needs check, ${result.skipped} skipped, ${result.rescheduled} rescheduled.`;
    }
    settings.lastAutoCheckAt = now(); settings.lastAutoCheckSummary = summary;
    await req.store.saveSettings(settings);
    await event(req, null, 'auto_check', summary);
    return { ...result, summary };
  };
  app.post('/api/auto-check', route(async (req, res) => {
    const fullAuto = await runFullAutoQueues(req);
    // Shared cadence: items Full Auto just scheduled count against the
    // management per-run cap, so one run never schedules past postsPerDay.
    const budgetUsed = fullAuto.advanced.reduce((sum, entry) =>
      sum + entry.results.filter(result => ['scheduled', 'posted'].includes(result.state)).length, 0);
    const management = await runManagement(req, { budgetUsed });
    res.json({ ok: true, fullAuto, management, ...(await runAutoCheck(req, Boolean(req.body.processDue))) });
  }));
  // Vercel Cron calls this with CRON_SECRET. It uploads only due, approved, stored files.
  app.get('/api/cron/auto-check', route(async (req, res) => {
    const provided = req.headers.authorization?.replace(/^Bearer\s+/i, '') || '';
    if (!provided) return res.status(401).json({ ok: false, error: 'Missing cron secret.' });
    const owners = await baseStore.listOwnerIds();
    const results = [];
    for (const ownerId of owners) {
      const { resolved } = await resolveEnv(ownerId);
      if (!resolved.CRON_SECRET || !timingSafeEqual(provided, resolved.CRON_SECRET)) continue;
      const user = await baseStore.findUserById(ownerId);
      const scopedReq = { user, store: scopedStore(ownerId), protocol: req.protocol, get: name => req.get(name) };
      const watcher = await runWatcherCron(scopedReq);
      const fullAuto = await runFullAutoQueues(scopedReq);
      const budgetUsed = fullAuto.advanced.reduce((sum, entry) =>
        sum + entry.results.filter(result => ['scheduled', 'posted'].includes(result.state)).length, 0);
      const management = await runManagement(scopedReq, { budgetUsed });
      results.push({ ownerId, watcher, fullAuto, management, ...(await runAutoCheck(scopedReq, true)) });
    }
    if (!results.length) return res.status(401).json({ ok: false, error: 'Invalid cron secret, or CRON_SECRET is not set.' });
    return res.json({ ok: true, usersProcessed: results.length, results });
  }));
  // Backend identity for the root URL (this deployment serves API only).
  app.get('/', (req, res) => {
    res.json({
      ok: true,
      service: 'Shorts Factory API',
      frontend: 'https://ytstudiopng.vercel.app',
      health: '/api/health'
    });
  });

  // Unmatched API routes answer JSON with a clear message. Express's default
  // HTML 404 surfaced in the UI as a bare "Request failed (404)".
  app.use('/api', (req, res) => {
    res.status(404).json({
      ok: false,
      error: `No such API route: ${req.method} ${String(req.originalUrl || req.path).split('?')[0]}. Refresh the page; if it persists, the app may need redeploying.`
    });
  });

  return app;
}
