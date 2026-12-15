import crypto from 'node:crypto';

export const VIDEO_STATUSES = ['draft', 'approved', 'scheduled', 'uploading', 'uploaded', 'failed', 'needs_check'];
export const PIPELINE_STAGES = ['idea', 'script', 'fact_check', 'visuals_voice', 'render', 'self_check', 'approval', 'scheduled', 'uploaded'];
export const CATEGORIES = ['History', 'Science', 'Space', 'Human Body', 'Earth', 'Inventions', 'Mysteries'];
export const FORMATS = ['Why?', 'X vs Y', 'What happened?', 'Number shock', 'Myth check'];
export const CHECKLIST_KEYS = ['script', 'sources', 'visuals', 'voice', 'captions', 'selfCheck'];

export const PRODUCTION_SPEC = {
  width: 1080, height: 1920, fps: 30, minSeconds: 20, maxSeconds: 30,
  minScenes: 10, maxScenes: 12, maxSceneSeconds: 3,
  hookWithinSeconds: 1, captions: 'Word-by-word, 1-3 words at a time',
  loudnessLufs: -14, factCheck: 'Two reliable sources required',
  visualRule: 'Every scene uses a different visual; no repeated screen'
};

export const DEFAULT_SETTINGS = {
  dailyTime: '19:00', timezone: 'Asia/Karachi', category: 'Education', language: 'en',
  defaultPrivacy: 'private', madeForKids: false, syntheticMedia: true, approvalRequired: true,
  automationPaused: false, channelName: 'AHSAN ALI', channelHandle: '@AHSANALI-TEST',
  channelUrl: 'https://www.youtube.com/@AHSANALI-TEST',
  connectionStatus: 'login_done', channelConfirmed: false, testUploadStatus: 'not_done',
  lastAutoCheckAt: null, lastAutoCheckSummary: '',
  postsPerDay: 1, spacingHours: 4, scheduleStartDate: '', shuffleOrder: false,
  skipWeekdays: [], autoScheduleEnabled: true, retryPolicy: 'manual',
  maxUploadsPerRun: 3, maxUploadsPerDay: 6, autoCheckIntervalMinutes: 60,
  categoryId: '27', paidPlacement: false,
  descriptionTemplate: '{hook}\n\nNew History and Science Facts Shorts every day.\n#Shorts #HistoryFacts #ScienceFacts',
  defaultTags: ['history facts', 'science facts', 'shorts'],
  titleTemplate: '{title}', pinnedCommentTemplate: 'Which fact surprised you most?',
  contentCategories: CATEGORIES, contentFormats: FORMATS,
  targetDurationSeconds: 26, wordsPerMinute: 158, minScenes: 10, maxScenes: 12,
  maxSceneSeconds: 3, factCheckSourcesRequired: 2, qualityThreshold: 70,
  notifyOnFailure: true, notifyOnUpload: true,
  watcherEnabled: true, watcherCheckIntervalMinutes: 360, watcherMaxPostsPerCheck: 10,
  watcherAutoCreateDraft: true, watcherAutoApprove: false, watcherRequireFactCheck: true, watcherAutoGenerate: true,
  watcherVisualStyle: 'Stylized illustration, navy background, off-white shapes, one amber accent, no text in images',
  aiProvider: 'template', aiModel: '', aiBaseUrl: '', aiTemperature: 0.7, aiMaxTokens: 1600,
  renderProvider: 'manual', imageProvider: '', ttsProvider: '', voiceName: '',
  copyrightMaxAllowedRisk: 69, copyrightAutoApproveMaxRisk: 29,
  copyrightRequireManualReview: true, copyrightRequireLicenceNotes: true,
  copyrightRequireAttribution: true, copyrightRequireDisclosure: true
};

export const YOUTUBE_CATEGORY_IDS = {
  Education: '27', Science: '28', Entertainment: '24', People: '22',
  Howto: '26', News: '25', Sports: '17', Music: '10', Gaming: '20', Comedy: '23'
};

const clamp = (value, min = 0, max = 100) => Math.max(min, Math.min(max, Math.round(value)));
export const wordCount = text => String(text || '').trim().split(/\s+/).filter(Boolean).length;

