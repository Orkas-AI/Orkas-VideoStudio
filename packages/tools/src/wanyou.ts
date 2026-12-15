import { fetchAndReadWithTimeout, ProviderHttpError, readResponseBytes, type VideoModelSpec, type VideoProviderConfig } from '@orkas/video-studio-core';
import type { VideoParams } from './video/video.js';

const ORIGINS = new Set(['https://lxmone.xyz', 'https://www.lxmone.xyz']);
export const WANYOU_DEFAULT_IMAGE_MODEL = 'gpt-image-2';
export const WANYOU_DEFAULT_VIDEO_MODEL = 'seedance-2.0-fast';
export const WANYOU_DURATION = { min: 4, max: 30 } as const;

const PROTOCOL_B_EXACT = new Set(['minimax-h3-b', 'minimax-h3-c']);
const STANDARD_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];
const STANDARD_RESOLUTIONS = ['480p', '720p', '1080p'];

export function wanyouEndpoint(config: { base_url?: string; api_key?: string }) {
  if (!config.api_key) throw new Error('Configure a WanYou (lxmone.xyz) API key.');
  const url = new URL(config.base_url ?? 'https://lxmone.xyz/v1');
  if (!ORIGINS.has(url.origin) || url.pathname.replace(/\/+$/, '') !== '/v1' ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Use an official WanYou API address (https://lxmone.xyz/v1).');
  }
  const authHeaders = { authorization: `Bearer ${config.api_key}` };
  return {
    origin: url.origin,
    base: url.origin + '/v1',
    authHeaders,
    headers: { ...authHeaders, 'content-type': 'application/json' },
  };
}

export function wanyouImageReference(raw: string): string {
  if (/^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/]+={0,2}$/i.test(raw)) return raw;
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use a public image URL or a supported image data URL.');
  }
  return raw;
}

function isSeedance25(model: string): boolean {
  const m = model.trim().toLowerCase();
  return m.startsWith('seedance2.5') || m.startsWith('seedance-2.5');
}

function isSeedance20(model: string): boolean {
  const m = model.trim().toLowerCase();
  return m.startsWith('seedance-2.0') || m.startsWith('sd2.0-');
}

function isProtocolB(model: string): boolean {
  const m = model.trim().toLowerCase();
  return m.endsWith('-hc') || PROTOCOL_B_EXACT.has(m);
}

function isMiniMaxH3(model: string): boolean {
  const m = model.trim().toLowerCase();
  return m.startsWith('minimax-h3') && !isProtocolB(m);
}

function toSeedance25Asset(raw: string): { category: 'image'; data_base64?: string; url?: string } {
  const match = /^data:image\/(?:png|jpeg|webp);base64,([a-z0-9+/]+={0,2})$/i.exec(raw);
  if (match) return { category: 'image', data_base64: match[1] };
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use a public image URL or a supported image data URL.');
  }
  return { category: 'image', url: raw };
}

function ensureAtImagePrompt(prompt: string, assetCount: number): string {
  const trimmed = prompt.trim();
  if (assetCount <= 0 || /@image\d+\b/i.test(trimmed)) return trimmed;
  return `@image1 ${trimmed}`;
}

