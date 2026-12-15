import crypto from 'node:crypto';

export const SOURCE_PLATFORMS = ['tiktok', 'youtube', 'instagram', 'facebook'];
export const AI_JOB_STAGES = [
  'fetched', 'analyzing', 'script_ready', 'visuals_ready', 'voice_ready',
  'render_queued', 'rendering', 'rendered', 'approval', 'scheduled',
  'uploaded', 'failed', 'needs_check'
];

export const WATCHER_SECRET_KEYS = [
  'YOUTUBE_API_KEY', 'META_APP_ID', 'META_APP_SECRET', 'META_ACCESS_TOKEN',
  'TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET', 'TIKTOK_ACCESS_TOKEN',
  'AI_API_KEY', 'RENDER_WORKER_URL', 'RENDER_WORKER_SECRET',
  'COPYRIGHT_PROVIDER_URL', 'COPYRIGHT_PROVIDER_API_KEY'
];

const clean = value => String(value || '').trim();
const list = value => Array.isArray(value)
  ? value.map(clean).filter(Boolean)
  : clean(value).split(',').map(clean).filter(Boolean);
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 32);
const words = text => clean(text).split(/\s+/).filter(Boolean);
const clampWords = (text, max) => words(text).slice(0, max).join(' ');
const safeJson = value => {
  try { return JSON.parse(value); } catch { return null; }
};

export function sourceDefaults(settings = {}) {
  return {
    checkIntervalMinutes: Number(settings.watcherCheckIntervalMinutes || 360),
    autoCreateDraft: settings.watcherAutoCreateDraft !== false,
    autoApprove: Boolean(settings.watcherAutoApprove),
    maxPostsPerCheck: Number(settings.watcherMaxPostsPerCheck || 10)
  };
}

export function validateSource(input = {}, settings = {}) {
  const platform = clean(input.platform).toLowerCase();
  if (!SOURCE_PLATFORMS.includes(platform)) {
    throw new Error('Platform must be TikTok, YouTube, Instagram, or Facebook.');
  }
  const handle = clean(input.handle).replace(/^@/, '');
  const accountId = clean(input.accountId);
  const profileUrl = clean(input.profileUrl);
  if (!handle && !accountId && !profileUrl) {
    throw new Error('Add an account handle, account/channel/page ID, or profile URL.');
  }
  if (profileUrl) {
    let url;
    try { url = new URL(profileUrl); } catch { throw new Error('Profile URL is invalid.'); }
    if (url.protocol !== 'https:') throw new Error('Profile URL must use HTTPS.');
  }
  const defaults = sourceDefaults(settings);
  return {
    platform,
    name: clean(input.name) || handle || accountId || platform,
    handle,
    accountId,
    profileUrl,
    checkIntervalMinutes: Math.max(15, Math.min(10080, Number(input.checkIntervalMinutes || defaults.checkIntervalMinutes))),
    enabled: input.enabled !== false,
    autoCreateDraft: input.autoCreateDraft ?? defaults.autoCreateDraft,
    autoApprove: Boolean(input.autoApprove ?? defaults.autoApprove),
    maxPostsPerCheck: Math.max(1, Math.min(50, Number(input.maxPostsPerCheck || defaults.maxPostsPerCheck))),
    includeKeywords: list(input.includeKeywords),
    excludeKeywords: list(input.excludeKeywords)
  };
}

export function parsePostUrl(value) {
  let url;
  try { url = new URL(clean(value)); } catch { throw new Error('Post URL is invalid.'); }
  if (url.protocol !== 'https:') throw new Error('Post URL must use HTTPS.');
  const host = url.hostname.replace(/^www\.|^m\./, '').toLowerCase();
  const path = url.pathname.replace(/\/+$/, '');
  let platform = '';
  let externalId = '';
  let author = '';

  if (host === 'youtu.be') {
    platform = 'youtube'; externalId = path.split('/').filter(Boolean)[0] || '';
  } else if (host.endsWith('youtube.com')) {
    platform = 'youtube';
    externalId = url.searchParams.get('v') || path.match(/\/(?:shorts|live|embed)\/([^/]+)/)?.[1] || '';
    author = path.match(/^\/(@[^/]+)/)?.[1] || '';
  } else if (host.endsWith('tiktok.com')) {
    platform = 'tiktok';
    externalId = path.match(/\/video\/(\d+)/)?.[1] || path.split('/').filter(Boolean).at(-1) || '';
    author = path.match(/^\/(@[^/]+)/)?.[1] || '';
  } else if (host.endsWith('instagram.com')) {
    platform = 'instagram';
    externalId = path.match(/\/(?:p|reel|tv)\/([^/]+)/)?.[1] || '';
    author = path.split('/').filter(Boolean)[0] || '';
    if (['p', 'reel', 'tv'].includes(author)) author = '';
  } else if (host.endsWith('facebook.com') || host === 'fb.watch') {
    platform = 'facebook';
    externalId = url.searchParams.get('v') || url.searchParams.get('story_fbid') ||
      path.match(/\/(?:posts|videos|reel)\/([^/]+)/)?.[1] || path.split('/').filter(Boolean).at(-1) || '';
    author = path.split('/').filter(Boolean)[0] || '';
  }
  if (!platform) throw new Error('Only TikTok, YouTube, Instagram, and Facebook post URLs are supported.');
  if (!externalId) throw new Error(`Could not find a ${platform} post ID in that URL.`);
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (!['v', 'story_fbid'].includes(key)) url.searchParams.delete(key);
  }
  return { platform, externalId, author, url: url.toString() };
}

