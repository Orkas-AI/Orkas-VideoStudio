import { fetchAndReadWithTimeout, parseProviderJson, ProviderHttpError, readResponseBytes, type ImageProviderConfig, type VideoModelSpec, type VideoProviderConfig } from '@orkas/video-studio-core';
import type { VideoParams } from './video/video.js';

/**
 * ImagineArt (https://platform.imagine.art/docs) is an asynchronous
 * submit-and-poll API: POST /image/generate or /video/generate returns 202
 * with a generation id, and GET /generations/{id}/status ends in
 * `completed` (signed output URLs) or `failed` (credits refunded).
 *
 * The catalog is the contract. Each model declares its own inputs and any
 * undeclared field is a 400, and the declarations differ in ways a static
 * table would get wrong within a release: resolution casing (`720P` for
 * Seedance, `720p` for Kling 4.x), which models take `generate_audio` at
 * all, frames and references living on separate `-frames` / `-references`
 * model ids. So requests are built from the live `GET /models` schema for
 * the selected model, the same way the OpenRouter adapter reads its live
 * catalog, and only declared inputs are ever sent.
 */
export const IMAGINEART_DEFAULT_IMAGE_MODEL = 'imagineart-2.0';
export const IMAGINEART_DEFAULT_IMAGE_EDIT_MODEL = 'imagineart-2.0-edit';
export const IMAGINEART_DEFAULT_VIDEO_MODEL = 'seedance-2.0';
export const IMAGINEART_DEFAULT_VIDEO_FRAMES_MODEL = 'seedance-2.0-frames';
export const IMAGINEART_DEFAULT_VIDEO_REFERENCES_MODEL = 'seedance-2.0-references';
export const IMAGINEART_DURATION = { min: 2, max: 45 } as const;

const DEFAULT_BASE = 'https://api.imagine.art/v1';

export function imagineArtEndpoint(config: { base_url?: string; api_key?: string }) {
  if (!config.api_key) throw new Error('Configure an ImagineArt API key (IMAGINE_API_KEY).');
  const url = new URL(config.base_url ?? DEFAULT_BASE);
  if (url.origin !== 'https://api.imagine.art' || url.pathname.replace(/\/+$/, '') !== '/v1' ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Use the official ImagineArt API address https://api.imagine.art/v1.');
  }
  return {
    base: DEFAULT_BASE,
    headers: { authorization: `Bearer ${config.api_key}`, 'content-type': 'application/json' },
  };
}

type ImagineArtEndpoint = ReturnType<typeof imagineArtEndpoint>;

/** One ImagineArt JSON call; successful responses wrap their payload in `data`. */
export async function imagineArtJson(endpoint: ImagineArtEndpoint, path: string, options: {
  body?: Record<string, unknown>;
  signal?: AbortSignal;
  maxBytes?: number;
  timeoutMs?: number;
} = {}): Promise<Record<string, unknown>> {
  const { body, signal, maxBytes = 1024 * 1024, timeoutMs = body ? 60_000 : 30_000 } = options;
  return fetchAndReadWithTimeout(endpoint.base + path, {
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    headers: endpoint.headers,
    redirect: 'error', signal, timeoutMs,
  }, async (response, bounded) => {
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 402) throw new ProviderHttpError(402, 'Insufficient ImagineArt credits');
      throw new ProviderHttpError(response.status);
    }
    const result = parseProviderJson(response.status, (await readResponseBytes(response, maxBytes, bounded)).toString('utf8'));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid ImagineArt response.');
    const data = (result as Record<string, unknown>).data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid ImagineArt response.');
    return data as Record<string, unknown>;
  });
}

export interface ImagineArtModelInput {
  name: string;
  kind: string;
  required?: boolean;
  values?: unknown[];
  min?: number | null;
  max?: number | null;
  max_length?: number | null;
  max_items?: number | null;
}

export interface ImagineArtModel {
  id: string;
  type: string;
  inputs: ImagineArtModelInput[];
}

