import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateNativeVideo, nativeVideoRequest } from '../src/video/native.js';
describe('native BYO video contracts', () => {
  const cfg = (provider: string, model: string) => ({ provider, model, api_key: 'test-key', base_url: 'https://provider.invalid', workspace_id: 'studio', region: 'cn-beijing' } as any);
  const p = { prompt: 'Keep the product', output: 'result.mp4', duration: 5, ratio: '16:9', resolution: '720p' } as any;
  it('sends explicit edit modes and rejects unsupported HappyWan combinations', async () => {
    const edit = { ...p, reference_video_urls: ['https://example.invalid/src.mp4'], operation: 'edit' };
    const seed = await nativeVideoRequest(cfg('doubao', 'doubao-seedance-2-6-261215'), edit);
    expect(seed.body).toMatchObject({ duration: -1, ratio: 'adaptive', omni_reference_task_type: 'edit' });
    const wan = cfg('aliyun', 'happywan-prime');
    expect((await nativeVideoRequest(wan, edit)).body.parameters).toMatchObject({ reference_task_type: 'edit', duration: -1, watermark: false });
    await expect(nativeVideoRequest(wan, { ...p, seed: 3 })).rejects.toThrow(/seed/i);
    await expect(nativeVideoRequest(wan, { ...p, resolution: '4k', first_frame_url: 'https://example.invalid/f.png' })).rejects.toThrow(/4k/i);
  });
  it('keeps first/last frames distinct from generic references and rejects unsupported combinations before dispatch', async () => {
    const seed = await nativeVideoRequest(cfg('doubao', 'doubao-seedance-2-5-flash'), { ...p, first_frame_url: 'https://media.invalid/first.png', last_frame_url: 'https://media.invalid/last.png' });
    expect(seed.body.model).toBe('doubao-seedance-2-5-flash-261115');
    expect(seed.body).not.toHaveProperty('omni_reference_task_type');
    expect(seed.body.content).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'first_frame' }), expect.objectContaining({ role: 'last_frame' })]));
    await expect(nativeVideoRequest(cfg('runway', 'gen4.5'), { ...p, last_frame_url: 'https://media.invalid/end.png' })).rejects.toThrow(/first/);
    await expect(nativeVideoRequest(cfg('minimax', 'MiniMax-H3'), { ...p, first_frame_url: 'https://media.invalid/a.png', reference_image_urls: ['https://media.invalid/b.png'] })).rejects.toThrow(/combine/);
  });
  it('sends the native edit mode and automatic duration when editing source footage with Flash', async () => {
    const source = 'https://media.invalid/source.mp4';
    const request = await nativeVideoRequest(cfg('doubao', 'doubao-seedance-2-5-flash'), {
      prompt: 'Change the background', output: 'result.mp4', operation: 'edit', reference_video_urls: [source],
    });
    expect(request.body).toMatchObject({
      model: 'doubao-seedance-2-5-flash-261115', omni_reference_task_type: 'edit', duration: -1, ratio: 'adaptive',
      content: expect.arrayContaining([{ type: 'video_url', role: 'reference_video', video_url: { url: source } }]),
    });
  });
  it('pins Mini for Ark but rejects unsupported source edits before preparing media', async () => {
    const mini = await nativeVideoRequest(cfg('doubao', 'doubao-seedance-2-0-mini'), p);
    expect(mini.body.model).toBe('doubao-seedance-2-0-mini-260615');
    await expect(nativeVideoRequest(cfg('google', 'gemini-omni-1.1-flash'), {
      ...p, operation: 'edit', reference_video_urls: ['https://media.invalid/source.mp4'],
    }, undefined, false)).rejects.toThrow(/Editing requires a supported source video/);
  });
  it.each([
    ['minimax', 'MiniMax-H3', '/v2/video_generation'],
    ['vidu', 'viduq3-pro', '/ent/v2/text2video'],
    ['kling', 'kling-v4-0', '/text-to-video/kling-4.0'],
    ['runway', 'gen4.5', '/v1/text_to_video'],
    ['aliyun', 'wan3.0-video', '/services/aigc/video-generation/video-synthesis'],
  ])('uses %s native request and result envelopes', async (provider, model, suffix) => {
    const request = await nativeVideoRequest(cfg(provider, model), p);
    expect(request.url).toBe('https://provider.invalid' + suffix);
    expect(JSON.stringify(request.body)).toContain(p.prompt);
  });
  it('keeps an overlong request rejected rather than silently losing the end of its action', async () => {
    await expect(nativeVideoRequest(cfg('minimax', 'MiniMax-H3'), { ...p, duration: 30 })).rejects.toThrow(/duration/);
  });
});