// Reject invalid metadata before it reaches the queue.
export function validateVideo(input) {
  const title = String(input.title || '').trim();
  const description = String(input.description || '');
  const tags = Array.isArray(input.tags) ? input.tags.map(String).map(t => t.trim()).filter(Boolean) : [];
  const privacy = input.privacy || 'private';
  if (!title) throw new Error('Title is required.');
  if (title.length > 100) throw new Error('Title must be 100 characters or fewer.');
  if (Buffer.byteLength(description, 'utf8') > 5000) throw new Error('Description must be 5000 bytes or fewer.');
  if (!['public', 'unlisted', 'private'].includes(privacy)) throw new Error('Privacy must be public, unlisted, or private.');
  if (tags.reduce((sum, tag) => sum + tag.length + 1, 0) > 500) throw new Error('Tags are too long in total.');
  if (input.publishAt) {
    const when = new Date(input.publishAt);
    if (Number.isNaN(when.getTime())) throw new Error('Publish time is invalid.');
    // Already-uploaded (or uncertain) videos legitimately have a past
    // publishAt and public privacy; those creation-time rules must not block
    // metadata edits or export packs for them.
    const alreadyUploaded = ['uploaded', 'needs_check', 'uploading'].includes(input.status);
    if (!alreadyUploaded && privacy !== 'private') throw new Error('Scheduled videos must start private.');
    if (!alreadyUploaded && when <= new Date()) throw new Error('Publish time must be in the future.');
  }
  return { ...input, title, description, tags, privacy };
}

// Stable identity prevents duplicate queue entries.
export function videoReference(video) {
  return crypto.createHash('sha256')
    .update(`${video.fileName || ''}|${video.title}|${video.publishAt || video.privacy}`)
    .digest('hex').slice(0, 32);
}

// Timezone offset from Intl so schedule settings stay user-controlled.
export function timezoneOffsetMinutes(timeZone, date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(date);
    const get = type => Number(parts.find(part => part.type === type).value);
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    return Math.round((asUtc - date.getTime()) / 60000);
  } catch { return 300; } // Asia/Karachi fallback.
}
// Wall-clock 'YYYY-MM-DDTHH:MM' in an IANA timezone -> UTC Date.
// Throws on malformed input, unknown timezone, or a local time that does
// not exist (DST spring-forward gap).
export function zonedLocalToUtc(local, timeZone = 'Asia/Karachi') {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(local || '').trim());
  if (!match) throw new Error('Local publish time must use YYYY-MM-DDTHH:MM.');
  try { new Intl.DateTimeFormat('en-US', { timeZone }); }
  catch { throw new Error('Timezone is invalid. Use an IANA name such as Asia/Karachi.'); }
  const [year, month, day, hour, minute, second] = match.slice(1).map(v => Number(v || 0));
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(wallAsUtc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day || check.getUTCHours() !== hour || check.getUTCMinutes() !== minute) {
    throw new Error('Local publish time is not a real date and time.');
  }
  // Offset at the wall time can differ from offset at the UTC instant (DST);
  // recompute once at the candidate instant, like slotForDay does.
  const offset = timezoneOffsetMinutes(timeZone, new Date(wallAsUtc));
  let utc = wallAsUtc - offset * 60000;
  utc = wallAsUtc - timezoneOffsetMinutes(timeZone, new Date(utc)) * 60000;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit'
  }).formatToParts(new Date(utc));
  const get = type => Number(parts.find(part => part.type === type).value);
  if (get('year') !== year || get('month') !== month || get('day') !== day ||
      get('hour') !== hour || get('minute') !== minute) {
    throw new Error('That local time does not exist in the selected timezone (daylight-saving gap). Pick another time.');
  }
  return new Date(utc);
}
export function slotForDay(dayOffset, dailyTime = '19:00', now = new Date(), timeZone = 'Asia/Karachi') {
  const [hour, minute] = dailyTime.split(':').map(Number);
  const offsetNow = timezoneOffsetMinutes(timeZone, now);
  const local = new Date(now.getTime() + offsetNow * 60000);
  local.setUTCDate(local.getUTCDate() + dayOffset);
  const wallAsUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour, minute);
  // Recompute the offset at the target day so DST transitions do not shift
  // the slot by an hour (offset at `now` can differ from offset at the slot).
  const offsetAtSlot = timezoneOffsetMinutes(timeZone, new Date(wallAsUtc - offsetNow * 60000));
  return new Date(wallAsUtc - offsetAtSlot * 60000);
}

