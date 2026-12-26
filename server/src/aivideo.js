// AI video generation providers + bulk schedule plan helpers.
// A provider turns the AI package (script/scenes) into a NEW original video
// file. No key = no generation; callers wait, never fake a video.
import { zonedLocalToUtc } from './utils.js';

export const AI_VIDEO_SECRET_KEYS = ['AI_VIDEO_API_KEY', 'AI_VIDEO_BASE_URL'];
export const AI_VIDEO_PROVIDERS = ['runway', 'luma', 'kling', 'custom'];

const clean = value => String(value || '').trim();

export function aiVideoConfig(settings = {}, resolved = {}) {
  const provider = clean(settings.aiVideoProvider).toLowerCase();
  const apiKey = clean(resolved.AI_VIDEO_API_KEY);
  const baseUrl = clean(resolved.AI_VIDEO_BASE_URL).replace(/\/+$/, '');
  const model = clean(settings.aiVideoModel);
  const configured = Boolean(apiKey && AI_VIDEO_PROVIDERS.includes(provider) &&
    (provider !== 'custom' || baseUrl));
  return { provider, apiKey, baseUrl, model, configured };
}

// Step 3 route: Muse extension (default) or an AI provider API.
// Legacy settings with a provider already chosen keep using that provider.
export function resolveGenerationRoute(settings = {}, resolved = {}) {
  const route = clean(settings.generationRoute).toLowerCase();
  if (route === 'ai_api' || route === 'extension') return route;
  return aiVideoConfig(settings, resolved).configured ? 'ai_api' : 'extension';
}
export function generationRouteInfo(settings = {}, resolved = {}, extensionConnected = false) {
  const route = resolveGenerationRoute(settings, resolved);
  const config = aiVideoConfig(settings, resolved);
  return {
    route,
    label: route === 'extension' ? 'Muse extension' : `AI API (${config.provider || 'choose provider'})`,
    provider: config.provider, model: config.model,
    aiApiConfigured: config.configured, extensionConnected: Boolean(extensionConnected),
    ready: route === 'extension' ? Boolean(extensionConnected) : config.configured,
    waitReason: route === 'extension'
      ? (extensionConnected ? '' : 'Connect the Muse extension in Setup.')
      : aiVideoWaitReason(settings, resolved)
  };
}

export function aiVideoWaitReason(settings = {}, resolved = {}) {
  const { provider, apiKey, baseUrl } = aiVideoConfig(settings, resolved);
  if (!provider) return 'Add AI video key in Setup and choose a provider.';
  if (!apiKey) return 'Add AI video key in Setup.';
  if (provider === 'custom' && !baseUrl) return 'Add AI video base URL in Setup.';
  return '';
}

// One prompt for the whole Short: original visuals from the package scenes.
export function buildVideoPrompt(pack = {}, sourceSeo = {}) {
  const scenes = Array.isArray(pack.scenes) ? pack.scenes : [];
  const visual = scenes.map(scene => clean(scene.visual || scene.prompt || scene.description))
    .filter(Boolean).slice(0, 6).join(' Then: ');
  const parts = [
    'Vertical 9:16 short video, stylized illustration, navy background, off-white shapes, one amber accent, no text in the video.',
    clean(pack.hook) && `Opening idea: ${clean(pack.hook)}`,
    visual && `Scenes: ${visual}`,
    clean(pack.script) && `Narration script: ${clean(pack.script).slice(0, 600)}`,
    'Original visuals only. Do not copy any reference video, logo, person, or watermark.'
  ].filter(Boolean);
  return parts.join(' ').slice(0, 4000);
}