/** The full catalog for this key, following cursor pagination (62 public models today). */
export async function imagineArtCatalog(endpoint: ImagineArtEndpoint, signal?: AbortSignal): Promise<ImagineArtModel[]> {
  const models: ImagineArtModel[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const path = '/models?limit=100' + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const data = await fetchAndReadWithTimeout(endpoint.base + path, {
      headers: endpoint.headers, redirect: 'error', signal, timeoutMs: 30_000,
    }, async (response, bounded) => {
      if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new ProviderHttpError(response.status); }
      return parseProviderJson(response.status, (await readResponseBytes(response, 4 * 1024 * 1024, bounded)).toString('utf8')) as Record<string, unknown>;
    });
    if (!Array.isArray(data.data)) throw new Error('ImagineArt returned an invalid model catalog.');
    for (const row of data.data as Record<string, unknown>[]) {
      if (row && typeof row.id === 'string' && typeof row.type === 'string' && Array.isArray(row.inputs)) {
        models.push(row as unknown as ImagineArtModel);
      }
    }
    const pagination = data.pagination as Record<string, unknown> | undefined;
    cursor = pagination?.has_more === true && typeof pagination.next_cursor === 'string' ? pagination.next_cursor : undefined;
    if (!cursor) return models;
  }
  throw new Error('ImagineArt returned an invalid model catalog.');
}

function catalogModel(catalog: ImagineArtModel[], id: string, type: 'image' | 'video'): ImagineArtModel {
  const model = catalog.find(row => row.id === id && row.type === type);
  if (!model) {
    throw new Error(`ImagineArt has no ${type} model "${id}" for this key; pick one from GET https://api.imagine.art/v1/models.`);
  }
  return model;
}

function input(model: ImagineArtModel, name: string): ImagineArtModelInput | undefined {
  return model.inputs.find(row => row.name === name);
}

/** The catalog spelling of an enum value, matched case-insensitively (`720p` -> `720P`). */
function enumValue(spec: ImagineArtModelInput, wanted: string, label: string, model: string): string {
  const values = (spec.values ?? []).filter((value): value is string => typeof value === 'string');
  const match = values.find(value => value.toLowerCase() === wanted.toLowerCase());
  if (!match) throw new Error(`ImagineArt model "${model}" supports ${label} ${values.join(', ')}, not ${wanted}.`);
  return match;
}

function checkPrompt(model: ImagineArtModel, prompt: string): void {
  const spec = input(model, 'prompt');
  if (spec?.required && !prompt.trim()) throw new Error(`ImagineArt model "${model.id}" needs a prompt.`);
  if (spec?.max_length && prompt.length > spec.max_length) {
    throw new Error(`ImagineArt model "${model.id}" takes a prompt of at most ${spec.max_length} characters; shorten it rather than losing the end.`);
  }
}

/** URL inputs must be public https URLs without credentials, at most 2,048 characters. */
export function imagineArtPublicUrl(raw: string, label: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(`Use a public https URL for the ImagineArt ${label}.`); }
  if (url.protocol !== 'https:' || url.username || url.password || raw.length > 2048) {
    throw new Error(`Use a public https URL for the ImagineArt ${label}.`);
  }
  return raw;
}

/** Signed output URLs download without the API key, and never follow a redirect with it. */
export async function downloadImagineArtAsset(raw: string, signal: AbortSignal | undefined, maxBytes: number) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid ImagineArt media download address.');
  return fetchAndReadWithTimeout(url.href, { method: 'GET', redirect: 'error', signal, timeoutMs: 600_000 }, async (response, bounded) => {
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new ProviderHttpError(response.status); }
    return readResponseBytes(response, maxBytes, bounded);
  });
}

/**
 * Local references cannot ride along as data URIs: ImagineArt URL inputs
 * must be public https. Upload the bytes as an asset (create, PUT to the
 * signed storage URL without the API key, wait until processed) and pass
 * the served asset URL instead.
 */
