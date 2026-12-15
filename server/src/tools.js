// Server-side creator tools. The frontend is interface-only: scoring,
// script checks, bulk parsing/validation, and template variations live here.
import {
  CATEGORIES, DEFAULT_SETTINGS, FORMATS, ideaVariations, metadataQuality,
  parseCsv, validateVideo, videoReference, wordCount
} from './utils.js';

export const TEMPLATE_LABEL = 'Template, not AI';
export const BULK_ROW_LIMIT = 200;

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

// Tags arrive as an array or a comma/semicolon/pipe separated string.
export function parseTags(value) {
  const items = Array.isArray(value) ? value : [value];
  const tags = items.flatMap(item => String(item || '').split(/[,;|]/))
    .map(tag => tag.trim()).filter(Boolean);
  return [...new Set(tags)];
}

// Metadata quality score built on the canonical metadataQuality checks,
// plus cover-text and optional file-URL checks. Score is rescaled to 0-100
// over the checks that apply (the file check only applies when fileUrl is sent).
export function metadataScore(input = {}) {
  const tags = parseTags(input.tags);
  const coverText = String(input.coverText || input.thumbnailText || '').trim();
  const fileUrl = String(input.fileUrl || '').trim();
  const base = metadataQuality({
    title: input.title, description: input.description, tags, privacy: 'private'
  });
  const checks = base.checks
    .filter(check => check.id !== 'privacy-private')
    .map(({ id, label, passed, fix, points }) => ({ id, label, passed, fix, points }));
  checks.push({
    id: 'tags-total', label: 'Tags fit the 500-character total limit',
    passed: tags.reduce((sum, tag) => sum + tag.length + 1, 0) <= 500,
    fix: 'Shorten the tag list so the total stays within 500 characters.', points: 6
  });
  checks.push({
    id: 'cover-text', label: 'Cover text is 1-5 big words',
    passed: wordCount(coverText) >= 1 && wordCount(coverText) <= 5 && coverText.length <= 48,
    fix: 'Use 1-5 big words on the cover/thumbnail text.', points: 12
  });
  if (fileUrl) {
    checks.push({
      id: 'file-url', label: 'File URL is an HTTPS video link',
      passed: /^https:\/\//i.test(fileUrl) && /\.(mp4|mov|webm)(\?|$)/i.test(fileUrl),
      fix: 'Use a durable HTTPS MP4, MOV, or WebM file URL.', points: 10
    });
  }
  const applicable = checks.reduce((sum, check) => sum + check.points, 0);
  const earned = checks.filter(check => check.passed).reduce((sum, check) => sum + check.points, 0);
  const score = applicable ? Math.round(earned / applicable * 100) : 0;
  const level = score >= 85 ? 'excellent' : score >= 70 ? 'good' : score >= 45 ? 'fair' : 'weak';
  return { score, level, checks };
}

// Script readiness against the owner's production settings.
export function scriptCheck(input = {}, settings = {}) {
  const wordsPerMinute = clamp(Number(settings.wordsPerMinute) || DEFAULT_SETTINGS.wordsPerMinute, 60, 300);
  const targetSeconds = clamp(Number(settings.targetDurationSeconds) || DEFAULT_SETTINGS.targetDurationSeconds, 10, 60);
  const sourcesRequired = clamp(Number(settings.factCheckSourcesRequired ?? DEFAULT_SETTINGS.factCheckSourcesRequired), 0, 2);
  const minScenes = clamp(Number(settings.minScenes) || DEFAULT_SETTINGS.minScenes, 1, 30);
  const maxScenes = Math.max(minScenes, clamp(Number(settings.maxScenes) || DEFAULT_SETTINGS.maxScenes, 1, 30));
  const hook = String(input.hook || '');
  const script = String(input.script || '');
  const words = wordCount(script);
  const hookWords = wordCount(hook);
  const durationSeconds = words ? Math.round(words / wordsPerMinute * 60 * 10) / 10 : 0;
  const sceneEstimate = durationSeconds ? clamp(Math.round(durationSeconds / 2.5), 1, 16) : 0;
  const sources = [input.source1, input.source2].filter(value => String(value || '').trim()).length;
  const checks = [
    { id: 'hook-length', label: 'Hook is 4-14 words', passed: hookWords >= 4 && hookWords <= 14, fix: 'Tighten the hook to 4-14 words so it lands in the first second.' },
    { id: 'hook-curiosity', label: 'Hook opens a curiosity gap', passed: /\?|why|how|but|really|never|first/i.test(hook), fix: 'Use Why/How, a question, or a contrast in the hook.' },
    { id: 'script-length', label: 'Script is 50-80 words', passed: words >= 50 && words <= 80, fix: `Script is ${words} words; aim for 50-80 words.` },
    { id: 'duration', label: `Duration is 20-30 seconds near the ${targetSeconds}s target`, passed: durationSeconds >= 20 && durationSeconds <= 30 && Math.abs(durationSeconds - targetSeconds) <= Math.max(4, targetSeconds * 0.25), fix: `At ${wordsPerMinute} words per minute this reads as ${durationSeconds}s; adjust the script toward ${targetSeconds}s.` },
    { id: 'scenes', label: `Scene estimate is ${minScenes}-${maxScenes}`, passed: sceneEstimate >= minScenes && sceneEstimate <= maxScenes, fix: `About ${sceneEstimate} scenes estimated; plan ${minScenes}-${maxScenes} different visuals, none over 3 seconds.` },
    { id: 'payoff', label: 'Script ends with a payoff sentence', passed: /[.!]$/.test(script.trim()) && words >= 35, fix: 'End with a clear payoff sentence.' },
    { id: 'sources', label: `Fact-check sources: ${sourcesRequired} required`, passed: sources >= sourcesRequired, fix: `Add ${sourcesRequired} independent reliable source${sourcesRequired === 1 ? '' : 's'} before production.` }
  ];
  return {
    wordCount: words, hookWordCount: hookWords, durationSeconds, sceneEstimate,
    checks, ready: checks.every(check => check.passed),
    settings: { wordsPerMinute, targetDurationSeconds: targetSeconds, factCheckSourcesRequired: sourcesRequired }
  };
}