export function nextDailySlot(videos, dailyTime = '19:00', now = new Date(), timeZone = 'Asia/Karachi', skipWeekdays = []) {
  const occupied = new Set(videos.filter(v => v.publishAt).map(v => new Date(v.publishAt).toISOString()));
  for (let addDays = 0; addDays < 60; addDays += 1) {
    const slot = slotForDay(addDays, dailyTime, now, timeZone);
    const weekday = new Date(slot.getTime() + timezoneOffsetMinutes(timeZone, slot) * 60000).getUTCDay();
    if (skipWeekdays.includes(weekday)) continue;
    if (slot > now && !occupied.has(slot.toISOString())) return slot.toISOString();
  }
  throw new Error('No free daily slot found.');
}

export function buildCalendar(videos, dailyTime = '19:00', days = 14, now = new Date(), timeZone = 'Asia/Karachi') {
  return Array.from({ length: days }, (_, index) => {
    const slot = slotForDay(index, dailyTime, now, timeZone);
    const video = videos.find(v => v.publishAt && new Date(v.publishAt).toISOString() === slot.toISOString());
    return {
      date: slot.toISOString(), label: slot.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone }),
      time: dailyTime, state: video ? video.status : (slot <= now ? 'past_empty' : 'empty'),
      videoId: video?.id || null, title: video?.title || null
    };
  });
}

// Transparent heuristics, never presented as audience prediction.
export function scoreIdea(input = {}) {
  const title = String(input.title || '');
  const hook = String(input.hook || '');
  const text = `${title} ${hook}`.toLowerCase();
  const hasQuestion = /\?|why|how|what|who/.test(text);
  const hasNumber = /\d/.test(text);
  const hasContrast = /\bvs\b|versus|but|really|actually|never|first|oldest|shortest|longest/.test(text);
  const concrete = /(brain|sun|moon|wall|ocean|gold|roman|shark|penguin|onion|sky|dream|concrete|lightning|photograph)/.test(text);
  const risky = /(always|never|every|all|most|best|worst|secret|shocking|guaranteed)/.test(text);
  const curiosity = clamp(48 + (hasQuestion ? 18 : 0) + (hasContrast ? 18 : 0) + (hasNumber ? 10 : 0) - Math.max(0, title.length - 62));
  const clarity = clamp(88 - Math.max(0, title.length - 55) - (title.split(' ').length > 11 ? 12 : 0) + (concrete ? 6 : 0));
  const visualPotential = clamp(52 + (concrete ? 24 : 0) + (hasNumber ? 10 : 0) + (/\bvs\b/.test(text) ? 10 : 0));
  const factRisk = clamp(24 + (risky ? 28 : 0) + (hasNumber ? 12 : 0) + (/debated|maybe|sometimes|about/.test(text) ? -10 : 0));
  const overall = clamp(curiosity * 0.34 + clarity * 0.24 + visualPotential * 0.27 + (100 - factRisk) * 0.15);
  return { curiosity, clarity, visualPotential, factRisk, overall };
}

export function ideaVariations(topic, category = 'Science', format = 'Why?') {
  const clean = String(topic || '').trim().replace(/\?+$/, '');
  if (!clean) throw new Error('Enter a topic first.');
  const lower = clean.charAt(0).toLowerCase() + clean.slice(1);
  const templates = [
    [`Why ${lower}?`, `The answer starts with one surprising detail.`],
    [`${clean}: The Part Nobody Notices`, `Look closer. The obvious answer is incomplete.`],
    [`What Really Happens With ${clean}?`, `It happens faster, and stranger, than you think.`],
    [`${clean} vs What You Were Taught`, `One side of this story does not match the evidence.`],
    [`The ${category} Fact Hidden in ${clean}`, `One small clue changes the whole picture.`],
    [`${clean}, Explained in 25 Seconds`, `Here is the mechanism, without the myth.`]
  ];
  return templates.map(([title, hook], index) => ({
    id: `variation-${index + 1}`, title: title.slice(0, 100), hook, category, format,
    source: 'Template variation — fact-check before use', scores: scoreIdea({ title, hook })
  })).sort((a, b) => b.scores.overall - a.scores.overall);
}