export function postDedupeKey(ownerId, post) {
  return hash(`${ownerId}|${post.platform}|${post.externalId || post.url}`);
}

export function postMatchesFilters(post, source = {}) {
  const text = `${post.title || ''} ${post.caption || ''} ${post.description || ''}`.toLowerCase();
  const include = list(source.includeKeywords).map(v => v.toLowerCase());
  const exclude = list(source.excludeKeywords).map(v => v.toLowerCase());
  if (include.length && !include.some(keyword => text.includes(keyword))) return false;
  if (exclude.some(keyword => text.includes(keyword))) return false;
  return true;
}

export function normalizePost(input = {}, source = null) {
  const parsed = input.url ? parsePostUrl(input.url) : null;
  const platform = clean(input.platform || parsed?.platform || source?.platform).toLowerCase();
  const url = clean(input.url || parsed?.url);
  const externalId = clean(input.externalId || parsed?.externalId || hash(url));
  const title = clean(input.title || input.caption || `${platform} post ${externalId}`).slice(0, 300);
  return {
    platform,
    sourceId: source?.id || input.sourceId || null,
    externalId,
    url,
    title,
    caption: clean(input.caption || title).slice(0, 5000),
    description: clean(input.description || input.caption || '').slice(0, 5000),
    author: clean(input.author || parsed?.author || source?.handle || source?.name),
    publishedAt: input.publishedAt ? new Date(input.publishedAt).toISOString() : null,
    thumbnailUrl: clean(input.thumbnailUrl),
    mediaUrl: clean(input.mediaUrl),
    metrics: input.metrics && typeof input.metrics === 'object' ? input.metrics : {},
    raw: input.raw && typeof input.raw === 'object' ? input.raw : {},
    fetchedAt: new Date().toISOString(),
    status: 'fetched'
  };
}

async function fetchJson(fetchImpl, url, options = {}) {
  const response = await fetchImpl(url, {
    ...options,
    headers: { Accept: 'application/json', ...(options.headers || {}) }
  });
  const text = await response.text();
  const data = safeJson(text);
  if (!response.ok) {
    const detail = data?.error?.message || data?.error_description || data?.message || `HTTP ${response.status}`;
    throw new Error(detail);
  }
  return data;
}

async function fetchText(fetchImpl, url) {
  const response = await fetchImpl(url, { headers: { Accept: 'application/atom+xml, application/xml, text/xml' } });
  if (!response.ok) throw new Error(`Feed request failed (${response.status}).`);
  return response.text();
}

const xmlValue = (xml, tag) => {
  const match = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return match ? match[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : '';
};
const decodeXml = value => clean(value)
  .replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>')
  .replaceAll('&quot;', '"').replaceAll('&#39;', "'");

export function parseYouTubeRss(xml, source) {
  return [...String(xml).matchAll(/<entry>([\s\S]*?)<\/entry>/gi)].map(([, entry]) => {
    const externalId = xmlValue(entry, 'yt:videoId');
    return normalizePost({
      platform: 'youtube', externalId,
      url: `https://www.youtube.com/watch?v=${externalId}`,
      title: decodeXml(xmlValue(entry, 'title')),
      description: decodeXml(xmlValue(entry, 'media:description')),
      author: decodeXml(xmlValue(entry, 'name')) || source.handle,
      publishedAt: xmlValue(entry, 'published'),
      thumbnailUrl: entry.match(/<media:thumbnail[^>]+url="([^"]+)"/i)?.[1] || '',
      raw: { route: 'youtube_rss' }
    }, source);
  }).filter(post => post.externalId);
}

