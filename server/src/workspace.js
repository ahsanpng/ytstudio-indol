import crypto from 'node:crypto';
import { CATEGORIES, DEFAULT_SETTINGS, FORMATS, PIPELINE_STAGES, VIDEO_STATUSES } from './utils.js';
import { postDedupeKey } from './watcher.js';

// Workspace snapshots never carry credentials, secrets, or channel tokens.
const SECRET_KEY = /(password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer|authorization|cookie|session|encrypted|private[_-]?key|client[_-]?secret)/i;
const SAFE_TOKEN_KEYS = new Set(['aiMaxTokens', 'maxTokens']);
const COLLECTIONS = ['videos', 'pipeline', 'sources', 'sourcePosts', 'aiJobs', 'events'];
const LIMITS = { videos: 1000, pipeline: 1000, sources: 200, sourcePosts: 1000, aiJobs: 1000, events: 1000 };
const PLATFORMS = ['tiktok', 'youtube', 'instagram', 'facebook'];
const FACT_STATUSES = ['not_started', 'one_source', 'two_sources', 'needs_revision'];
const DATE_FIELDS = ['createdAt', 'updatedAt', 'publishAt', 'approvedAt', 'uploadedAt',
  'lastCheckedAt', 'nextCheckAt', 'publishedAt', 'fetchedAt', 'lastAutoCheckAt',
  'youtubeClaimCheckedAt'];

export function stripSecrets(value) {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (!value || typeof value !== 'object') return value;
  const clean = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'ownerId' || key === 'appSecrets' || key === 'secrets' ||
        key === 'youtubeConnection' || key === 'claimId' || key === 'claimedAt' ||
        key === 'copyrightOverride') continue;
    if (SECRET_KEY.test(key) && !SAFE_TOKEN_KEYS.has(key)) continue;
    clean[key] = stripSecrets(entry);
  }
  return clean;
}