export async function uploadImagineArtAsset(endpoint: ImagineArtEndpoint, bytes: Buffer, contentType: string, signal?: AbortSignal): Promise<string> {
  const created = await imagineArtJson(endpoint, '/assets/files/uploads', {
    body: { content_type: contentType, content_length: bytes.byteLength }, signal,
  });
  const id = created.id, uploadUrl = created.upload_url;
  if (typeof id !== 'string' || !id || typeof uploadUrl !== 'string') throw new Error('ImagineArt did not return an asset upload.');
  const target = new URL(uploadUrl);
  if (target.protocol !== 'https:' || target.username || target.password) throw new Error('Invalid ImagineArt asset upload address.');
  await fetchAndReadWithTimeout(target.href, {
    method: 'PUT', headers: { 'content-type': contentType }, body: new Uint8Array(bytes),
    redirect: 'error', signal, timeoutMs: 600_000,
  }, async (response) => {
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new ProviderHttpError(response.status); }
    await response.body?.cancel().catch(() => {});
  });
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      const status = await imagineArtJson(endpoint, `/assets/files/${encodeURIComponent(id)}/status`, { signal });
      if (status.status === 'finished') return `https://asset.imagine.art/processed/${encodeURIComponent(id)}`;
      if (status.status === 'error') throw new Error('ImagineArt could not process the uploaded reference.');
    } catch (error) {
      // The status read can briefly answer 500 while the file is processing.
      if (!(error instanceof ProviderHttpError && error.status >= 500)) throw error;
    }
    if (Date.now() >= deadline) throw new Error('ImagineArt is still processing the uploaded reference; try again shortly.');
    await new Promise<void>((done, reject) => {
      const timer = setTimeout(done, 2_000);
      signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
  }
}

/** A Studio local reference arrives as a data URI; anything else must already be public https. */
async function resolveImagineArtUrl(endpoint: ImagineArtEndpoint, raw: string, label: string, signal?: AbortSignal): Promise<string> {
  const match = /^data:(image\/(?:png|jpeg|webp)|video\/mp4);base64,([A-Za-z0-9+/]*={0,2})$/.exec(raw);
  if (!match) return imagineArtPublicUrl(raw, label);
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.byteLength > 100 * 1024 * 1024 || bytes.toString('base64') !== match[2]) {
    throw new Error(`The ImagineArt ${label} is invalid or over the 100 MB upload limit.`);
  }
  return uploadImagineArtAsset(endpoint, bytes, match[1], signal);
}

// --- image -----------------------------------------------------------------

export function imagineArtImageModel(cfg: ImageProviderConfig, params: { model?: string }, referenceCount: number): string {
  return params.model ?? cfg.model ?? (referenceCount ? IMAGINEART_DEFAULT_IMAGE_EDIT_MODEL : IMAGINEART_DEFAULT_IMAGE_MODEL);
}

/** Aspect ratio nearest the requested pixel size, from the values this model declares. */
function aspectForSize(spec: ImagineArtModelInput, size: string | undefined): string | undefined {
  if (!size) return undefined;
  const match = /^(\d+)x(\d+)$/.exec(size.trim());
  if (!match) throw new Error(`ImagineArt image size must look like 1024x1024, not "${size}".`);
  const wanted = Number(match[1]) / Number(match[2]);
  const ratios = (spec.values ?? []).filter((value): value is string => typeof value === 'string' && /^\d+:\d+$/.test(value));
  if (!ratios.length) return undefined;
  return ratios.reduce((best, value) => {
    const [w, h] = value.split(':').map(Number);
    const [bw, bh] = best.split(':').map(Number);
    return Math.abs(Math.log(w / h / wanted)) < Math.abs(Math.log(bw / bh / wanted)) ? value : best;
  });
}