async function resolveYouTubeChannel(source, env, fetchImpl) {
  if (/^UC[\w-]{20,}$/.test(source.accountId || '')) return source.accountId;
  const handle = clean(source.handle || source.profileUrl.match(/@([\w.-]+)/)?.[1]).replace(/^@/, '');
  if (!handle) throw new Error('Add a YouTube channel ID (UC...) or handle before checking this source.');
  if (!env.YOUTUBE_API_KEY) {
    throw new Error('YouTube handle lookup needs YOUTUBE_API_KEY in Secrets, or enter the channel ID (UC...) to use the RSS fallback.');
  }
  const url = new URL('https://www.googleapis.com/youtube/v3/channels');
  url.searchParams.set('part', 'id,snippet,contentDetails');
  url.searchParams.set('forHandle', `@${handle}`);
  url.searchParams.set('key', env.YOUTUBE_API_KEY);
  const data = await fetchJson(fetchImpl, url);
  const channelId = data.items?.[0]?.id;
  if (!channelId) throw new Error(`YouTube channel @${handle} was not found.`);
  return channelId;
}

async function fetchYouTubePosts(source, env, fetchImpl) {
  const channelId = await resolveYouTubeChannel(source, env, fetchImpl);
  if (!env.YOUTUBE_API_KEY) {
    const xml = await fetchText(fetchImpl,
      `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`);
    return parseYouTubeRss(xml, source);
  }
  const channelUrl = new URL('https://www.googleapis.com/youtube/v3/channels');
  channelUrl.searchParams.set('part', 'snippet,contentDetails,statistics');
  channelUrl.searchParams.set('id', channelId);
  channelUrl.searchParams.set('key', env.YOUTUBE_API_KEY);
  const channelData = await fetchJson(fetchImpl, channelUrl);
  const uploads = channelData.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploads) throw new Error('YouTube uploads playlist was not returned for this channel.');
  const listUrl = new URL('https://www.googleapis.com/youtube/v3/playlistItems');
  listUrl.searchParams.set('part', 'snippet,contentDetails');
  listUrl.searchParams.set('playlistId', uploads);
  listUrl.searchParams.set('maxResults', String(Math.min(50, source.maxPostsPerCheck || 10)));
  listUrl.searchParams.set('key', env.YOUTUBE_API_KEY);
  const listData = await fetchJson(fetchImpl, listUrl);
  const ids = (listData.items || []).map(item => item.contentDetails?.videoId).filter(Boolean);
  let details = new Map();
  if (ids.length) {
    const videoUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
    videoUrl.searchParams.set('part', 'snippet,contentDetails,statistics');
    videoUrl.searchParams.set('id', ids.join(','));
    videoUrl.searchParams.set('key', env.YOUTUBE_API_KEY);
    const videoData = await fetchJson(fetchImpl, videoUrl);
    details = new Map((videoData.items || []).map(item => [item.id, item]));
  }
  return (listData.items || []).map(item => {
    const videoId = item.contentDetails?.videoId;
    const detail = details.get(videoId) || {};
    const snippet = detail.snippet || item.snippet || {};
    return normalizePost({
      platform: 'youtube', externalId: videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title: snippet.title, description: snippet.description,
      author: snippet.channelTitle || source.handle,
      publishedAt: snippet.publishedAt || item.contentDetails?.videoPublishedAt,
      thumbnailUrl: snippet.thumbnails?.high?.url || snippet.thumbnails?.medium?.url || '',
      metrics: {
        views: Number(detail.statistics?.viewCount || 0),
        likes: Number(detail.statistics?.likeCount || 0),
        comments: Number(detail.statistics?.commentCount || 0),
        duration: detail.contentDetails?.duration || ''
      },
      raw: { route: 'youtube_data_api', channelId }
    }, source);
  }).filter(post => post.externalId);
}