import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveFfmpegTools, runOk } from '@orkas/video-studio-core';
import { probeMedia } from '../src/edit/edit.js';
let directory: string, mp4: Buffer;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ovs-native-video-'));
  const file = join(directory, 'source.mp4');
  await runOk(resolveFfmpegTools().ffmpeg, ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24:duration=2', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file], { timeoutMs: 30_000 });
  mp4 = await readFile(file);
});
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });
afterEach(() => vi.unstubAllGlobals());
it.each([
  ['minimax', 'MiniMax-H3', { task: { status: 'success', content: { url: 'https://media.invalid/result.mp4' } } }],
  ['vidu', 'viduq3-pro', { state: 'success', creations: [{ url: 'https://media.invalid/result.mp4' }] }],
  ['kling', 'kling-v4-0', { data: [{ id: 'task-one', status: 'completed', outputs: [{ type: 'video', url: 'https://media.invalid/result.mp4' }] }] }],
  ['runway', 'gen4.5', { status: 'SUCCEEDED', output: ['https://media.invalid/result.mp4'] }],
  ['aliyun', 'wan3.0-video', { output: { task_status: 'SUCCEEDED', video_url: 'https://media.invalid/result.mp4' } }],
])('tracks %s once, recovers a transient poll failure and downloads a probeable file without forwarding credentials', async (provider, model, completed) => {
  let creates = 0, polls = 0, downloads = 0;
  const fetch = vi.fn(async (url: any, init: any) => {
    if (String(url).startsWith('https://media.invalid')) { downloads++; expect(init.headers?.Authorization).toBeUndefined(); return new Response(mp4); }
    if (init.method === 'POST') { creates++; return Response.json({ id: 'task-one' }); }
    polls++; return polls === 1 ? new Response('', { status: 503 }) : Response.json(completed);
  }); vi.stubGlobal('fetch', fetch);
  const result = await generateNativeVideo({ prompt: 'Action', output: join(directory, provider + '.mp4'), duration: 2, ratio: '16:9', resolution: '720p' }, { provider, model, api_key: 'local-key', base_url: 'https://provider.invalid', workspace_id: 'studio', region: 'cn-beijing' } as any, { pollIntervalMs: 0 });
  expect(result.task_id).toBe('task-one'); expect(creates).toBe(1); expect(polls).toBe(2); expect(downloads).toBe(1);
  expect(await probeMedia(result.output)).toMatchObject({ v_codec: 'h264', width: expect.any(Number) });
});
it('refuses an existing native output before any paid dispatch and keeps its bytes', async () => {
  const output=join(directory,'keep-original.mp4'); await writeFile(output,mp4);
  const fetch=vi.fn().mockRejectedValue(new Error('must not dispatch')); vi.stubGlobal('fetch',fetch);
  await expect(generateNativeVideo({prompt:'Action',output},{provider:'runway',model:'gen4.5',api_key:'local-key'},{})).rejects.toThrow(/existing|already exists/i);
  expect(fetch).not.toHaveBeenCalled(); expect(await readFile(output)).toEqual(mp4);
});
it('retains accepted task identity on tracking failure and never automatically resubmits', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ id: 'accepted' })).mockResolvedValueOnce(Response.json({ status: 'FAILED' })); vi.stubGlobal('fetch', fetch);
  await expect(generateNativeVideo({ prompt: 'Action', output: join(directory, 'failed.mp4') }, { provider: 'runway', model: 'gen4.5', api_key: 'local-key' }, { pollIntervalMs: 0 })).rejects.toMatchObject({ task_id: 'accepted', post_dispatch: true });
  expect(fetch).toHaveBeenCalledTimes(2);
  const receipt=JSON.parse(await readFile(join(directory,'failed.mp4.video-task.json'),'utf8'));
  expect(receipt).toMatchObject({phase:'accepted',task_id:'accepted'}); expect(JSON.stringify(receipt)).not.toContain('local-key');
  await expect(generateNativeVideo({prompt:'Action',output:join(directory,'failed.mp4')},{provider:'runway',model:'gen4.5',api_key:'local-key'},{})).rejects.toThrow(/receipt|existing/i);
  expect(fetch).toHaveBeenCalledTimes(2);
});
it('waits for a Google file to become active and sends its key only to the validated Files API', async () => {
  let metadata = 0;
  const fetch = vi.fn(async (url: any, init: any) => {
    const value = String(url);
    if (value.endsWith('/interactions')) return Response.json({ id: 'google-task' });
    if (value.endsWith('/interactions/google-task')) return Response.json({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', uri: 'https://generativelanguage.googleapis.com/v1beta/files/file-one' }] }] });
    expect(init.headers['x-goog-api-key']).toBe('local-key');
    if (value.includes(':download')) { expect(metadata).toBe(2); return new Response(mp4); }
    metadata++; return Response.json({ state: metadata === 1 ? 'PROCESSING' : 'ACTIVE' });
  }); vi.stubGlobal('fetch', fetch);
  const result = await generateNativeVideo({ prompt: 'Action', output: join(directory, 'google.mp4'), duration: 2 }, { provider: 'google', model: 'gemini-omni-1.1-flash', api_key: 'local-key', base_url: 'https://provider.invalid' }, { pollIntervalMs: 0 });
  expect(result.task_id).toBe('google-task'); expect(metadata).toBe(2);
});

import { videoProviderLimits } from '../src/video/video.js';
it('uses the selected Seedance generation limits rather than an older tier when validating a plan', () => {
  expect(videoProviderLimits({ provider: 'doubao', model: 'doubao-seedance-2-5-260628' }).durations).toEqual({ min: 4, max: 30 });
  expect(videoProviderLimits({ provider: 'doubao', model: 'doubao-seedance-2-0-260128' }).durations).toEqual({ min: 4, max: 15 });
});
it('collects an explicitly resumed accepted task without another create request', async () => {
  const output = join(directory, 'resumed.mp4');
  await writeFile(`${output}.video-task.json`, JSON.stringify({ provider: 'runway', phase: 'accepted', task_id: 'already-accepted' }));
  let posts = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: any, init: any) => {
    if (init.method === 'POST') { posts++; throw new Error('Must never create another paid task'); }
    if (String(url).endsWith('/v1/tasks/already-accepted')) return Response.json({ status: 'SUCCEEDED', output: ['https://media.invalid/resumed.mp4'] });
    return new Response(mp4);
  }));
  const result = await generateNativeVideo({ prompt: 'Original action', output, duration: 2 }, { provider: 'runway', model: 'gen4.5', api_key: 'local-key' }, { resumeTaskId: 'already-accepted', pollIntervalMs: 0 });
  expect(posts).toBe(0);
  expect(result.task_id).toBe('already-accepted');
  expect((await probeMedia(output)).duration).toBeCloseTo(2, 1);
});