export function buildImagineArtImageRequest(
  cfg: ImageProviderConfig,
  params: { model?: string; size?: string },
  prompt: string,
  imageUrls: string[],
  catalog: ImagineArtModel[],
) {
  const endpoint = imagineArtEndpoint(cfg);
  const model = catalogModel(catalog, imagineArtImageModel(cfg, params, imageUrls.length), 'image');
  checkPrompt(model, prompt);
  const body: Record<string, unknown> = { prompt };
  const urls = input(model, 'image_urls');
  if (imageUrls.length && !urls) {
    throw new Error(`ImagineArt model "${model.id}" takes no reference images; use an "-edit" model such as ${IMAGINEART_DEFAULT_IMAGE_EDIT_MODEL}.`);
  }
  if (urls?.required && !imageUrls.length) {
    throw new Error(`ImagineArt model "${model.id}" needs at least one reference image.`);
  }
  if (urls?.max_items && imageUrls.length > urls.max_items) {
    throw new Error(`ImagineArt model "${model.id}" takes at most ${urls.max_items} reference images.`);
  }
  if (imageUrls.length) body.image_urls = imageUrls;
  const aspect = input(model, 'aspect_ratio');
  if (aspect) {
    const value = aspectForSize(aspect, params.size);
    if (value) body.aspect_ratio = value;
  }
  const resolution = input(model, 'resolution');
  if (resolution && params.size) {
    const longEdge = Math.max(...params.size.split('x').map(Number));
    const wanted = longEdge > 3072 ? '4k' : longEdge > 1536 ? '2k' : '1k';
    const values = (resolution.values ?? []).filter((value): value is string => typeof value === 'string');
    const match = values.find(value => value.toLowerCase() === wanted);
    if (match) body.resolution = match;
  }
  return { url: endpoint.base + '/image/generate', headers: endpoint.headers, body: { model: model.id, input: body } };
}

// --- video -----------------------------------------------------------------

export function imagineArtVideoModel(cfg: VideoProviderConfig, params: VideoParams): string {
  const first = params.first_frame_url ?? params.image_url;
  const references = params.reference_image_urls?.length || params.reference_video_urls?.length;
  return params.model ?? cfg.model ??
    (first ? IMAGINEART_DEFAULT_VIDEO_FRAMES_MODEL
      : references ? IMAGINEART_DEFAULT_VIDEO_REFERENCES_MODEL
      : IMAGINEART_DEFAULT_VIDEO_MODEL);
}

export interface ImagineArtVideoUrls {
  first?: string;
  last?: string;
  referenceImages: string[];
  referenceVideos: string[];
}