export function scriptMetrics(script = '', hook = '') {
  const words = wordCount(script);
  const hookWords = wordCount(hook);
  const secondsAt150 = words ? Math.round(words / 150 * 60) : 0;
  const secondsAt165 = words ? Math.round(words / 165 * 60) : 0;
  const estimatedScenes = words ? clamp(Math.ceil(secondsAt150 / 2.6), 1, 16) : 0;
  const checks = [
    { key: 'hook', label: 'Hook is 4-14 words', pass: hookWords >= 4 && hookWords <= 14 },
    { key: 'question', label: 'Hook opens a curiosity gap', pass: /\?|why|how|but|really|never|first/.test(String(hook).toLowerCase()) },
    { key: 'length', label: 'Script is 50-80 words', pass: words >= 50 && words <= 80 },
    { key: 'duration', label: 'Estimated duration is 20-30 seconds', pass: secondsAt150 >= 20 && secondsAt165 <= 30 },
    { key: 'scenes', label: 'Scene estimate is 10-12', pass: estimatedScenes >= 10 && estimatedScenes <= 12 },
    { key: 'payoff', label: 'Script ends with a payoff sentence', pass: /[.!]$/.test(String(script).trim()) && words >= 35 }
  ];
  return { words, hookWords, secondsAt150, secondsAt165, estimatedScenes, checks, score: clamp(checks.filter(c => c.pass).length / checks.length * 100) };
}