const asArray = value => Array.isArray(value) ? value : [];
const validDate = value => {
  if (!value) return value ?? null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
const cleanDates = record => {
  for (const field of DATE_FIELDS) if (field in record) record[field] = validDate(record[field]);
  return record;
};
const oneOf = (value, allowed, fallback) => allowed.includes(value) ? value : fallback;

// Export only owner workspace data; connection and secrets stay server-side.
export function buildWorkspaceExport(data, user, exportedAt) {
  const workspace = stripSecrets({
    settings: data.settings || {},
    videos: data.videos || [],
    pipeline: data.pipeline || [],
    sources: data.sources || [],
    sourcePosts: data.sourcePosts || [],
    aiJobs: data.aiJobs || [],
    events: (data.events || []).slice(0, 200)
  });
  workspace.settings = { ...workspace.settings, id: 'settings' };
  const copyrightReports = [
    ...workspace.videos.filter(v => v.copyrightReport)
      .map(v => ({ subjectType: 'video', subjectId: v.id, report: v.copyrightReport })),
    ...workspace.aiJobs.filter(j => j.copyrightReport)
      .map(j => ({ subjectType: 'ai_job', subjectId: j.id, report: j.copyrightReport }))
  ];
  return {
    ok: true,
    version: 1,
    exportedAt,
    user: user ? { name: user.name, email: user.email } : null,
    workspace: { ...workspace, copyrightReports },
    note: 'Passwords, secrets, API keys, session data, and YouTube tokens are never included.'
  };
}

// Validate, sanitize, and remap a snapshot into the current owner's namespace.
export function prepareWorkspaceImport(input, ownerId) {
  const source = input?.workspace && typeof input.workspace === 'object' ? input.workspace : input;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw Object.assign(new Error('Backup must be a workspace JSON object.'), { status: 400 });
  }
  if (input?.version !== undefined && Number(input.version) > 1) {
    throw Object.assign(new Error('This backup version is newer than the app supports.'), { status: 400 });
  }
  const serialized = JSON.stringify(source);
  if (serialized.length > 4_000_000) {
    throw Object.assign(new Error('Backup is too large. The limit is 4 MB.'), { status: 413 });
  }
  for (const key of COLLECTIONS) {
    if (source[key] !== undefined && !Array.isArray(source[key])) {
      throw Object.assign(new Error(`Backup field "${key}" must be a list.`), { status: 400 });
    }
    if (asArray(source[key]).length > LIMITS[key]) {
      throw Object.assign(new Error(`Backup has too many ${key}. The limit is ${LIMITS[key]}.`), { status: 413 });
    }
  }
  if (source.settings !== undefined &&
      (!source.settings || typeof source.settings !== 'object' || Array.isArray(source.settings))) {
    throw Object.assign(new Error('Backup settings must be an object.'), { status: 400 });
  }

  const clean = stripSecrets(structuredClone(source));
  const prefix = crypto.createHash('sha256').update(ownerId).digest('hex').slice(0, 8);
  const maps = Object.fromEntries(COLLECTIONS.map(key => [key, new Map()]));
  const skipped = [];
  const usedIds = Object.fromEntries(COLLECTIONS.map(key => [key, new Set()]));
  const remapId = (collection, oldId, index) => {
    // Ids travel in URLs (/api/videos/:id/...), so strip anything URL-unsafe
    // (a backup id containing '/' would make every action on it 404).
    const key = String(oldId || `${collection}-${index + 1}`)
      .replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 180);
    if (!maps[collection].has(key)) maps[collection].set(key, `${prefix}-${key}`);
    let mapped = maps[collection].get(key);
    // A backup containing the same id twice must not produce duplicate _id
    // inserts (which previously failed mid-restore, after the old workspace
    // had already been deleted). Later copies get a suffix; references keep
    // pointing at the first record with that id.
    if (usedIds[collection].has(mapped)) {
      let suffix = 2;
      while (usedIds[collection].has(`${mapped}-${suffix}`)) suffix += 1;
      mapped = `${mapped}-${suffix}`;
      skipped.push(`duplicate ${collection} id renamed`);
    }
    usedIds[collection].add(mapped);
    return mapped;
  };
  const ref = (collection, oldId) => oldId ? (maps[collection].get(String(oldId)) || null) : null;
  const records = key => asArray(clean[key]).filter(item => item && typeof item === 'object' && !Array.isArray(item));

  const videos = [];
  const seenReferences = new Set();
  records('videos').forEach((video, index) => {
    const title = String(video.title || '').trim().slice(0, 100);
    if (!title) { skipped.push('video without title'); return; }
    const record = cleanDates({
      ...video,
      id: remapId('videos', video.id, index),
      ownerId,
      title,
      description: String(video.description || ''),
      tags: asArray(video.tags).map(String).map(tag => tag.trim()).filter(Boolean),
      category: oneOf(video.category, CATEGORIES, 'History'),
      format: oneOf(video.format, FORMATS, 'Why?'),
      privacy: oneOf(video.privacy, ['public', 'unlisted', 'private'], 'private'),
      // An interrupted upload is uncertain after restore; never blind-retry it.
      status: video.status === 'uploading' ? 'needs_check' : oneOf(video.status, VIDEO_STATUSES, 'draft'),
      factCheckStatus: oneOf(video.factCheckStatus, FACT_STATUSES, 'not_started')
    });
    delete record.quality;
    delete record.checklistProgress;
    record.reference = String(record.reference || record.id);
    if (seenReferences.has(record.reference)) record.reference = `${record.reference}-${record.id}`.slice(0, 180);
    seenReferences.add(record.reference);
    videos.push(record);
  });

  const pipeline = [];
  const usedDays = new Set();
  records('pipeline').forEach((item, index) => {
    let dayNumber = Math.max(1, Math.round(Number(item.dayNumber) || index + 1));
    while (usedDays.has(dayNumber)) dayNumber += 1;
    usedDays.add(dayNumber);
    const record = cleanDates({
      ...item,
      id: remapId('pipeline', item.id, index),
      ownerId,
      dayNumber,
      title: String(item.title || 'Untitled idea').slice(0, 200),
      category: oneOf(item.category, CATEGORIES, 'Science'),
      format: oneOf(item.format, FORMATS, 'Why?'),
      stage: oneOf(item.stage, PIPELINE_STAGES, 'idea'),
      factCheckStatus: oneOf(item.factCheckStatus, FACT_STATUSES, 'not_started')
    });
    delete record.scriptMetrics;
    delete record.checklistProgress;
    pipeline.push(record);
  });

  const sources = [];
  records('sources').forEach((sourceAccount, index) => {
    if (!PLATFORMS.includes(sourceAccount.platform)) { skipped.push('source with invalid platform'); return; }
    sources.push(cleanDates({
      ...sourceAccount,
      id: remapId('sources', sourceAccount.id, index),
      ownerId
    }));
  });

  const sourcePosts = [];
  const seenDedupe = new Set();
  records('sourcePosts').forEach((post, index) => {
    const record = cleanDates({
      ...post,
      id: remapId('sourcePosts', post.id, index),
      ownerId,
      platform: String(post.platform || 'youtube'),
      // Recompute for the restoring owner so re-importing the same post URL
      // later still dedupes, even for a backup from another account.
      dedupeKey: (post.externalId || post.url)
        ? postDedupeKey(ownerId, { platform: String(post.platform || 'youtube'), externalId: post.externalId, url: post.url })
        : String(post.dedupeKey || `${post.platform || 'post'}:${post.id || index}`)
    });
    if (seenDedupe.has(record.dedupeKey)) { skipped.push('duplicate source post'); return; }
    seenDedupe.add(record.dedupeKey);
    sourcePosts.push(record);
  });

  const aiJobs = records('aiJobs').map((job, index) => cleanDates({
    ...job,
    id: remapId('aiJobs', job.id, index),
    ownerId,
    stage: String(job.stage || 'fetched'),
    factCheckStatus: oneOf(job.factCheckStatus, FACT_STATUSES, 'not_started')
  }));

  const events = [];
  records('events').forEach((event, index) => {
    if (!event.event) { skipped.push('event without name'); return; }
    events.push(cleanDates({
      ...event,
      id: remapId('events', event.id, index),
      ownerId,
      event: String(event.event).slice(0, 100),
      detail: String(event.detail || '')
    }));
  });

  // References are rewritten only after every collection has its new IDs.
  for (const video of videos) {
    video.sourcePostId = ref('sourcePosts', video.sourcePostId);
    video.aiJobId = ref('aiJobs', video.aiJobId);
  }
  for (const item of pipeline) item.videoId = ref('videos', item.videoId);
  for (const post of sourcePosts) {
    post.sourceId = ref('sources', post.sourceId);
    post.aiJobId = ref('aiJobs', post.aiJobId);
  }
  for (const job of aiJobs) {
    job.sourceId = ref('sources', job.sourceId);
    job.sourcePostId = ref('sourcePosts', job.sourcePostId);
    job.videoId = ref('videos', job.videoId);
  }
  for (const event of events) event.videoId = ref('videos', event.videoId);

  const incomingSettings = clean.settings || {};
  const allowedSettings = new Set([
    ...Object.keys(DEFAULT_SETTINGS),
    'channelId', 'connectionStatus', 'channelConfirmed', 'testUploadStatus',
    'lastAutoCheckAt', 'lastAutoCheckSummary'
  ]);
  const settings = { ...DEFAULT_SETTINGS, id: 'settings', ownerId };
  for (const [key, value] of Object.entries(incomingSettings)) {
    if (allowedSettings.has(key)) settings[key] = value;
  }
  cleanDates(settings);
  // A restored file must never recreate channel verification or a passed test.
  settings.connectionStatus = settings.channelId ? 'login_done' : 'not_connected';
  settings.channelConfirmed = false;
  settings.testUploadStatus = 'not_done';

  return {
    workspace: { settings, videos, pipeline, sources, sourcePosts, aiJobs, events },
    counts: {
      videos: videos.length, pipeline: pipeline.length, sources: sources.length,
      sourcePosts: sourcePosts.length, aiJobs: aiJobs.length, events: events.length
    },
    skipped
  };
}
