import { fetchAndReadWithTimeout, ProviderHttpError, readResponseBytes, type VideoModelSpec, type VideoProviderConfig } from '@orkas/video-studio-core';
import type { VideoParams } from './video/video.js';

const ORIGINS = new Set(['https://openrouter.ai', 'https://eu.openrouter.ai', 'https://us.openrouter.ai']);
const DEFAULT_VIDEO_MODEL = 'x-ai/grok-imagine-video-1.5-lite';
export const OPENROUTER_DURATION = { min: 1, max: 15 } as const;

export function openRouterEndpoint(config: { base_url?: string; api_key?: string }) {
  if (!config.api_key) throw new Error('Configure an OpenRouter API key.');
  const url = new URL(config.base_url ?? 'https://openrouter.ai/api/v1');
  if (!ORIGINS.has(url.origin) || url.pathname.replace(/\/+$/, '') !== '/api/v1' ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Use an official OpenRouter API address.');
  }
  return {
    base: url.origin + '/api/v1',
    headers: { authorization: `Bearer ${config.api_key}`, 'content-type': 'application/json',
      'HTTP-Referer': 'https://github.com/Orkas-AI/Orkas-VideoStudio', 'X-Title': 'OrkasVideoStudio' },
  };
}

export function openRouterImageReference(raw: string) {
  if (!/^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/]+={0,2}$/i.test(raw)) {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Use a public image URL or a supported image data URL.');
  }
  return { type: 'image_url', image_url: { url: raw } };
}

export function buildOpenRouterCreateRequest(cfg: VideoProviderConfig, params: VideoParams) {
  const { base, headers } = openRouterEndpoint(cfg);
  if (params.operation && params.operation !== 'generate') throw new Error('OpenRouter currently supports the generate operation.');
  if (params.reference_video_urls?.length) throw new Error('OpenRouter generation does not accept reference videos.');
  if (!params.prompt.trim() || params.prompt.length > 20_000) throw new Error('Provide a bounded nonempty video prompt.');
  const { min, max } = OPENROUTER_DURATION;
  if (params.duration !== undefined && (!Number.isInteger(params.duration) || params.duration < min || params.duration > max)) {
    throw new Error(`OpenRouter video duration must be a whole number between ${min} and ${max} seconds.`);
  }
  const first = params.first_frame_url ?? params.image_url;
  const last = params.last_frame_url;
  const references = [...new Set(params.reference_image_urls ?? [])];
  if (last && !first) throw new Error('A last frame needs a first frame.');
  if (first && references.length) throw new Error('Use frame images or generic references for an OpenRouter video.');
  if (references.reduce((total, url) => total + url.length, (first?.length ?? 0) + (last?.length ?? 0)) > 32 * 1024 * 1024) {
    throw new Error('OpenRouter video references exceed the combined size limit.');
  }
  const frameImages = [
    ...(first ? [{ ...openRouterImageReference(first), frame_type: 'first_frame' }] : []),
    ...(last ? [{ ...openRouterImageReference(last), frame_type: 'last_frame' }] : []),
  ];
  return {
    url: base + '/videos', headers,
    body: { model: params.model ?? cfg.model ?? DEFAULT_VIDEO_MODEL, prompt: params.prompt, duration: params.duration,
      resolution: params.resolution, aspect_ratio: params.ratio, generate_audio: params.generate_audio, seed: params.seed,
      ...(frameImages.length ? { frame_images: frameImages } : {}),
      ...(references.length ? { input_references: references.map(openRouterImageReference) } : {}) },
  };
}

function checkedVideoUrl(url: string, base: string, id: string, content: boolean) {
  const parsed = new URL(url);
  const expected = new URL(base + '/videos/' + encodeURIComponent(id) + (content ? '/content' : ''));
  if (parsed.origin !== expected.origin || parsed.pathname !== expected.pathname || parsed.username || parsed.password || parsed.hash) {
    throw new Error('OpenRouter returned a video address outside its configured API.');
  }
  return parsed.href;
}