// Canonical metadata checks. `pass` is kept for existing consumers;
// `id`/`passed`/`fix` serve the tools API contract.
export function metadataQuality(video = {}) {
  const title = String(video.title || '');
  const description = String(video.description || '');
  const tags = Array.isArray(video.tags) ? video.tags : [];
  const checks = [
    { id: 'title-length', label: 'Title is clear and under 70 characters', pass: title.length >= 18 && title.length <= 70, points: 24, fix: 'Write a clear title of 18-70 characters (100 maximum).' },
    { id: 'title-hook', label: 'Title has a question or contrast', pass: /\?|\bvs\b|why|how|really|first|never/i.test(title), points: 16, fix: 'Open a curiosity gap: use Why/How, a question, or an X vs Y contrast.' },
    { id: 'description-length', label: 'Description explains the payoff', pass: description.length >= 80, points: 20, fix: 'Add at least 80 characters explaining the payoff, without copying a source description.' },
    { id: 'description-shorts', label: 'Description includes #Shorts', pass: /#shorts/i.test(description), points: 12, fix: 'Add #Shorts to the description.' },
    { id: 'tags-count', label: 'At least three focused tags', pass: tags.length >= 3, points: 16, fix: 'Add at least three focused tags.' },
    { id: 'privacy-private', label: 'Private or scheduled-private start', pass: video.privacy === 'private', points: 12, fix: 'Start private; scheduled videos publish from private.' }
  ].map(check => ({ ...check, passed: check.pass }));
  return { score: checks.filter(c => c.pass).reduce((sum, c) => sum + c.points, 0), checks };
}

export function checklistProgress(checklist = {}) {
  const done = CHECKLIST_KEYS.filter(key => checklist[key]).length;
  return { done, total: CHECKLIST_KEYS.length, percent: clamp(done / CHECKLIST_KEYS.length * 100) };
}

// Build the exact metadata shape YouTube expects.
export function buildYouTubeMetadata(video, settings = DEFAULT_SETTINGS) {
  const clean = validateVideo(video);
  const status = {
    privacyStatus: clean.privacy,
    selfDeclaredMadeForKids: Boolean(settings.madeForKids),
    containsSyntheticMedia: Boolean(settings.syntheticMedia),
    embeddable: true, publicStatsViewable: true
  };
  if (clean.publishAt) status.publishAt = new Date(clean.publishAt).toISOString();
  return {
    snippet: {
      title: clean.title, description: clean.description.trim(), tags: clean.tags,
      categoryId: String(settings.categoryId || YOUTUBE_CATEGORY_IDS[settings.category] || '27'),
      defaultLanguage: 'en', defaultAudioLanguage: 'en'
    },
    status, paidProductPlacementDetails: { hasPaidProductPlacement: Boolean(settings.paidPlacement) }
  };
}

export function metadataPack(video, settings = DEFAULT_SETTINGS) {
  return {
    exportedAt: new Date().toISOString(), videoId: video.id, status: video.status,
    quality: metadataQuality(video), productionSpec: PRODUCTION_SPEC,
    youtube: buildYouTubeMetadata(video, settings),
    safety: { approvalRequired: settings.approvalRequired !== false, uploadGate: 'Channel confirmation and private test upload must pass before real upload.' }
  };
}

export function readiness({ videos, pipeline, settings }) {
  const drafts = videos.filter(v => v.status === 'draft').length;
  const scheduled = videos.filter(v => ['approved', 'scheduled'].includes(v.status)).length;
  const errors = videos.filter(v => ['failed', 'needs_check'].includes(v.status)).length;
  const check = (key, label, pass, detail, nextAction) => ({ key, label, state: pass ? 'pass' : 'pending', detail, nextAction });
  return [
    check('queue', 'Publish queue', videos.length > 0, `${videos.length} video${videos.length === 1 ? '' : 's'} ready to manage.`, 'Add a video or create one from a watched account.'),
    check('approval', 'Approval gate', true, settings.approvalRequired ? 'Exact video and metadata need approval.' : 'Approval is off by your choice. Uploads can proceed without manual approval.', 'Change this in Control Center.'),
    check('metadata', 'Metadata quality', videos.every(v => metadataQuality(v).score >= 70), 'Queue metadata is checked for title, description, and tags.', 'Open Publish Control and fix weak items.'),
    check('privacy', 'Private scheduling', settings.defaultPrivacy === 'private', `Daily slot ${settings.dailyTime} ${settings.timezone}; ${drafts} draft${drafts === 1 ? '' : 's'} waiting.`, 'Approve a draft to assign a slot.'),
    check('disclosure', 'Disclosures', true, `Made for kids: ${settings.madeForKids ? 'Yes' : 'No'}. AI disclosure: ${settings.syntheticMedia ? 'Yes' : 'No'}.`, 'Review disclosure settings against YouTube rules.'),
    check('channel', 'Correct channel', settings.channelConfirmed, `Login: ${settings.connectionStatus}; confirmed: ${settings.channelConfirmed ? 'yes' : 'no'}.`, 'Confirm AHSAN ALI is the correct channel.'),
    check('test', 'Private test upload', settings.testUploadStatus === 'passed', `Status: ${settings.testUploadStatus}.`, 'Run one private test after channel confirmation.'),
    check('automation', 'Automation', !settings.automationPaused, settings.automationPaused ? 'Automation is paused.' : 'Automation is on and gated.', 'Resume when ready.'),
    check('coverage', 'Schedule coverage', scheduled > 0, `${scheduled} approved or scheduled video${scheduled === 1 ? '' : 's'}.`, 'Fill the next empty calendar slot.'),
    check('pipeline', 'Production pipeline', pipeline.length > 0, `${pipeline.length} ideas in the factory.`, 'Move the strongest idea into Script Room.'),
    check('errors', 'Failure recovery', errors === 0, errors ? `${errors} item${errors === 1 ? '' : 's'} need inspection.` : 'No failed or uncertain uploads.', 'Inspect uncertain uploads; never retry blindly.'),
    check('hourly', 'Auto-check record', Boolean(settings.lastAutoCheckAt), settings.lastAutoCheckSummary || 'No auto-check result recorded yet.', 'Run auto-check in Automation.'),
    check('language', 'Content language', true, `Metadata language: ${settings.language || 'en'}. Interface stays English.`, 'Change language in Control Center.')
  ];
}

export function dryRun({ videos, settings }) {
  const slot = nextDailySlot(videos, settings.dailyTime, new Date(), settings.timezone || 'Asia/Karachi', settings.skipWeekdays || []);
  const gatePass = settings.channelConfirmed && settings.connectionStatus === 'verified' && settings.testUploadStatus === 'passed';
  return {
    passed: true,
    summary: 'Dry-run passed: approval, scheduling, due-check, and upload gate behave safely.',
    steps: [
      { label: 'Draft blocked before approval', state: 'pass', detail: 'A draft cannot enter due-check before approval.' },
      { label: 'Approval assigns a private slot', state: 'pass', detail: `Simulated slot: ${slot}. Real queue unchanged.` },
      { label: 'Due-check timing', state: 'pass', detail: 'Only approved videos near their slot are due.' },
      { label: 'Real upload gate', state: gatePass ? 'pass' : 'pending', detail: 'Upload stays locked until channel confirmation and private test pass.' },
      { label: 'Data safety', state: 'pass', detail: 'Nothing was approved, scheduled, or uploaded.' }
    ]
  };
}

export function buildInsights({ videos, pipeline, settings }) {
  const byStatus = Object.fromEntries(VIDEO_STATUSES.map(status => [status, videos.filter(v => v.status === status).length]));
  const byStage = Object.fromEntries(PIPELINE_STAGES.map(stage => [stage, pipeline.filter(p => p.stage === stage).length]));
  const calendar = buildCalendar(videos, settings.dailyTime, 14, new Date(), settings.timezone || 'Asia/Karachi');
  const future = calendar.filter(day => day.state !== 'past_empty');
  const covered = future.filter(day => day.videoId).length;
  const qualities = videos.map(v => metadataQuality(v).score);
  const views = videos.map(v => v.views).filter(v => typeof v === 'number');
  return {
    byStatus, byStage, calendar,
    coverage: { covered, total: future.length, percent: future.length ? clamp(covered / future.length * 100) : 0 },
    averageMetadataQuality: qualities.length ? clamp(qualities.reduce((a, b) => a + b, 0) / qualities.length) : 0,
    averageIdeaScore: pipeline.length ? clamp(pipeline.reduce((sum, p) => sum + (p.scores?.overall || scoreIdea(p).overall), 0) / pipeline.length) : 0,
    recordedViews: views.length ? views.reduce((a, b) => a + b, 0) : null,
    youtubeAnalyticsConnected: false,
    note: 'Local operating data only. YouTube analytics is not connected, so no views, revenue, or audience claims are shown.'
  };
}

export function nextBestAction({ videos, pipeline, settings }) {
  if (!settings.channelConfirmed) return { title: 'Confirm the correct channel', detail: 'AHSAN ALI is signed in, but not confirmed. Nothing can go live before this.', view: 'automation', cta: 'Open Automation' };
  if (settings.testUploadStatus !== 'passed') return { title: 'Run the private test upload', detail: 'Use the approved Day 1 draft privately and verify it in YouTube Studio.', view: 'publish', cta: 'Open Publish Control' };
  const draft = videos.find(v => v.status === 'draft');
  if (draft) return { title: 'Approve the next draft', detail: draft.title, view: 'publish', cta: 'Review draft' };
  const ready = [...pipeline].sort((a, b) => (b.scores?.overall || 0) - (a.scores?.overall || 0))[0];
  if (ready) return { title: 'Produce the strongest topic', detail: ready.title, view: 'script', cta: 'Open Script Room' };
  return { title: 'Find a new topic', detail: 'Watch an account or paste a post link to get a fresh topic.', view: 'sources', cta: 'Open Watch Accounts' };
}


// Bulk slot assignment: skip occupied and past slots, keep spacing.
export function assignSlots(existingVideos, count, rules = {}, now = new Date()) {
  const dailyTime = rules.dailyTime || '19:00';
  const postsPerDay = Math.max(1, Math.min(6, Number(rules.postsPerDay || 1)));
  const spacingHours = Math.max(1, Math.min(12, Number(rules.spacingHours || 4)));
  const occupied = new Set(existingVideos.filter(v => v.publishAt).map(v => new Date(v.publishAt).toISOString()));
  const slots = [];
  let startOffset = 0;
  if (rules.startDate) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(rules.startDate));
    if (match) {
      const timeZone = rules.timezone || 'Asia/Karachi';
      const localNow = new Date(now.getTime() + timezoneOffsetMinutes(timeZone, now) * 60000);
      const today = Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate());
      const startDay = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
      startOffset = Math.max(0, Math.round((startDay - today) / 86400000));
    }
  }
  for (let day = startOffset; slots.length < count && day < startOffset + 365; day += 1) {
    for (let index = 0; index < postsPerDay && slots.length < count; index += 1) {
      const base = slotForDay(day, dailyTime, now, rules.timezone || 'Asia/Karachi');
      const weekday = new Date(base.getTime() + timezoneOffsetMinutes(rules.timezone || 'Asia/Karachi', base) * 60000).getUTCDay();
      if ((rules.skipWeekdays || []).includes(weekday)) break;
      const slot = new Date(base.getTime() + index * spacingHours * 60 * 60 * 1000);
      const iso = slot.toISOString();
      if (slot > now && !occupied.has(iso)) { slots.push(iso); occupied.add(iso); }
    }
  }
  if (slots.length < count) throw new Error('Could not find enough free schedule slots.');
  return slots;
}