describe('Orkas public video generation', () => {
  it('requires a quote before submitting, then downloads the accepted task without sharing the key with storage', async () => {
    const output = join(directory, 'orkas.mp4');
    const api = 'https://orkas.ai/v1';
    const cfg = { provider: 'orkas' as const, model: 'minimax-h3-lite', api_key: 'fixture' };
    const params = { prompt: 'A quiet lake', output, duration: 4, resolution: '480p' as const, ratio: '16:9' as const };
    const calls: Array<{ url: string; method: string; headers: Headers; body?: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method), headers: new Headers(init.headers), body: init.body ? JSON.parse(String(init.body)) : undefined });
      if (url === api + '/videos/estimate') return Response.json({ quote_id: 'quote-1', usage: { credits_milli: 80000 } });
      if (url === api + '/videos') return Response.json({ id: 'task-1', status: 'processing' });
      if (url === api + '/videos/task-1') return Response.json({ id: 'task-1', status: 'completed' });
      if (url === api + '/videos/task-1/content') return new Response(null, { status: 302, headers: { Location: 'https://storage.invalid/asset.mp4' } });
      if (url === 'https://storage.invalid/asset.mp4') return new Response(mp4);
      return new Response(null, { status: 404 });
    }));
    const { generateVideo, estimateVideo } = await import('../src/video/video.js');
    await expect(generateVideo(params, { video: cfg })).rejects.toThrow(/quote/i);
    expect(calls).toHaveLength(0);
    const quote = await estimateVideo(params, { video: cfg });
    expect(quote).toMatchObject({ quote_id: 'quote-1', credits_milli: 80000 });
    const result = await generateVideo({ ...params, quote_id: quote.quote_id }, { video: cfg }, { pollIntervalMs: 0 });
    expect(result.task_id).toBe('task-1');
    expect(calls.map(c => c.url)).toEqual([
      api + '/videos/estimate', api + '/videos', api + '/videos/task-1',
      api + '/videos/task-1/content', 'https://storage.invalid/asset.mp4',
    ]);
    expect(calls[1].body).toEqual({ ...calls[0].body, quote_id: 'quote-1' });
    expect(calls[1].headers.get('idempotency-key')).toBeTruthy();
    expect(calls[3].headers.get('authorization')).toBe('Bearer fixture');
    expect(calls[4].headers.has('authorization')).toBe(false);
    expect(await readFile(output)).toEqual(mp4);
  });
});