const providerRequest = (config, prompt, durationSeconds) => {
  const duration = Math.max(5, Math.min(30, Math.round(durationSeconds) || 10));
  const auth = { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' };
  switch (config.provider) {
    case 'runway':
      return {
        submitUrl: 'https://api.dev.runwayml.com/v1/text_to_video',
        pollUrl: id => `https://api.dev.runwayml.com/v1/tasks/${encodeURIComponent(id)}`,
        headers: { ...auth, 'X-Runway-Version': '2024-11-06' },
        body: { model: config.model || 'gen4_turbo', promptText: prompt, ratio: '720:1280', duration }
      };
    case 'luma':
      return {
        submitUrl: 'https://api.lumalabs.ai/dream-machine/v1/generations',
        pollUrl: id => `https://api.lumalabs.ai/dream-machine/v1/generations/${encodeURIComponent(id)}`,
        headers: auth,
        body: { prompt, aspect_ratio: '9:16', ...(config.model ? { model: config.model } : {}) }
      };
    case 'kling': {
      const base = config.baseUrl || 'https://api.klingai.com';
      return {
        submitUrl: `${base}/v1/videos/text2video`,
        pollUrl: id => `${base}/v1/videos/text2video/${encodeURIComponent(id)}`,
        headers: auth,
        body: { model_name: config.model || 'kling-v2-master', prompt, aspect_ratio: '9:16', duration: String(duration) }
      };
    }
    default: // custom OpenAI-compatible video endpoint
      return {
        submitUrl: `${config.baseUrl}/videos`,
        pollUrl: id => `${config.baseUrl}/videos/${encodeURIComponent(id)}`,
        headers: auth,
        body: { model: config.model || 'video', prompt, aspect_ratio: '9:16', duration }
      };
  }
};

const pickId = data => clean(data?.id || data?.task_id || data?.data?.task_id || data?.data?.id);
const pickVideoUrl = data => clean(
  (Array.isArray(data?.output) ? data.output[0] : '') ||
  data?.assets?.video || data?.video_url || data?.url ||
  data?.data?.task_result?.videos?.[0]?.url ||
  data?.data?.video_url || data?.data?.url || '');
const pickStatus = data => clean(
  data?.status || data?.state || data?.data?.task_status || data?.data?.status).toLowerCase();

async function providerFetch(fetchImpl, url, options) {
  const response = await fetchImpl(url, options);
  const text = await response.text().catch(() => '');
  let data = null;
  try { data = JSON.parse(text); } catch { /* non-JSON error body */ }
  if (!response.ok) {
    const message = clean(data?.error?.message || data?.message || text).slice(0, 200);
    throw Object.assign(new Error(`AI video provider error ${response.status}${message ? `: ${message}` : ''}`),
      { status: response.status === 401 || response.status === 403 ? 423 : 502 });
  }
  return data || {};
}

// Submit one generation job. Returns { externalId, status, videoUrl, detail }.
export async function submitAiVideo({ settings, resolved, pack, sourceSeo, fetchImpl = fetch }) {
  const config = aiVideoConfig(settings, resolved);
  if (!config.configured) throw Object.assign(new Error(aiVideoWaitReason(settings, resolved)), { status: 423 });
  const prompt = buildVideoPrompt(pack, sourceSeo);
  const request = providerRequest(config, prompt, pack?.targetSeconds || sourceSeo?.durationSeconds);
  const data = await providerFetch(fetchImpl, request.submitUrl, {
    method: 'POST', headers: request.headers, body: JSON.stringify(request.body)
  });
  const externalId = pickId(data);
  const videoUrl = pickVideoUrl(data);
  if (!externalId && !videoUrl) throw new Error('AI video provider returned no job id.');
  return {
    provider: config.provider, externalId,
    status: videoUrl ? 'completed' : 'processing', videoUrl,
    detail: videoUrl ? 'AI video generated.' : 'AI video is generating.'
  };
}

// Poll one generation job. Status: processing | completed | failed.
export async function pollAiVideo({ settings, resolved, externalId, fetchImpl = fetch }) {
  const config = aiVideoConfig(settings, resolved);
  if (!config.configured) throw Object.assign(new Error(aiVideoWaitReason(settings, resolved)), { status: 423 });
  if (!clean(externalId)) throw new Error('No AI video job id to poll.');
  const request = providerRequest(config, '', 10);
  const data = await providerFetch(fetchImpl, request.pollUrl(clean(externalId)), {
    method: 'GET', headers: request.headers
  });
  const status = pickStatus(data);
  const videoUrl = pickVideoUrl(data);
  if (videoUrl && ['succeeded', 'success', 'completed', 'complete', 'succeed', ''].includes(status)) {
    return { provider: config.provider, externalId, status: 'completed', videoUrl, detail: 'AI video generated.' };
  }
  if (['failed', 'failure', 'error', 'cancelled', 'canceled'].includes(status)) {
    return {
      provider: config.provider, externalId, status: 'failed', videoUrl: '',
      detail: clean(data?.failure || data?.error?.message || data?.data?.task_status_msg) ||
        'AI video generation failed.'
    };
  }
  return { provider: config.provider, externalId, status: 'processing', videoUrl: '', detail: 'AI video is generating.' };
}

// Bulk schedule plan: oldest-first items get slots from startDate, perDay
// posts at the given local times in the given timezone. Past slots move to
// the next day so nothing is scheduled in the past.
export function planSlots({ count, startDate, perDay, times, timezone = 'Asia/Karachi', now = new Date() }) {
  const total = Math.max(0, Math.min(1000, Math.round(Number(count) || 0)));
  const per = Math.max(1, Math.min(10, Math.round(Number(perDay) || 1)));
  const cleanTimes = (Array.isArray(times) ? times : String(times || '').split(','))
    .map(clean).filter(time => /^([01]\d|2[0-3]):[0-5]\d$/.test(time));
  const dayTimes = (cleanTimes.length ? cleanTimes : ['19:00']).slice(0, per);
  while (dayTimes.length < per) {
    const [hour, minute] = dayTimes[dayTimes.length - 1].split(':').map(Number);
    const next = (hour * 60 + minute + 120) % (24 * 60);
    dayTimes.push(`${String(Math.floor(next / 60)).padStart(2, '0')}:${String(next % 60).padStart(2, '0')}`);
  }
  dayTimes.sort();
  let day = clean(startDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    day = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(now);
  }
  const slots = [];
  let cursor = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(cursor.getTime())) throw new Error('Start date must use YYYY-MM-DD.');
  while (slots.length < total) {
    const dateText = cursor.toISOString().slice(0, 10);
    for (const time of dayTimes) {
      if (slots.length >= total) break;
      const slot = zonedLocalToUtc(`${dateText}T${time}`, timezone);
      if (slot.getTime() > now.getTime() + 60 * 1000) slots.push(slot.toISOString());
    }
    cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000);
  }
  return slots;
}
