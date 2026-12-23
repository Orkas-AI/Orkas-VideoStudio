import { randomUUID } from 'node:crypto';
import { fetchAndReadWithTimeout, parseProviderJson, ProviderHttpError, readResponseBytes, type VideoModelSpec, type VideoProviderConfig } from '@orkas/video-studio-core';
import type { VideoParams } from './video/video.js';

const BASE = 'https://loopling.ai/v1';
const DEFAULT_VIDEO_MODEL = 'seedance-2.5-flash';
/** The widest range across the catalog. The API checks the selected model's own limits before it charges. */
export const LOOPLING_DURATION = { min: 2, max: 60 } as const;
/** A long 4K clip can pass the 100 MiB the other providers' videos stay under. */
const MAX_CLIP_BYTES = 512 * 1024 * 1024;
type Json = Record<string, any>; // Untrusted responses are checked where each field is read.

/** loopling's final answer in its own words: a refused request, or an accepted video that failed. */
export class LooplingError extends Error {}

function checkBase(cfg: VideoProviderConfig) {
  if (cfg.base_url && cfg.base_url.replace(/\/+$/, '') !== BASE) throw new Error(`Set the loopling API base URL to ${BASE}.`);
}

async function looplingJson(path: string, init: RequestInit & { timeoutMs: number }): Promise<Json> {
  return fetchAndReadWithTimeout(BASE + path, { ...init, redirect: 'error' }, async (response, signal) => {
    const text = (await readResponseBytes(response, 2 * 1024 * 1024, signal)).toString('utf8');
    if (response.ok) {
      const data = parseProviderJson(response.status, text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid loopling response.');
      return data as Json;
    }
    let refusal: Json | undefined;
    try { refusal = JSON.parse(text)?.error; } catch { /* Not the API's own answer, so its outcome stays unknown. */ }
    // Any refusal in the API's own envelope is final and uncharged, except these two, which leave the outcome open.
    if (typeof refusal?.type === 'string' && typeof refusal.message === 'string' && ![409, 500].includes(response.status)) {
      throw new LooplingError(`loopling refused the request (HTTP ${response.status}): ${refusal.message.slice(0, 500)}`);
    }
    throw new ProviderHttpError(response.status);
  });
}

/** The API takes a public URL or the id of an uploaded file, so an inline canvas image is uploaded first. */
async function uploadInline(raw: string, authorization: string, signal?: AbortSignal): Promise<string> {
  const inline = /^data:(image\/(?:png|jpeg|webp));base64,/.exec(raw);
  if (!inline) return raw;
  const body = new FormData();
  body.append('file', new Blob([Buffer.from(raw.slice(inline[0].length), 'base64')], { type: inline[1] }), 'reference');
  const file = await looplingJson('/files', { method: 'POST', headers: { authorization }, body, signal, timeoutMs: 120_000 });
  if (typeof file.id !== 'string' || !file.id) throw new Error('loopling returned no id for the uploaded reference.');
  return file.id;
}

export async function looplingVideoRequest(params: VideoParams, cfg: VideoProviderConfig, signal: AbortSignal | undefined, prepareMedia: boolean) {
  checkBase(cfg);
  if (!cfg.api_key) throw new Error('Set LOOPLING_API_KEY or configure the loopling API key for this provider.');
  if (params.operation && params.operation !== 'generate') throw new Error('loopling currently supports the generate operation.');
  if (!params.prompt.trim()) throw new Error('Provide a nonempty video prompt.');
  const authorization = `Bearer ${cfg.api_key}`;
  const inputs = async (urls: Array<string | undefined> | undefined) => {
    const ready: string[] = [];
    for (const url of urls ?? []) if (url) ready.push(prepareMedia ? await uploadInline(url, authorization, signal) : url);
    return ready.length ? ready : undefined;
  };
  const url = BASE + '/video/generations';
  const body = {
    model: params.model ?? cfg.model ?? DEFAULT_VIDEO_MODEL, prompt: params.prompt,
    duration: params.duration, resolution: params.resolution, aspect_ratio: params.ratio,
    generate_audio: params.generate_audio, seed: params.seed,
    first_frame_url: (await inputs([params.first_frame_url ?? params.image_url]))?.[0],
    last_frame_url: (await inputs([params.last_frame_url]))?.[0],
    reference_image_urls: await inputs(params.reference_image_urls),
    reference_video_urls: await inputs(params.reference_video_urls),
    metadata: { client: 'OrkasVideoStudio' },
  };
  const wanted = { ratio: params.ratio, duration: params.duration, resolution: params.resolution, generateAudio: params.generate_audio };
  return {
    url, headers: { authorization, 'content-type': 'application/json' }, body, wanted, native: wanted,
    createHeaders: { 'idempotency-key': randomUUID() },
    create: (headers: Record<string, string>, abort?: AbortSignal) =>
      looplingJson('/video/generations', { method: 'POST', headers, body: JSON.stringify(body), signal: abort, timeoutMs: 120_000 }),
    query: (id: string) => ({ url: `${url}/${encodeURIComponent(id)}` }),
    state: (task: Json) => ({
      state: typeof task.status === 'string' ? task.status : '',
      url: task.video?.url,
      maxBytes: MAX_CLIP_BYTES,
      // The API names the latest moment the video can end, which may be later than the usual tracking limit.
      until: Date.parse(task.deadline_at) + 60_000 || undefined,
      error: typeof task.error?.message === 'string' ? new LooplingError(`loopling did not finish the video: ${task.error.message.slice(0, 500)}`) : undefined,
    }),
  };
}

/** The public model list. It needs no key and carries the limits the API enforces today. */
export async function looplingVideoModels(cfg: VideoProviderConfig) {
  checkBase(cfg);
  const { data } = await looplingJson('/models', { timeoutMs: 30_000 });
  if (!Array.isArray(data)) throw new Error('loopling returned an invalid model list.');
  const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
  const count = (value: unknown) => Number.isSafeInteger(value) ? value as number : 0;
  const models: VideoModelSpec[] = [];
  for (const row of data as Json[]) {
    const limits = row?.constraints, seconds = limits?.duration_seconds;
    if (row?.type !== 'video' || typeof row.id !== 'string' || row.available === false) continue;
    const resolutions = strings(limits?.resolutions).filter(name => row.availability?.resolutions?.[name] !== false);
    const ratios = strings(limits?.aspect_ratios);
    if (!resolutions.length || !ratios.length || !count(seconds?.min) || !count(seconds?.max)) continue;
    models.push({ id: row.id, name: typeof row.label === 'string' ? row.label : row.id,
      minDuration: seconds.min, maxDuration: seconds.max, resolutions, ratios,
      images: count(limits.references?.images), videos: count(limits.references?.videos), silent: limits.sound_always !== true,
      frames: limits.frames === false ? 'none' : limits.last_frame === false ? 'first' : 'first_last' });
  }
  const preferred = cfg.model ?? DEFAULT_VIDEO_MODEL;
  return { provider: 'loopling' as const, model: models.some(row => row.id === preferred) ? preferred : models[0]?.id ?? null, models };
}
