// Copyright Testing module: honest copyright-risk checks for stored videos,
// AI jobs, and ad-hoc packages. Checks cover n-gram/Jaccard similarity and
// the longest copied phrase vs the source, repeated phrases, source
// thumbnail/media URL or hash reuse, licence/attribution/disclosure
// presence, trademark and person-likeness manual-review flags (keyword/field
// based only), original-angle confirmation, and fact-check status.
// This reduces risk; it never guarantees clearance or Content ID results.
export const COPYRIGHT_CHECKER_VERSION = 'local-risk-checker-1.0';
export const COPYRIGHT_SECRET_KEYS = ['COPYRIGHT_PROVIDER_URL', 'COPYRIGHT_PROVIDER_API_KEY'];
export const COPYRIGHT_DISCLAIMER =
  'Risk check only. It cannot guarantee no copyright claim, Content ID match, strike, or rights-holder action.';

const clean = value => String(value || '').trim();
const words = text => clean(text).toLowerCase().replace(/[^a-z0-9\s']/g, ' ')
  .split(/\s+/).map(word => word.replace(/^'+|'+$/g, '')).filter(Boolean);
const ngrams = (list, size) => {
  const set = new Set();
  for (let i = 0; i + size <= list.length; i += 1) set.add(list.slice(i, i + size).join(' '));
  return set;
};
const jaccard = (a, b) => {
  if (!a.size && !b.size) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  return shared / Math.max(1, a.size + b.size - shared);
};

export function longestCopiedPhrase(candidateText, sourceText) {
  const candidate = words(candidateText);
  const source = words(sourceText);
  if (!candidate.length || !source.length) return { words: 0, phrase: '' };
  let best = 0;
  let phrase = '';
  // Binary-search phrase length with n-gram sets; inputs are short-form sized.
  let low = 1;
  let high = Math.min(candidate.length, source.length);
  while (low <= high) {
    const size = Math.floor((low + high) / 2);
    const sourceSet = ngrams(source, size);
    const match = [...ngrams(candidate, size)].find(item => sourceSet.has(item));
    if (match) {
      best = size; phrase = match; low = size + 1;
    } else high = size - 1;
  }
  return { words: best, phrase };
}

export function textSimilarity(candidateText, sourceText) {
  const candidate = words(candidateText);
  const source = words(sourceText);
  const longest = longestCopiedPhrase(candidateText, sourceText);
  return {
    candidateWords: candidate.length,
    sourceWords: source.length,
    jaccard3: Number(jaccard(ngrams(candidate, 3), ngrams(source, 3)).toFixed(4)),
    jaccard5: Number(jaccard(ngrams(candidate, 5), ngrams(source, 5)).toFixed(4)),
    longestCopiedWords: longest.words,
    longestCopiedPhrase: longest.phrase
  };
}

function repeatedPhrases(text) {
  const list = words(text);
  const counts = new Map();
  for (const phrase of ngrams(list, 4)) counts.set(phrase, (counts.get(phrase) || 0) + 1);
  // ngrams() returns a set, so recount repeated 4-word phrases directly.
  counts.clear();
  for (let i = 0; i + 4 <= list.length; i += 1) {
    const phrase = list.slice(i, i + 4).join(' ');
    counts.set(phrase, (counts.get(phrase) || 0) + 1);
  }
  return [...counts.entries()].filter(([, count]) => count > 1)
    .map(([phrase, count]) => ({ phrase, count })).slice(0, 8);
}

const unknownLicence = value => !clean(value) ||
  /unknown|not confirmed|not recorded|tbd|none recorded/i.test(clean(value));
const normalizeUrl = value => clean(value).replace(/\/$/, '').toLowerCase();

export function defaultCopyrightAssets() {
  return {
    visuals: 'Original generated illustrations from new prompts; no source images or footage.',
    music: 'Licence not confirmed for the rendered file.',
    voice: 'Licence not confirmed for the rendered file.',
    fonts: 'Licence not confirmed for the rendered file.',
    externalAssets: [],
    trademarkReview: '',
    personLikenessReview: '',
    originalAngleConfirmed: false,
    independentFactCheckConfirmed: false
  };
}

export function analyzeCopyright(input = {}) {
  const candidate = input.candidate || {};
  const source = input.source || {};
  const assets = { ...defaultCopyrightAssets(), ...(input.assets || candidate.assets || {}) };
  const settings = input.settings || {};
  const findings = [];
  const add = (code, severity, points, title, detail, fix) => {
    findings.push({ code, severity, points, title, detail, fix });
  };

  const sourceText = [source.title, source.caption, source.description, source.transcript,
    source.raw?.transcript, source.raw?.caption].filter(Boolean).join('\n');
  const candidateText = [candidate.hook, candidate.script, candidate.title,
    candidate.description, candidate.captions].filter(Boolean).join('\n');
  const similarity = textSimilarity(candidateText, sourceText);
  const fieldSimilarity = {};
  for (const field of ['title', 'script', 'description', 'captions']) {
    if (candidate[field] && sourceText) fieldSimilarity[field] = textSimilarity(candidate[field], sourceText);
  }

  if (sourceText && candidateText) {
    if (similarity.longestCopiedWords >= 12) {
      add('copied_phrase', 'blocked', 55, 'Long copied phrase detected',
        `${similarity.longestCopiedWords} consecutive words match the source: “${similarity.longestCopiedPhrase}”.`,
        'Rewrite that section from independent facts in a new structure. Do not paraphrase line by line.');
    } else if (similarity.longestCopiedWords >= 8) {
      add('copied_phrase', 'high', 38, 'Copied phrase detected',
        `${similarity.longestCopiedWords} consecutive words match the source: “${similarity.longestCopiedPhrase}”.`,
        'Replace the phrase with original wording and a different angle.');
    } else if (similarity.longestCopiedWords >= 5) {
      add('similar_phrase', 'medium', 16, 'Similar phrase detected',
        `${similarity.longestCopiedWords} consecutive words match the source: “${similarity.longestCopiedPhrase}”.`,
        'Check whether this is a common phrase. Rewrite it if it carries the source creator’s expression.');
    }
    if (similarity.jaccard3 >= 0.35) {
      add('text_similarity', 'blocked', 35, 'Very high text similarity',
        `3-word phrase similarity is ${Math.round(similarity.jaccard3 * 100)}%.`,
        'Rebuild the script from the topic and independent sources, not from the source wording.');
    } else if (similarity.jaccard3 >= 0.18) {
      add('text_similarity', 'high', 24, 'High text similarity',
        `3-word phrase similarity is ${Math.round(similarity.jaccard3 * 100)}%.`,
        'Change the angle, order, examples, hook, and wording before approval.');
    } else if (similarity.jaccard3 >= 0.08) {
      add('text_similarity', 'medium', 10, 'Moderate text similarity',
        `3-word phrase similarity is ${Math.round(similarity.jaccard3 * 100)}%.`,
        'Review shared phrases and make the structure and examples clearly your own.');
    }
    if (clean(candidate.title).toLowerCase() &&
        clean(candidate.title).toLowerCase() === clean(source.title).toLowerCase()) {
      add('same_title', 'high', 18, 'Title matches the source',
        'The candidate title is identical to the source title.',
        'Write a new title around your own angle.');
    }
  } else if (source.url || source.title) {
    add('source_text_unavailable', 'medium', 8, 'Source text was not available',
      'Only limited source metadata was available, so text similarity could not be fully checked.',
      'Compare manually against the source post before approval. Do not copy its script or presentation.');
  }

  const repeated = repeatedPhrases(candidate.script || candidateText);
  if (repeated.length) {
    add('repeated_phrases', 'medium', Math.min(12, repeated.length * 4), 'Repeated phrases in candidate',
      repeated.map(item => `“${item.phrase}” ×${item.count}`).join('; '),
      'Remove repetition unless it is a deliberate, original refrain. Repetition can look like reused/template content.');
  }

  const sourceMedia = [source.thumbnailUrl, source.mediaUrl, source.raw?.thumbnailUrl, source.raw?.mediaUrl]
    .map(normalizeUrl).filter(Boolean);
  const candidateMedia = [candidate.thumbnailUrl, candidate.mediaUrl, candidate.fileUrl, candidate.blobUrl,
    ...(assets.externalAssets || []).map(asset => asset?.url || asset)].map(normalizeUrl).filter(Boolean);
  const reusedMedia = candidateMedia.filter(url => sourceMedia.includes(url));
  if (reusedMedia.length) {
    add('source_media_reuse', 'blocked', 55, 'Source media URL is reused',
      `Candidate uses source media: ${reusedMedia.join(', ')}`,
      'Remove it. Create new visuals and thumbnail art; never reuse source footage, images, or thumbnail.');
  }
  const sourceHashes = [source.mediaHash, source.thumbnailHash, source.raw?.mediaHash, source.raw?.thumbnailHash]
    .map(clean).filter(Boolean);
  const candidateHashes = [candidate.mediaHash, candidate.thumbnailHash, candidate.fileHash,
    ...(assets.externalAssets || []).map(asset => asset?.hash)].map(clean).filter(Boolean);
  if (candidateHashes.some(hash => sourceHashes.includes(hash))) {
    add('source_media_hash', 'blocked', 55, 'Source media hash matches',
      'A candidate media hash matches the source media hash.',
      'Replace the asset with original or properly licensed media and rerun the check.');
  }

  if (settings.copyrightRequireLicenceNotes !== false) {
    for (const key of ['visuals', 'music', 'voice', 'fonts']) {
      if (unknownLicence(assets[key])) {
        add(`missing_${key}_licence`, 'medium', 8, `Missing ${key} licence note`,
          `No confirmed source/licence is recorded for ${key}.`,
          `Record the ${key} provider, licence, or original-creation note before auto-approval.`);
      }
    }
    for (const [index, asset] of (assets.externalAssets || []).entries()) {
      if (asset && typeof asset === 'object' && unknownLicence(asset.licence || asset.license)) {
        add('missing_external_licence', 'medium', 8, 'External asset licence missing',
          `External asset ${index + 1} (${asset.type || asset.url || 'asset'}) has no licence note.`,
          'Add the licence/source or replace the asset with original/licensed material.');
      }
    }
  }

  const attribution = clean(candidate.sourceAttribution || assets.attribution);
  const description = clean(candidate.description);
  if (settings.copyrightRequireAttribution !== false && (source.url || source.author) &&
      !attribution && !(source.url && description.includes(source.url))) {
    add('missing_attribution', 'medium', 10, 'Source attribution missing',
      'The package does not credit the inspiration/source post.',
      'Add an attribution line with the source author and URL where appropriate. Attribution does not replace a licence.');
  }
  const disclosure = candidate.syntheticMediaDisclosure ?? candidate.aiDisclosure ??
    settings.syntheticMedia;
  if (settings.copyrightRequireDisclosure !== false && disclosure !== true) {
    add('missing_disclosure', 'medium', 12, 'AI/synthetic disclosure is off',
      'The upload disclosure setting is not enabled for this AI-assisted video.',
      'Enable synthetic-media disclosure in Control Center and confirm it matches YouTube rules.');
  }

  const promptText = [candidate.visualPrompts, candidate.scenes?.map(scene => scene.visualPrompt),
    candidate.thumbnailText].flat().filter(Boolean).join(' ');
  // Keyword/field flags only: they ask for manual review, they are not
  // legal findings about any specific mark or person.
  const reviewText = [candidate.title, candidate.script, candidate.description, promptText]
    .filter(Boolean).join(' ');
  const trademarkHit = /\b(logo|trademark|brand mark|disney|marvel|pixar|nike|adidas|coca-cola|mcdonald'?s|pokemon|pokémon|harry potter|star wars|batman|spider-?man)\b|®|™/i.test(reviewText);
  if (trademarkHit && !clean(assets.trademarkReview)) {
    add('trademark_manual_review', 'medium', 10, 'Trademark manual-review flag',
      'Title, script, description, or visual prompts mention a logo, trademark, or known brand. Keyword flag only; review manually.',
      'Remove protected marks or record a specific review and permission/licence.');
  } else if (trademarkHit) {
    add('trademark_manual_review', 'low', 0, 'Trademark manual-review flag',
      'A logo/trademark/brand keyword was found and a review note is recorded. Confirm the review still matches the final visuals.',
      'Keep the review note accurate for the final file.');
  }
  const likenessHit = /\b(celebrity|famous person|face of|voice of|likeness|impersonat\w*|deepfake)\b/i.test(reviewText);
  if (likenessHit && !clean(assets.personLikenessReview)) {
    add('person_likeness_manual_review', 'medium', 10, 'Person-likeness manual-review flag',
      'Title, script, description, or visual prompts mention a celebrity, face, voice, or likeness. Keyword flag only; review manually.',
      'Remove any real person’s face/voice/likeness or record permission.');
  } else if (likenessHit) {
    add('person_likeness_manual_review', 'low', 0, 'Person-likeness manual-review flag',
      'A likeness keyword was found and a review note is recorded. Confirm it still matches the final file.',
      'Keep the review note accurate for the final file.');
  }
  if (!clean(assets.trademarkReview)) {
    add('trademark_review_missing', 'low', 3, 'Trademark review not recorded',
      'No trademark/logo review note is saved.',
      'Confirm the visuals contain no logos or brand marks, or record the permission.');
  }
  if (!clean(assets.personLikenessReview)) {
    add('likeness_review_missing', 'low', 3, 'Person-likeness review not recorded',
      'No person-likeness review note is saved.',
      'Confirm no real person’s face/voice/likeness is imitated, or record permission.');
  }

  if (candidate.generatedBy === 'template') {
    add('template_risk', 'low', 5, 'Local template draft',
      'This package came from the local template generator, not a configured AI provider.',
      'Edit the angle, examples, and wording so the final Short is not repetitive template content.');
  }
  const previous = input.previousScripts || [];
  let previousSimilarity = 0;
  for (const script of previous) {
    previousSimilarity = Math.max(previousSimilarity,
      textSimilarity(candidate.script || '', script).jaccard3);
  }
  if (previousSimilarity >= 0.3) {
    add('reused_content_risk', 'medium', 14, 'Similar to an earlier script',
      `Similarity to a previous script is ${Math.round(previousSimilarity * 100)}%.`,
      'Change the hook, structure, examples, and payoff to avoid reused-content risk.');
  }

  // manualReviewChecks: the testing tool (and every server-run check) also
  // flags unconfirmed original angle / fact-check when no source is stored.
  const reviewRequired = Boolean(source.url || source.title || input.manualReviewChecks);
  if (reviewRequired && !assets.originalAngleConfirmed) {
    add('original_angle_unconfirmed', 'low', 4, 'Original angle not confirmed',
      'The transformation checklist does not confirm a new angle and presentation.',
      'Confirm: topic/facts only, new angle, original script, new visuals/voice/music/captions/metadata.');
  }
  if (reviewRequired && !assets.independentFactCheckConfirmed &&
      candidate.factCheckStatus !== 'two_sources') {
    add('independent_fact_check', 'medium', 8, 'Independent fact-check not complete',
      'Facts have not been confirmed from two independent reliable sources.',
      'Add two independent sources. Do not rely only on the source creator’s claims.');
  }

  const provider = input.providerResult || null;
  if (provider?.status === 'not_configured') {
    add('external_check_not_configured', 'info', 0, 'External fingerprint check not configured',
      'Local checks ran. No external audio/video fingerprint or Content ID-like provider is configured.',
      'Optionally add COPYRIGHT_PROVIDER_URL and COPYRIGHT_PROVIDER_API_KEY in Setup Secrets.');
  } else if (provider?.status === 'failed') {
    add('external_check_failed', 'medium', 15, 'External copyright provider failed',
      provider.detail || 'The provider did not return a result.',
      'Retry the provider or review manually. Do not treat a failed check as clearance.');
  } else if (provider?.findings?.length) {
    for (const finding of provider.findings) {
      add(finding.code || 'external_match', finding.severity || 'medium',
        Number(finding.points || 10), finding.title || 'External provider finding',
        finding.detail || 'External provider reported a possible match.',
        finding.fix || 'Review the match and replace or license the material before approval.');
    }
  }

  let score = findings.reduce((sum, finding) => sum + Number(finding.points || 0), 0);
  if (Number.isFinite(Number(provider?.score))) score = Math.max(score, Number(provider.score));
  if (provider?.level === 'blocked' || provider?.status === 'blocked') score = Math.max(score, 95);
  score = Math.max(0, Math.min(100, Math.round(score)));
  const level = score >= 90 ? 'blocked' : score >= 70 ? 'high' : score >= 30 ? 'medium' : 'low';
  return {
    checkerVersion: COPYRIGHT_CHECKER_VERSION,
    checkedAt: new Date().toISOString(),
    score,
    level,
    similarity,
    fieldSimilarity,
    repeatedPhrases: repeated,
    findings,
    provider: provider ? {
      status: provider.status || 'completed',
      detail: provider.detail || '',
      externalId: provider.externalId || '',
      score: Number.isFinite(Number(provider.score)) ? Number(provider.score) : null
    } : { status: 'not_run', detail: 'External provider was not called for this local analysis.' },
    disclaimer: COPYRIGHT_DISCLAIMER
  };
}

const truthy = value => value === true || /^(true|yes)$/i.test(clean(value));

// Ad-hoc testing input -> the same candidate/source/assets shape stored
// videos and AI jobs use, so one checker serves every mode.
// thumbnailUrl/mediaUrl are the candidate's media; sourceThumbnailUrl and
// sourceMediaUrl name the source media they must not reuse.
export function buildAdhocCopyrightInput(adhoc = {}) {
  const assets = { ...defaultCopyrightAssets(), ...(adhoc.assets || {}) };
  const licenceNotes = clean(adhoc.licenceNotes || adhoc.licenseNotes);
  if (licenceNotes) {
    for (const key of ['visuals', 'music', 'voice', 'fonts']) {
      if (!adhoc.assets?.[key]) assets[key] = licenceNotes;
    }
  }
  if (clean(adhoc.trademarkReview)) assets.trademarkReview = clean(adhoc.trademarkReview);
  if (clean(adhoc.personLikenessReview)) assets.personLikenessReview = clean(adhoc.personLikenessReview);
  assets.originalAngleConfirmed = truthy(adhoc.originalAngleConfirmed) || Boolean(assets.originalAngleConfirmed);
  assets.independentFactCheckConfirmed = adhoc.factCheckStatus === 'two_sources' ||
    Boolean(assets.independentFactCheckConfirmed);
  return {
    candidate: {
      title: clean(adhoc.title), script: clean(adhoc.script),
      description: clean(adhoc.description),
      thumbnailUrl: clean(adhoc.thumbnailUrl || adhoc.candidateThumbnailUrl),
      mediaUrl: clean(adhoc.mediaUrl || adhoc.candidateMediaUrl),
      fileUrl: clean(adhoc.fileUrl),
      sourceAttribution: clean(adhoc.attribution),
      // Ad-hoc test: disclosure must be explicitly on, not inherited.
      syntheticMediaDisclosure: adhoc.disclosure === undefined ? false : truthy(adhoc.disclosure),
      factCheckStatus: clean(adhoc.factCheckStatus) || 'not_started'
    },
    source: {
      title: clean(adhoc.sourceTitle), caption: clean(adhoc.sourceText),
      url: clean(adhoc.sourceUrl), author: clean(adhoc.sourceAuthor),
      thumbnailUrl: clean(adhoc.sourceThumbnailUrl), mediaUrl: clean(adhoc.sourceMediaUrl)
    },
    assets
  };
}

// Contract shape for the testing tool, as a superset of the stored report
// shape (score/findings[].code+title/provider/reportHash keep working).
export function normalizeCopyrightReport(report = {}, extra = {}) {
  const similarity = report.similarity || {};
  const repeated = report.repeatedPhrases || similarity.repeatedPhrases || [];
  const riskScore = Number(report.riskScore ?? report.score ?? 0);
  return {
    ...(report.id || extra.id ? { id: extra.id || report.id } : {}),
    ...(extra.subject || report.subject ? { subject: extra.subject || report.subject } : {}),
    riskScore, score: riskScore,
    level: report.level || 'low',
    findings: (report.findings || []).map(finding => ({
      id: finding.id || finding.code, code: finding.code || finding.id,
      severity: finding.severity, label: finding.label || finding.title,
      title: finding.title || finding.label, detail: finding.detail || '',
      fix: finding.fix || '', points: Number(finding.points || 0)
    })),
    similarity: {
      jaccard: similarity.jaccard ?? similarity.jaccard3 ?? 0,
      jaccard3: similarity.jaccard3 ?? similarity.jaccard ?? 0,
      jaccard5: similarity.jaccard5 ?? 0,
      longestPhraseWords: similarity.longestPhraseWords ?? similarity.longestCopiedWords ?? 0,
      longestCopiedWords: similarity.longestCopiedWords ?? similarity.longestPhraseWords ?? 0,
      longestCopiedPhrase: similarity.longestCopiedPhrase || '',
      candidateWords: similarity.candidateWords ?? 0,
      sourceWords: similarity.sourceWords ?? 0,
      repeatedPhrases: repeated
    },
    repeatedPhrases: repeated,
    fieldSimilarity: report.fieldSimilarity || {},
    checkerVersion: report.checkerVersion || COPYRIGHT_CHECKER_VERSION,
    checkedAt: report.checkedAt || new Date().toISOString(),
    providerConfigured: extra.providerConfigured ?? report.providerConfigured ?? false,
    provider: report.provider || { status: 'not_run', detail: '' },
    ...(report.reportHash ? { reportHash: report.reportHash } : {}),
    disclaimer: report.disclaimer || COPYRIGHT_DISCLAIMER
  };
}

// Local ad-hoc test (no external provider call). The API route uses the
// same builder plus the configured provider, when one is set.
export function runCopyrightTest(adhoc = {}, settings = {}, previousScripts = []) {
  const { candidate, source, assets } = buildAdhocCopyrightInput(adhoc);
  const report = analyzeCopyright({
    candidate, source, assets, settings, previousScripts, manualReviewChecks: true
  });
  return normalizeCopyrightReport(report, { providerConfigured: false });
}

export function copyrightGate(report, settings = {}, options = {}) {
  const automatic = Boolean(options.automatic);
  const overrideAcknowledged = options.overrideAcknowledged ||
    options.copyrightOverrideAcknowledgement === true ||
    Boolean(String(options.copyrightOverrideAcknowledgement || '').trim());
  if (!report) return 'Run the copyright check before approval or upload.';
  const maxAllowed = Number(settings.copyrightMaxAllowedRisk ?? 69);
  const autoMax = Number(settings.copyrightAutoApproveMaxRisk ?? 29);
  if (automatic && report.score > autoMax) {
    return `Copyright gate: risk ${report.score}/100 (${report.level}) is above the auto-approve limit ${autoMax}. Manual review is required.`;
  }
  if (automatic && ['high', 'blocked'].includes(report.level)) {
    return `Copyright gate: ${report.level} risk cannot auto-approve or auto-upload.`;
  }
  if (!automatic && (report.score > maxAllowed || ['high', 'blocked'].includes(report.level)) &&
      !overrideAcknowledged) {
    return `Copyright gate: risk ${report.score}/100 (${report.level}) exceeds the allowed limit ${maxAllowed}. Fix findings or explicitly acknowledge the override.`;
  }
  if (automatic && settings.copyrightRequireManualReview !== false &&
      ['medium', 'high', 'blocked'].includes(report.level)) {
    return 'Copyright gate: medium/high risk requires manual review.';
  }
  return null;
}

export async function runExternalCopyrightCheck(payload, env = {}, fetchImpl = fetch) {
  const url = clean(env.COPYRIGHT_PROVIDER_URL);
  if (!url) return { status: 'not_configured', detail: 'External fingerprint/Content ID check not configured.' };
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(env.COPYRIGHT_PROVIDER_API_KEY
          ? { Authorization: `Bearer ${env.COPYRIGHT_PROVIDER_API_KEY}` } : {})
      },
      body: JSON.stringify(payload)
    });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { detail: text }; }
    if (!response.ok) {
      return { status: 'failed', detail: data.error || data.detail || `Provider returned ${response.status}.` };
    }
    const findings = Array.isArray(data.findings) ? data.findings : Array.isArray(data.matches)
      ? data.matches.map(match => ({
        code: 'external_match', severity: match.severity || 'medium',
        points: Number(match.points || 15), title: match.title || 'External match reported',
        detail: match.detail || match.description || 'Provider reported a possible match.',
        fix: match.fix || 'Review, replace, or license the matched material.'
      })) : [];
    return {
      status: data.status || 'completed',
      score: Number(data.score ?? data.riskScore),
      level: data.level || '',
      findings,
      externalId: data.id || data.externalId || data.jobId || '',
      detail: data.detail || 'External copyright provider completed.'
    };
  } catch (error) {
    return { status: 'failed', detail: `External copyright provider failed: ${error.message}` };
  }
}