export function openRouterVideoRequest(params: VideoParams, cfg: VideoProviderConfig) {
  const { url, headers, body } = buildOpenRouterCreateRequest(cfg, params);
  const base = url.slice(0, -'/videos'.length);
  const wanted = { ratio: params.ratio, duration: params.duration, resolution: params.resolution, generateAudio: params.generate_audio };
  let pollUrl: string | undefined;
  return {
    url, headers, body, wanted, native: wanted,
    query: (id: string, response?: Record<string, unknown>) => {
      if (typeof response?.polling_url === 'string') pollUrl = checkedVideoUrl(response.polling_url, base, id, false);
      return { url: pollUrl ?? `${url}/${encodeURIComponent(id)}` };
    },
    state: (response: Record<string, unknown>, id: string) => {
      const state = typeof response.status === 'string' ? response.status : '';
      if (state !== 'completed' && state !== 'succeeded') return { state };
      const unsigned = Array.isArray(response.unsigned_urls) ? response.unsigned_urls[0] : undefined;
      const signed = Array.isArray(response.urls) ? response.urls[0] : undefined;
      return typeof unsigned === 'string'
        ? { state, url: checkedVideoUrl(unsigned, base, id, true), signed: false }
        : { state, url: typeof signed === 'string' ? checkedVideoUrl(signed, base, id, true) : undefined, signed: true };
    },
  };
}

export async function downloadOpenRouterVideo(url: string, headers: Record<string, string>, signed: boolean, signal: AbortSignal | undefined, maxBytes: number) {
  return fetchAndReadWithTimeout(url, {
    method: 'GET', headers: signed ? undefined : headers, signal, redirect: signed ? 'manual' : 'error', timeoutMs: 600_000,
  }, async (response, deadline) => {
    if (response.ok) return readResponseBytes(response, maxBytes, deadline);
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (!signed || ![301, 302, 303, 307, 308].includes(response.status) || !location) throw new ProviderHttpError(response.status);
    return downloadOpenRouterAsset(location, deadline, maxBytes);
  });
}

export async function downloadOpenRouterAsset(raw: string, signal: AbortSignal | undefined, maxBytes: number) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid OpenRouter media download address.');
  return fetchAndReadWithTimeout(url.href, { method: 'GET', redirect: 'error', signal, timeoutMs: 600_000 }, async (response, deadline) => {
    if (!response.ok) { await response.body?.cancel(); throw new ProviderHttpError(response.status); }
    return readResponseBytes(response, maxBytes, deadline);
  });
}

type OpenRouterModel = VideoModelSpec & { durations: number[]; requiresFrame?: boolean };

export async function openRouterVideoModels(cfg: VideoProviderConfig) {
  const { base, headers } = openRouterEndpoint(cfg);
  const data = await fetchAndReadWithTimeout(base + '/videos/models', { headers, redirect: 'error', timeoutMs: 30_000 }, async (response, signal) => {
    if (!response.ok) { await response.body?.cancel(); throw new ProviderHttpError(response.status); }
    return JSON.parse((await readResponseBytes(response, 2 * 1024 * 1024, signal)).toString('utf8')).data as unknown;
  });
  if (!Array.isArray(data)) throw new Error('OpenRouter returned an invalid video model catalog.');
  const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
  const models: OpenRouterModel[] = [];
  for (const row of data) {
    if (!row || typeof row.id !== 'string' ||
        (Array.isArray(row.supported_tasks) && !row.supported_tasks.includes('generate')) ||
        strings(row.required_input_modalities).some(kind => kind !== 'text' && kind !== 'image')) continue;
    const ratios = strings(row.supported_aspect_ratios);
    const resolutions = strings(row.supported_resolutions);
    const durations: number[] = Array.isArray(row.supported_durations)
      ? row.supported_durations.filter((seconds: unknown): seconds is number => typeof seconds === "number" && Number.isInteger(seconds) && seconds >= OPENROUTER_DURATION.min && seconds <= OPENROUTER_DURATION.max)
        .sort((a: number, b: number) => a - b) : [];
    if (!resolutions.length || !ratios.length || !durations.length) continue;
    const frameTypes = strings(row.supported_frame_images);
    const frames = frameTypes.includes('first_frame')
      ? frameTypes.includes('last_frame') ? 'first_last' : 'first'
      : 'none';
    const needsImage = strings(row.required_input_modalities).includes('image');
    if (needsImage && frames === 'none') continue;
    // The catalog advertises exact frame support, but no generic reference count.
    models.push({ id: row.id, name: typeof row.name === 'string' ? row.name : row.id,
      ratios, resolutions, durations, minDuration: durations[0], maxDuration: durations[durations.length - 1],
      frames, images: 0, videos: 0, silent: true, ...(needsImage ? { requiresFrame: true } : {}) });
  }
  const preferred = cfg.model ?? DEFAULT_VIDEO_MODEL;
  return { provider: 'openrouter' as const, model: models.some(row => row.id === preferred) ? preferred : models[0]?.id ?? null, models };
}
