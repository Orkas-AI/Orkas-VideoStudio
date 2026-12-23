import { orkasVideoRequest } from './orkas.js';
import { downloadOpenRouterVideo, openRouterVideoRequest } from '../openrouter.js';
import { LooplingError, looplingVideoRequest } from '../loopling.js';
import { downloadOrkasVideo } from '../orkas-api.js';
import { recordedReferences, writeGenerationRecord } from '../generation-record.js';
/** Native BYO payloads; shared bounded lifecycle never retries a create request. */
import * as fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { arkVideoModelId, fitVideoParameters, supportsNativeVideoEdit, videoModelSpec, videoFrameSupport, VIDEO_MODEL_SPECS, WAN_REGIONS, videoOutputConversion, fetchAndReadWithTimeout, readResponseBytes, ProviderHttpError, RequestTimeoutError, resolveFfmpegTools, runOk, type VideoProviderConfig } from '@orkas/video-studio-core';
import type { VideoParams, GenerateVideoOpts, VideoResult } from './video.js';
import { validateDownloadedVideo } from './video.js';
import { probeMedia } from '../edit/edit.js';
import { createVideoCloudCredentials } from './cloud-auth.js';
const MAX_VIDEO = 100 * 1024 * 1024;
type Json = Record<string, any>; // Untrusted native envelopes are checked at each consumption boundary.
type NativeRequest = { url: string; headers: Record<string, string>; createHeaders?: Record<string, string>; create?: (headers: Record<string, string>, signal?: AbortSignal) => Promise<Json>; body: Json; query: (id: string, response?: Json) => { url: string; body?: Json }; state: (value: Json, id: string) => { state: string; url?: string; inline?: string; googleFile?: boolean; signed?: boolean; maxBytes?: number; until?: number; error?: Error }; wanted: Json; native: Json; token?: () => Promise<string> };
async function binary(url: string, signal?: AbortSignal, maxBytes = MAX_VIDEO, headers?: Record<string, string>) {
  if (url.startsWith('data:')) {
    const match = /^data:(?:image\/(?:png|jpeg|webp)|video\/mp4);base64,([A-Za-z0-9+/]*={0,2})$/.exec(url);
    if (!match || match[1].length > Math.ceil(maxBytes / 3) * 4) throw new Error('Invalid or oversized inline reference.');
    const bytes = Buffer.from(match[1], 'base64');
    if (bytes.length > maxBytes || bytes.toString('base64') !== match[1]) throw new Error('Invalid inline reference.');
    return bytes;
  }
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('Use an HTTP media URL without embedded credentials.');
  return fetchAndReadWithTimeout(url, { headers, signal, redirect: 'error', timeoutMs: 600_000 }, async (res, bounded) => {
    if (!res.ok) { await res.body?.cancel(); throw new ProviderHttpError(res.status); }
    return readResponseBytes(res, maxBytes, bounded);
  });
}
async function image(url: string, signal?: AbortSignal) {
  const bytes = await binary(url, signal, 100 * 1024 * 1024);
  const mime = bytes.subarray(0, 4).equals(Buffer.from([137, 80, 78, 71])) ? 'image/png' : bytes[0] === 255 && bytes[1] === 216 ? 'image/jpeg' : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : '';
  if (!mime) throw new Error('Reference image must contain PNG, JPEG or WebP bytes.');
  return { mimeType: mime, bytesBase64Encoded: bytes.toString('base64') };
}
export async function nativeVideoRequest(cfg: VideoProviderConfig, p: VideoParams, signal?: AbortSignal, prepareMedia = true): Promise<NativeRequest> {
  const provider = cfg.provider ?? 'doubao';
  if (provider === 'orkas') return orkasVideoRequest(p, cfg, prepareMedia);
  if (provider === 'openrouter') return openRouterVideoRequest(p, cfg);
  if (provider === 'loopling') return looplingVideoRequest(p, cfg, signal, prepareMedia);
  const model = p.model ?? cfg.model ?? VIDEO_MODEL_SPECS[provider]?.[0]?.id;
  if (!model || !cfg.api_key) throw new Error('Configure a native video model and API key before generating.');
  const spec = videoModelSpec(provider, model);
  if (!spec) throw new Error('This native video model is unsupported; select a configured catalog model.');
  const first = p.first_frame_url, last = p.last_frame_url;
  const images = p.reference_image_urls ?? (p.image_url ? [p.image_url] : []), videos = p.reference_video_urls ?? [];
  if (last && !first) throw new Error('last_frame requires a first_frame.');
  if (spec.happyWan && first && p.resolution === '4k') throw new Error('HappyWan does not support 4k with frames.');
  if (spec.happyWan && p.seed !== undefined) throw new Error('HappyWan does not support seed.');
  const support = videoFrameSupport(provider, model);
  if (first && (support.frames === 'none' || (last && support.frames !== 'first_last'))) throw new Error('This model does not support the requested first/last frames.');
  if (first && (images.length || videos.length) && !support.withReferences) throw new Error('This model cannot combine frames and generic references.');
  if (images.length + (support.withReferences ? Number(Boolean(first)) + Number(Boolean(last)) : 0) > spec.images || videos.length > spec.videos) throw new Error('Too many reference images or videos for this model.');
  if (p.operation === 'edit' && (first || !videos.length || !supportsNativeVideoEdit(provider, spec))) throw new Error('Editing requires a supported source video and cannot use first/last frames.');
  if (!p.prompt.trim() || p.prompt.length > 100_000) throw new Error('Provide a bounded nonempty video prompt.');
  if (provider === 'kling') {
    let latin = 0, other = 0;
    for (const c of p.prompt) c.codePointAt(0)! <= 127 ? latin++ : other++;
    if (latin * 11000 + other * 26000 > 26000 * 11000) throw new Error('Shorten the Kling prompt to its character budget.');
  }
  const wanted = { duration: p.duration ?? 5, resolution: p.resolution ?? '720p', ratio: p.ratio ?? '16:9', generateAudio: p.generate_audio, seed: p.seed, firstFrameUrl: first, lastFrameUrl: last, referenceImageUrls: images, referenceVideoUrls: videos, operation: p.operation };
  const fitted = fitVideoParameters(wanted, provider, model);
  if (fitted.duration !== undefined && !(Number.isInteger(fitted.duration) && fitted.duration >= spec.minDuration && fitted.duration <= spec.maxDuration) && !(fitted.duration === -1 && spec.autoDuration)) throw new Error('The requested duration exceeds this model; split the requested action into shots.');
  const n = { ...fitted, duration: fitted.duration ?? 5, resolution: fitted.resolution ?? spec.resolutions[0], ratio: fitted.ratio ?? (first && support.fixRatio ? 'adaptive' : '16:9'), generateAudio: fitted.generateAudio !== false };
  if (provider === 'google') delete (n as Json).duration;
  if (provider === 'aliyun' && (!/^[A-Za-z0-9-]{1,100}$/.test(cfg.workspace_id ?? '') || !(WAN_REGIONS as readonly string[]).includes(cfg.region ?? '') || p.prompt.length > 20_000)) throw new Error('Configure a valid Alibaba workspace and region and keep the prompt within 20000 characters.');
  const bases: Record<string, string> = { doubao: 'https://ark.cn-beijing.volces.com/api/v3', minimax: 'https://api.minimax.io', vidu: 'https://api.vidu.com', kling: 'https://api-singapore.klingai.com', google: 'https://generativelanguage.googleapis.com/v1beta', runway: 'https://api.dev.runwayml.com', aliyun: `https://${cfg.workspace_id}.${cfg.region}.maas.aliyuncs.com/api/v1` };
  let base = (cfg.base_url ?? bases[provider] ?? '').replace(/\/+$/, '');
  const headers: Record<string, string> = { Authorization: `Bearer ${cfg.api_key}`, 'Content-Type': 'application/json' };
  const frame = [...(first ? [{ type: 'image_url', role: 'first_frame', image_url: { url: first } }] : []), ...(last ? [{ type: 'image_url', role: 'last_frame', image_url: { url: last } }] : [])];
  const content = [{ type: 'text', text: p.prompt }, ...frame, ...images.map(url => ({ type: 'image_url', role: 'reference_image', image_url: { url } })), ...videos.map(url => ({ type: 'video_url', role: 'reference_video', video_url: { url } }))];
  const request: NativeRequest = { url: '', body: {}, headers, wanted, native: n, query: () => ({ url: '' }), state: () => ({ state: '' }) };
  if (provider === 'doubao') Object.assign(request, {
    url: base + '/contents/generations/tasks',
    body: {
      model: arkVideoModelId(model), content, duration: n.duration, ratio: n.ratio, resolution: n.resolution,
      generate_audio: n.generateAudio, watermark: false,
      ...(spec.seedanceExplicitEdit && p.operation === 'edit' ? { omni_reference_task_type: 'edit' } : {}),
      ...(n.seed !== undefined ? { seed: n.seed } : {}),
    },
    query: (id: string) => ({ url: base + '/contents/generations/tasks/' + encodeURIComponent(id) }),
    state: (d: Json) => ({ state: d.status, url: d.content?.video_url }),
  });
  if (provider === 'minimax') Object.assign(request, { url: base + '/v2/video_generation', body: { model, content, resolution: n.resolution.toUpperCase(), duration: n.duration, ratio: n.ratio }, query: (id: string) => ({ url: base + '/v2/query/video_generation/' + encodeURIComponent(id) }), state: (d: Json) => ({ state: d.task?.status, url: d.task?.content?.url }) });
  if (provider === 'vidu') {
    headers.Authorization = `Token ${cfg.api_key}`;
    const start = first ?? images[0];
    Object.assign(request, { url: base + '/ent/v2/' + (last ? 'start-end2video' : start ? 'img2video' : 'text2video'), body: { model, prompt: p.prompt, duration: n.duration, resolution: n.resolution, audio: n.generateAudio, off_peak: false, ...(n.seed !== undefined ? { seed: n.seed } : {}), ...(start ? { images: last ? [start, last] : [start] } : { aspect_ratio: n.ratio }) }, query: (id: string) => ({ url: base + '/ent/v2/tasks/' + encodeURIComponent(id) + '/creations' }), state: (d: Json) => ({ state: d.state ?? d.status, url: d.creations?.[0]?.url ?? d.video_url }) });
  }
  if (provider === 'kling') {
    const refs = first || images.length || videos.length;
    const contents: Json[] = [{ type: 'prompt', text: p.prompt }, ...videos.map((url, i) => ({ type: p.operation === 'edit' && i === 0 ? 'base_video' : 'feature_video', url, id: `Video${i + 1}` })), ...(first ? [{ type: 'first_frame', url: first }] : []), ...images.map((url, i) => ({ type: 'refer_image', url, id: `Image${i + 1}` })), ...(last ? [{ type: 'last_frame', url: last }] : [])];
    Object.assign(request, { url: base + '/' + (refs ? 'omni-video' : 'text-to-video') + '/' + (model.endsWith('flash') ? 'kling-4.0-flash' : 'kling-4.0'), body: { ...(refs ? { contents } : { prompt: p.prompt }), settings: { duration: n.duration, resolution: n.resolution, aspect_ratio: n.ratio }, options: { watermark_info: { enabled: false } } }, query: (id: string) => ({ url: base + '/tasks?' + new URLSearchParams({ task_ids: id }) }), state: (d: Json, id: string) => { const row = Array.isArray(d.data) ? d.data.find((r: Json) => r?.id === id) : null; return { state: row?.status, url: row?.outputs?.find((r: Json) => r?.type === 'video')?.url }; } });
  }
  if (provider === 'runway') {
    headers['X-Runway-Version'] = '2024-11-06'; const start = first ?? images[0];
    const ratio = ({ '16:9': '1280:720', '9:16': '720:1280', '1:1': '960:960', '4:3': '1104:832', '3:4': '832:1104', '21:9': '1584:672' } as Json)[n.ratio] ?? '1280:720';
    Object.assign(request, { url: base + '/v1/' + (start ? 'image_to_video' : 'text_to_video'), body: { model, promptText: p.prompt, ratio, duration: n.duration, ...(start ? { promptImage: start } : {}) }, query: (id: string) => ({ url: base + '/v1/tasks/' + encodeURIComponent(id) }), state: (d: Json) => ({ state: d.status, url: d.output?.[0] }) });
  }
  if (provider === 'aliyun') {
    headers['X-DashScope-Async'] = 'enable';
    const media = [...(first ? [{ type: 'first_frame', url: first }] : []), ...(last ? [{ type: 'last_frame', url: last }] : []), ...images.map(url => ({ type: 'reference_image', url })), ...videos.map(url => ({ type: 'reference_video', url }))];
    Object.assign(request, { url: base + '/services/aigc/video-generation/video-synthesis', body: { model, input: { prompt: p.prompt, ...(media.length ? { media } : {}) }, parameters: { resolution: n.resolution.toUpperCase(), ratio: n.ratio, duration: n.duration, audio: n.generateAudio,
      ...(spec.happyWan ? { watermark: false, reference_task_type: p.operation === 'edit' ? 'edit' : images.length || videos.length ? 'reference' : 'auto' } : {}),
      ...(n.seed !== undefined ? { seed: n.seed } : {}) } }, query: (id: string) => ({ url: base + '/tasks/' + encodeURIComponent(id) }), state: (d: Json) => ({ state: d.output?.task_status, url: d.output?.video_url }) });
  }
  if (provider === 'google-cloud') {
    const credentials = createVideoCloudCredentials(cfg.api_key, signal); request.token = credentials.token;
    base = cfg.base_url ?? `https://us-central1-aiplatform.googleapis.com/v1/projects/${credentials.projectId}/locations/us-central1/publishers/google/models/${model}`;
    const instance: Json = { prompt: p.prompt };
    if (prepareMedia && (first ?? images[0])) instance.image = await image((first ?? images[0])!, signal);
    if (prepareMedia && last) instance.lastFrame = await image(last, signal);
    Object.assign(request, { url: base + ':predictLongRunning', body: { instances: [instance], parameters: { aspectRatio: n.ratio, durationSeconds: n.duration, resolution: n.resolution, sampleCount: 1, generateAudio: n.generateAudio, ...(n.seed !== undefined ? { seed: n.seed } : {}) } }, query: (id: string) => ({ url: base + ':fetchPredictOperation', body: { operationName: id } }), state: (d: Json) => ({ state: d.error ? 'failed' : d.done ? 'completed' : 'running', inline: d.response?.videos?.[0]?.mimeType === 'video/mp4' ? d.response.videos[0].bytesBase64Encoded : undefined }) });
  }
  if (provider === 'google') {
    delete headers.Authorization; headers['x-goog-api-key'] = cfg.api_key;
    const input: Json[] = [{ type: 'text', text: p.prompt }];
    if (prepareMedia) for (const url of images) { const asset = await image(url, signal); input.push({ type: 'image', mime_type: asset.mimeType, data: asset.bytesBase64Encoded }); }
    if (prepareMedia) for (const url of videos) { const asset = await binary(url, signal, 20 * 1024 * 1024); validateDownloadedVideo(asset); input.push({ type: 'video', mime_type: 'video/mp4', data: asset.toString('base64') }); }
    Object.assign(request, { url: base + '/interactions', body: { model, input, background: true, response_format: { type: 'video', delivery: 'uri', aspect_ratio: n.ratio, resolution: n.resolution } }, query: (id: string) => ({ url: base + '/interactions/' + encodeURIComponent(id) }), state: (d: Json) => { const video = d.steps?.filter((s: Json) => s?.type === 'model_output').flatMap((s: Json) => Array.isArray(s.content) ? s.content : []).find((v: Json) => v?.type === 'video'); return { state: d.status, ...(video?.mime_type === 'video/mp4' ? { inline: video.data, url: video.uri, googleFile: true } : {}) }; } });
  }
  return request;
}
async function json(url: string, headers: Record<string, string>, body: Json | undefined, timeoutMs: number, signal?: AbortSignal, maxBytes = 1024 * 1024): Promise<Json> {
  return fetchAndReadWithTimeout(url, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined, signal, redirect: 'error', timeoutMs }, async (res, bounded) => {
    if (!res.ok) { await res.body?.cancel(); throw new ProviderHttpError(res.status); }
    const data = JSON.parse((await readResponseBytes(res, maxBytes, bounded)).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('The provider returned an invalid task envelope.');
    return data;
  });
}
async function writeTaskReceipt(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try { await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' }); await fs.rename(temporary, path); }
  finally { await fs.rm(temporary, { force: true }); }
}
export async function generateNativeVideo(p: VideoParams, cfg: VideoProviderConfig, opts: GenerateVideoOpts): Promise<VideoResult> {
  opts.signal?.throwIfAborted();
  const req = await nativeVideoRequest(cfg, p, opts.signal, !opts.resumeTaskId);
  const out = resolve(p.output), lockPath = `${out}.video.lock`, receiptPath = `${out}.video-task.json`;
  await fs.mkdir(dirname(out), { recursive: true });
  const claim = await fs.open(lockPath, 'wx').catch(() => { throw new Error('Another native video request owns this output; inspect its existing result before retrying.'); });
  const recordsEndpoint = cfg.provider === 'orkas' || cfg.provider === 'openrouter' || cfg.provider === 'loopling';
  let ownsReceipt = false;
  let replayingDispatch = false;
  const requestSignature = (cfg.provider === 'orkas' || cfg.provider === 'loopling') && req.createHeaders
    ? createHash('sha256').update(req.url).update(JSON.stringify(req.body)).digest('hex') : undefined;
  try {
    if (await fs.lstat(out).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; })) throw new Error('The native video output already exists; choose a new output and preserve the existing file.');
    if (opts.resumeTaskId) {
      const previous = JSON.parse(await fs.readFile(receiptPath, 'utf8'));
      if (previous.provider !== cfg.provider || previous.phase !== 'accepted' || previous.task_id !== opts.resumeTaskId) throw new Error('The accepted task receipt does not match this request.');
      if (recordsEndpoint && (previous.api !== req.url || previous.model !== req.body.model)) throw new Error('Use the original API address and model to collect this task.');
      if (cfg.provider === 'openrouter') req.query(opts.resumeTaskId, previous);
    } else {
      try {
        await fs.writeFile(receiptPath, JSON.stringify({ provider: cfg.provider, phase: 'preflight', created_at: new Date().toISOString() }) + '\n', { flag: 'wx' });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const prior = requestSignature ? JSON.parse(await fs.readFile(receiptPath, 'utf8')) : undefined;
        if (!prior || prior.provider !== cfg.provider || prior.phase !== 'dispatch_started' || prior.request_signature !== requestSignature) {
          throw new Error('An existing video task receipt owns this output; inspect its outcome before submitting another generation.');
        }
        if (prior.idempotency_key) req.createHeaders = { 'idempotency-key': prior.idempotency_key };
        replayingDispatch = true;
      }
    }
    ownsReceipt = true;
    const result = await generateClaimedVideo(p, cfg, opts, req, receiptPath, requestSignature, replayingDispatch);
    await writeTaskReceipt(receiptPath, { provider: cfg.provider, phase: 'completed', task_id: result.task_id, output: result.output, bytes: result.bytes });
    const model = recordsEndpoint ? req.body.model : p.model ?? cfg.model ?? VIDEO_MODEL_SPECS[cfg.provider!]?.[0]?.id ?? '';
    await writeGenerationRecord(result.output, { kind: 'video', prompt: p.prompt, model: `${cfg.provider}/${model}`, request: { ...recordedReferences(p), ratio: p.ratio, duration: p.duration, resolution: p.resolution, generate_audio: p.generate_audio } });
    return result;
  } catch (cause) {
    if (!ownsReceipt || cause instanceof LooplingError) throw cause;
    throw Object.assign(new Error(`Native video dispatch or tracking stopped. Inspect task receipt ${receiptPath} before any new paid request; do not automatically resubmit.`, { cause }), { task_id: (cause as any)?.task_id, post_dispatch: (cause as any)?.post_dispatch });
  } finally { await claim.close(); await fs.rm(lockPath, { force: true }); }
}
async function generateClaimedVideo(p: VideoParams, cfg: VideoProviderConfig, opts: GenerateVideoOpts, req: NativeRequest, receiptPath: string, requestSignature: string | undefined, replayingDispatch: boolean): Promise<VideoResult> {
  const now = opts.now ?? Date.now;
  let deadline = now() + 3_600_000;
  if (req.token) req.headers.Authorization = `Bearer ${await req.token()}`;
  if (!opts.resumeTaskId) await writeTaskReceipt(receiptPath, { provider: cfg.provider, phase: 'dispatch_started', started_at: new Date().toISOString(),
    ...(requestSignature ? { request_signature: requestSignature } : {}),
    ...(cfg.provider === 'loopling' ? { idempotency_key: req.createHeaders?.['idempotency-key'] } : {}) });
  const query = opts.resumeTaskId ? req.query(opts.resumeTaskId) : undefined;
  let created;
  try {
    created = query ? await json(query.url, req.headers, query.body, 30_000, opts.signal, cfg.provider?.startsWith('google') ? 140 * 1024 * 1024 : undefined)
      : req.create ? await req.create({ ...req.headers, ...req.createHeaders }, opts.signal)
      : await json(req.url, { ...req.headers, ...req.createHeaders }, req.body, 60_000, opts.signal, cfg.provider?.startsWith('google') ? 140 * 1024 * 1024 : undefined);
  } catch (error) {
    if (!query && !replayingDispatch && (error instanceof LooplingError || (cfg.provider === 'orkas' || cfg.provider === 'openrouter') && error instanceof ProviderHttpError &&
        [400, 401, 402, 403, 413, 422, 429].includes(error.status))) await fs.rm(receiptPath, { force: true });
    throw error;
  }
  const id = opts.resumeTaskId ?? created.id ?? created.task_id ?? created.name ?? created.data?.id ?? created.output?.task_id;
  if (typeof id !== 'string' || !id || id.length > 1024) throw new Error('Video creation returned no valid task receipt; do not automatically resubmit.');
  const accepted = { provider: cfg.provider, phase: 'accepted', task_id: id,
    ...(cfg.provider === 'orkas' || cfg.provider === 'openrouter' || cfg.provider === 'loopling' ? { api: req.url, model: req.body.model } : {}) };
  if (cfg.provider === 'openrouter') {
    if (!opts.resumeTaskId) await writeTaskReceipt(receiptPath, accepted);
    const pollingUrl = req.query(id, created).url;
    await writeTaskReceipt(receiptPath, { ...accepted, polling_url: pollingUrl });
  } else {
    await writeTaskReceipt(receiptPath, accepted);
  }
  let failures = 0, current = created;
  try {
    while (now() < deadline) {
      opts.signal?.throwIfAborted();
      const poll = req.state(current, id), state = String(poll.state ?? '').toLowerCase();
      if (poll.until) deadline = Math.max(deadline, poll.until);
      if (['success', 'succeeded', 'completed'].includes(state)) {
        let buf: Buffer;
        if (poll.inline) {
          if (poll.inline.length > Math.ceil(MAX_VIDEO / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(poll.inline)) throw new Error('Invalid video encoding.');
          buf = Buffer.from(poll.inline, 'base64');
          if (buf.toString('base64') !== poll.inline) throw new Error('Invalid video encoding.');
        } else if (poll.url && poll.googleFile) {
          const uri = new URL(poll.url); const match = /^\/v1beta\/files\/([A-Za-z0-9_-]+)(?::download)?$/.exec(uri.pathname);
          if (uri.protocol !== 'https:' || uri.hostname !== 'generativelanguage.googleapis.com' || !match) throw new Error('Unsupported Google video file URL.');
          const fileUrl = `https://generativelanguage.googleapis.com/v1beta/files/${match[1]}`;
          const fileHeaders = { 'x-goog-api-key': cfg.api_key! };
          let ready = false;
          for (let attempts = 0; attempts < 120 && now() < deadline; attempts++) {
            const file = await json(fileUrl, fileHeaders, undefined, Math.min(30_000, Math.max(1, deadline - now())), opts.signal);
            if (file.state === 'ACTIVE') { ready = true; break; }
            if (file.state !== 'PROCESSING') throw new Error('The generated Google file is unavailable.');
            await new Promise<void>((done, reject) => {
              const abort = () => { clearTimeout(timer); reject(opts.signal?.reason); };
              const timer = setTimeout(() => { opts.signal?.removeEventListener('abort', abort); done(); }, opts.pollIntervalMs ?? 1000);
              opts.signal?.addEventListener('abort', abort, { once: true }); if (opts.signal?.aborted) abort();
            });
          }
          if (!ready) throw new Error('The generated Google file is still processing; retain its task receipt.');
          buf = await binary(`${fileUrl}:download?alt=media`, opts.signal, MAX_VIDEO, fileHeaders);
        } else {
          if (typeof poll.url !== 'string' || !poll.url) throw new Error('Video task completed without a video output.');
          buf = cfg.provider === 'orkas'
            ? await downloadOrkasVideo(poll.url, req.headers, opts.signal, MAX_VIDEO)
            : cfg.provider === 'openrouter'
              ? await downloadOpenRouterVideo(poll.url, req.headers, poll.signed === true, opts.signal, MAX_VIDEO)
              : await binary(poll.url, opts.signal, poll.maxBytes);
        }
        validateDownloadedVideo(buf);
        const out = resolve(p.output), source = `${out}.${randomUUID()}.source.mp4`, converted = `${out}.${randomUUID()}.mp4`;
        await fs.mkdir(dirname(out), { recursive: true });
        try {
          await fs.writeFile(source, buf, { flag: 'wx' });
          const measured = await probeMedia(source);
          if (!(measured.width > 0 && measured.height > 0 && measured.duration > 0)) throw new Error('The returned bytes contain no readable video.');
          const conversion = videoOutputConversion(req.wanted, { ...req.native, duration: measured.duration });
          if (conversion.duration || conversion.mute || conversion.filters.length) {
            await runOk(resolveFfmpegTools().ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-threads', '2', '-i', source, ...(conversion.duration ? ['-t', String(conversion.duration)] : []), '-map', '0:v:0', ...(conversion.mute ? ['-an'] : ['-map', '0:a?']), ...(conversion.filters.length ? ['-vf', conversion.filters.join(',')] : []), '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', ...(conversion.mute ? [] : conversion.audioFilters.length ? ['-af', conversion.audioFilters.join(','), '-c:a', 'aac'] : ['-c:a', 'copy']), '-movflags', '+faststart', converted], { signal: opts.signal, timeoutMs: 120_000, maxBuffer: 64 * 1024 });
            await fs.link(converted, out);
          } else await fs.link(source, out);
          return { output: out, bytes: (await fs.stat(out)).size, task_id: id };
        } finally { await Promise.all([fs.rm(source, { force: true }), fs.rm(converted, { force: true })]); }
      }
      if (['failed', 'fail', 'cancelled', 'canceled', 'expired', 'unknown'].includes(state)) {
        if ((cfg.provider === 'orkas' || cfg.provider === 'openrouter' || cfg.provider === 'loopling') && state !== 'unknown') {
          await writeTaskReceipt(receiptPath, { provider: cfg.provider, phase: 'terminal', task_id: id, status: state });
        }
        throw poll.error ?? new Error('The provider could not complete the accepted video task.');
      }
      if (state && !['queued', 'pending', 'submitted', 'running', 'processing', 'in_progress'].includes(state)) throw new Error('Unknown accepted task state.');
      await new Promise<void>((done, reject) => { const aborted = () => { clearTimeout(timer); reject(opts.signal?.reason); }; const timer = setTimeout(() => { opts.signal?.removeEventListener('abort', aborted); done(); }, Math.min(opts.pollIntervalMs ?? 10_000, Math.max(0, deadline - now()))); opts.signal?.addEventListener('abort', aborted, { once: true }); if (opts.signal?.aborted) aborted(); });
      const query = req.query(id, current);
      try {
        if (req.token) req.headers.Authorization = `Bearer ${await req.token()}`;
        current = await json(query.url, req.headers, query.body, Math.min(30_000, Math.max(1, deadline - now())), opts.signal, cfg.provider?.startsWith('google') ? 140 * 1024 * 1024 : undefined); failures = 0;
      } catch (error) {
        if (opts.signal?.aborted || !(error instanceof RequestTimeoutError || error instanceof ProviderHttpError && (error.status === 429 || error.status >= 500)) || ++failures >= 5) throw error;
      }
    }
    throw new Error('Accepted video task reached its tracking deadline.');
  } catch (cause) { throw Object.assign(cause instanceof LooplingError ? cause : new Error('Video tracking or delivery stopped after creation; preserve the task receipt and do not automatically submit another generation.', { cause }), { task_id: id, post_dispatch: true }); }
}
