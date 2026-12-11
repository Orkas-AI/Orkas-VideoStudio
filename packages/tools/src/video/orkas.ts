import { createHash } from 'node:crypto';
import type { VideoModelSpec, VideoProviderConfig } from '@orkas/video-studio-core';
import { orkasEndpoint, orkasJson } from '../orkas-api.js';
import type { VideoParams } from './video.js';

type OrkasModel = VideoModelSpec & { durations: number[]; defaultResolution?: string; defaultDuration?: number };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function referenceLimit(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 30 ? value : 0;
}

export async function orkasVideoModels(cfg: VideoProviderConfig, signal?: AbortSignal) {
  const catalog = await orkasJson(orkasEndpoint(cfg), '/videos/models', { signal });
  if (!Array.isArray(catalog.models)) throw new Error('Orkas returned an invalid video model catalog.');
  const models: OrkasModel[] = [];
  for (const item of catalog.models) {
    const row = record(item), defaults = record(row.defaults);
    const props = record(record(row.parameters_schema).properties);
    if (row.availability !== 'available' || typeof row.model_id !== 'string' ||
        !strings(row.operations).includes('generate')) continue;
    const duration = record(props.duration);
    const range = Array.isArray(duration.anyOf) ? duration.anyOf.map(record).find(rule => rule.type === 'integer') ?? {} : duration;
    const min = range.minimum, max = range.maximum;
    const durations = Array.isArray(duration.enum)
      ? duration.enum.filter((item): item is number => Number.isInteger(item) && item >= 1 && item <= 120)
      : typeof min === 'number' && typeof max === 'number' && Number.isInteger(min) && Number.isInteger(max) && min >= 1 && max >= min && max <= 120
        ? Array.from({ length: max - min + 1 }, (_, index) => min + index)
        : [];
    const resolutions = strings(record(props.resolution).enum), ratios = strings(record(props.ratio).enum);
    if (!ratios.length || !resolutions.length) continue;
    const list = durations.length ? [...new Set(durations)].sort((a, b) => a - b) : [];
    models.push({
      id: row.model_id, name: typeof row.display_name_en === 'string' ? row.display_name_en : row.model_id,
      resolutions, ratios, durations: list, minDuration: list[0] ?? 1, maxDuration: list.at(-1) ?? 30,
      images: referenceLimit(record(props.reference_image_urls).maxItems),
      videos: referenceLimit(record(props.reference_video_urls).maxItems),
      silent: record(props.generate_audio).const !== true, frames: 'none',
      autoDuration: Array.isArray(duration.anyOf) && duration.anyOf.some(rule => record(rule).const === -1),
      defaultResolution: typeof defaults.resolution === 'string' ? defaults.resolution : undefined,
      defaultDuration: typeof defaults.duration === 'number' ? defaults.duration : undefined,
    });
  }
  const preferred = strings(record(catalog.default_selection).models).find(id => models.some(spec => spec.id === id));
  return { provider: 'orkas' as const, model: cfg.model ?? preferred ?? models[0]?.id ?? null, models };
}

function publicReferences(inputs: string[] | undefined) {
  for (const raw of inputs ?? []) {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('Orkas video generation requires public HTTPS references. Local files stay on this device.');
    }
  }
  return inputs?.length ? inputs : undefined;
}

/** The identical payload is quoted and submitted. The public API owns model constraints. */
export function orkasVideoBody(params: Omit<VideoParams, 'output'>, model: string) {
  if (params.first_frame_url || params.last_frame_url || params.image_url) {
    throw new Error('Use generic reference image URLs for Orkas video generation. Its public API does not accept explicit frame controls.');
  }
  if (params.operation && params.operation !== 'generate') throw new Error('This Orkas adapter supports new video generation.');
  if (!params.prompt.trim()) throw new Error('Enter a video prompt before requesting an Orkas quote.');
  return {
    model, prompt: params.prompt, operation: 'generate',
    duration: params.duration, resolution: params.resolution, ratio: params.ratio,
    quality: params.quality, generate_audio: params.generate_audio, seed: params.seed,
    reference_image_urls: publicReferences(params.reference_image_urls),
    reference_video_urls: publicReferences(params.reference_video_urls),
  };
}

export async function estimateOrkasVideo(params: Omit<VideoParams, 'output'>, cfg: VideoProviderConfig, signal?: AbortSignal) {
  const endpoint = orkasEndpoint(cfg);
  const model = params.model ?? cfg.model ?? (await orkasVideoModels(cfg, signal)).model;
  if (!model) throw new Error('No Orkas video model is available.');
  const body = orkasVideoBody(params, model);
  const quote = await orkasJson(endpoint, '/videos/estimate', { body, signal });
  const credits = record(quote.usage).credits_milli;
  if (typeof quote.quote_id !== 'string' || !quote.quote_id || quote.quote_id.length > 256 ||
      typeof credits !== 'number' || !Number.isSafeInteger(credits) || credits < 0) {
    throw new Error('Orkas did not return a valid video quote.');
  }
  return { model, quote_id: quote.quote_id, credits_milli: credits,
    ...(typeof quote.expires_at === 'number' ? { expires_at: quote.expires_at } : {}) };
}

export function orkasVideoRequest(params: VideoParams, cfg: VideoProviderConfig, preparingNewTask: boolean) {
  const { base, headers } = orkasEndpoint(cfg);
  const model = params.model ?? cfg.model;
  if (!model) throw new Error('Use the model returned by the Orkas video quote.');
  const quoteId = params.quote_id;
  if (preparingNewTask && (typeof quoteId !== 'string' || !quoteId || quoteId.length > 256)) {
    throw new Error('Request an Orkas video quote and confirm the cost before generating.');
  }
  const body = { ...orkasVideoBody(params, model), quote_id: quoteId };
  const query = (id: string) => ({ url: base + '/videos/' + encodeURIComponent(id) });
  const wanted = { duration: params.duration, resolution: params.resolution, ratio: params.ratio, generateAudio: params.generate_audio };
  return {
    url: base + '/videos', headers, body, query, wanted, native: wanted,
    ...(quoteId ? { createHeaders: { 'idempotency-key': createHash('sha256').update(quoteId).digest('hex') } } : {}),
    state: (task: Record<string, unknown>, id: string) => ({
      state: typeof task.status === 'string' ? task.status : 'unknown', url: query(id).url + '/content',
    }),
  };
}
