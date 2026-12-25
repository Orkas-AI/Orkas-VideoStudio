import { OPENROUTER_DURATION, openRouterVideoModels } from '../openrouter.js';
export { buildOpenRouterCreateRequest } from '../openrouter.js';
import { IMAGINEART_DURATION, imagineArtVideoModels } from '../imagineart.js';
export { buildImagineArtCreateRequest } from '../imagineart.js';
import { estimateOrkasVideo, orkasVideoModels } from './orkas.js';
import { recordedReferences, writeGenerationRecord } from '../generation-record.js';
import { generateNativeVideo } from './native.js';
import { lstatSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { arkVideoModelId, loadConfig, ensureParentDir, VIDEO_MODEL_SPECS, supportsNativeVideoEdit, videoModelSpec, fitVideoParameters, fetchWithTimeout, postJson, getJson, RequestTimeoutError, ProviderHttpError, ResponseTooLargeError } from '@orkas/video-studio-core';
import type { OvsConfig, VideoProviderConfig } from '@orkas/video-studio-core';

const ARK_DEFAULT_BASE = 'https://ark.cn-beijing.volces.com/api/v3';
const DEFAULT_MODEL = 'doubao-seedance-2-0-260128';
const ATLAS_DEFAULT_BASE = 'https://api.atlascloud.ai/api/v1';
const ATLAS_DEFAULT_MODEL = 'bytedance/seedance-2.0/text-to-video';
// Atlas exposes image-to-video as its OWN model id, and the text-to-video
// model's schema has no `image` field — a first frame sent to it is ignored
// or rejected, never used.
const ATLAS_DEFAULT_I2V_MODEL = 'bytedance/seedance-2.0/image-to-video';
const MUAPI_DEFAULT_BASE = 'https://api.muapi.ai/api/v1';
const MUAPI_DEFAULT_T2V_MODEL = 'kling-v2.1-master-t2v';
const MUAPI_DEFAULT_I2V_MODEL = 'kling-v2.1-master-i2v';
const MUAPI_MODEL_KINDS = {
  'kling-v2.1-master-t2v': 't2v',
  'kling-v2.1-master-i2v': 'i2v',
  'kling-v2.1-standard-i2v': 'i2v',
  'kling-v2.1-pro-i2v': 'i2v',
} as const;
const MUAPI_SUPPORTED_MODELS = Object.keys(MUAPI_MODEL_KINDS).join(', ');
const MUAPI_SUPPORTED_RATIOS = ['16:9', '9:16', '1:1'] as const;
const MUAPI_SUPPORTED_DURATIONS = [5, 10] as const;
// The provider-neutral plan contract enforced by `validateEdl`; every adapter
// accepts a subset of it and declares that subset in `limits` so Gate C can
// reject a plan the configured provider would refuse at generation time.
const PLAN_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] as const;
const SEEDANCE_DURATION = { min: 4, max: 15 } as const;
const POLL_INTERVAL_MS = 10_000;
const POLL_TIMEOUT_MS = 30_000; // per-poll request timeout — one slow poll must not fail the task
const MAX_CONTROL_BYTES = 1024 * 1024;
const CONTROL_RESPONSE_POLICY = { maxBytes: MAX_CONTROL_BYTES, includeProviderDetails: false };
const MAX_CONSECUTIVE_POLL_TIMEOUTS = 5;
const TASK_TIMEOUT_MS = 60 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

export interface VideoParams {
  prompt: string;
  output: string;
  model?: string;
  quote_id?: string;
  /** Optional first-frame reference as a PUBLIC image URL (image-to-video). */
  image_url?: string;
  first_frame_url?: string;
  last_frame_url?: string;
  seed?: number;
  /** Public reference images. Seedance accepts up to nine. */
  reference_image_urls?: string[];
  /** Source videos for provider-supported edit/reference workflows (maximum three). */
  reference_video_urls?: string[];
  operation?: 'generate' | 'edit';
  quality?: 'economy' | 'balanced' | 'quality';
  ratio?: '16:9' | '9:16' | '1:1' | '4:3' | '3:4' | '21:9' | 'adaptive';
  duration?: number;
  resolution?: '360p' | '480p' | '540p' | '720p' | '768p' | '1080p' | '2k' | '4k';
  generate_audio?: boolean;
}