async function fetchMetaPosts(source, env, fetchImpl) {
  if (!env.META_ACCESS_TOKEN) {
    throw new Error('Facebook/Instagram account checks need META_ACCESS_TOKEN for a Page or Instagram account you manage. Public third-party accounts cannot be monitored without authorization; use manual post URL import instead.');
  }
  if (!source.accountId) {
    throw new Error(source.platform === 'instagram'
      ? 'Add the Instagram professional account ID connected to your Meta app. Handles alone cannot be checked through the Graph API.'
      : 'Add the Facebook Page ID you manage. Handles alone cannot be checked through the Graph API.');
  }
  const version = env.META_GRAPH_VERSION || 'v21.0';
  const isInstagram = source.platform === 'instagram';
  const edge = isInstagram ? 'media' : 'posts';
  const fields = isInstagram
    ? 'id,caption,media_type,media_url,permalink,thumbnail_url,timestamp,username,like_count,comments_count'
    : 'id,message,story,permalink_url,full_picture,created_time,shares,reactions.summary(true),comments.summary(true)';
  const url = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(source.accountId)}/${edge}`);
  url.searchParams.set('fields', fields);
  url.searchParams.set('limit', String(Math.min(50, source.maxPostsPerCheck || 10)));
  url.searchParams.set('access_token', env.META_ACCESS_TOKEN);
  const data = await fetchJson(fetchImpl, url);
  return (data.data || []).map(item => normalizePost({
    platform: source.platform,
    externalId: item.id,
    url: item.permalink || item.permalink_url || source.profileUrl,
    title: clampWords(item.caption || item.message || item.story || `${source.platform} post`, 18),
    caption: item.caption || item.message || item.story || '',
    description: item.caption || item.message || item.story || '',
    author: item.username || source.handle || source.name,
    publishedAt: item.timestamp || item.created_time,
    thumbnailUrl: item.thumbnail_url || item.full_picture || '',
    mediaUrl: item.media_url || '',
    metrics: {
      likes: Number(item.like_count || item.reactions?.summary?.total_count || 0),
      comments: Number(item.comments_count || item.comments?.summary?.total_count || 0),
      shares: Number(item.shares?.count || 0),
      mediaType: item.media_type || ''
    },
    raw: { route: 'meta_graph_api', authorizedAccountId: source.accountId }
  }, source));
}

async function fetchTikTokPosts(source, env, fetchImpl) {
  if (!env.TIKTOK_ACCESS_TOKEN) {
    throw new Error('TikTok account checks need TIKTOK_ACCESS_TOKEN from Login Kit/Display API for an authorized account. Third-party account monitoring needs TikTok Research API approval; use manual post URL import instead.');
  }
  const url = new URL('https://open.tiktokapis.com/v2/video/list/');
  url.searchParams.set('fields', 'id,title,video_description,duration,cover_image_url,share_url,create_time,view_count,like_count,comment_count,share_count');
  const data = await fetchJson(fetchImpl, url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.TIKTOK_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ max_count: Math.min(20, source.maxPostsPerCheck || 10) })
  });
  if (data.error?.code && data.error.code !== 'ok') {
    throw new Error(data.error.message || 'TikTok Display API request failed.');
  }
  return (data.data?.videos || []).map(item => normalizePost({
    platform: 'tiktok', externalId: item.id,
    url: item.share_url || `https://www.tiktok.com/@${source.handle}/video/${item.id}`,
    title: item.title || clampWords(item.video_description, 18),
    caption: item.video_description || item.title || '',
    description: item.video_description || '',
    author: source.handle || source.name,
    publishedAt: item.create_time ? new Date(item.create_time * 1000).toISOString() : null,
    thumbnailUrl: item.cover_image_url || '',
    metrics: {
      views: Number(item.view_count || 0), likes: Number(item.like_count || 0),
      comments: Number(item.comment_count || 0), shares: Number(item.share_count || 0),
      durationSeconds: Number(item.duration || 0)
    },
    raw: { route: 'tiktok_display_api', authorizedAccount: true }
  }, source));
}

export async function fetchSourcePosts(source, env = {}, fetchImpl = fetch) {
  let posts;
  if (source.platform === 'youtube') posts = await fetchYouTubePosts(source, env, fetchImpl);
  else if (source.platform === 'facebook' || source.platform === 'instagram') posts = await fetchMetaPosts(source, env, fetchImpl);
  else if (source.platform === 'tiktok') posts = await fetchTikTokPosts(source, env, fetchImpl);
  else throw new Error('Unsupported source platform.');
  return posts.filter(post => postMatchesFilters(post, source))
    .slice(0, Math.max(1, Math.min(50, Number(source.maxPostsPerCheck || 10))));
}

async function oEmbedFor(parsed, env, fetchImpl) {
  let endpoint = '';
  if (parsed.platform === 'youtube') {
    endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(parsed.url)}&format=json`;
  } else if (parsed.platform === 'tiktok') {
    endpoint = `https://www.tiktok.com/oembed?url=${encodeURIComponent(parsed.url)}`;
  } else if (parsed.platform === 'facebook' && env.META_APP_ID && env.META_APP_SECRET) {
    const token = `${env.META_APP_ID}|${env.META_APP_SECRET}`;
    endpoint = `https://graph.facebook.com/v21.0/oembed_post?url=${encodeURIComponent(parsed.url)}&access_token=${encodeURIComponent(token)}`;
  } else if (parsed.platform === 'instagram' && env.META_APP_ID && env.META_APP_SECRET) {
    const token = `${env.META_APP_ID}|${env.META_APP_SECRET}`;
    endpoint = `https://graph.facebook.com/v21.0/instagram_oembed?url=${encodeURIComponent(parsed.url)}&access_token=${encodeURIComponent(token)}`;
  }
  if (!endpoint) return null;
  return fetchJson(fetchImpl, endpoint);
}