export function buildImagineArtCreateRequest(
  cfg: VideoProviderConfig,
  params: VideoParams,
  urls: ImagineArtVideoUrls,
  catalog: ImagineArtModel[],
) {
  const endpoint = imagineArtEndpoint(cfg);
  if (params.operation && params.operation !== 'generate') throw new Error('ImagineArt currently supports the generate operation.');
  const model = catalogModel(catalog, params.model ?? cfg.model ??
    (urls.first ? IMAGINEART_DEFAULT_VIDEO_FRAMES_MODEL
      : urls.referenceImages.length || urls.referenceVideos.length ? IMAGINEART_DEFAULT_VIDEO_REFERENCES_MODEL
      : IMAGINEART_DEFAULT_VIDEO_MODEL), 'video');
  checkPrompt(model, params.prompt);
  const body: Record<string, unknown> = {};
  if (params.prompt.trim()) body.prompt = params.prompt;

  if (urls.first && !input(model, 'image_url')) {
    throw new Error(`ImagineArt model "${model.id}" takes no first frame; frames live on a separate model such as ${IMAGINEART_DEFAULT_VIDEO_FRAMES_MODEL}.`);
  }
  if (input(model, 'image_url')?.required && !urls.first) {
    throw new Error(`ImagineArt model "${model.id}" needs a first-frame image_url.`);
  }
  if (urls.first) body.image_url = urls.first;
  if (urls.last && !urls.first) throw new Error('A last frame needs a first frame.');
  if (urls.last && !input(model, 'end_image_url')) {
    throw new Error(`ImagineArt model "${model.id}" takes no last frame.`);
  }
  if (urls.last) body.end_image_url = urls.last;

  const referenceImages = input(model, 'reference_image_urls');
  if (urls.referenceImages.length && !referenceImages) {
    throw new Error(`ImagineArt model "${model.id}" takes no reference images; references live on a separate model such as ${IMAGINEART_DEFAULT_VIDEO_REFERENCES_MODEL}.`);
  }
  if (referenceImages?.required && !urls.referenceImages.length) {
    throw new Error(`ImagineArt model "${model.id}" needs at least one reference image.`);
  }
  if (referenceImages?.max_items && urls.referenceImages.length > referenceImages.max_items) {
    throw new Error(`ImagineArt model "${model.id}" takes at most ${referenceImages.max_items} reference images.`);
  }
  if (urls.referenceImages.length) body.reference_image_urls = urls.referenceImages;

  const referenceVideos = input(model, 'reference_video_urls');
  if (urls.referenceVideos.length && !referenceVideos) {
    throw new Error(`ImagineArt model "${model.id}" takes no reference videos.`);
  }
  if (referenceVideos?.max_items && urls.referenceVideos.length > referenceVideos.max_items) {
    throw new Error(`ImagineArt model "${model.id}" takes at most ${referenceVideos.max_items} reference videos.`);
  }
  if (urls.referenceVideos.length) body.reference_video_urls = urls.referenceVideos;

  const duration = input(model, 'duration');
  if (duration && params.duration !== undefined) {
    if (!Number.isInteger(params.duration)) throw new Error('ImagineArt video duration must be a whole number of seconds.');
    // Some models declare duration as an int range, others as an enum of
    // strings ("5", "10"); send the shape the catalog declares.
    const values = (duration.values ?? []).map(value => String(value));
    if (values.length) {
      if (!values.includes(String(params.duration))) {
        throw new Error(`ImagineArt model "${model.id}" supports durations ${values.join(', ')} seconds, not ${params.duration}.`);
      }
      body.duration = String(params.duration);
    } else {
      if (duration.min != null && params.duration < duration.min || duration.max != null && params.duration > duration.max) {
        throw new Error(`ImagineArt model "${model.id}" supports durations of ${duration.min}-${duration.max} seconds, not ${params.duration}.`);
      }
      body.duration = params.duration;
    }
  }
  const resolution = input(model, 'resolution');
  if (resolution && params.resolution) body.resolution = enumValue(resolution, params.resolution, 'resolutions', model.id);
  const aspect = input(model, 'aspect_ratio');
  if (aspect && params.ratio) body.aspect_ratio = enumValue(aspect, params.ratio, 'aspect ratios', model.id);
  if (input(model, 'generate_audio') && params.generate_audio !== undefined) body.generate_audio = params.generate_audio;
  if (params.seed !== undefined) {
    if (!input(model, 'seed')) throw new Error(`ImagineArt model "${model.id}" takes no seed.`);
    body.seed = params.seed;
  }
  for (const spec of model.inputs) {
    if (spec.required && body[spec.name] === undefined) {
      throw new Error(`ImagineArt model "${model.id}" needs a ${spec.name}, which this request cannot supply.`);
    }
  }
  return { url: endpoint.base + '/video/generate', headers: endpoint.headers, body: { model: model.id, input: body } };
}

/**
 * The native lifecycle request: catalog-checked create body, status query,
 * and the completed/failed mapping. On resume (`prepareMedia` false) no
 * catalog read or upload happens; the accepted task is only collected.
 */