export function buildWanyouCreateRequest(cfg: VideoProviderConfig, params: VideoParams) {
  const { base, headers } = wanyouEndpoint(cfg);
  if (params.operation && params.operation !== 'generate') {
    throw new Error('WanYou currently supports the generate operation.');
  }
  if (params.reference_video_urls?.length) {
    throw new Error('WanYou generation currently accepts image references only.');
  }
  if (!params.prompt.trim() || params.prompt.length > 20_000) {
    throw new Error('Provide a bounded nonempty video prompt.');
  }
  const model = (params.model ?? cfg.model ?? WANYOU_DEFAULT_VIDEO_MODEL).trim();
  const maxDur = (isSeedance25(model) || isSeedance20(model)) ? 15 : WANYOU_DURATION.max;
  if (params.duration !== undefined && (!Number.isInteger(params.duration) || params.duration < WANYOU_DURATION.min || params.duration > maxDur)) {
    throw new Error(`WanYou video duration for ${model} must be a whole number between ${WANYOU_DURATION.min} and ${maxDur} seconds.`);
  }
  const first = params.first_frame_url ?? params.image_url;
  const last = params.last_frame_url;
  const references = [...new Set(params.reference_image_urls ?? [])];
  if (last && !first) throw new Error('A last frame needs a first frame.');
  if (references.reduce((total, u) => total + u.length, (first?.length ?? 0) + (last?.length ?? 0)) > 32 * 1024 * 1024) {
    throw new Error('WanYou video references exceed the combined size limit.');
  }

  const validFirst = first ? wanyouImageReference(first) : undefined;
  const validLast = last ? wanyouImageReference(last) : undefined;
  const validRefs = references.map(wanyouImageReference);

  if (isSeedance25(model)) {
    const allRefs = [...(validFirst ? [validFirst] : []), ...(validLast ? [validLast] : []), ...validRefs];
    if (!allRefs.length) {
      throw new Error(`WanYou model ${model} requires at least one reference image or first frame.`);
    }
    const assets = allRefs.map(toSeedance25Asset);
    return {
      url: base + '/videos',
      headers,
      body: {
        model,
        prompt: ensureAtImagePrompt(params.prompt, assets.length),
        duration: params.duration ?? 5,
        size: params.ratio ?? '16:9',
        assets,
      },
    };
  }

  if (isProtocolB(model)) {
    return {
      url: base + '/videos/generations',
      headers,
      body: {
        model,
        prompt: params.prompt,
        duration_seconds: params.duration ?? 5,
        resolution: params.resolution,
        aspect_ratio: params.ratio,
        ...(validFirst ? { first_frame: validFirst } : {}),
        ...(validLast ? { last_frame: validLast } : {}),
        ...(validRefs.length ? { reference_images: validRefs } : {}),
      },
    };
  }

  if (isMiniMaxH3(model)) {
    return {
      url: base + '/videos',
      headers,
      body: {
        model,
        prompt: params.prompt,
        seconds: params.duration ?? 8,
        resolution: params.resolution,
        aspect_ratio: params.ratio,
        generate_audio: params.generate_audio,
        ...(validFirst ? { first_frame: validFirst } : {}),
        ...(validLast ? { last_frame: validLast } : {}),
        ...(validRefs.length ? { reference_images: validRefs } : {}),
      },
    };
  }

  return {
    url: base + '/videos',
    headers,
    body: {
      model,
      prompt: params.prompt,
      duration: params.duration ?? 5,
      resolution: params.resolution,
      aspect_ratio: params.ratio,
      generate_audio: params.generate_audio,
      seed: params.seed,
      ...(validFirst ? { first_frame: validFirst } : {}),
      ...(validLast ? { last_frame: validLast } : {}),
      ...(validRefs.length ? { reference_images: validRefs } : {}),
    },
  };
}

function firstNonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value)) {
    return value.find((item): item is string => typeof item === 'string' && item.trim().length > 0)?.trim();
  }
  return undefined;
}

function checkedExternalHttpsUrl(raw: string): string {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('WanYou returned an invalid media download address.');
  }
  return parsed.href;
}

export function wanyouVideoRequest(params: VideoParams, cfg: VideoProviderConfig) {
  const { base } = wanyouEndpoint(cfg);
  const { url, headers, body } = buildWanyouCreateRequest(cfg, params);
  const wanted = { ratio: params.ratio, duration: params.duration, resolution: params.resolution, generateAudio: params.generate_audio };
  return {
    url,
    headers,
    body,
    wanted,
    native: wanted,
    query: (id: string) => ({ url: `${base}/videos/${encodeURIComponent(id)}` }),
    state: (response: Record<string, unknown>, id: string) => {
      const state = typeof response.status === 'string' ? response.status : '';
      if (!['completed', 'succeeded', 'success'].includes(state.toLowerCase())) return { state };
      const meta = response.metadata && typeof response.metadata === 'object' && !Array.isArray(response.metadata)
        ? response.metadata as Record<string, unknown>
        : {};
      const direct = firstNonEmptyString(meta.direct_url)
        ?? firstNonEmptyString(meta.video_url)
        ?? firstNonEmptyString(meta.url)
        ?? firstNonEmptyString(response.video_url)
        ?? firstNonEmptyString(response.url)
        ?? firstNonEmptyString(response.urls);
      if (direct) {
        const parsed = new URL(direct);
        const sameOriginApi = parsed.origin === new URL(base).origin && parsed.pathname.startsWith('/v1/videos/');
        return { state, url: checkedExternalHttpsUrl(direct), signed: !sameOriginApi };
      }
      return { state, url: `${base}/videos/${encodeURIComponent(id)}/content`, signed: false };
    },
  };
}

export async function downloadWanyouAsset(raw: string, signal: AbortSignal | undefined, maxBytes: number) {
  const url = checkedExternalHttpsUrl(raw);
  return fetchAndReadWithTimeout(url, { method: 'GET', redirect: 'error', signal, timeoutMs: 600_000 }, async (response, deadline) => {
    if (!response.ok) { await response.body?.cancel(); throw new ProviderHttpError(response.status); }
    return readResponseBytes(response, maxBytes, deadline);
  });
}