export async function fetchManualPost(urlValue, env = {}, fetchImpl = fetch, source = null) {
  const parsed = parsePostUrl(urlValue);
  let embed = null;
  let warning = '';
  try {
    embed = await oEmbedFor(parsed, env, fetchImpl);
  } catch (error) {
    warning = `Metadata lookup failed (${error.message}). Saved from the URL; edit details before approval.`;
  }
  if (!embed && ['facebook', 'instagram'].includes(parsed.platform)) {
    warning = 'Meta oEmbed needs META_APP_ID and META_APP_SECRET. Saved from the URL; edit details before approval.';
  }
  const post = normalizePost({
    platform: parsed.platform,
    externalId: parsed.externalId,
    url: parsed.url,
    title: embed?.title || `${parsed.platform[0].toUpperCase()}${parsed.platform.slice(1)} post ${parsed.externalId}`,
    caption: embed?.title || '',
    description: embed?.title || '',
    author: embed?.author_name || parsed.author,
    thumbnailUrl: embed?.thumbnail_url || '',
    raw: { route: embed ? 'oembed' : 'manual_url', provider: embed?.provider_name || parsed.platform, warning }
  }, source);
  return { post, warning };
}

export function dueSources(sources = [], now = new Date()) {
  return sources.filter(source => source.enabled !== false &&
    (!source.nextCheckAt || new Date(source.nextCheckAt) <= now));
}

export function nextSourceCheck(source, failed = false, now = new Date()) {
  const base = Math.max(15, Number(source.checkIntervalMinutes || 360));
  const failures = failed ? Number(source.failureCount || 0) + 1 : 0;
  const minutes = failed ? Math.min(1440, base * (2 ** Math.min(4, failures))) : base;
  return new Date(now.getTime() + minutes * 60000).toISOString();
}