export async function imagineArtVideoRequest(params: VideoParams, cfg: VideoProviderConfig, prepareMedia = true, signal?: AbortSignal) {
  const endpoint = imagineArtEndpoint(cfg);
  const wanted = { ratio: params.ratio, duration: params.duration, resolution: params.resolution, generateAudio: params.generate_audio };
  if (!prepareMedia) {
    return {
      url: endpoint.base + '/video/generate', headers: endpoint.headers,
      body: { model: imagineArtVideoModel(cfg, params), input: {} }, wanted, native: wanted,
      query: (id: string) => ({ url: `${endpoint.base}/generations/${encodeURIComponent(id)}/status` }),
      state: imagineArtVideoState,
    };
  }
  const first = params.first_frame_url ?? params.image_url;
  if (params.last_frame_url && !first) throw new Error('A last frame needs a first frame.');
  const urls: ImagineArtVideoUrls = {
    first: first ? await resolveImagineArtUrl(endpoint, first, 'first frame', signal) : undefined,
    last: params.last_frame_url ? await resolveImagineArtUrl(endpoint, params.last_frame_url, 'last frame', signal) : undefined,
    referenceImages: await Promise.all([...new Set(params.reference_image_urls ?? [])]
      .map(url => resolveImagineArtUrl(endpoint, url, 'reference image', signal))),
    referenceVideos: await Promise.all([...new Set(params.reference_video_urls ?? [])]
      .map(url => resolveImagineArtUrl(endpoint, url, 'reference video', signal))),
  };
  const catalog = await imagineArtCatalog(endpoint, signal);
  const request = buildImagineArtCreateRequest(cfg, params, urls, catalog);
  return {
    ...request, wanted, native: wanted,
    query: (id: string) => ({ url: `${endpoint.base}/generations/${encodeURIComponent(id)}/status` }),
    state: imagineArtVideoState,
  };
}

function imagineArtVideoState(response: Record<string, unknown>) {
  const data = (response.data ?? response) as Record<string, unknown>;
  const state = typeof data.status === 'string' ? data.status : '';
  if (state !== 'completed') return { state };
  const videos = Array.isArray(data.videos) ? data.videos as Record<string, unknown>[] : [];
  return { state, url: typeof videos[0]?.url === 'string' ? videos[0].url : undefined };
}

type ImagineArtVideoModel = VideoModelSpec & { durations: number[]; requiresFrame?: boolean };

/** Live catalog as Studio/CLI choices; models this surface cannot drive are left out. */
export async function imagineArtVideoModels(cfg: VideoProviderConfig) {
  const endpoint = imagineArtEndpoint(cfg);
  const catalog = await imagineArtCatalog(endpoint);
  const models: ImagineArtVideoModel[] = [];
  for (const model of catalog) {
    if (model.type !== 'video') continue;
    // A prompt-driven take cannot supply an audio track or a source video,
    // and a model with no duration control cannot be fitted to a shot.
    if (model.inputs.some(spec => spec.required && !['prompt', 'image_url', 'reference_image_urls', 'resolution'].includes(spec.name))) continue;
    const duration = input(model, 'duration');
    if (!duration) continue;
    const durations = Array.isArray(duration.values) && duration.values.length
      ? duration.values.map(value => Number(value)).filter(value => Number.isInteger(value)).sort((a, b) => a - b)
      : duration.min != null && duration.max != null
        ? Array.from({ length: duration.max - duration.min + 1 }, (_, i) => duration.min! + i)
        : [];
    if (!durations.length) continue;
    const resolutions = (input(model, 'resolution')?.values ?? [])
      .filter((value): value is string => typeof value === 'string')
      .map(value => value.toLowerCase());
    const ratios = (input(model, 'aspect_ratio')?.values ?? [])
      .filter((value): value is string => typeof value === 'string' && value !== 'auto');
    const frames = input(model, 'image_url')
      ? input(model, 'end_image_url') ? 'first_last' as const : 'first' as const
      : 'none' as const;
    models.push({
      id: model.id, name: model.id, durations,
      minDuration: durations[0], maxDuration: durations[durations.length - 1],
      resolutions: resolutions.length ? resolutions : ['720p'],
      ratios: ratios.length ? ratios : ['16:9'],
      frames,
      images: input(model, 'reference_image_urls')?.max_items ?? 0,
      videos: input(model, 'reference_video_urls')?.max_items ?? 0,
      silent: !input(model, 'generate_audio'),
      ...(input(model, 'image_url')?.required ? { requiresFrame: true } : {}),
    });
  }
  const preferred = cfg.model ?? IMAGINEART_DEFAULT_VIDEO_MODEL;
  return { provider: 'imagineart' as const, model: models.some(row => row.id === preferred) ? preferred : models[0]?.id ?? null, models };
}