export interface ProviderRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** Provider API root: the configured base_url (trailing slashes stripped) or the adapter default. */
function providerBase(cfg: VideoProviderConfig, defaultBase: string): string {
  return (cfg.base_url ?? defaultBase).replace(/\/+$/, '');
}

/** Build an Atlas Cloud media task request (`POST {base}/model/generateVideo`). */
export function buildAtlasCreateRequest(cfg: VideoProviderConfig, p: VideoParams): ProviderRequest {
  if (!cfg.api_key) throw new Error('video: no api_key configured');
  if (p.operation !== undefined && p.operation !== 'generate') {
    throw new Error('video: Atlas Cloud currently supports the generate operation');
  }
  if (p.reference_video_urls?.length || p.reference_image_urls?.length) {
    throw new Error('video: Atlas Cloud accepts a single first-frame image_url; additional references are not supported');
  }
  const duration = p.duration ?? 5;
  if (!Number.isFinite(duration) || duration < SEEDANCE_DURATION.min || duration > SEEDANCE_DURATION.max) {
    throw new Error(`video: duration must be between ${SEEDANCE_DURATION.min} and ${SEEDANCE_DURATION.max} seconds`);
  }
  // Default the model by task type, and fail closed on an explicit mismatch:
  // a text-to-video model given a first frame would silently produce a video
  // that ignores the image, which is a wrong delivery, not an error.
  const model = p.model ?? cfg.model ?? (p.image_url ? ATLAS_DEFAULT_I2V_MODEL : ATLAS_DEFAULT_MODEL);
  if (p.image_url && /text-to-video/i.test(model)) {
    throw new Error(`video: model "${model}" is text-to-video and has no image input; use an image-to-video model (e.g. ${ATLAS_DEFAULT_I2V_MODEL}) for a first-frame image_url`);
  }
  if (!p.image_url && /image-to-video/i.test(model)) {
    throw new Error(`video: model "${model}" requires a first-frame image_url; pass one, or use a text-to-video model (e.g. ${ATLAS_DEFAULT_MODEL})`);
  }
  return {
    url: `${providerBase(cfg, ATLAS_DEFAULT_BASE)}/model/generateVideo`,
    headers: { authorization: `Bearer ${cfg.api_key}`, 'content-type': 'application/json' },
    body: {
      model,
      prompt: p.prompt,
      duration,
      resolution: p.resolution ?? '720p',
      ratio: p.ratio ?? '16:9',
      generate_audio: p.generate_audio !== false,
      ...(p.image_url ? { image: p.image_url } : {}),
    },
  };
}