const topicFromPost = post => clean(post.title || post.caption || 'a surprising fact')
  .replace(/https?:\/\/\S+/g, '').replace(/#\w+/g, '').replace(/\s+/g, ' ').trim();

export function fallbackAiPackage(post, settings = {}) {
  const topic = topicFromPost(post) || 'a surprising fact';
  const topicWords = words(topic).filter(word =>
    !['why', 'how', 'what', 'when', 'where', 'who', 'is', 'are', 'does', 'do', 'did'].includes(word.toLowerCase()));
  const shortTopic = clampWords(topicWords.join(' ') || topic, 4);
  const variant = [...`${post.platform}:${topic}`].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 4;
  const hooks = [
    `What evidence explains ${shortTopic}?`,
    `Why ${shortTopic} matters?`,
    `How to test ${shortTopic}?`,
    `What changed around ${shortTopic}?`
  ];
  const hook = hooks[variant];
  const bodies = [
    'Begin with the observable clue, then follow the mechanism step by step. Separate measured evidence from a creator claim, compare independent records, and keep only details that survive both checks. A new example makes the idea concrete without borrowing another presentation. The final point is earned by proof, not by repeating a viral caption.',
    'Look at the timeline first. What happened before the surprising moment, and what changed afterward? Primary records can anchor the sequence, while an independent source tests the interpretation. That structure creates a different explanation, with fresh visuals and wording. The answer lands when cause, evidence, and consequence finally line up.',
    'Treat the claim like a hypothesis. Identify what would prove it, what would disprove it, and which details are still uncertain. Then build the story around verified observations instead of the source post order. This gives viewers a clear test they can understand. Curiosity stays high because the verdict arrives last.',
    'Start from a familiar object or place, then zoom toward the hidden process. Each scene should answer one small question and raise the next. Independent sources decide which numbers and dates are safe to state. By the end, the topic feels new because the angle, examples, and presentation are original.'
  ];
  let script = `${hook} ${bodies[variant]}`;
  const scriptWords = words(script);
  if (scriptWords.length > 80) script = `${scriptWords.slice(0, 78).join(' ')}.`;
  const scenes = Array.from({ length: 11 }, (_, index) => ({
    number: index + 1,
    seconds: 2.4,
    narration: index === 0 ? hook : `Scene ${index + 1}: explain one verified step in the story.`,
    visualPrompt: `Original stylized illustration for scene ${index + 1} about ${shortTopic}, navy background, off-white shapes, one amber accent, no text, no copied post media.`,
    onScreenText: index === 0 ? 'What really happened?' : index === 5 ? 'Check the evidence' : index === 10 ? 'Facts beat hype' : ''
  }));
  return normalizeAiPackage({
    hook,
    script,
    scenes,
    title: `${hook.replace(/\?$/, '')} | Evidence Check`.slice(0, 100),
    description: `An original, fact-checked look at ${shortTopic}.\nSource post: ${post.url}\n#Shorts #HistoryFacts #ScienceFacts`,
    tags: settings.defaultTags || ['history facts', 'science facts', 'shorts'],
    pinnedComment: settings.pinnedCommentTemplate || 'Which part surprised you most?',
    thumbnailText: 'REAL STORY?',
    factCheckQueries: [`${topic} reliable source`, `${topic} official source`],
    sourcesNeeded: ['One primary or official source', 'One independent reliable source'],
    safetyNotes: ['Local template draft, not AI-generated.', 'Do not reuse the source caption, footage, images, or audio.'],
    sourceAttribution: `Inspired by a ${post.platform} post by ${post.author || 'the source account'}: ${post.url}`
  }, post, settings, 'template');
}

export function normalizeAiPackage(input = {}, post = {}, settings = {}, generatedBy = 'ai') {
  const fallbackScenes = Array.from({ length: 11 }, (_, index) => ({
    number: index + 1, seconds: 2.4,
    narration: index === 0 ? clean(input.hook) : `Explain verified step ${index + 1}.`,
    visualPrompt: `Original stylized illustration, scene ${index + 1}, no text, no copied media.`,
    onScreenText: index === 0 ? 'What really happened?' : ''
  }));
  const scenes = (Array.isArray(input.scenes) && input.scenes.length ? input.scenes : fallbackScenes)
    .slice(0, 12).map((scene, index) => ({
      number: index + 1,
      seconds: Math.max(1, Math.min(3, Number(scene.seconds || 2.4))),
      narration: clean(scene.narration || scene.voice || scene.text),
      visualPrompt: clean(scene.visualPrompt || scene.visual || scene.imagePrompt),
      onScreenText: clampWords(scene.onScreenText || scene.textOverlay || '', 5)
    }));
  while (scenes.length < 10) scenes.push({ ...fallbackScenes[scenes.length], number: scenes.length + 1 });
  const script = clean(input.script);
  const pack = {
    generatedBy,
    hook: clean(input.hook) || scenes[0]?.narration || '',
    script,
    scriptWords: words(script).length,
    scenes,
    visualPrompts: scenes.map(scene => scene.visualPrompt),
    title: clean(input.title || post.title || 'What Really Happened?').slice(0, 100),
    description: clean(input.description),
    tags: list(input.tags).slice(0, 15),
    pinnedComment: clean(input.pinnedComment),
    thumbnailText: clampWords(input.thumbnailText || 'REAL STORY?', 4),
    factCheckQueries: list(input.factCheckQueries),
    sourcesNeeded: list(input.sourcesNeeded),
    safetyNotes: list(input.safetyNotes),
    sourceAttribution: clean(input.sourceAttribution) ||
      `Inspired by a ${post.platform || 'source'} post: ${post.url || ''}`.trim(),
    productionSpec: {
      width: 1080, height: 1920, fps: 30, targetSeconds: Number(settings.targetDurationSeconds || 26),
      sceneCount: scenes.length, maxSceneSeconds: 3, captions: 'Word-by-word, 1-3 words at a time',
      loudnessLufs: -14, visualStyle: settings.watcherVisualStyle || 'Stylized illustration, navy, off-white, one amber accent, no text in images'
    }
  };
  pack.captionSrt = buildSrt(pack);
  pack.warnings = aiSafetyWarnings(pack, post);
  return pack;
}

export function buildSrt(pack) {
  let cursor = 0;
  const stamp = seconds => {
    const ms = Math.round((seconds % 1) * 1000);
    const total = Math.floor(seconds);
    const pad = value => String(value).padStart(2, '0');
    return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)},${String(ms).padStart(3, '0')}`;
  };
  return pack.scenes.map((scene, index) => {
    const start = cursor;
    cursor += scene.seconds;
    return `${index + 1}\n${stamp(start)} --> ${stamp(cursor)}\n${scene.narration || pack.hook}\n`;
  }).join('\n');
}

export function aiSafetyWarnings(pack, post = {}) {
  const text = `${pack.title} ${pack.hook} ${pack.script}`.toLowerCase();
  const warnings = [];
  if (pack.scriptWords < 50 || pack.scriptWords > 80) warnings.push(`Script is ${pack.scriptWords} words; target is 50-80.`);
  if (/\b(cure|diagnose|treatment|invest|guaranteed profit|legal advice|sue|lawyer)\b/.test(text)) {
    warnings.push('Possible health, money, or legal advice. Rewrite as general education or reject.');
  }
  if (/\b(blood|corpse|massacre|torture|graphic)\b/.test(text)) {
    warnings.push('Possible graphic tragedy framing. Do not use suffering for shock.');
  }
  const caption = clean(post.caption).toLowerCase();
  if (caption.length > 80 && text.includes(caption.slice(0, 80))) {
    warnings.push('Script appears to copy source caption text. Rewrite in original words.');
  }
  if (!pack.factCheckQueries.length) warnings.push('Add fact-check queries and two reliable sources before approval.');
  return warnings;
}

export function parseAiJson(text) {
  const cleanText = clean(text).replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const direct = safeJson(cleanText);
  if (direct) return direct;
  const match = cleanText.match(/\{[\s\S]*\}/);
  const parsed = match ? safeJson(match[0]) : null;
  if (!parsed) throw new Error('AI provider did not return valid structured JSON. Try again or use the template draft.');
  return parsed;
}

function aiPrompt(post, settings) {
  return [
    'Create an original English History/Science Facts YouTube Short concept from the topic of this social post.',
    'Do not copy the caption, script, footage, images, audio, or wording. Do not invent facts, dates, or numbers.',
    'Return only JSON with keys: hook, script, scenes, title, description, tags, pinnedComment, thumbnailText, factCheckQueries, sourcesNeeded, safetyNotes, sourceAttribution.',
    'Script must be 50-80 words. Scenes must be 10-12, each seconds <=3, each with narration, visualPrompt, onScreenText <=5 words.',
    `Target duration: ${settings.targetDurationSeconds || 26} seconds. Visual style: ${settings.watcherVisualStyle || 'stylized illustration, no text in images'}.`,
    `Platform: ${post.platform}. Author: ${post.author || 'unknown'}. Post title/caption: ${clampWords(post.caption || post.title, 80)}. URL: ${post.url}.`
  ].join('\n');
}

export async function generateAiPackage(post, settings = {}, env = {}, fetchImpl = fetch) {
  const provider = clean(settings.aiProvider || 'template').toLowerCase();
  if (provider === 'template' || !env.AI_API_KEY) {
    return fallbackAiPackage(post, settings);
  }
  const model = clean(settings.aiModel);
  if (!model) throw new Error('Choose an AI model name in Control Center before generating with AI.');
  const prompt = aiPrompt(post, settings);
  let text = '';
  if (provider === 'gemini') {
    const base = clean(settings.aiBaseUrl) || 'https://generativelanguage.googleapis.com/v1beta';
    const data = await fetchJson(fetchImpl, `${base.replace(/\/$/, '')}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.AI_API_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: Number(settings.aiTemperature ?? 0.7),
          maxOutputTokens: Number(settings.aiMaxTokens || 1600),
          responseMimeType: 'application/json'
        }
      })
    });
    text = data.candidates?.[0]?.content?.parts?.map(part => part.text).join('') || '';
  } else if (provider === 'openai' || provider === 'custom') {
    const base = clean(settings.aiBaseUrl) || 'https://api.openai.com/v1';
    const data = await fetchJson(fetchImpl, `${base.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.AI_API_KEY}` },
      body: JSON.stringify({
        model,
        temperature: Number(settings.aiTemperature ?? 0.7),
        max_tokens: Number(settings.aiMaxTokens || 1600),
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'You create original, fact-checkable short-form video packages and return JSON only.' },
          { role: 'user', content: prompt }
        ]
      })
    });
    text = data.choices?.[0]?.message?.content || '';
  } else {
    throw new Error('AI provider must be template, OpenAI, Gemini, or custom OpenAI-compatible.');
  }
  return normalizeAiPackage(parseAiJson(text), post, settings, provider);
}

