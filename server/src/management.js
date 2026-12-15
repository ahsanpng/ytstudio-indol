// Management System: pure helpers for the self-managing pipeline.
// A watched account's posts enter oldest-first; the source file/SEO are
// captured for reference and topic inspiration only. The AI recreate step
// always produces original wording/visuals and never reuses source media.

export const MANAGEMENT_STAGES = [
  'loaded', 'downloading', 'downloaded', 'seo_extracted', 'ai_recreating',
  'rendering', 'copyright_check', 'scheduled', 'uploaded',
  'held', 'failed', 'needs_check'
];

const clean = value => String(value || '').trim();
const list = value => Array.isArray(value)
  ? value.map(clean).filter(Boolean)
  : clean(value).split(',').map(clean).filter(Boolean);
const unique = values => {
  const seen = new Set();
  return values.filter(value => {
    const key = value.toLowerCase();
    if (!value || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export function extractHashtags(...texts) {
  const tags = [];
  for (const text of texts) {
    for (const match of clean(text).matchAll(/#([\p{L}\p{N}_]+)/gu)) {
      tags.push(`#${match[1]}`);
    }
  }
  return unique(tags).slice(0, 30);
}

function parseDurationSeconds(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
  const text = clean(value);
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text));
  // ISO-8601 duration from the YouTube Data API, e.g. PT26S / PT1M5S.
  const match = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(text);
  if (!match || match.slice(1).every(part => part === undefined)) return null;
  const [, days, hours, minutes, seconds] = match.map(part => Number(part || 0));
  return Math.round(days * 86400 + hours * 3600 + minutes * 60 + seconds);
}

function firstNumber(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const number = Number(String(value).replace(/,/g, ''));
    if (Number.isFinite(number)) return number;
  }
  return null;
}

// Copy the source post's SEO detail into the management item. This is the
// reference the recreate step adapts; it is never published verbatim.
export function extractSourceSeo(post = {}) {
  const metrics = post.metrics && typeof post.metrics === 'object' ? post.metrics : {};
  const raw = post.raw && typeof post.raw === 'object' ? post.raw : {};
  const hashtags = extractHashtags(post.caption, post.description, post.title);
  const rawTags = list(raw.tags || raw.snippet?.tags || metrics.tags || post.tags);
  const tags = unique([...rawTags, ...hashtags.map(tag => tag.slice(1))]).slice(0, 30);
  return {
    title: clean(post.title).slice(0, 300),
    description: clean(post.description).slice(0, 5000),
    caption: clean(post.caption).slice(0, 5000),
    hashtags,
    tags,
    views: firstNumber(metrics.views, metrics.viewCount, raw.statistics?.viewCount, raw.views, raw.viewCount),
    durationSeconds: parseDurationSeconds(
      metrics.durationSeconds ?? metrics.duration ?? raw.durationSeconds ??
      raw.contentDetails?.duration ?? raw.duration),
    author: clean(post.author),
    url: clean(post.url),
    publishedAt: post.publishedAt || null
  };
}

const topicFromSeo = sourceSeo => clean(sourceSeo.title || sourceSeo.caption)
  .replace(/https?:\/\/\S+/g, '').replace(/#[\p{L}\p{N}_]+/gu, '')
  .replace(/\s+/g, ' ').trim();

// Adapt the generated package into upload SEO: original wording, adapted
// hashtags/tags, and never the source description copied verbatim.
export function adaptGeneratedSeo(sourceSeo = {}, pack = {}) {
  const sourceTitle = clean(sourceSeo.title);
  let title = clean(pack.title).replace(/#[\p{L}\p{N}_]+/gu, '').replace(/\s+/g, ' ').trim();
  if (!title || title.toLowerCase() === sourceTitle.toLowerCase()) {
    const topic = topicFromSeo(sourceSeo) || 'this surprising fact';
    title = `Why ${topic.replace(/\?+$/, '')} Matters?`;
    if (title.toLowerCase() === sourceTitle.toLowerCase()) title = `${title.replace(/\?$/, '')} | Evidence Check`;
  }
  title = title.slice(0, 100);

  const sourceDescription = clean(sourceSeo.description || sourceSeo.caption);
  const sourceLines = new Set(sourceDescription.split('\n').map(line => line.trim().toLowerCase()).filter(Boolean));
  let descriptionLines = clean(pack.description).split('\n')
    .map(line => line.trim())
    .filter(line => line && !sourceLines.has(line.toLowerCase()))
    .filter(line => !/^source post:/i.test(line))
    .filter(line => !(sourceDescription.length > 40 && line.toLowerCase().includes(sourceDescription.toLowerCase())));
  // Strip a verbatim source block embedded inside a longer generated text.
  let description = descriptionLines.join('\n').trim();
  if (sourceDescription.length > 40 && description.toLowerCase().includes(sourceDescription.toLowerCase())) {
    description = description.replace(new RegExp(sourceDescription.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig'), '').trim();
  }
  if (!description || description.toLowerCase() === sourceDescription.toLowerCase()) {
    const topic = topicFromSeo(sourceSeo) || 'a surprising fact';
    const hook = clean(pack.hook);
    description = [
      `An original, fact-checked look at ${topic}.`,
      hook && hook.toLowerCase() !== sourceTitle.toLowerCase() ? hook : 'The evidence tells a different story than the headline.',
      'New History and Science Facts Shorts every day.'
    ].join('\n');
  }

  const hashtags = unique([
    ...extractHashtags(description, pack.description),
    ...(sourceSeo.hashtags || []),
    '#Shorts'
  ]).slice(0, 12);
  const missingHashtags = hashtags.filter(tag => !description.toLowerCase().includes(tag.toLowerCase()));
  if (missingHashtags.length) description = `${description}\n${missingHashtags.join(' ')}`;

  const tags = unique([
    ...list(pack.tags),
    ...(sourceSeo.tags || []),
    ...hashtags.map(tag => tag.slice(1).toLowerCase())
  ]).slice(0, 15);

  return {
    title,
    description: description.slice(0, 5000),
    tags,
    hashtags,
    pinnedComment: clean(pack.pinnedComment) || 'Which fact surprised you most?',
    generatedBy: clean(pack.generatedBy) || 'template'
  };
}

// Exponential backoff for transient failures: 1m, 2m, 4m, ... capped at 6h.
export function backoffMs(retryCount) {
  const count = Math.max(1, Math.round(Number(retryCount) || 1));
  return Math.min(6 * 60 * 60 * 1000, 60 * 1000 * (2 ** (count - 1)));
}

export function overviewCounts(items = []) {
  const counts = Object.fromEntries(MANAGEMENT_STAGES.map(stage => [stage, 0]));
  for (const item of items) {
    if (counts[item.stage] !== undefined) counts[item.stage] += 1;
  }
  return counts;
}