/** Build a MuAPI submit request (`POST {base}/{model-endpoint}`). */
export function buildMuapiCreateRequest(cfg: VideoProviderConfig, p: VideoParams): ProviderRequest {
  if (!cfg.api_key) throw new Error('video: no api_key configured');
  if (!p.prompt.trim()) throw new Error('video: prompt is required');
  if (p.operation !== undefined && p.operation !== 'generate') {
    throw new Error('video: MuAPI currently supports the generate operation');
  }
  if (p.reference_image_urls?.length || p.reference_video_urls?.length) {
    throw new Error('video: MuAPI currently accepts one first-frame image_url; additional references are not supported');
  }
  if (p.quality !== undefined && !['economy', 'balanced', 'quality'].includes(p.quality)) {
    throw new Error('video: quality must be economy, balanced, or quality');
  }
  // Keep accepting provider-neutral plan fields so the sanctioned Gate-C flow
  // can pass them through. Kling v2.1 does not expose either control, so they
  // are deliberately omitted from the request rather than misrepresented.
  const duration = p.duration ?? 5;
  const model = p.model ?? cfg.model ?? (p.image_url ? MUAPI_DEFAULT_I2V_MODEL : MUAPI_DEFAULT_T2V_MODEL);
  if (!/^[A-Za-z0-9._-]+$/.test(model)) {
    throw new Error('video: MuAPI model must be a simple endpoint slug (letters, numbers, dots, underscores, and hyphens)');
  }
  const modelKind = MUAPI_MODEL_KINDS[model as keyof typeof MUAPI_MODEL_KINDS];
  if (!modelKind) {
    throw new Error(`video: unsupported MuAPI model "${model}"; supported endpoint slugs: ${MUAPI_SUPPORTED_MODELS}`);
  }
  if (modelKind === 'i2v' && !p.image_url) {
    throw new Error(`video: model "${model}" requires a first-frame image_url`);
  }
  if (modelKind === 't2v' && p.image_url) {
    throw new Error(`video: model "${model}" is text-to-video; use an image-to-video model for image_url`);
  }
  if (!Number.isInteger(duration) || !(MUAPI_SUPPORTED_DURATIONS as readonly number[]).includes(duration)) {
    throw new Error(`video: MuAPI model "${model}" supports durations 5 or 10 seconds`);
  }
  const ratio = p.ratio ?? '16:9';
  if (!(MUAPI_SUPPORTED_RATIOS as readonly string[]).includes(ratio)) {
    throw new Error(`video: MuAPI model "${model}" supports 16:9, 9:16, and 1:1 aspect ratios`);
  }
  return {
    url: `${providerBase(cfg, MUAPI_DEFAULT_BASE)}/${model}`,
    headers: { 'x-api-key': cfg.api_key, 'content-type': 'application/json' },
    body: {
      prompt: p.prompt,
      aspect_ratio: ratio,
      duration,
      ...(p.image_url ? { image_url: p.image_url } : {}),
    },
  };
}

/** Build the Doubao Seedance task-create request (`POST {base}/contents/generations/tasks`). */
export function buildSeedanceCreateRequest(cfg: VideoProviderConfig, p: VideoParams): ProviderRequest {
  if (!cfg.api_key) throw new Error('video: no api_key configured');
  if (p.operation !== undefined && p.operation !== 'generate' && p.operation !== 'edit') {
    throw new Error('video: operation must be generate or edit');
  }
  if (p.quality !== undefined && !['economy', 'balanced', 'quality'].includes(p.quality)) {
    throw new Error('video: quality must be economy, balanced, or quality');
  }
  const content: Array<Record<string, unknown>> = [{ type: 'text', text: p.prompt }];
  const referenceImages = [...new Set([...(p.reference_image_urls ?? []), ...(p.image_url ? [p.image_url] : [])])];
  if (referenceImages.length > 9) throw new Error('video: at most 9 reference images are supported');
  for (const url of referenceImages) {
    content.push({ type: 'image_url', role: 'reference_image', image_url: { url } });
  }
  const referenceVideos = [...new Set(p.reference_video_urls ?? [])];
  if (referenceVideos.length > 3) throw new Error('video: at most 3 reference videos are supported');
  if ((p.operation ?? 'generate') === 'edit' && referenceVideos.length === 0) {
    throw new Error('video: edit operation requires at least one reference video');
  }
  for (const url of referenceVideos) {
    content.push({ type: 'video_url', role: 'reference_video', video_url: { url } });
  }
  const duration = p.duration ?? 5;
  if (!Number.isFinite(duration) || duration < SEEDANCE_DURATION.min || duration > SEEDANCE_DURATION.max) {
    throw new Error(`video: duration must be between ${SEEDANCE_DURATION.min} and ${SEEDANCE_DURATION.max} seconds`);
  }
  return {
    url: `${providerBase(cfg, ARK_DEFAULT_BASE)}/contents/generations/tasks`,
    headers: { authorization: `Bearer ${cfg.api_key}`, 'content-type': 'application/json' },
    body: {
      model: arkVideoModelId(p.model ?? cfg.model ?? DEFAULT_MODEL),
      content,
      ratio: p.ratio ?? '16:9',
      duration,
      resolution: p.resolution ?? '720p',
      generate_audio: p.generate_audio !== false,
      watermark: false,
    },
  };
}