export function productionPackage(job, post) {
  return {
    jobId: job.id,
    ownerId: job.ownerId,
    sourcePost: {
      id: post.id, platform: post.platform, url: post.url, author: post.author,
      title: post.title, publishedAt: post.publishedAt
    },
    generatedBy: job.package?.generatedBy || 'template',
    hook: job.package?.hook || '',
    script: job.package?.script || '',
    scenes: job.package?.scenes || [],
    visualPrompts: job.package?.visualPrompts || [],
    captionSrt: job.package?.captionSrt || '',
    metadata: {
      title: job.package?.title || '', description: job.package?.description || '',
      tags: job.package?.tags || [], pinnedComment: job.package?.pinnedComment || '',
      thumbnailText: job.package?.thumbnailText || ''
    },
    factCheck: {
      queries: job.package?.factCheckQueries || [],
      sourcesNeeded: job.package?.sourcesNeeded || [],
      source1: job.source1 || '', source2: job.source2 || '',
      status: job.factCheckStatus || 'not_started'
    },
    safetyNotes: job.package?.safetyNotes || [],
    transformationRules: [
      'Use the third-party post for topic/facts only.',
      'Create a new angle, original script, new visuals, voice, music, captions, thumbnail, and metadata.',
      'Never download, reuse, or closely recreate source footage, images, music, script, thumbnail, or distinctive presentation.',
      'Fact-check from independent reliable sources and pass the copyright similarity gate before approval/upload.'
    ],
    copyright: {
      report: job.copyrightReport || null,
      assets: job.copyrightAssets || {},
      disclaimer: 'Risk check only; no guarantee against claims or Content ID matches.'
    },
    warnings: job.package?.warnings || [],
    sourceAttribution: job.package?.sourceAttribution || '',
    productionSpec: job.package?.productionSpec || {}
  };
}