export async function downloadWanyouVideo(
  url: string,
  headers: Record<string, string>,
  signed: boolean,
  signal: AbortSignal | undefined,
  maxBytes: number,
) {
  if (signed) return downloadWanyouAsset(url, signal, maxBytes);
  const parsed = new URL(url);
  if (!ORIGINS.has(parsed.origin) || !parsed.pathname.startsWith('/v1/videos/') || parsed.username || parsed.password) {
    throw new Error('WanYou authenticated video download must target the configured WanYou API origin.');
  }
  return fetchAndReadWithTimeout(parsed.href, {
    method: 'GET',
    headers: { authorization: headers.authorization ?? headers.Authorization ?? '' },
    signal,
    redirect: 'manual',
    timeoutMs: 600_000,
  }, async (response, deadline) => {
    if (response.ok) return readResponseBytes(response, maxBytes, deadline);
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) throw new ProviderHttpError(response.status);
    return downloadWanyouAsset(location, deadline, maxBytes);
  });
}

type WanyouModel = VideoModelSpec & { durations: number[]; requiresFrame?: boolean };

function inferWanyouVideoSpec(id: string, name: string): WanyouModel {
  const lower = id.toLowerCase();
  if (isSeedance25(lower)) {
    const durations = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    return {
      id, name, ratios: STANDARD_RATIOS,
      resolutions: lower.includes('480') ? ['480p'] : ['720p'],
      durations, minDuration: 4, maxDuration: 15,
      frames: 'first', images: 4, videos: 0, silent: true, requiresFrame: true,
    };
  }
  if (lower.startsWith('minimax-h3-')) {
    const match = /(\d+)s$/.exec(lower);
    const fixed = match ? Number(match[1]) : undefined;
    const durations = fixed ? [fixed] : [6, 8, 10, 15];
    return {
      id, name, ratios: STANDARD_RATIOS, resolutions: ['720p', '1080p'],
      durations, minDuration: durations[0]!, maxDuration: durations[durations.length - 1]!,
      frames: 'first_last', images: 4, videos: 0, silent: true,
    };
  }
  const durations = isSeedance20(lower) ? [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] : [5, 8, 10, 15];
  return {
    id, name, ratios: STANDARD_RATIOS, resolutions: STANDARD_RESOLUTIONS,
    durations, minDuration: durations[0]!, maxDuration: durations[durations.length - 1]!,
    frames: 'first_last', images: 4, videos: 0, silent: true,
  };
}

/** Query WanYou's zero-auth live model catalog and return currently available video models. */
export async function wanyouVideoModels(cfg: VideoProviderConfig, signal?: AbortSignal) {
  const base = new URL(cfg.base_url ?? 'https://lxmone.xyz/v1');
  if (!ORIGINS.has(base.origin) || base.pathname.replace(/\/+$/, '') !== '/v1' ||
      base.username || base.password || base.search || base.hash) {
    throw new Error('Use an official WanYou API address (https://lxmone.xyz/v1).');
  }
  const catalogUrl = base.origin + '/api/v1/docs/model-catalog';
  const payload = await fetchAndReadWithTimeout(catalogUrl, { redirect: 'error', signal, timeoutMs: 30_000 }, async (response, deadline) => {
    if (!response.ok) { await response.body?.cancel(); throw new ProviderHttpError(response.status); }
    return JSON.parse((await readResponseBytes(response, 2 * 1024 * 1024, deadline)).toString('utf8')) as unknown;
  });
  const rows = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as Record<string, unknown>).models)
      ? (payload as Record<string, unknown>).models as unknown[]
      : payload && typeof payload === 'object' && Array.isArray((payload as Record<string, unknown>).data)
        ? (payload as Record<string, unknown>).data as unknown[]
        : null;
  if (!rows) throw new Error('WanYou returned an invalid video model catalog.');
  const models: WanyouModel[] = [];
  for (const item of rows) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    if (row.available !== true) continue;
    if (String(row.purpose ?? '').trim().toLowerCase() !== 'video') continue;
    const id = typeof row.id === 'string' ? row.id.trim() : typeof row.model === 'string' ? row.model.trim() : '';
    if (!id) continue;
    const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : id;
    models.push(inferWanyouVideoSpec(id, name));
  }
  const preferred = cfg.model ?? WANYOU_DEFAULT_VIDEO_MODEL;
  return {
    provider: 'wanyou' as const,
    model: models.some(row => row.id === preferred) ? preferred : models[0]?.id ?? null,
    models,
  };
}