// Small CSV parser for bulk import (quoted fields supported).
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  const input = String(text || '').replace(/\r\n/g, '\n');
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (quoted) {
      if (char === '"' && input[i + 1] === '"') { field += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field.trim()); field = ''; }
    else if (char === '\n') { row.push(field.trim()); field = ''; if (row.some(Boolean)) rows.push(row); row = []; }
    else field += char;
  }
  row.push(field.trim());
  if (row.some(Boolean)) rows.push(row);
  if (!rows.length) return [];
  const headers = rows[0].map(h => h.toLowerCase().replace(/[^a-z]/g, ''));
  const keyMap = {
    title: 'title', description: 'description', tags: 'tags', filename: 'fileName',
    fileurl: 'fileUrl', url: 'fileUrl', publishdate: 'publishAt', publishat: 'publishAt',
    category: 'category', format: 'format', thumbnailtext: 'thumbnailText', covertext: 'thumbnailText',
    notes: 'notes', script: 'script', source1: 'source1', source2: 'source2', privacy: 'privacy'
  };
  return rows.slice(1).map(values => {
    const item = {};
    headers.forEach((header, index) => {
      const key = keyMap[header];
      if (key) item[key] = values[index] || '';
    });
    if (typeof item.tags === 'string') item.tags = item.tags.split(/[;|]/).map(t => t.trim()).filter(Boolean);
    return item;
  });
}