function renderBase(env) {
  return clean(env.RENDER_WORKER_URL).replace(/\/$/, '');
}

export async function requestRender(job, post, env = {}, fetchImpl = fetch, callbackUrl = '') {
  const base = renderBase(env);
  if (!base) {
    return {
      status: 'render_queued',
      detail: 'No render worker configured. Add RENDER_WORKER_URL and RENDER_WORKER_SECRET in Setup, or attach a rendered MP4 URL manually. Vercel serverless is not a long-running ffmpeg/AI video renderer.'
    };
  }
  const data = await fetchJson(fetchImpl, `${base}/jobs`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(env.RENDER_WORKER_SECRET ? { Authorization: `Bearer ${env.RENDER_WORKER_SECRET}` } : {})
    },
    body: JSON.stringify({ jobId: job.id, ownerId: job.ownerId, callbackUrl, package: productionPackage(job, post) })
  });
  return {
    status: data.fileUrl || data.renderedFileUrl ? 'rendered' : 'rendering',
    externalJobId: data.externalJobId || data.id || '',
    renderedFileUrl: data.fileUrl || data.renderedFileUrl || '',
    detail: data.detail || 'Render worker accepted the job.',
    assetLicences: data.assetLicences || data.copyrightAssets || null
  };
}

export async function pollRender(job, env = {}, fetchImpl = fetch) {
  const base = renderBase(env);
  if (!base) throw new Error('No render worker configured. Add RENDER_WORKER_URL in Setup or attach a rendered MP4 URL manually.');
  if (!job.externalRenderId) throw new Error('This job has no render worker job ID yet. Send it to the render worker first.');
  const data = await fetchJson(fetchImpl, `${base}/jobs/${encodeURIComponent(job.externalRenderId)}`, {
    headers: env.RENDER_WORKER_SECRET ? { Authorization: `Bearer ${env.RENDER_WORKER_SECRET}` } : {}
  });
  const renderedFileUrl = data.fileUrl || data.renderedFileUrl || '';
  const status = renderedFileUrl || data.status === 'rendered' || data.status === 'completed'
    ? 'rendered'
    : data.status === 'failed' ? 'failed'
      : data.status === 'needs_check' ? 'needs_check' : 'rendering';
  return { status, renderedFileUrl, detail: data.detail || data.error || `Render worker status: ${status}.`, assetLicences: data.assetLicences || data.copyrightAssets || null };
}

export function watcherStats(sources = [], posts = [], jobs = []) {
  const byStage = {};
  for (const job of jobs) byStage[job.stage] = (byStage[job.stage] || 0) + 1;
  const nextCheck = sources.filter(s => s.enabled !== false && s.nextCheckAt)
    .map(s => s.nextCheckAt).sort()[0] || null;
  return {
    sources: sources.length,
    enabledSources: sources.filter(s => s.enabled !== false).length,
    posts: posts.length,
    newPosts: posts.filter(p => p.status === 'fetched').length,
    jobs: jobs.length,
    byStage,
    rendered: jobs.filter(j => ['rendered', 'approval', 'scheduled', 'uploaded'].includes(j.stage)).length,
    queuedForRender: jobs.filter(j => ['render_queued', 'rendering'].includes(j.stage)).length,
    copyright: {
      low: jobs.filter(j => j.copyrightReport?.level === 'low').length,
      medium: jobs.filter(j => j.copyrightReport?.level === 'medium').length,
      high: jobs.filter(j => j.copyrightReport?.level === 'high').length,
      blocked: jobs.filter(j => j.copyrightReport?.level === 'blocked').length,
      unchecked: jobs.filter(j => !j.copyrightReport).length
    },
    blockers: [
      ...sources.filter(s => s.lastError).map(s => `${s.platform}: ${s.lastError}`),
      ...jobs.filter(j => ['failed', 'needs_check'].includes(j.stage)).map(j => j.error || `AI job ${j.stage}`),
      ...jobs.filter(j => ['high', 'blocked'].includes(j.copyrightReport?.level))
        .map(j => `Copyright ${j.copyrightReport.level}: ${j.copyrightReport.score}/100. Fix findings before approval.`)
    ].slice(0, 8),
    nextCheckAt: nextCheck
  };
}