interface CreateResp {
  id?: string;
}
interface PollResp {
  status?: string;
  content?: { video_url?: unknown };
  error?: { message?: string };
}
interface AtlasResp {
  code?: number;
  data?: {
    id?: string;
    status?: string;
    outputs?: unknown;
    output?: unknown;
    error?: unknown;
  };
}
interface MuapiCreateResp {
  request_id?: string;
}
interface MuapiPollResp {
  status?: string;
  outputs?: unknown;
  error?: unknown;
}
interface ProviderPollState {
  status?: string;
  outputUrl?: string;

}

export type VideoProvider = 'doubao' | 'atlas' | 'muapi';

/** What the adapter forwards to its provider; a subset of the plan contract. */
export interface VideoProviderLimits {
  provider: string;
  ratios: readonly string[];
  /** Generation durations in seconds: an explicit list, or an inclusive range. */
  durations: { allowed: readonly number[] } | { min: number; max: number };
  operations: readonly ('generate' | 'edit')[];
}

interface VideoProviderAdapter {
  buildRequest: (cfg: VideoProviderConfig, params: VideoParams) => ProviderRequest;
  taskId: (response: unknown) => string | undefined;
  defaultBase: string;
  pollUrl: (base: string, id: string) => string;
  authHeaders: (cfg: VideoProviderConfig) => Record<string, string>;
  parsePoll: (response: unknown) => ProviderPollState;
  limits: VideoProviderLimits;
}

function firstString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (Array.isArray(value)) return value.find((item): item is string => typeof item === 'string' && item.length > 0);
  return undefined;
}

function bearerHeaders(cfg: VideoProviderConfig): Record<string, string> {
  return { authorization: `Bearer ${cfg.api_key}` };
}

const VIDEO_PROVIDER_ADAPTERS: Record<VideoProvider, VideoProviderAdapter> = {
  doubao: {
    buildRequest: buildSeedanceCreateRequest,
    taskId: (response) => (response as CreateResp).id,
    defaultBase: ARK_DEFAULT_BASE,
    pollUrl: (base, id) => `${base}/contents/generations/tasks/${id}`,
    authHeaders: bearerHeaders,
    parsePoll: (response) => {
      const poll = response as PollResp;
      return {
        status: poll.status,
        outputUrl: firstString(poll.content?.video_url),
      };
    },
    limits: { provider: 'doubao', ratios: PLAN_RATIOS, durations: SEEDANCE_DURATION, operations: ['generate', 'edit'] },
  },
  atlas: {
    buildRequest: buildAtlasCreateRequest,
    taskId: (response) => (response as AtlasResp).data?.id,
    defaultBase: ATLAS_DEFAULT_BASE,
    pollUrl: (base, id) => `${base}/model/prediction/${id}`,
    authHeaders: bearerHeaders,
    parsePoll: (response) => {
      const data = (response as AtlasResp).data;
      return {
        status: data?.status,
        outputUrl: firstString(data?.output) ?? firstString(data?.outputs),
      };
    },
    limits: { provider: 'atlas', ratios: PLAN_RATIOS, durations: SEEDANCE_DURATION, operations: ['generate'] },
  },
  muapi: {
    buildRequest: buildMuapiCreateRequest,
    taskId: (response) => (response as MuapiCreateResp).request_id,
    defaultBase: MUAPI_DEFAULT_BASE,
    pollUrl: (base, id) => `${base}/predictions/${id}/result`,
    authHeaders: (cfg) => ({ 'x-api-key': cfg.api_key! }),
    parsePoll: (response) => {
      const poll = response as MuapiPollResp;
      return {
        status: poll.status,
        outputUrl: firstString(poll.outputs),
      };
    },
    limits: { provider: 'muapi', ratios: MUAPI_SUPPORTED_RATIOS, durations: { allowed: MUAPI_SUPPORTED_DURATIONS }, operations: ['generate'] },
  },
};