// One normalized bulk row. Shared by bulk-validate and bulk import so the
// preview can never drift from what import will create.
export function normalizeBulkRow(row, { forcePrivate = false } = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Row must be an object.');
  const clean = validateVideo({
    fileName: row.fileName || row.filename || '', filePath: '',
    fileUrl: row.fileUrl || row.url || '', blobUrl: row.blobUrl || '',
    title: row.title || '', description: row.description || '', tags: parseTags(row.tags),
    privacy: forcePrivate ? 'private' : (row.privacy || 'private'),
    publishAt: row.publishAt || row.publishDate || null, notes: row.notes || '',
    category: CATEGORIES.includes(row.category) ? row.category : 'Science',
    format: FORMATS.includes(row.format) ? row.format : 'Why?',
    thumbnailText: row.thumbnailText || row.coverText || '', script: row.script || '',
    source1: row.source1 || '', source2: row.source2 || ''
  });
  if (clean.fileName && !/\.(mp4|mov|webm)$/i.test(clean.fileName)) {
    throw new Error('File name must end in .mp4, .mov, or .webm.');
  }
  if (clean.fileUrl && !/^https:\/\//i.test(clean.fileUrl)) throw new Error('File URL must use HTTPS.');
  if (clean.blobUrl && !/^https:\/\//i.test(clean.blobUrl)) throw new Error('File URL must use HTTPS.');
  if (clean.publishAt) clean.publishAt = new Date(clean.publishAt).toISOString();
  return { ...clean, coverText: clean.thumbnailText, reference: videoReference(clean) };
}

// Parse + validate + dedupe-within-file. Nothing is saved.
export function bulkValidate(input = {}) {
  const text = String(input.text || '');
  if (!text.trim()) throw new Error('Paste CSV or JSON rows first.');
  const format = String(input.format || 'auto').toLowerCase();
  if (!['csv', 'json', 'auto'].includes(format)) throw new Error('Format must be csv, json, or auto.');
  const detected = format === 'auto' ? (/^\s*[[{]/.test(text) ? 'json' : 'csv') : format;
  let parsed;
  if (detected === 'json') {
    try { parsed = JSON.parse(text); } catch { throw new Error('JSON import is not valid JSON.'); }
    if (parsed && !Array.isArray(parsed)) parsed = parsed.rows || parsed.videos;
    if (!Array.isArray(parsed)) throw new Error('JSON import must be an array of video objects.');
  } else {
    parsed = parseCsv(text);
  }
  const errors = [];
  const rows = [];
  if (!parsed.length) {
    errors.push({ row: 1, message: 'No data rows found. Add a header row plus at least one video row (CSV), or a JSON array of objects.' });
  }
  if (parsed.length > BULK_ROW_LIMIT) {
    errors.push({ row: BULK_ROW_LIMIT + 1, message: `Bulk limit is ${BULK_ROW_LIMIT} rows; ${parsed.length - BULK_ROW_LIMIT} extra row(s) were not validated.` });
  }
  const seen = new Map();
  parsed.slice(0, BULK_ROW_LIMIT).forEach((row, index) => {
    const rowNumber = index + 1; // 1-based data row, header not counted.
    try {
      const clean = normalizeBulkRow(row);
      const key = `${clean.title.toLowerCase()}|${clean.fileName.toLowerCase()}|${clean.publishAt || ''}`;
      if (seen.has(key)) {
        errors.push({ row: rowNumber, message: `Duplicate of row ${seen.get(key)} in this file (same title, file name, and publish time).` });
        return;
      }
      seen.set(key, rowNumber);
      rows.push(clean);
    } catch (error) {
      errors.push({ row: rowNumber, message: error.message });
    }
  });
  return { rows, errors, count: rows.length, totalRows: parsed.length, format: detected };
}

// Template title variations. Honestly labelled: this is not AI.
export function titleVariations(input = {}) {
  const category = CATEGORIES.includes(input.category) ? input.category : 'Science';
  const format = FORMATS.includes(input.format) ? input.format : 'Why?';
  return {
    variations: ideaVariations(input.topic || input.title, category, format),
    label: TEMPLATE_LABEL
  };
}
