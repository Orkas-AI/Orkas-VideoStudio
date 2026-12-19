import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fetchAndReadWithTimeout, ProviderHttpError, readResponseBytes } from '@orkas/video-studio-core';
import type { ImageProviderConfig, VideoProviderConfig } from '@orkas/video-studio-core';
import type { ImageParams } from './image/image.js';
import type { VideoParams } from './video/video.js';

const url = 'https://pixelrouter.ai/v1/generations';
const caps = { image: 0.10, video: 0.80 };

function endpoint(cfg: ImageProviderConfig | VideoProviderConfig) {
  if (!cfg.api_key?.startsWith('pr_live_')) throw new Error('Set a live Pixel Router API key.');
  if (cfg.base_url && cfg.base_url.replace(/\/$/, '') !== 'https://pixelrouter.ai/v1') {
    throw new Error('Pixel Router uses https://pixelrouter.ai/v1.');
  }
  return {
    url,
    headers: { Authorization: 'Bearer ' + cfg.api_key, 'Content-Type': 'application/json' },
    createHeaders: { 'Idempotency-Key': randomUUID() },
  };
}

function checkedUrl(input: string) {
  const parsed = new URL(input);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('Expected an HTTPS media URL.');
  return parsed.href;
}

function query(id: string) {
  if (!/^live_[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid Pixel Router task ID.');
  return { url: url + '/' + id };
}

function receipt(job: Record<string, unknown>, id: string, type: keyof typeof caps, model: string) {
  query(id);
  if (job.id !== id || job.sandbox !== false) throw new Error('Unexpected Pixel Router receipt.');
  // An unconfirmed supplier response is not a terminal failure.
  if (job.status === 'pending' || job.status === 'unknown') return { state: 'pending' };
  if (job.status === 'failed') return { state: 'failed' };
  if (job.status !== 'completed' || job.type !== type || !job.model || (model !== 'auto' && job.model !== model)
      || typeof job.cost_usd !== 'number' || job.cost_usd < 0 || job.cost_usd > caps[type] || typeof job.output !== 'string') {
    throw new Error('Invalid Pixel Router result.');
  }
  return { state: 'completed', url: checkedUrl(job.output) };
}

export function pixelRouterVideoRequest(p: VideoParams, cfg: VideoProviderConfig) {
  if (p.operation === 'edit' || p.seed !== undefined || p.generate_audio === true || p.ratio === 'adaptive') {
    throw new Error('Pixel Router supports generation with a fixed ratio and model-default audio, without seed.');
  }
  const first = p.first_frame_url ?? p.image_url;
  if (p.last_frame_url && !first) throw new Error('A last frame needs a first frame.');
  if (first && (p.reference_image_urls?.length || p.reference_video_urls?.length)) throw new Error('Choose frames or references.');
  const model = p.model ?? cfg.model ?? 'auto';
  const wanted = { ratio: p.ratio ?? '16:9', duration: p.duration ?? 5, resolution: p.resolution, generateAudio: p.generate_audio };
  if (!Number.isInteger(wanted.duration) || wanted.duration < 1 || wanted.duration > 60) throw new Error('Invalid video duration.');
  return {
    ...endpoint(cfg), wanted, native: { ...wanted, generateAudio: true }, query,
    body: {
      type: 'video', model, prompt: p.prompt, aspect_ratio: wanted.ratio, duration: wanted.duration,
      resolution: p.resolution, max_cost: caps.video,
      first_frame: first && checkedUrl(first), last_frame: p.last_frame_url && checkedUrl(p.last_frame_url),
      reference_images: p.reference_image_urls?.map(checkedUrl), reference_videos: p.reference_video_urls?.map(checkedUrl),
    },
    state: (job: Record<string, unknown>, id: string) => receipt(job, id, 'video', model),
  };
}

function ratio(size = '1024x1024') {
  const parts = /^(\d+)[x:](\d+)$/.exec(size);
  if (!parts || !Number(parts[1]) || !Number(parts[2])) throw new Error('Expected WIDTHxHEIGHT or W:H.');
  const [w, h] = [Number(parts[1]), Number(parts[2])];
  let a = w, b = h;
  while (b) [a, b] = [b, a % b];
  return String(w / a) + ':' + String(h / a);
}

export async function pixelRouterImage(p: ImageParams, cfg: ImageProviderConfig, prompt: string, signal?: AbortSignal) {
  if (p.reference_images?.length) throw new Error('Pixel Router needs HTTPS image references. Local files are never uploaded automatically.');
  const { headers, createHeaders } = endpoint(cfg);
  const model = p.model ?? cfg.model ?? 'auto';
  const body = JSON.stringify({ type: 'image', model, prompt, max_cost: caps.image,
    aspect_ratio: ratio(p.size), reference_images: p.reference_image_urls?.map(checkedUrl) });
  const deadline = Date.now() + 900_000;
  let id: string | undefined;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const left = deadline - Date.now();
      if (left <= 0) throw new Error();
      const job: Record<string, unknown> = await fetchAndReadWithTimeout(id ? query(id).url : url, {
        method: id ? 'GET' : 'POST', headers: id ? headers : { ...headers, ...createHeaders },
        body: id ? undefined : body, signal, redirect: 'error', timeoutMs: Math.min(60_000, left),
      }, async (res, bounded) => {
        if (!res.ok) { await res.body?.cancel(); throw new ProviderHttpError(res.status); }
        return JSON.parse((await readResponseBytes(res, 1024 * 1024, bounded)).toString('utf8'));
      });
      if (!id && typeof job.id === 'string') { query(job.id); id = job.id; }
      if (!id) throw new Error();
      const result = receipt(job, id, 'image', model);
      if (result.url) {
        return await fetchAndReadWithTimeout(result.url, { signal, redirect: 'error', timeoutMs: 60_000 }, async (res, bounded) => {
          if (!res.ok) { await res.body?.cancel(); throw new ProviderHttpError(res.status); }
          return readResponseBytes(res, 32 * 1024 * 1024, bounded);
        });
      }
      const wait = Math.max(1, Number(job.retry_after_seconds ?? 5)) * 1000;
      if (result.state !== 'pending' || !Number.isFinite(wait) || Date.now() + wait >= deadline) throw new Error();
      await delay(wait, undefined, { signal });
    }
  } catch {
    signal?.throwIfAborted();
    throw new Error('Check Pixel Router activity before retrying request ' + (id ?? createHeaders['Idempotency-Key']));
  }
}