it('reuses the Orkas idempotency key after an uncertain submit and rejects a new quote for that output', async () => {
  const output = join(directory, 'orkas-replay.mp4');
  const cfg = { provider: 'orkas' as const, model: 'minimax-h3-lite', api_key: 'fixture' };
  const params = { prompt: 'A quiet lake', output, quote_id: 'original-quote' };
  const keys: Array<string | null> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      keys.push(new Headers(init.headers).get('idempotency-key'));
      if (keys.length === 1) throw new Error('Connection lost after submission');
      return Response.json({ id: 'recoverable-task', status: 'completed' });
    }
    if (url.endsWith('/recoverable-task/content')) return new Response(mp4);
    return new Response(null, { status: 404 });
  }));
  const { generateVideo } = await import('../src/video/video.js');
  await expect(generateVideo(params, { video: cfg })).rejects.toThrow(/receipt/);
  await expect(generateVideo({ ...params, quote_id: 'different-quote' }, { video: cfg })).rejects.toThrow(/existing video task receipt/);
  expect(keys).toHaveLength(1);
  expect((await generateVideo(params, { video: cfg })).task_id).toBe('recoverable-task');
  expect(keys[1]).toBe(keys[0]);
  expect(keys[0]).toBeTruthy();
});

describe('OpenRouter video delivery', () => {
  const config = { video: { provider: 'openrouter' as const, api_key: 'fixture', base_url: 'https://eu.openrouter.ai/api/v1' } };
  const endpoint = 'https://eu.openrouter.ai/api/v1/videos';

  it.each([true, false])('collects the existing accepted task after an interrupted poll (signed output: %s)', async signed => {
    const { generateVideo } = await import('../src/video/video.js');
    const output = join(directory, `openrouter-${signed}.mp4`);
    const polling = endpoint + '/job-1?region=eu';
    const content = endpoint + '/job-1/content?index=0';
    const storage = 'https://storage.example.invalid/output.mp4';
    let submits = 0;
    let restored = false;
    const fetchProvider = vi.fn(async (url: string, init: RequestInit) => {
      const auth = new Headers(init.headers).get('authorization');
      if (url === endpoint && init.method === 'POST') {
        submits++;
        expect(auth).toBe('Bearer fixture');
        expect(JSON.parse(String(init.body)).frame_images).toEqual([
          { type: 'image_url', image_url: { url: 'https://media.invalid/start.png' }, frame_type: 'first_frame' },
          { type: 'image_url', image_url: { url: 'https://media.invalid/end.png' }, frame_type: 'last_frame' },
        ]);
        return Response.json({ id: 'job-1', status: 'pending', polling_url: polling }, { status: 202 });
      }
      if (url === polling) {
        expect(auth).toBe('Bearer fixture');
        expect(init.redirect).toBe('error');
        if (!restored) throw new Error('Fixture interrupts the status request');
        return Response.json({ status: 'completed', ...(signed ? { urls: [content] } : { unsigned_urls: [content] }) });
      }
      if (url === content) {
        expect(auth).toBe(signed ? null : 'Bearer fixture');
        if (signed) return new Response(null, { status: 302, headers: { location: storage } });
      } else {
        expect(url).toBe(storage);
        expect(auth).toBeNull();
      }
      return new Response(new Uint8Array(mp4));
    });
    vi.stubGlobal('fetch', fetchProvider);
    const request = { prompt: 'Move between two frames', output, first_frame_url: 'https://media.invalid/start.png', last_frame_url: 'https://media.invalid/end.png' };
    await expect(generateVideo(request, config, { pollIntervalMs: 1 })).rejects.toMatchObject({ task_id: 'job-1' });
    expect(JSON.parse(await readFile(output + '.video-task.json', 'utf8'))).toMatchObject({ phase: 'accepted', polling_url: polling });
    restored = true;
    await expect(generateVideo(request, config, { resumeTaskId: 'job-1' })).resolves.toMatchObject({ output, task_id: 'job-1' });
    expect(submits).toBe(1);
    expect(await readFile(output)).toEqual(mp4);
  });

  it('stops on an expired task and preserves its final receipt', async () => {
    const output = join(directory, 'openrouter-expired.mp4');
    const fetchProvider = vi.fn(async (url: string) => url === endpoint
      ? Response.json({ id: 'expired-job', status: 'pending' })
      : Response.json({ status: 'expired' }));
    vi.stubGlobal('fetch', fetchProvider);
    await expect(generateNativeVideo({ prompt: 'An empty studio', output }, config.video, { pollIntervalMs: 1 })).rejects.toMatchObject({ task_id: 'expired-job' });
    expect(fetchProvider).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await readFile(output + '.video-task.json', 'utf8'))).toMatchObject({ phase: 'terminal', status: 'expired' });
  });

  it('only sends credentials to the configured OpenRouter origin', async () => {
    const output = join(directory, 'openrouter-other-origin.mp4');
    const fetchProvider = vi.fn(async () => Response.json({
      id: 'job-2', status: 'pending', polling_url: 'https://openrouter.ai/api/v1/videos/job-2',
    }));
    vi.stubGlobal('fetch', fetchProvider);
    await expect(generateNativeVideo({ prompt: 'An empty studio', output }, config.video, { pollIntervalMs: 1 })).rejects.toThrow();
    expect(fetchProvider).toHaveBeenCalledTimes(1);
    expect(fetchProvider).toHaveBeenCalledWith(endpoint, expect.objectContaining({ method: 'POST' }));
    expect(JSON.parse(await readFile(output + '.video-task.json', 'utf8'))).toMatchObject({ phase: 'accepted', task_id: 'job-2' });
  });
});