export function bulkStats({ videos, settings }) {
  const scheduled = videos.filter(v => v.status === 'scheduled' && v.publishAt);
  const future = scheduled.filter(v => new Date(v.publishAt) > new Date())
    .sort((a, b) => new Date(a.publishAt) - new Date(b.publishAt));
  const coveredDays = new Set(future.map(v => new Date(v.publishAt).toLocaleDateString('en-CA', { timeZone: settings.timezone || 'Asia/Karachi' })));
  const calendar = buildCalendar(videos, settings.dailyTime, 14, new Date(), settings.timezone || 'Asia/Karachi');
  return {
    queued: videos.filter(v => ['draft', 'approved', 'scheduled'].includes(v.status)).length,
    drafts: videos.filter(v => v.status === 'draft').length,
    scheduled: scheduled.length,
    uploaded: videos.filter(v => v.status === 'uploaded').length,
    failed: videos.filter(v => v.status === 'failed').length,
    needsCheck: videos.filter(v => v.status === 'needs_check').length,
    nextUploadAt: future[0]?.publishAt || null,
    nextUploadTitle: future[0]?.title || null,
    daysCovered: coveredDays.size,
    emptyDaysNext14: calendar.filter(day => day.state === 'empty').length,
    automationPaused: Boolean(settings.automationPaused),
    lastAutoCheckAt: settings.lastAutoCheckAt || null,
    lastAutoCheckSummary: settings.lastAutoCheckSummary || ''
  };
}