export const OPENROUTER_LIMITS: VideoProviderLimits = { provider: 'openrouter', ratios: PLAN_RATIOS, durations: OPENROUTER_DURATION, operations: ['generate'] };
export const IMAGINEART_LIMITS: VideoProviderLimits = { provider: 'imagineart', ratios: [...PLAN_RATIOS, 'adaptive'], durations: IMAGINEART_DURATION, operations: ['generate'] };

function resolveVideoProvider(provider: VideoProviderConfig['provider']): VideoProvider {
  if (provider === undefined) return 'doubao';
  if (provider === 'doubao' || provider === 'atlas' || provider === 'muapi') return provider;
  throw new Error(`video: unsupported provider "${String(provider)}"; expected doubao, atlas, or muapi`);
}

/**
 * Ratios / durations / operations the configured provider (default doubao)
 * will accept, for provider-aware plan checks. Throws on an unknown provider.
 */
export function videoProviderLimits(cfg?: VideoProviderConfig): VideoProviderLimits {
  if (cfg?.provider === 'openrouter') return OPENROUTER_LIMITS;
  if (cfg?.provider === 'imagineart') return IMAGINEART_LIMITS;
  if (cfg?.provider === 'orkas') return { provider: 'orkas', ratios: [...PLAN_RATIOS, 'adaptive'], durations: { min: 1, max: 30 }, operations: ['generate'] };
  if (cfg?.provider && VIDEO_MODEL_SPECS[cfg.provider] && (cfg.provider !== 'doubao' || Boolean(cfg.model && videoModelSpec('doubao', cfg.model)))) {
    const spec = videoModelSpec(cfg.provider, cfg.model ?? VIDEO_MODEL_SPECS[cfg.provider][0].id);
    if (!spec) throw new Error('Select a supported video model before validating its plan.');
    return { provider: cfg.provider, ratios: spec.ratios, durations: { min: spec.minDuration, max: spec.maxDuration }, operations: supportsNativeVideoEdit(cfg.provider, spec) ? ['generate', 'edit'] : ['generate'] };
  }
  return VIDEO_PROVIDER_ADAPTERS[resolveVideoProvider(cfg?.provider)].limits;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface VideoResult {
  output: string;
  bytes: number;
  task_id: string;
}

export interface GenerateVideoOpts {
  /** Injectable clock + poll cadence for testing. */
  now?: () => number;
  signal?: AbortSignal;
  pollIntervalMs?: number;
  /** Continue an accepted task; never creates another generation. */
  resumeTaskId?: string;
}

/** Require a complete ISO-BMFF `ftyp` box before persisting provider output. */
export function validateDownloadedVideo(buffer: Buffer): void {
  const scanLimit = Math.min(buffer.length, 4096);
  let offset = 0;
  while (offset + 8 <= scanLimit) {
    let boxSize = buffer.readUInt32BE(offset);
    const boxType = buffer.toString('ascii', offset + 4, offset + 8);
    let headerSize = 8;
    if (boxSize === 1) {
      if (offset + 16 > scanLimit) break;
      const extendedSize = buffer.readBigUInt64BE(offset + 8);
      if (extendedSize > BigInt(Number.MAX_SAFE_INTEGER)) break;
      boxSize = Number(extendedSize);
      headerSize = 16;
    }
    if (boxType === 'ftyp') {
      if (boxSize >= headerSize + 8 && offset + boxSize <= buffer.length) return;
      break;
    }
    if (boxSize === 0 || boxSize < headerSize || offset + boxSize > scanLimit) break;
    offset += boxSize;
  }
  throw new Error('video download returned invalid or unsupported MP4 bytes');
}

/**
 * Generate a video with the configured BYO provider: create an async task, poll until it
 * succeeds, then download the result. Text-to-video by default; pass a PUBLIC `image_url`
 * for image-to-video.
 */
export async function generateVideo(params: VideoParams, config: OvsConfig = loadConfig(), opts: GenerateVideoOpts = {}): Promise<VideoResult> {
  const cfg = config.video;
  if (!cfg?.api_key) {
    throw new Error('No video provider configured. Set video.provider and video.api_key (doubao, atlas, muapi, openrouter, or imagineart), or use OVS_VIDEO_API_KEY; MuAPI also supports MUAPI_API_KEY, OpenRouter supports OPENROUTER_API_KEY and ImagineArt supports IMAGINE_API_KEY.');
  }
  const resumeId = opts.resumeTaskId;
  if (resumeId !== undefined && (!resumeId.trim() || resumeId.length > 1024 || resumeId === '.' || resumeId === '..')) {
    throw new Error('Provide a valid nonempty video task ID to resume.');
  }
  if (cfg.provider === 'orkas' || cfg.provider === 'openrouter' || cfg.provider === 'imagineart') return generateNativeVideo(params, cfg, opts);
  if ((cfg.provider && VIDEO_MODEL_SPECS[cfg.provider] && cfg.provider !== 'doubao') || params.first_frame_url || params.last_frame_url || videoModelSpec('doubao', params.model ?? cfg.model ?? '')?.seedanceExplicitEdit) return generateNativeVideo(params, cfg, opts);
  const now = opts.now ?? Date.now;
  const interval = opts.pollIntervalMs ?? POLL_INTERVAL_MS;

  const provider = resolveVideoProvider(cfg.provider);
  const adapter = VIDEO_PROVIDER_ADAPTERS[provider];
  const output = resolve(params.output);
  if (resumeId !== undefined) {
    if (lstatSync(output, { throwIfNoEntry: false }) || lstatSync(`${output}.ovs-generation.json`, { throwIfNoEntry: false })) {
      throw new Error('Video output already exists or has generation metadata. Choose a new output to collect this task.');
    }
    if (lstatSync(`${output}.video-task.json`, { throwIfNoEntry: false }) || lstatSync(`${output}.video.lock`, { throwIfNoEntry: false })) {
      throw new Error('This output belongs to a native video task. Resume it using its original provider and model options.');
    }
  } else if (!params.prompt.trim()) {
    throw new Error('Provide a video prompt to start a new generation.');
  }
  // Collecting a task only needs the provider and task ID.
  const req = resumeId === undefined ? adapter.buildRequest(cfg, params) : undefined;
  const id = req ? adapter.taskId(await postJson(req.url, req.body, req.headers, POLL_TIMEOUT_MS, CONTROL_RESPONSE_POLICY)) : resumeId;
  if (!id) throw new Error('video: task create returned no id');

  const base = providerBase(cfg, adapter.defaultBase);
  const authHeaders = adapter.authHeaders(cfg);
  const pollUrl = adapter.pollUrl(base, encodeURIComponent(id));
  const start = now();
  let consecutivePollTimeouts = 0;

  for (;;) {
    if (now() - start > TASK_TIMEOUT_MS) throw new Error(`video: task ${id} timed out after ${TASK_TIMEOUT_MS}ms`);
    let response: unknown;
    try {
      response = await getJson(pollUrl, authHeaders, POLL_TIMEOUT_MS, CONTROL_RESPONSE_POLICY);
    } catch (error) {
      // A timed-out query says nothing about the accepted task's outcome.
      // Retry only its GET, bounded by the existing overall task deadline.
      if (!(error instanceof RequestTimeoutError)) {
        if (error instanceof ResponseTooLargeError) throw new Error(`video: task ${id} query response was too large`);
        throw new Error(`video: task ${id} query failed${error instanceof ProviderHttpError ? ` with HTTP ${error.status}` : ''}`);
      }
      if (++consecutivePollTimeouts >= MAX_CONSECUTIVE_POLL_TIMEOUTS) {
        throw new Error(`video: task ${id} polling stopped after ${MAX_CONSECUTIVE_POLL_TIMEOUTS} consecutive timeouts`);
      }
      await sleep(interval);
      continue;
    }
    consecutivePollTimeouts = 0;
    if (!response || typeof response !== 'object' || Array.isArray(response)) {
      throw new Error(`video: task ${id} query returned an invalid status response`);
    }
    const poll = adapter.parsePoll(response);
    const status = poll.status;
    const succeeded = status === 'succeeded' || status === 'completed';
    if (succeeded) {
      if (!poll.outputUrl) throw new Error(`video: task ${id} succeeded but returned no usable video_url`);
      const dl = await fetchWithTimeout(poll.outputUrl, { method: 'GET', timeoutMs: DOWNLOAD_TIMEOUT_MS });
      if (!dl.ok) throw new Error(`video download failed with HTTP ${dl.status}`);
      const buf = Buffer.from(await dl.arrayBuffer());
      validateDownloadedVideo(buf);
      try {
        ensureParentDir(output);
        writeFileSync(output, buf, req ? undefined : { flag: 'wx' });
      } catch (error) {
        if (!req && (error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error('Video output already exists. Choose a new output to collect this task.', { cause: error });
        }
        throw new Error(
          'Video was generated but could not be saved; fix the output path before retrying because the provider may already have charged for this request',
          { cause: error },
        );
      }
      // Inputs from a collect request do not describe the already-rendered clip.
      if (req) await writeGenerationRecord(output, { kind: 'video', prompt: params.prompt, model: `${provider}/${params.model ?? cfg.model ?? req.body.model ?? (params.image_url ? MUAPI_DEFAULT_I2V_MODEL : MUAPI_DEFAULT_T2V_MODEL)}`,
        request: { ...recordedReferences(params), ratio: params.ratio, duration: params.duration, resolution: params.resolution, generate_audio: params.generate_audio } });
      return { output, bytes: buf.byteLength, task_id: id };
    }
    if (status === 'failed' || status === 'canceled' || status === 'cancelled') {
      throw new Error(`video: task ${id} ${status}`);
    }
    await sleep(interval);
  }
}

export async function estimateVideo(params: Omit<VideoParams, 'output'>, config: OvsConfig = loadConfig(), signal?: AbortSignal) {
  if (config.video?.provider !== 'orkas') throw new Error('Video quotes are available with the Orkas video provider.');
  return estimateOrkasVideo(params, config.video, signal);
}

/** Read-only provider capabilities for callers preparing a bounded native request. */
export function models(config: OvsConfig = loadConfig()) {
  if (config.video?.provider === 'orkas') return orkasVideoModels(config.video);
  if (config.video?.provider === 'openrouter') return openRouterVideoModels(config.video);
  if (config.video?.provider === 'imagineart') return imagineArtVideoModels(config.video);
  const provider = config.video?.provider ?? 'doubao';
  return { provider, model: config.video?.model ?? VIDEO_MODEL_SPECS[provider]?.[0]?.id ?? null, models: VIDEO_MODEL_SPECS[provider] ?? [], legacy_limits: VIDEO_MODEL_SPECS[provider] ? undefined : videoProviderLimits(config.video) };
}
export function parameters(wanted: import('@orkas/video-studio-core').VideoParameterInput, config: OvsConfig = loadConfig()) {
  const provider = config.video?.provider ?? 'doubao', model = config.video?.model ?? VIDEO_MODEL_SPECS[provider]?.[0]?.id ?? '';
  return { provider, model, wanted, native: fitVideoParameters(wanted, provider, model) };
}