describe('loopling video delivery', () => {
  const api = 'https://loopling.ai/v1';
  const video = { provider: 'loopling' as const, api_key: 'fixture' };
  const task = {
    id: 'vgen_1', object: 'video.generation', status: 'queued', model: 'seedance-2.5-flash', created_at: '2026-12-23T08:00:00Z', ink_reserved: 26,
    estimated_seconds: 138, deadline_at: '2026-12-23T08:30:00Z', running_late: false,
  };
  const done = { ...task, status: 'succeeded', ink_charged: 26, video: {
    url: 'https://media.invalid/clip.mp4?signature=one', expires_at: '2026-12-30T08:03:00Z', content_type: 'video/mp4', duration_seconds: 5, resolution: '480p', aspect_ratio: '16:9' } };
  const refusal = (status: number, type: string, code: string, message: string) =>
    Response.json({ error: { type, code, message, request_id: 'req_1' } }, { status });
  const receipt = async (output: string) => JSON.parse(await readFile(output + '.video-task.json', 'utf8'));

  it('uploads an inline first frame, then collects a paid clip after a failed download without paying again', async () => {
    const output = join(directory, 'loopling.mp4');
    let submits = 0, downloads = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      if (url.startsWith('https://media.invalid/')) {
        expect(headers.has('authorization')).toBe(false);
        return ++downloads === 1 ? new Response(null, { status: 503 }) : new Response(new Uint8Array(mp4));
      }
      expect(headers.get('authorization')).toBe('Bearer fixture');
      if (url === api + '/files') {
        expect((init.body as FormData).get('file')).toMatchObject({ type: 'image/png', size: 4 });
        return Response.json({ id: 'file_1', object: 'file', kind: 'image' }, { status: 201 });
      }
      if (url === api + '/video/generations') {
        submits++;
        expect(headers.get('idempotency-key')).toMatch(/^[\w-]{36}$/);
        expect(JSON.parse(String(init.body))).toEqual({
          model: 'seedance-2.5-flash', prompt: 'The lamp turns on', duration: 5, resolution: '480p', aspect_ratio: '16:9',
          first_frame_url: 'file_1', metadata: { client: 'OrkasVideoStudio' },
        });
        return Response.json(task, { status: 202 });
      }
      expect(url).toBe(api + '/video/generations/vgen_1');
      return Response.json(done);
    }));
    const { generateVideo } = await import('../src/video/video.js');
    const request = { prompt: 'The lamp turns on', output, image_url: 'data:image/png;base64,iVBORw==', duration: 5, resolution: '480p' as const, ratio: '16:9' as const };
    await expect(generateVideo(request, { video }, { pollIntervalMs: 1 })).rejects.toMatchObject({ task_id: 'vgen_1', post_dispatch: true });
    expect(await receipt(output)).toMatchObject({ phase: 'accepted', task_id: 'vgen_1' });
    expect(await generateVideo(request, { video }, { resumeTaskId: 'vgen_1' })).toMatchObject({ output, task_id: 'vgen_1' });
    expect(submits).toBe(1);
    expect(await readFile(output)).toEqual(mp4);
    expect(JSON.stringify(await receipt(output))).not.toContain('fixture');
  });

  it('shows a refusal in its own words and leaves the output free for a corrected request', async () => {
    const output = join(directory, 'loopling-refused.mp4');
    const keys: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      keys.push(new Headers(init.headers).get('idempotency-key'));
      return keys.length === 1
        ? refusal(400, 'invalid_request_error', 'invalid_duration', 'seedance-2.5-flash renders 4 to 30 seconds')
        : refusal(503, 'provider_error', 'provider_unavailable', 'seedance-2.5-flash is temporarily unavailable');
    }));
    await expect(generateNativeVideo({ prompt: 'A quiet lake', output, duration: 60 }, video, {})).rejects.toThrow('HTTP 400): seedance-2.5-flash renders 4 to 30 seconds');
    await expect(generateNativeVideo({ prompt: 'A quiet lake', output, duration: 5 }, video, {})).rejects.toThrow('HTTP 503): seedance-2.5-flash is temporarily unavailable');
    expect(new Set(keys).size).toBe(2);
    await expect(readFile(output + '.video-task.json')).rejects.toThrow(/ENOENT/);
  });

  it.each([
    ['a lost connection', () => { throw new Error('Connection lost after submission'); }],
    ['a gateway page', () => new Response('<html>Bad gateway</html>', { status: 502 })],
    ['a server error', () => refusal(500, 'server_error', 'internal_error', 'Something went wrong')],
  ])('replays the same request after %s, so an accepted clip is never paid for twice', async (name, uncertain) => {
    const output = join(directory, `loopling-${name.replaceAll(' ', '-')}.mp4`);
    const keys: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (init.method !== 'POST') return url.startsWith(api) ? Response.json(done) : new Response(new Uint8Array(mp4));
      keys.push(new Headers(init.headers).get('idempotency-key'));
      return keys.length === 1 ? uncertain() : Response.json(task, { status: 202 });
    }));
    const params = { prompt: 'A quiet lake', output };
    await expect(generateNativeVideo(params, video, {})).rejects.toThrow(/receipt/);
    await expect(generateNativeVideo({ ...params, prompt: 'A storm' }, video, {})).rejects.toThrow(/existing video task receipt/);
    expect((await generateNativeVideo(params, video, { pollIntervalMs: 1 })).task_id).toBe('vgen_1');
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it('says why an accepted video failed and records that it ended', async () => {
    const output = join(directory, 'loopling-failed.mp4');
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => Response.json(init.method === 'POST' ? task
      : { ...task, status: 'failed', ink_charged: 0, error: { code: 'provider_failed', message: "The provider didn't finish the render.", retryable: true } })));
    await expect(generateNativeVideo({ prompt: 'A quiet lake', output }, video, { pollIntervalMs: 1 }))
      .rejects.toMatchObject({ message: "loopling did not finish the video: The provider didn't finish the render.", task_id: 'vgen_1' });
    expect(await receipt(output)).toMatchObject({ phase: 'terminal', status: 'failed' });
  });

  it('keeps polling past an hour while the API still names a later deadline', async () => {
    const output = join(directory, 'loopling-long.mp4');
    const start = Date.parse(task.created_at);
    let clock = start, polls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (!url.startsWith(api)) return new Response(new Uint8Array(mp4));
      if (init.method === 'POST') return Response.json(task);
      clock += 40 * 60_000;
      return Response.json(++polls < 3 ? { ...task, status: 'running', deadline_at: '2026-12-23T10:00:00Z' } : done);
    }));
    await expect(generateNativeVideo({ prompt: 'A quiet lake', output }, video, { now: () => clock, pollIntervalMs: 1 })).resolves.toMatchObject({ task_id: 'vgen_1' });
    expect(clock - start).toBe(120 * 60_000);
  });

  it('lists the models on sale with the limits the API gives them', async () => {
    const row = (id: string, constraints: object, extra = {}) => ({ id, object: 'model', type: 'video', label: id, available: true, constraints, ...extra });
    const seconds = { min: 4, max: 30 }, references = { total: 20, images: 10, videos: 5, audio: 5 };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe(api + '/models');
      expect(new Headers(init.headers).has('authorization')).toBe(false);
      return Response.json({ object: 'list', data: [
        row('pixverse-v7', { resolutions: ['480p', '2k'], aspect_ratios: ['16:9'], duration_seconds: { min: 4, max: 60 }, references, frames: true, last_frame: false, sound_always: false },
          { availability: { resolutions: { '480p': true, '2k': false } } }),
        row('magi-2', { resolutions: ['1080p'], aspect_ratios: ['16:9'], duration_seconds: seconds, references, frames: false, sound_always: true }),
        row('seedance-2.5-flash', { resolutions: ['480p', '720p'], aspect_ratios: ['16:9', '9:16'], duration_seconds: seconds, references, frames: true, sound_always: false }),
        row('paused', { resolutions: ['720p'], aspect_ratios: ['16:9'], duration_seconds: seconds, references, frames: true }, { available: false }),
        { id: 'nano-banana-3', object: 'model', type: 'image', label: 'Nano Banana 3', available: true, constraints: { sizes: ['1K'] } },
      ] });
    }));
    const { models } = await import('../src/video/video.js');
    expect(await models({ video })).toEqual({ provider: 'loopling', model: 'seedance-2.5-flash', models: [
      { id: 'pixverse-v7', name: 'pixverse-v7', minDuration: 4, maxDuration: 60, resolutions: ['480p'], ratios: ['16:9'], images: 10, videos: 5, silent: true, frames: 'first' },
      { id: 'magi-2', name: 'magi-2', minDuration: 4, maxDuration: 30, resolutions: ['1080p'], ratios: ['16:9'], images: 10, videos: 5, silent: false, frames: 'none' },
      { id: 'seedance-2.5-flash', name: 'seedance-2.5-flash', minDuration: 4, maxDuration: 30, resolutions: ['480p', '720p'], ratios: ['16:9', '9:16'], images: 10, videos: 5, silent: true, frames: 'first_last' },
    ] });
  });

  it('asks for a prompt before it uploads or submits anything', async () => {
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    const params = { prompt: ' ', output: join(directory, 'loopling-no-prompt.mp4'), image_url: 'data:image/png;base64,iVBORw==' };
    await expect(generateNativeVideo(params, video, {})).rejects.toThrow('Provide a nonempty video prompt.');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sends the key to loopling.ai only', async () => {
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    await expect(generateNativeVideo({ prompt: 'A quiet lake', output: join(directory, 'loopling-origin.mp4') }, { ...video, base_url: 'https://loopling.example/v1' }, {})).rejects.toThrow(/base URL/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
