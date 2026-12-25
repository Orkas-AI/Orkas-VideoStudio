import { getGlobalDispatcher, setGlobalDispatcher, MockAgent } from 'undici';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inspect } from 'node:util';
import { loadConfig } from '@orkas/video-studio-core';
import { speak, buildOpenAITtsRequest, capabilities as speechCapabilities } from '../src/speech/speech';
import {
  generateImage,
  buildOpenAIImageRequest,
  buildGeminiImageRequest,
  buildOpenRouterImageRequest,
  compileImagePromptContract,
  normalizeImageReferenceBindings,
} from '../src/image/image';
import { generateVideo, buildAtlasCreateRequest, buildMuapiCreateRequest, buildSeedanceCreateRequest, buildOpenRouterCreateRequest, OPENROUTER_LIMITS, buildImagineArtCreateRequest, IMAGINEART_LIMITS, validateDownloadedVideo } from '../src/video/video';
import { buildImagineArtImageRequest, type ImagineArtModel } from '../src/imagineart';

const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const VALID_MP4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');

interface Captured {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string, captured: Captured[]) => void,
): Promise<{ baseUrl: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      handler(req, res, body, requests);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ovs-gen-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// --- request builders (pure) ----------------------------------------------

describe('request builders', () => {
  it('builds an OpenAI-compatible TTS request', () => {
    const r = buildOpenAITtsRequest({ base_url: 'https://api.x.com/v1', api_key: 'k', model: 'tts-1' }, { text: 'hi', output: 'o.mp3', voice: 'nova' });
    expect(r.url).toBe('https://api.x.com/v1/audio/speech');
    expect(r.headers.authorization).toBe('Bearer k');
    expect(r.body).toMatchObject({ model: 'tts-1', input: 'hi', voice: 'nova', response_format: 'mp3' });
  });

  it('builds OpenAI vs Gemini image requests differently', () => {
    const openai = buildOpenAIImageRequest({ base_url: 'https://api.x.com/v1', api_key: 'k' }, { prompt: 'a cat', output: 'o.png' });
    expect(openai.url).toBe('https://api.x.com/v1/images/generations');
    expect(openai.headers.authorization).toBe('Bearer k');

    const gemini = buildGeminiImageRequest({ api_key: 'gk', model: 'gemini-2.0-flash-preview-image-generation' }, { prompt: 'a cat', output: 'o.png' });
    expect(gemini.url).toContain(':generateContent');
    expect(gemini.headers['x-goog-api-key']).toBe('gk');
    expect(gemini.body.contents).toBeDefined();
  });

  it('builds an OpenRouter image request with attribution headers', () => {
    const r = buildOpenRouterImageRequest({ api_key: 'ork' }, { prompt: 'a cat', output: 'o.png' });
    expect(r.url).toBe('https://openrouter.ai/api/v1/images');
    expect(r.headers.authorization).toBe('Bearer ork');
    expect(r.headers['HTTP-Referer']).toBe('https://github.com/Orkas-AI/Orkas-VideoStudio');
    expect(r.headers['X-Title']).toBe('OrkasVideoStudio');
    expect(r.body).toMatchObject({ model: 'black-forest-labs/flux.2-klein-4b', prompt: 'a cat', response_format: 'b64_json' });
    // Custom base_url and model are honored.
    const custom = buildOpenRouterImageRequest(
      { api_key: 'ork', base_url: 'https://openrouter.ai/api/v1/', model: 'black-forest-labs/flux.2-klein-4b' },
      { prompt: 'a cat', output: 'o.png' },
    );
    expect(custom.url).toBe('https://openrouter.ai/api/v1/images');
  });

  it('builds an OpenRouter video create request with attribution headers and references', () => {
    const r = buildOpenRouterCreateRequest(
      { provider: 'openrouter', api_key: 'ork' },
      {
        prompt: 'a dog running', output: 'o.mp4',
        image_url: 'https://x/first.png',
        ratio: '9:16', duration: 4, resolution: '480p', generate_audio: false, seed: 42,
      },
    );
    expect(r.url).toBe('https://openrouter.ai/api/v1/videos');
    expect(r.headers.authorization).toBe('Bearer ork');
    expect(r.headers['HTTP-Referer']).toBe('https://github.com/Orkas-AI/Orkas-VideoStudio');
    expect(r.headers['X-Title']).toBe('OrkasVideoStudio');
    expect(r.body).toMatchObject({
      model: 'x-ai/grok-imagine-video-1.5-lite',
      duration: 4, resolution: '480p', aspect_ratio: '9:16', generate_audio: false, seed: 42,
      frame_images: [{ type: 'image_url', image_url: { url: 'https://x/first.png' }, frame_type: 'first_frame' }],
    });
    // Duration is bounded to 1..15s.
    expect(() => buildOpenRouterCreateRequest({ api_key: 'ork' }, { prompt: 'x', output: 'o.mp4', duration: 16 })).toThrow(/between 1 and 15/);
    // Edit/reference-video workflows are rejected.
    expect(() => buildOpenRouterCreateRequest({ api_key: 'ork' }, { prompt: 'x', output: 'o.mp4', operation: 'edit' })).toThrow(/generate operation/);
    expect(() => buildOpenRouterCreateRequest({ api_key: 'ork' }, { prompt: 'x', output: 'o.mp4', reference_video_urls: ['https://x/v.mp4'] })).toThrow(/reference videos/);
    expect(OPENROUTER_LIMITS).toMatchObject({ provider: 'openrouter', durations: { min: 1, max: 15 }, operations: ['generate'] });
  });

  // A trimmed slice of the live catalog: the shapes that differ per model
  // (resolution casing, enum-string durations, frames/references on
  // separate ids, generate_audio only where declared) are the point.
  const imagineArtCatalog: ImagineArtModel[] = [
    { id: 'imagineart-2.0', type: 'image', inputs: [
      { name: 'prompt', kind: 'string', required: true, max_length: 2000 },
      { name: 'aspect_ratio', kind: 'enum', values: ['1:1', '9:16', '16:9'] },
    ] },
    { id: 'imagineart-2.0-edit', type: 'image', inputs: [
      { name: 'prompt', kind: 'string', required: true, max_length: 2000 },
      { name: 'image_urls', kind: 'url_list', required: true, max_items: 3 },
      { name: 'aspect_ratio', kind: 'enum', values: ['auto', '1:1', '9:16', '16:9'] },
    ] },
    { id: 'seedance-2.0', type: 'video', inputs: [
      { name: 'prompt', kind: 'string', required: true, max_length: 2000 },
      { name: 'resolution', kind: 'enum', values: ['480P', '720P', '1080P'] },
      { name: 'duration', kind: 'int', min: 4, max: 15 },
      { name: 'aspect_ratio', kind: 'enum', values: ['16:9', '9:16', '1:1', 'adaptive'] },
    ] },
    { id: 'seedance-2.0-frames', type: 'video', inputs: [
      { name: 'image_url', kind: 'url', required: true },
      { name: 'prompt', kind: 'string', required: true, max_length: 2000 },
      { name: 'resolution', kind: 'enum', values: ['480P', '720P', '1080P'] },
      { name: 'duration', kind: 'int', min: 4, max: 15 },
      { name: 'aspect_ratio', kind: 'enum', values: ['16:9', '9:16', '1:1', 'adaptive'] },
      { name: 'end_image_url', kind: 'url' },
    ] },
    { id: 'seedance-2.0-references', type: 'video', inputs: [
      { name: 'prompt', kind: 'string', required: true, max_length: 2000 },
      { name: 'resolution', kind: 'enum', values: ['480P', '720P', '1080P'] },
      { name: 'duration', kind: 'int', min: 4, max: 15 },
      { name: 'aspect_ratio', kind: 'enum', values: ['16:9', '9:16', '1:1', 'adaptive'] },
      { name: 'reference_image_urls', kind: 'url_list', required: true, max_items: 9 },
      { name: 'generate_audio', kind: 'bool' },
    ] },
    { id: 'kling-2.6-pro', type: 'video', inputs: [
      { name: 'prompt', kind: 'string', required: true, max_length: 2000 },
      { name: 'duration', kind: 'enum', values: ['5', '10'] },
      { name: 'aspect_ratio', kind: 'enum', values: ['16:9', '9:16', '1:1'] },
      { name: 'generate_audio', kind: 'bool' },
    ] },
  ];
  const noUrls = { referenceImages: [], referenceVideos: [] };

  it('builds ImagineArt requests from the catalog schema for the selected model', () => {
    const cfg = { provider: 'imagineart' as const, api_key: 'iak' };
    // Default text-to-video: Seedance, catalog resolution casing, and no
    // generate_audio field, because this model does not declare one and
    // undeclared fields are a 400.
    const t2v = buildImagineArtCreateRequest(cfg,
      { prompt: 'a cat', output: 'o.mp4', duration: 5, ratio: '9:16', resolution: '720p', generate_audio: true },
      noUrls, imagineArtCatalog);
    expect(t2v.url).toBe('https://api.imagine.art/v1/video/generate');
    expect(t2v.headers.authorization).toBe('Bearer iak');
    expect(t2v.body).toEqual({ model: 'seedance-2.0', input: { prompt: 'a cat', duration: 5, resolution: '720P', aspect_ratio: '9:16' } });
    // Frames and references default to their own model ids.
    const frames = buildImagineArtCreateRequest(cfg, { prompt: 'move', output: 'o.mp4', duration: 4 },
      { first: 'https://x/a.png', last: 'https://x/b.png', ...noUrls }, imagineArtCatalog);
    expect(frames.body).toMatchObject({ model: 'seedance-2.0-frames', input: { image_url: 'https://x/a.png', end_image_url: 'https://x/b.png' } });
    const references = buildImagineArtCreateRequest(cfg, { prompt: 'move', output: 'o.mp4', generate_audio: false },
      { referenceImages: ['https://x/a.png'], referenceVideos: [] }, imagineArtCatalog);
    expect(references.body).toMatchObject({ model: 'seedance-2.0-references', input: { reference_image_urls: ['https://x/a.png'], generate_audio: false } });
    // Enum durations go out as the strings the catalog declares.
    const kling = buildImagineArtCreateRequest(cfg, { prompt: 'k', output: 'o.mp4', model: 'kling-2.6-pro', duration: 10 },
      noUrls, imagineArtCatalog);
    expect(kling.body).toMatchObject({ model: 'kling-2.6-pro', input: { duration: '10' } });
    expect(() => buildImagineArtCreateRequest(cfg, { prompt: 'k', output: 'o.mp4', model: 'kling-2.6-pro', duration: 7 },
      noUrls, imagineArtCatalog)).toThrow(/durations 5, 10/);
    expect(() => buildImagineArtCreateRequest(cfg, { prompt: 'k', output: 'o.mp4', duration: 20 },
      noUrls, imagineArtCatalog)).toThrow(/4-15/);
    // An explicit model that cannot take the requested inputs fails closed.
    expect(() => buildImagineArtCreateRequest(cfg, { prompt: 'k', output: 'o.mp4', model: 'seedance-2.0' },
      { first: 'https://x/a.png', ...noUrls }, imagineArtCatalog)).toThrow(/no first frame/);
    expect(() => buildImagineArtCreateRequest(cfg, { prompt: 'k', output: 'o.mp4', model: 'seedance-2.0-frames' },
      noUrls, imagineArtCatalog)).toThrow(/needs a first-frame/);
    expect(() => buildImagineArtCreateRequest(cfg, { prompt: 'k', output: 'o.mp4', seed: 1 },
      noUrls, imagineArtCatalog)).toThrow(/no seed/);
    expect(() => buildImagineArtCreateRequest({ api_key: 'iak', base_url: 'https://api.imagine.art.evil.example/v1' },
      { prompt: 'k', output: 'o.mp4' }, noUrls, imagineArtCatalog)).toThrow(/official ImagineArt/);
    expect(IMAGINEART_LIMITS).toMatchObject({ provider: 'imagineart', durations: { min: 2, max: 45 }, operations: ['generate'] });
  });

  it('builds ImagineArt image requests, defaulting references to the edit model', () => {
    const cfg = { provider: 'imagineart' as const, api_key: 'iak' };
    const plain = buildImagineArtImageRequest(cfg, { size: '1792x1024' }, 'a cat', [], imagineArtCatalog);
    expect(plain.url).toBe('https://api.imagine.art/v1/image/generate');
    expect(plain.body).toEqual({ model: 'imagineart-2.0', input: { prompt: 'a cat', aspect_ratio: '16:9' } });
    const edit = buildImagineArtImageRequest(cfg, { size: '1024x1792' }, 'restyle', ['https://x/a.png'], imagineArtCatalog);
    expect(edit.body).toMatchObject({ model: 'imagineart-2.0-edit', input: { image_urls: ['https://x/a.png'], aspect_ratio: '9:16' } });
    expect(() => buildImagineArtImageRequest(cfg, { model: 'imagineart-2.0' }, 'restyle', ['https://x/a.png'], imagineArtCatalog))
      .toThrow(/no reference images/);
  });

  it('compiles a provider-neutral image reference and negative prompt contract', () => {
    const bindings = normalizeImageReferenceBindings(
      [{ index: 0, role: 'identity', strength: 0.8, preserve: ['face'], may_change: ['lighting'] }],
      1,
    );
    expect(compileImagePromptContract('Editorial portrait', bindings, ['watermark'])).toContain(
      'Reference 1: role=identity; strength=0.80; preserve=face; may change=lighting',
    );
    expect(() => normalizeImageReferenceBindings([], -1)).toThrow(/non-negative integer/);
    expect(() => normalizeImageReferenceBindings([{ index: 1, role: 'style' }], 1)).toThrow(/outside/);
  });

  it('builds a Seedance task request, adding the image part only for image-to-video', () => {
    const t2v = buildSeedanceCreateRequest({ api_key: 'k' }, { prompt: 'a dog', output: 'o.mp4' });
    expect(t2v.url).toContain('/contents/generations/tasks');
    expect((t2v.body.content as unknown[]).length).toBe(1);

    const i2v = buildSeedanceCreateRequest({ api_key: 'k' }, { prompt: 'a dog', output: 'o.mp4', image_url: 'https://x/a.png' });
    expect((i2v.body.content as unknown[]).length).toBe(2);
  });

  it('preserves the exact Seedance production settings and reference images', () => {
    const request = buildSeedanceCreateRequest(
      { api_key: 'k' },
      {
        prompt: 'a dog',
        output: 'o.mp4',
        reference_image_urls: ['https://x/a.png', 'https://x/b.png'],
        ratio: '9:16',
        duration: 8,
        resolution: '1080p',
        generate_audio: false,
      },
    );
    expect(request.body).toMatchObject({ ratio: '9:16', duration: 8, resolution: '1080p', generate_audio: false, watermark: false });
    expect(request.body.content).toEqual([
      { type: 'text', text: 'a dog' },
      { type: 'image_url', image_url: { url: 'https://x/a.png' }, role: 'reference_image' },
      { type: 'image_url', image_url: { url: 'https://x/b.png' }, role: 'reference_image' },
    ]);
  });

  it('builds MuAPI text-to-video and image-to-video requests with endpoint overrides', () => {
    const t2v = buildMuapiCreateRequest(
      { provider: 'muapi', api_key: 'mu-key' },
      { prompt: 'a dog running', output: 'out.mp4' },
    );
    expect(t2v.url).toBe('https://api.muapi.ai/api/v1/kling-v2.1-master-t2v');
    expect(t2v.headers['x-api-key']).toBe('mu-key');
    expect(t2v.body).toMatchObject({ prompt: 'a dog running', aspect_ratio: '16:9', duration: 5 });
    expect(t2v.body).not.toHaveProperty('image_url');

    const i2v = buildMuapiCreateRequest(
      { provider: 'muapi', api_key: 'mu-key', base_url: 'https://example.test/api/v1', model: 'kling-v2.1-master-i2v' },
      {
        prompt: 'gentle camera movement',
        output: 'out.mp4',
        image_url: 'https://example.test/frame.png',
        ratio: '9:16',
        duration: 10,
        resolution: '1080p',
        generate_audio: false,
        quality: 'balanced',
      },
    );
    expect(i2v.url).toBe('https://example.test/api/v1/kling-v2.1-master-i2v');
    expect(i2v.body).toMatchObject({ prompt: 'gentle camera movement', aspect_ratio: '9:16', duration: 10, image_url: 'https://example.test/frame.png' });
    expect(i2v.body).not.toHaveProperty('resolution');
    expect(i2v.body).not.toHaveProperty('generate_audio');
    expect(i2v.body).not.toHaveProperty('quality');

    expect(() => buildMuapiCreateRequest(
      { provider: 'muapi', api_key: 'mu-key', model: 'kling-v2.1-master-t2v' },
      { prompt: 'animate this', output: 'out.mp4', image_url: 'https://example.test/frame.png' },
    )).toThrow(/text-to-video/);
    expect(() => buildMuapiCreateRequest(
      { provider: 'muapi', api_key: 'mu-key', model: 'https://api.muapi.ai/api/v1/kling-v2.1-master-t2v' },
      { prompt: 'bad model', output: 'out.mp4' },
    )).toThrow(/simple endpoint slug/);
    expect(() => buildMuapiCreateRequest(
      { provider: 'muapi', api_key: 'mu-key', model: 'seedance-2-image-to-video' },
      { prompt: 'unsupported shape', output: 'out.mp4', image_url: 'https://example.test/frame.png' },
    )).toThrow(/unsupported MuAPI model/);
    expect(() => buildMuapiCreateRequest(
      { provider: 'muapi', api_key: 'mu-key' },
      { prompt: 'bad duration', output: 'out.mp4', duration: 8 },
    )).toThrow(/supports durations 5 or 10/);
  });

  it('builds video edit requests with bounded source-video references', () => {
    const request = buildSeedanceCreateRequest(
      { api_key: 'k' },
      {
        prompt: 'Preserve subject identity and tighten the cut',
        output: 'o.mp4',
        operation: 'edit',
        quality: 'quality',
        reference_video_urls: ['https://x/source.mp4'],
      },
    );
    expect(request.body).not.toHaveProperty('operation');
    expect(request.body).not.toHaveProperty('quality');
    expect(request.body.content).toEqual([
      { type: 'text', text: 'Preserve subject identity and tighten the cut' },
      { type: 'video_url', role: 'reference_video', video_url: { url: 'https://x/source.mp4' } },
    ]);
    expect(() => buildSeedanceCreateRequest(
      { api_key: 'k' },
      { prompt: 'edit', output: 'o.mp4', operation: 'edit' },
    )).toThrow(/requires at least one reference video/);
  });

  it('reports a safe TTS capability profile without exposing credentials', () => {
    const result = speechCapabilities({ tts: { base_url: 'https://api.x.com/v1', api_key: 'secret', model: 'tts-1' } });
    expect(result).toMatchObject({ configured: true, route_ref: 'openai-compatible', model: 'tts-1', format: 'mp3' });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('says how much a scene holds in the narration language asked for, and names no pace without one', () => {
    const tts = { base_url: 'https://api.x.com/v1', api_key: 'secret', model: 'tts-1' };
    expect(speechCapabilities({ tts }, { language: 'zh-CN' })).toMatchObject({
      configured: true,
      requested_language: 'zh-CN',
      pace: 'At speed 1, zh-CN narration runs about 4.5 characters a second, plus 0.28 s at each full stop and 0.12 s at each comma, so a 5 s scene holds about 20 characters. Write each line to fit its scene before ovs speak.',
    });
    const without = speechCapabilities({ tts });
    expect(without).not.toHaveProperty('pace');
    expect(without).not.toHaveProperty('requested_language');
    // No configured voice, so no pace to give; the language asked about is still echoed.
    const unconfigured = speechCapabilities({}, { language: 'en-US' });
    expect(unconfigured).toMatchObject({ configured: false, requested_language: 'en-US' });
    expect(unconfigured).not.toHaveProperty('pace');
  });
});

describe('MiniMax H3 image generation', () => {
  const originalDispatcher = getGlobalDispatcher();
  let agent: MockAgent;

  afterEach(async () => {
    setGlobalDispatcher(originalDispatcher);
    await agent.close();
    vi.restoreAllMocks();
  });

  it.each([
    { model: undefined, base_url: undefined, origin: 'https://api.minimax.io' },
    { model: 'MiniMax-H3-Image-Highspeed', base_url: 'https://api.minimax.cn/v1', origin: 'https://api.minimax.cn' },
  ])('sends one generation request with the selected region and model', async ({ model, base_url, origin }) => {
    agent = new MockAgent();
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
    const selected = model ?? 'MiniMax-H3-Image';
    agent.get(origin).intercept({
      method: 'POST', path: '/v1/images/generations', headers: { authorization: 'Bearer test' },
      body: JSON.stringify({ model: selected, prompt: 'A red bridge', size: '1024x1024', n: 1, response_format: 'b64_json' }),
    }).reply(200, { data: [{ b64_json: VALID_PNG.toString('base64') }] });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const output = join(dir, 'h3.png');
    await generateImage({ prompt: 'A red bridge', output }, { image: { provider: 'minimax', api_key: 'test', base_url, model } });
    expect(timeout).toHaveBeenCalledWith(600_000);
    agent.assertNoPendingInterceptors();
    expect(readFileSync(output)).toEqual(VALID_PNG);
    expect(JSON.parse(readFileSync(`${output}.ovs-generation.json`, 'utf8')).model).toBe(`minimax/${selected}`);
  });

  it('does not follow a redirect or resubmit a custom H3 generation', async () => {
    agent = new MockAgent();
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
    agent.get('https://example.test').intercept({ method: 'POST', path: '/v1/images/generations' })
      .reply(307, '', { headers: { location: '/second-generation' } });
    await expect(generateImage({ prompt: 'A red bridge', output: join(dir, 'failed-h3.png'), model: 'MiniMax-H3-Image' },
      { image: { api_key: 'test', base_url: 'https://example.test/v1' } })).rejects.toThrow(/307/);
    agent.assertNoPendingInterceptors();
  });

  const h3Failure = (output: string) => generateImage({ prompt: 'A red bridge', output: join(dir, output) },
    { image: { provider: 'minimax', api_key: 'test' } }).then(() => undefined, (error: Error) => error);

  it.each([
    { status: 402, reply: JSON.stringify({ type: 'error', error: { type: 'insufficient_balance', message: 'Insufficient balance', http_code: '402' }, request_id: 'r1' }),
      message: 'provider request failed with HTTP 402: Insufficient balance' },
    { status: 200, reply: '<html>gateway page marker</html>', message: 'provider returned a non-JSON response' },
  ])('reports an H3 reply with HTTP $status the way the other providers do', async ({ status, reply, message }) => {
    agent = new MockAgent();
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
    agent.get('https://api.minimax.io').intercept({ method: 'POST', path: '/v1/images/generations' }).reply(status, reply);
    const error = await h3Failure(`h3-${status}.png`);
    expect(error?.message).toBe(message);
    agent.assertNoPendingInterceptors();
    expect(existsSync(join(dir, `h3-${status}.png`))).toBe(false);
  });

  it('keeps the endpoint out of an H3 network failure and names the deadline when it passes', async () => {
    agent = new MockAgent();
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
    agent.get('https://api.minimax.io').intercept({ method: 'POST', path: '/v1/images/generations' })
      .replyWithError(new Error('connect ECONNREFUSED api.minimax.io:443'));
    expect((await h3Failure('h3-network.png'))?.message).toBe('network request failed');

    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort(new DOMException('deadline', 'TimeoutError')));
    expect((await h3Failure('h3-deadline.png'))?.message).toBe('request timed out after 600000ms');
  });
});

// --- mock-server round-trips ----------------------------------------------

describe('speak (OpenAI-compatible TTS)', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('reports the same default OpenAI model that the request actually dispatches', () => {
    const config = { provider: 'openai' as const, api_key: 'secret' };
    expect(speechCapabilities({ tts: config }).model).toBe(buildOpenAITtsRequest(config, { text: 'Line', output: 'unused.mp3' }).body.model);
  });

  it('claims a speech output before dispatch so concurrent calls cannot double bill it', async () => {
    let finish!: (value: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>(done => { finish = done; }));
    vi.stubGlobal('fetch', fetch);
    const params = { text: 'A single line', output: join(dir, 'in-flight.mp3') };
    const config = { tts: { provider: 'openai' as const, api_key: 'secret' } };
    const first = speak(params, config);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const second = speak(params, config);
    const rejected = expect(second).rejects.toThrow(/another speech|in progress/i);
    finish(new Response('ID3 single line', { headers: { 'content-type': 'audio/mpeg' } }));
    await rejected; await first;
    expect(fetch).toHaveBeenCalledOnce();
    expect((await speak(params, config)).reused).toBe(true);
    expect(existsSync(params.output + '.speak.lock')).toBe(false);
  });

  it('preserves fragmented narration with one request and an intact receipt', async () => {
    const bytes = Buffer.from('ID3 complete narration');
    let offset = 0;
    const fetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset === bytes.length) controller.close();
        else controller.enqueue(bytes.subarray(offset, ++offset));
      },
    })));
    vi.stubGlobal('fetch', fetch);
    const output = join(dir, 'fragmented.mp3');
    await expect(speak({ text: 'A complete narration', output }, { tts: { base_url: 'https://speech.invalid', api_key: 'key' } }))
      .resolves.toMatchObject({ bytes: bytes.length, reused: false });
    expect(readFileSync(output)).toEqual(bytes);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('preserves prior narration on a body disconnect without leaking diagnostics or replaying', async () => {
    const output = join(dir, 'disconnected.mp3');
    writeFileSync(output, 'prior complete narration');
    let pulls = 0;
    const fetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++ === 0) controller.enqueue(Buffer.from('partial'));
        else controller.error(new Error('private endpoint token=fixture-secret'));
      },
    }, { highWaterMark: 0 })));
    vi.stubGlobal('fetch', fetch);
    const result = await speak({ text: 'Keep this narration', output }, { tts: { base_url: 'https://speech.invalid', api_key: 'key' } })
      .catch(error => error);
    expect(result).toBeInstanceOf(Error);
    expect(result.message).not.toContain('fixture-secret');
    expect(inspect(result)).not.toContain('fixture-secret');
    expect(readFileSync(output, 'utf8')).toBe('prior complete narration');
    expect(existsSync(output + '.receipt.json')).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('cancels undeclared oversized audio as soon as the existing 50 MiB limit is crossed', async () => {
    const chunk = Buffer.alloc(1024 * 1024);
    let pulls = 0;
    const cancel = vi.fn();
    const fetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (++pulls > 51) controller.error(new Error('read beyond the audio limit'));
        else controller.enqueue(chunk);
      },
      cancel,
    }, { highWaterMark: 0 })));
    vi.stubGlobal('fetch', fetch);
    const output = join(dir, 'oversized.mp3');
    await expect(speak({ text: 'Bound this audio', output }, { tts: { base_url: 'https://speech.invalid', api_key: 'key' } }))
      .rejects.toThrow(/too large/);
    expect(pulls).toBe(51);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    expect(existsSync(output)).toBe(false);
  });

  it.each(['cancel', 'deadline'] as const)('settles a stalled narration body on %s without saving or replaying', async mode => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const cancel = vi.fn();
    let pending!: () => void;
    const bodyPending = new Promise<void>(resolve => { pending = resolve; });
    let body!: ReadableStreamDefaultController<Uint8Array>;
    let pulls = 0;
    const fetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { body = controller; },
      pull(controller) {
        if (pulls++ === 0) controller.enqueue(Buffer.from('partial'));
        else pending();
      },
      cancel,
    }, { highWaterMark: 0 })));
    vi.stubGlobal('fetch', fetch);
    const output = join(dir, `stalled-${mode}.mp3`);
    const result = speak({ text: 'Complete narration', output }, { tts: { base_url: 'https://speech.invalid', api_key: 'key' } }, { signal: parent.signal })
      .catch(error => error);
    await bodyPending;
    if (mode === 'cancel') parent.abort();
    else await vi.advanceTimersByTimeAsync(60_000);
    // Let the pre-fix implementation terminate with a falsifiable partial success.
    if (!cancel.mock.calls.length) body.close();
    expect(await result).toBeInstanceOf(Error);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    expect(existsSync(output)).toBe(false);
    expect(existsSync(output + '.receipt.json')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not dispatch an already cancelled synthesis request', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const parent = new AbortController(); parent.abort();
    await expect(speak({ text: 'Cancelled', output: join(dir, 'cancelled.mp3') },
      { tts: { base_url: 'https://speech.invalid', api_key: 'key' } }, { signal: parent.signal })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('cancels real HTTP body receipt after headers and preserves prior narration', async () => {
    const output = join(dir, 'http-cancelled.mp3');
    writeFileSync(output, 'prior complete narration');
    const parent = new AbortController();
    let pending!: () => void;
    let finish!: () => void;
    const bodyPending = new Promise<void>(resolve => { pending = resolve; });
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.write('partial');
      finish = () => res.end();
      pending();
    });
    // A broken implementation settles with partial success instead of hanging.
    const fallback = setTimeout(() => finish?.(), 1000);
    try {
      const result = speak({ text: 'Cancel this narration', output },
        { tts: { base_url: srv.baseUrl, api_key: 'key' } }, { signal: parent.signal }).catch(error => error);
      await bodyPending;
      parent.abort();
      expect(await result).toBeInstanceOf(Error);
      expect(readFileSync(output, 'utf8')).toBe('prior complete narration');
      expect(existsSync(output + '.receipt.json')).toBe(false);
      expect(srv.requests).toHaveLength(1);
    } finally {
      clearTimeout(fallback);
      await srv.close();
    }
  });

  it('posts the right request and writes the audio bytes', async () => {
    const audio = Buffer.from('FAKE-AUDIO-BYTES');
    const srv = await startServer((req, res) => {
      if (req.method === 'POST' && req.url === '/audio/speech') {
        res.writeHead(200, { 'content-type': 'audio/mpeg' });
        res.end(audio);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const out = join(dir, 'narration.mp3');
      const r = await speak({ text: 'hello world', output: out, voice: 'alloy' }, { tts: { base_url: srv.baseUrl, api_key: 'sk-x', model: 'tts-1' } });
      expect(r.bytes).toBe(audio.byteLength);
      expect(existsSync(out)).toBe(true);
      const req = srv.requests[0]!;
      expect(req.headers.authorization).toBe('Bearer sk-x');
      expect(JSON.parse(req.body)).toMatchObject({ model: 'tts-1', input: 'hello world', voice: 'alloy', response_format: 'mp3' });
    } finally {
      await srv.close();
    }
  });

  it('reuses only an exact request and intact audio receipt, including voice and speed', async () => {
    const srv = await startServer((_req, res) => { res.writeHead(200, { 'content-type': 'audio/mpeg' }); res.end('AUDIO'); });
    try {
      const params = { text: 'A reusable line', output: join(dir, 'receipt.mp3'), voice: 'nova', speed: 1, language: 'en' };
      const config = { tts: { base_url: srv.baseUrl, api_key: 'secret' } };
      expect((await speak(params, config)).reused).toBe(false);
      expect((await speak(params, config)).reused).toBe(true);
      expect(srv.requests).toHaveLength(1);
      expect((await speak({ ...params, voice: 'alloy' }, config)).reused).toBe(false);
      expect((await speak({ ...params, voice: 'alloy', speed: 1.1 }, config)).reused).toBe(false);
      writeFileSync(params.output, 'TAMPERED');
      expect((await speak({ ...params, voice: 'alloy', speed: 1.1 }, config)).reused).toBe(false);
      expect(srv.requests).toHaveLength(4);
      expect(readFileSync(params.output + '.receipt.json', 'utf8')).not.toContain('secret');
    } finally { await srv.close(); }
  });

  it('throws a clear error when no provider is configured', async () => {
    await expect(speak({ text: 'x', output: join(dir, 'x.mp3') }, {})).rejects.toThrow(/No TTS provider/);
  });

  it('rejects a successful non-audio response without saving it or leaking the endpoint', async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'secret provider detail' }));
    });
    const out = join(dir, 'not-audio.mp3');
    try {
      await expect(
        speak({ text: 'hello', output: out }, { tts: { base_url: `${srv.baseUrl}/private-token`, api_key: 'sk-secret' } }),
      ).rejects.toThrow(/non-audio response/);
      expect(existsSync(out)).toBe(false);
    } finally {
      await srv.close();
    }
  });
});

describe('generateImage (OpenAI-compatible)', () => {
  it('decodes b64_json and writes the image', async () => {
    const png = VALID_PNG;
    const srv = await startServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
    });
    try {
      const out = join(dir, 'img.png');
      const r = await generateImage({ prompt: 'a red cube', output: out }, { image: { provider: 'openai', base_url: srv.baseUrl, api_key: 'sk', model: 'gpt-image-1' } });
      expect(readFileSync(r.output)).toEqual(VALID_PNG);
      expect(r).toMatchObject({ mime_type: 'image/png', width: 1, height: 1 });
      expect(JSON.parse(srv.requests[0]!.body)).toMatchObject({ model: 'gpt-image-1', prompt: 'a red cube', size: '1024x1024' });
    } finally {
      await srv.close();
    }
  });

  it('rejects malformed provider bytes without saving an image', async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: Buffer.from('<html>ok</html>').toString('base64') }] }));
    });
    const out = join(dir, 'invalid.png');
    try {
      await expect(
        generateImage({ prompt: 'bad', output: out }, { image: { provider: 'openai', base_url: srv.baseUrl, api_key: 'sk' } }),
      ).rejects.toThrow(/invalid or unsupported image bytes/);
      expect(existsSync(out)).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('preserves a file written by another process while the image was generating', async () => {
    const out = join(dir, 'reserved.png');
    const srv = await startServer((_req, res) => {
      writeFileSync(out, 'independent file');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: VALID_PNG.toString('base64') }] }));
    });
    try {
      await expect(generateImage({ prompt: 'A still', output: out }, { image: { provider: 'openai', base_url: srv.baseUrl, api_key: 'sk' } }))
        .rejects.toThrow(`${out} appeared while it was being generated and was kept unchanged. Choose another --out`);
      expect(srv.requests).toHaveLength(1);
      expect(readFileSync(out, 'utf8')).toBe('independent file');
      expect(existsSync(`${out}.image.lock`)).toBe(false);
      expect(existsSync(`${out}.ovs-generation.json`)).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('still replaces an image that was already at the output when the call started', async () => {
    const out = join(dir, 'existing.png');
    writeFileSync(out, 'earlier image');
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: VALID_PNG.toString('base64') }] }));
    });
    try {
      await generateImage({ prompt: 'A still', output: out }, { image: { provider: 'openai', base_url: srv.baseUrl, api_key: 'sk' } });
      expect(readFileSync(out)).toEqual(VALID_PNG);
      expect(existsSync(`${out}.image.lock`)).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('claims the output before dispatch so a concurrent call cannot pay for the same file', async () => {
    const out = join(dir, 'claimed.png');
    writeFileSync(`${out}.image.lock`, '');
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: VALID_PNG.toString('base64') }] }));
    });
    try {
      const claimed = await generateImage({ prompt: 'A still', output: out }, { image: { provider: 'openai', base_url: srv.baseUrl, api_key: 'sk' } })
        .then(() => null, (error: Error) => error.message);
      expect(claimed).toContain('Another image request is in progress for this output; resolve its result before retrying.');
      // Naming the claim tells someone whose earlier run was interrupted how to recover.
      expect(claimed).toContain(`${resolve(out)}.image.lock: remove it and run again.`);
      expect(srv.requests).toHaveLength(0);
      expect(existsSync(out)).toBe(false);
      expect(existsSync(`${out}.image.lock`)).toBe(true);
    } finally {
      rmSync(`${out}.image.lock`, { force: true });
      await srv.close();
    }
  });

  it('sends local reference bytes and their structured binding through Gemini', async () => {
    const reference = join(dir, 'reference.png');
    writeFileSync(reference, VALID_PNG);
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { data: VALID_PNG.toString('base64') } }] } }],
      }));
    });
    try {
      const out = join(dir, 'gemini.png');
      await generateImage(
        {
          prompt: 'Keep the subject',
          output: out,
          reference_images: [reference],
          reference_bindings: [{ index: 0, role: 'identity', preserve: ['face'] }],
          negative_prompt: ['watermark'],
        },
        { image: { provider: 'gemini', base_url: srv.baseUrl, api_key: 'gk', model: 'gemini-test' } },
      );
      const body = JSON.parse(srv.requests[0]!.body);
      expect(body.contents[0].parts[0].inlineData.data).toBe(VALID_PNG.toString('base64'));
      expect(body.contents[0].parts.at(-1).text).toContain('role=identity');
      expect(body.contents[0].parts.at(-1).text).toContain('Avoid: watermark');
    } finally {
      await srv.close();
    }
  });

  it('preserves local-first mixed reference roles in the actual Gemini request', async () => {
    const references = ['identity', 'composition', 'style', 'content']
      .map((label) => Buffer.concat([VALID_PNG, Buffer.from(label)]));
    const localPaths = [join(dir, 'identity.png'), join(dir, 'composition.png')];
    localPaths.forEach((file, index) => writeFileSync(file, references[index]!));
    const srv = await startServer((req, res) => {
      if (req.method === 'GET' && req.url === '/style.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(references[2]);
      } else if (req.method === 'GET' && req.url === '/content.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(references[3]);
      } else if (req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          candidates: [{ content: { parts: [{ inlineData: { data: VALID_PNG.toString('base64') } }] } }],
        }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      await generateImage(
        {
          prompt: 'Combine the four references.',
          output: join(dir, 'mixed-references.png'),
          reference_images: localPaths,
          reference_image_urls: [`${srv.baseUrl}/style.png`, `${srv.baseUrl}/content.png`],
          reference_bindings: [
            { index: 0, role: 'identity', preserve: ['face'] },
            { index: 1, role: 'composition', preserve: ['layout'] },
            { index: 2, role: 'style', preserve: ['palette'] },
            { index: 3, role: 'content', preserve: ['objects'] },
          ],
        },
        { image: { provider: 'gemini', base_url: srv.baseUrl, api_key: 'gk', model: 'gemini-test' } },
      );
      const request = srv.requests.find((entry) => entry.method === 'POST');
      expect(request).toBeDefined();
      const body = JSON.parse(request!.body);
      const parts = body.contents[0].parts as Array<{ inlineData?: { data: string }; text?: string }>;
      expect(parts.slice(0, 4).map((part) => Buffer.from(part.inlineData!.data, 'base64'))).toEqual(references);
      expect(parts[4]!.text).toContain('Reference 1: role=identity');
      expect(parts[4]!.text).toContain('Reference 4: role=content');
    } finally {
      await srv.close();
    }
  });

  it('refuses five references across local paths and URLs before any request', async () => {
    const reference = join(dir, 'combined-local.png');
    writeFileSync(reference, VALID_PNG);
    const srv = await startServer((_req, res) => { res.writeHead(500); res.end(); });
    const out = join(dir, 'combined-limit.png');
    try {
      const refused = await generateImage({
        prompt: 'Editorial portrait',
        output: out,
        reference_images: [reference],
        reference_image_urls: Array.from({ length: 4 }, (_, i) => `${srv.baseUrl}/ref-${i}.png`),
      }, { image: { provider: 'gemini', base_url: srv.baseUrl, api_key: 'gk', model: 'gemini-test' } })
        .then(() => null, (error: Error) => error.message);
      // Each list is within 4 on its own; the limit counts both together, so say so.
      expect(refused).toMatch(/at most 4 reference images across local paths and URLs combined/);
      expect(srv.requests).toHaveLength(0);
      expect(existsSync(out)).toBe(false);
      expect(existsSync(`${out}.image.lock`)).toBe(false);
    } finally {
      await srv.close();
    }
  });
});

describe('generateVideo (Doubao Seedance task + poll)', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it.each(['http', 'null'])('retains the accepted task identity after a %s query failure without replaying creation', async fault => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Response('{"id":"accepted-task"}');
      return fault === 'http'
        ? new Response('{"error":{"message":"private-generation-prompt"}}', { status: 503 })
        : new Response('null');
    });
    vi.stubGlobal('fetch', fetch);
    const output = join(dir, `query-failure-${fault}.mp4`);
    const failure = await generateVideo({ prompt: 'A moving landscape', output },
      { video: { api_key: 'key', base_url: 'https://video.invalid' } }).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toContain('accepted-task');
    if (fault === 'http') expect(failure.message).toContain('HTTP 503');
    expect(inspect(failure)).not.toContain('private-generation-prompt');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(existsSync(output)).toBe(false);
  });

  it.each(['doubao', 'atlas', 'muapi'] as const)('keeps a private %s rejection body out of the public failure', async provider => {
    const fetch = vi.fn(async () => new Response('{"error":{"message":"private-generation-prompt token=fixture-secret"}}', { status: 400 }));
    vi.stubGlobal('fetch', fetch);
    const output = join(dir, `private-${provider}.mp4`);
    const result = await generateVideo({ prompt: 'A quiet landscape', output },
      { video: { provider, api_key: 'key', base_url: 'https://video.invalid' } }).catch(error => error);
    expect(result).toBeInstanceOf(Error);
    expect(result.message).toContain('HTTP 400');
    expect(inspect(result)).not.toContain('private-generation-prompt');
    expect(inspect(result)).not.toContain('fixture-secret');
    expect(fetch).toHaveBeenCalledOnce();
    expect(existsSync(output)).toBe(false);
  });

  it.each([
    ['doubao', { status: 'succeeded', content: { video_url: 'https://media.invalid/result.mp4' } }, undefined],
    ['atlas', { data: { status: 'completed', outputs: ['https://media.invalid/result.mp4'] } }, 'bytedance/seedance-2.0/image-to-video'],
    ['muapi', { status: 'completed', outputs: ['https://media.invalid/result.mp4'] }, 'kling-v2.1-master-i2v'],
  ] as const)('collects an accepted %s task without resubmitting or requiring the original inputs', async (provider, completed, model) => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return Response.json({ id: 'second-task', request_id: 'second-task', data: { id: 'second-task' } });
      return url.startsWith('https://media.invalid') ? new Response(VALID_MP4) : Response.json(completed);
    });
    vi.stubGlobal('fetch', fetch);
    const output = join(dir, `resumed-${provider}.mp4`);
    const taskId = 'accepted task';
    const result = await generateVideo({ prompt: '', output },
      { video: { provider, api_key: 'key', base_url: 'https://video.invalid', model } }, { resumeTaskId: taskId, pollIntervalMs: 1 });
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET']);
    expect(fetch.mock.calls[0][0]).toContain('/accepted%20task');
    expect(result.task_id).toBe(taskId);
    expect(readFileSync(output)).toEqual(VALID_MP4);
    expect(existsSync(output + '.ovs-generation.json')).toBe(false);
  });

  it.each(['', '   '])('rejects an empty recovery id before calling the provider', async resumeTaskId => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const output = join(dir, 'blank-recovery-id.mp4');
    await expect(generateVideo({ prompt: 'New generation prompt', output },
      { video: { api_key: 'key' } }, { resumeTaskId })).rejects.toThrow(/nonempty.*task ID/);
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(output)).toBe(false);
  });

  it('preserves an existing output when recovering a paid task', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const output = join(dir, 'previous-result.mp4');
    writeFileSync(output, VALID_MP4);
    await expect(generateVideo({ prompt: '', output },
      { video: { api_key: 'key' } }, { resumeTaskId: 'accepted-task' })).rejects.toThrow(/output already exists/);
    expect(fetch).not.toHaveBeenCalled();
    expect(readFileSync(output)).toEqual(VALID_MP4);
  });

  it('preserves an output created by another process while a task is being collected', async () => {
    const output = join(dir, 'concurrent-result.mp4');
    const existing = Buffer.from('a file delivered while the task was polling');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'https://media.invalid/result.mp4') {
        writeFileSync(output, existing);
        return new Response(VALID_MP4);
      }
      return Response.json({ status: 'succeeded', content: { video_url: 'https://media.invalid/result.mp4' } });
    }));
    await expect(generateVideo({ prompt: '', output },
      { video: { api_key: 'key', base_url: 'https://video.invalid' } }, { resumeTaskId: 'accepted-task' }))
      .rejects.toThrow(/output already exists/);
    expect(readFileSync(output)).toEqual(existing);
  });

  it.each(['stop', 'reset'] as const)('bounds consecutive poll timeouts and preserves successful-query recovery (%s)', async mode => {
    vi.useFakeTimers();
    let polls = 0;
    let cancels = 0;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Response('{"id":"accepted-task"}');
      if (!url.endsWith('/accepted-task')) return new Response(VALID_MP4);
      polls++;
      if (mode === 'reset' && polls === 5) return new Response('{"status":"running"}');
      // The pre-fix implementation also terminates, by incorrectly polling a sixth time.
      if (polls === (mode === 'stop' ? 6 : 10)) return new Response('{"status":"succeeded","content":{"video_url":"https://video.invalid/result.mp4"}}');
      return new Response(new ReadableStream<Uint8Array>({ cancel() { cancels++; } }, { highWaterMark: 0 }));
    });
    vi.stubGlobal('fetch', fetch);
    const output = join(dir, `timeout-budget-${mode}.mp4`);
    const result = generateVideo({ prompt: 'A moving landscape', output },
      { video: { api_key: 'key', base_url: 'https://video.invalid' } }, { pollIntervalMs: 1000 }).catch(error => error);
    await vi.advanceTimersByTimeAsync(300_000);
    const outcome = await result;
    if (mode === 'stop') {
      expect(outcome).toBeInstanceOf(Error);
      expect(outcome.message).toContain('accepted-task');
      expect(polls).toBe(5);
      expect(cancels).toBe(5);
      expect(existsSync(output)).toBe(false);
    } else {
      expect(outcome).toMatchObject({ task_id: 'accepted-task' });
      expect(polls).toBe(10);
      expect(cancels).toBe(8);
    }
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['creation', 'poll'])('rejects an oversized %s control body without saving or recreating a task', async phase => {
    let cancelled = false;
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (phase === 'poll' && init?.method === 'POST') return new Response('{"id":"accepted-task"}');
      return new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }),
        { headers: { 'content-length': String(1024 * 1024 + 1) } });
    });
    vi.stubGlobal('fetch', fetch);
    const output = join(dir, `oversized-${phase}.mp4`);
    await expect(generateVideo({ prompt: 'A moving landscape', output },
      { video: { api_key: 'key', base_url: 'https://video.invalid' } })).rejects.toThrow(/too large/);
    expect(cancelled).toBe(true);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(phase === 'poll' ? 2 : 1);
    expect(existsSync(output)).toBe(false);
  });

  it('recovers a timed-out poll body by querying the accepted task without recreating it', async () => {
    vi.useFakeTimers();
    let polls = 0;
    let pending!: () => void;
    const bodyPending = new Promise<void>(resolve => { pending = resolve; });
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Response('{"id":"accepted-task"}');
      if (url.endsWith('/accepted-task')) {
        if (++polls > 1) return new Response('{"status":"succeeded","content":{"video_url":"https://video.invalid/result.mp4"}}');
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { body = controller; },
          pull() { pending(); },
          cancel,
        }, { highWaterMark: 0 }));
      }
      return new Response(VALID_MP4);
    });
    vi.stubGlobal('fetch', fetch);
    const output = join(dir, 'recovered-poll.mp4');
    const result = generateVideo({ prompt: 'A moving landscape', output },
      { video: { api_key: 'key', base_url: 'https://video.invalid' } }, { pollIntervalMs: 1000 }).catch(error => error);
    await bodyPending;
    await vi.advanceTimersByTimeAsync(30_000);
    if (!cancel.mock.calls.length) body.close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toMatchObject({ task_id: 'accepted-task', bytes: VALID_MP4.length });
    expect(cancel).toHaveBeenCalledOnce();
    expect(polls).toBe(2);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(readFileSync(output)).toEqual(VALID_MP4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds a stalled creation body and never repeats the possibly accepted request', async () => {
    vi.useFakeTimers();
    let pending!: () => void;
    const bodyPending = new Promise<void>(resolve => { pending = resolve; });
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const fetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { body = controller; },
      pull() { pending(); },
      cancel,
    }, { highWaterMark: 0 })));
    vi.stubGlobal('fetch', fetch);
    const output = join(dir, 'unknown-create.mp4');
    const result = generateVideo({ prompt: 'A moving landscape', output },
      { video: { api_key: 'key', base_url: 'https://video.invalid' } }).catch(error => error);
    await bodyPending;
    await vi.advanceTimersByTimeAsync(30_000);
    if (!cancel.mock.calls.length) body.close();
    expect(await result).toBeInstanceOf(Error);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    expect(existsSync(output)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('creates a task, polls until succeeded, and downloads the result', async () => {
    let polls = 0;
    const vid = VALID_MP4;
    const srv = await startServer((req, res, _body, _cap) => {
      const url = req.url ?? '';
      if (req.method === 'POST' && url === '/contents/generations/tasks') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 't1' }));
      } else if (req.method === 'GET' && url === '/contents/generations/tasks/t1') {
        polls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(polls < 2 ? { status: 'running' } : { status: 'succeeded', content: { video_url: `${srv.baseUrl}/v.mp4` } }));
      } else if (req.method === 'GET' && url === '/v.mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        res.end(vid);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const out = join(dir, 'gen.mp4');
      const r = await generateVideo({ prompt: 'a dog running', output: out }, { video: { provider: 'doubao', base_url: srv.baseUrl, api_key: 'sk' } }, { pollIntervalMs: 1 });
      expect(r.task_id).toBe('t1');
      expect(polls).toBe(2);
      expect(readFileSync(r.output)).toEqual(VALID_MP4);
      const create = srv.requests.find((x) => x.method === 'POST')!;
      expect((JSON.parse(create.body).content as Array<{ type: string; text?: string }>)[0]).toMatchObject({ type: 'text', text: 'a dog running' });
    } finally {
      await srv.close();
    }
  });

  it('fails clearly when the task fails', async () => {
    const srv = await startServer((req, res) => {
      const url = req.url ?? '';
      if (req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 't2' }));
      } else if (url.endsWith('/t2')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'failed', error: { message: 'content policy' } }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      await expect(
        generateVideo({ prompt: 'x', output: join(dir, 'f.mp4') }, { video: { provider: 'doubao', base_url: srv.baseUrl, api_key: 'sk' } }, { pollIntervalMs: 1 }),
      ).rejects.toThrow(/task t2 failed/);
    } finally {
      await srv.close();
    }
  });

  it('rejects malformed downloaded video bytes before writing', () => {
    expect(() => validateDownloadedVideo(Buffer.from('<html>expired</html>'))).toThrow(/invalid or unsupported MP4/);
  });
});

describe('generateVideo (Atlas Cloud task + poll)', () => {
  it('defaults the model by task type: image-to-video when a first frame is passed', () => {
    const req = buildAtlasCreateRequest(
      { provider: 'atlas', api_key: 'atlas-key' },
      { prompt: 'a sunrise', output: 'out.mp4', image_url: 'https://example.com/first.png' },
    );
    expect(req.url).toBe('https://api.atlascloud.ai/api/v1/model/generateVideo');
    expect(req.headers.authorization).toBe('Bearer atlas-key');
    expect(req.body).toMatchObject({
      // The text-to-video model's schema has no `image` field — a first frame
      // must select the image-to-video model, or it is silently ignored.
      model: 'bytedance/seedance-2.0/image-to-video',
      prompt: 'a sunrise',
      image: 'https://example.com/first.png',
      duration: 5,
      resolution: '720p',
      ratio: '16:9',
    });
  });

  it('defaults to text-to-video without a first frame', () => {
    const req = buildAtlasCreateRequest(
      { provider: 'atlas', api_key: 'atlas-key' },
      { prompt: 'a sunrise', output: 'out.mp4' },
    );
    expect(req.body).toMatchObject({ model: 'bytedance/seedance-2.0/text-to-video' });
    expect(req.body).not.toHaveProperty('image');
  });

  it('fails closed on an explicit model/task mismatch instead of shipping the wrong video', () => {
    expect(() => buildAtlasCreateRequest(
      { provider: 'atlas', api_key: 'atlas-key', model: 'bytedance/seedance-2.0/text-to-video' },
      { prompt: 'a sunrise', output: 'out.mp4', image_url: 'https://example.com/first.png' },
    )).toThrow(/image-to-video/);
    expect(() => buildAtlasCreateRequest(
      { provider: 'atlas', api_key: 'atlas-key', model: 'bytedance/seedance-2.0/image-to-video' },
      { prompt: 'a sunrise', output: 'out.mp4' },
    )).toThrow(/requires a first-frame image_url/);
  });

  it('creates, polls, and downloads an Atlas Cloud result', async () => {
    const srv = await startServer((req, res) => {
      const url = req.url ?? '';
      if (req.method === 'POST' && url === '/model/generateVideo') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 200, data: { id: 'atlas-1', status: 'starting' } }));
      } else if (req.method === 'GET' && url === '/model/prediction/atlas-1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 200, data: { id: 'atlas-1', status: 'completed', outputs: [`${srv.baseUrl}/atlas.mp4`] } }));
      } else if (req.method === 'GET' && url === '/atlas.mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        res.end(VALID_MP4);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const result = await generateVideo(
        { prompt: 'a sunrise', output: join(dir, 'atlas.mp4') },
        { video: { provider: 'atlas', base_url: srv.baseUrl, api_key: 'atlas-key' } },
        { pollIntervalMs: 1 },
      );
      expect(result.task_id).toBe('atlas-1');
      expect(readFileSync(result.output)).toEqual(VALID_MP4);
    } finally {
      await srv.close();
    }
  });
});

describe('generateVideo (MuAPI task + poll)', () => {
  it('creates a task, polls until completed, and downloads the result', async () => {
    let polls = 0;
    const srv = await startServer((req, res) => {
      const url = req.url ?? '';
      if (req.method === 'POST' && url === '/kling-v2.1-master-t2v') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ request_id: 'mu-1', status: 'processing' }));
      } else if (req.method === 'GET' && url === '/predictions/mu-1/result') {
        polls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(polls < 2 ? { status: 'processing' } : { status: 'completed', outputs: [`${srv.baseUrl}/mu.mp4`] }));
      } else if (req.method === 'GET' && url === '/mu.mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        res.end(VALID_MP4);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const out = join(dir, 'muapi.mp4');
      const result = await generateVideo(
        { prompt: 'a dog running', output: out, ratio: '9:16', duration: 10 },
        { video: { provider: 'muapi', base_url: srv.baseUrl, api_key: 'mu-key', model: 'kling-v2.1-master-t2v' } },
        { pollIntervalMs: 1 },
      );
      expect(result.task_id).toBe('mu-1');
      expect(polls).toBe(2);
      expect(readFileSync(result.output)).toEqual(VALID_MP4);
      const create = srv.requests.find((x) => x.method === 'POST')!;
      expect(create.headers['x-api-key']).toBe('mu-key');
      expect(create.headers.authorization).toBeUndefined();
      expect(JSON.parse(create.body)).toMatchObject({ prompt: 'a dog running', aspect_ratio: '9:16', duration: 10 });
    } finally {
      await srv.close();
    }
  });

  it('surfaces a MuAPI task failure without writing an output', async () => {
    const srv = await startServer((req, res) => {
      if (req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ request_id: 'mu-2' }));
      } else if (req.url === '/predictions/mu-2/result') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'failed', error: 'content policy' }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    const out = join(dir, 'muapi-failed.mp4');
    try {
      const failure = await generateVideo(
        { prompt: 'unsafe', output: out },
        { video: { provider: 'muapi', base_url: srv.baseUrl, api_key: 'mu-key', model: 'kling-v2.1-master-t2v' } },
        { pollIntervalMs: 1 },
      ).catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toContain('task mu-2 failed');
      expect(inspect(failure)).not.toContain('content policy');
      expect(existsSync(out)).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('treats MuAPI cancellation as terminal and preserves the task identity without raw diagnostics', async () => {
    let polls = 0;
    const srv = await startServer((req, res) => {
      if (req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ request_id: 'mu-cancel' }));
      } else if (req.url === '/predictions/mu-cancel/result') {
        polls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'cancelled', error: { message: 'user stopped the job' } }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const output = join(dir, 'muapi-cancelled.mp4');
      const failure = await generateVideo(
        { prompt: 'stop', output },
        { video: { provider: 'muapi', base_url: srv.baseUrl, api_key: 'mu-key', model: 'kling-v2.1-master-t2v' } },
        { pollIntervalMs: 1 },
      ).catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toContain('task mu-cancel cancelled');
      expect(inspect(failure)).not.toContain('user stopped the job');
      expect(existsSync(output)).toBe(false);
      expect(polls).toBe(1);
    } finally {
      await srv.close();
    }
  });

  it('rejects a non-string MuAPI output without attempting a download', async () => {
    const srv = await startServer((req, res) => {
      if (req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ request_id: 'mu-object-output' }));
      } else if (req.url === '/predictions/mu-object-output/result') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'completed', outputs: [{ url: `${srv.baseUrl}/mu.mp4` }] }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      await expect(
        generateVideo(
          { prompt: 'bad output', output: join(dir, 'muapi-object-output.mp4') },
          { video: { provider: 'muapi', base_url: srv.baseUrl, api_key: 'mu-key', model: 'kling-v2.1-master-t2v' } },
          { pollIntervalMs: 1 },
        ),
      ).rejects.toThrow(/succeeded but returned no usable video_url/);
    } finally {
      await srv.close();
    }
  });

  it('keeps raw FastAPI-style MuAPI validation details out of the public failure', async () => {
    const srv = await startServer((req, res) => {
      if (req.method === 'POST') {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ detail: [{ type: 'enum', loc: ['body', 'duration'], msg: 'Input should be 5 or 10', input: 8 }] }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const output = join(dir, 'muapi-422.mp4');
      const failure = await generateVideo(
        { prompt: 'rejected', output },
        { video: { provider: 'muapi', base_url: srv.baseUrl, api_key: 'mu-key', model: 'kling-v2.1-master-t2v' } },
        { pollIntervalMs: 1 },
      ).catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toContain('HTTP 422');
      expect(inspect(failure)).not.toContain('Input should be 5 or 10');
      expect(existsSync(output)).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('keeps a nested MuAPI rejection payload private while retaining HTTP status', async () => {
    const srv = await startServer((req, res) => {
      if (req.method === 'POST') {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'duration must be 5 or 10' }, api_key: 'must not be shown' }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const output = join(dir, 'muapi-rejected.mp4');
      const failure = await generateVideo(
        { prompt: 'rejected', output },
        { video: { provider: 'muapi', base_url: srv.baseUrl, api_key: 'mu-key', model: 'kling-v2.1-master-t2v' } },
        { pollIntervalMs: 1 },
      ).catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toContain('HTTP 422');
      expect(inspect(failure)).not.toContain('duration must be 5 or 10');
      expect(inspect(failure)).not.toContain('must not be shown');
      expect(existsSync(output)).toBe(false);
    } finally {
      await srv.close();
    }
  });
});

// --- config env overlay ----------------------------------------------------

it('sends OpenRouter image references as typed objects and downloads the image without the API key', async () => {
  const reference = join(dir, 'openrouter-reference.png');
  const output = join(dir, 'openrouter-output.png');
  writeFileSync(reference, VALID_PNG);
  const fetchProvider = vi.fn(async (url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get('authorization');
    if (url === 'https://openrouter.ai/api/v1/images') {
      expect(auth).toBe('Bearer fixture');
      expect(init.redirect).toBe('error');
      expect(JSON.parse(String(init.body))).toMatchObject({
        model: 'black-forest-labs/flux.2-klein-4b',
        prompt: 'A red cube',
        input_references: [
          { type: 'image_url', image_url: { url: `data:image/png;base64,${VALID_PNG.toString('base64')}` } },
          { type: 'image_url', image_url: { url: 'https://images.example.invalid/reference.png' } },
        ],
      });
      return Response.json({ data: [{ url: 'https://images.example.invalid/result.png' }] });
    }
    expect(url).toBe('https://images.example.invalid/result.png');
    expect(auth).toBeNull();
    return new Response(new Uint8Array(VALID_PNG));
  });
  vi.stubGlobal('fetch', fetchProvider);
  try {
    await generateImage({ prompt: 'A red cube', output, reference_images: [reference],
      reference_image_urls: ['https://images.example.invalid/reference.png'] },
      { image: { provider: 'openrouter', api_key: 'fixture' } });
    expect(readFileSync(output)).toEqual(VALID_PNG);
    expect(fetchProvider).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); }
});


it('uploads a local ImagineArt reference, polls the task and downloads without the API key', async () => {
  const reference = join(dir, 'imagineart-reference.png');
  const output = join(dir, 'imagineart-output.png');
  writeFileSync(reference, VALID_PNG);
  const catalog = { status: 'success', pagination: { has_more: false, next_cursor: null }, data: [
    { id: 'imagineart-2.0-edit', type: 'image', inputs: [
      { name: 'prompt', kind: 'string', required: true, max_length: 2000 },
      { name: 'image_urls', kind: 'url_list', required: true, max_items: 3 },
      { name: 'aspect_ratio', kind: 'enum', values: ['auto', '1:1', '16:9'] },
    ] },
  ] };
  let polls = 0;
  const fetchProvider = vi.fn(async (url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get('authorization');
    if (url === 'https://api.imagine.art/v1/assets/files/uploads') {
      expect(auth).toBe('Bearer fixture');
      expect(JSON.parse(String(init.body))).toEqual({ content_type: 'image/png', content_length: VALID_PNG.byteLength });
      return Response.json({ status: 'success', data: { id: 'asset-1', upload_url: 'https://storage.example.invalid/put' } });
    }
    if (url === 'https://storage.example.invalid/put') {
      expect(init.method).toBe('PUT');
      expect(auth).toBeNull();
      return new Response(null, { status: 200 });
    }
    if (url === 'https://api.imagine.art/v1/assets/files/asset-1/status') {
      return Response.json({ status: 'success', data: { id: 'asset-1', status: 'finished' } });
    }
    if (url.startsWith('https://api.imagine.art/v1/models')) {
      expect(auth).toBe('Bearer fixture');
      return Response.json(catalog);
    }
    if (url === 'https://api.imagine.art/v1/image/generate') {
      expect(auth).toBe('Bearer fixture');
      expect(init.redirect).toBe('error');
      expect(JSON.parse(String(init.body))).toEqual({ model: 'imagineart-2.0-edit', input: {
        prompt: 'A red cube', image_urls: ['https://asset.imagine.art/processed/asset-1'],
      } });
      return Response.json({ status: 'success', data: { id: 'gen-1', status: 'pending' } }, { status: 202 });
    }
    if (url === 'https://api.imagine.art/v1/generations/gen-1/status') {
      polls++;
      return Response.json({ status: 'success', data: polls < 2
        ? { id: 'gen-1', status: 'processing' }
        : { id: 'gen-1', status: 'completed', images: [{ url: 'https://cdn.example.invalid/result.png' }] } });
    }
    expect(url).toBe('https://cdn.example.invalid/result.png');
    expect(auth).toBeNull();
    return new Response(new Uint8Array(VALID_PNG));
  });
  vi.stubGlobal('fetch', fetchProvider);
  try {
    await generateImage({ prompt: 'A red cube', output, reference_images: [reference] },
      { image: { provider: 'imagineart', api_key: 'fixture' } });
    expect(readFileSync(output)).toEqual(VALID_PNG);
    expect(existsSync(output + '.image-task.json')).toBe(false);
  } finally { vi.unstubAllGlobals(); }
});

describe('config env overlay', () => {
  it('reads image/video provider config from env', () => {
    const prev = { ...process.env };
    process.env.OVS_CONFIG_DIR = dir; // no config.json here → file part is empty
    process.env.OVS_IMAGE_PROVIDER = 'gemini';
    process.env.OVS_IMAGE_API_KEY = 'gk';
    process.env.OVS_VIDEO_PROVIDER = 'doubao';
    process.env.OVS_VIDEO_API_KEY = 'vk';
    try {
      const c = loadConfig();
      expect(c.image).toMatchObject({ provider: 'gemini', api_key: 'gk' });
      expect(c.video).toMatchObject({ provider: 'doubao', api_key: 'vk' });
    } finally {
      for (const k of ['OVS_CONFIG_DIR', 'OVS_IMAGE_PROVIDER', 'OVS_IMAGE_API_KEY', 'OVS_VIDEO_PROVIDER', 'OVS_VIDEO_API_KEY']) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });

  it('does not select OpenRouter from OPENROUTER_API_KEY without an explicit provider', () => {
    const prev = { ...process.env };
    process.env.OVS_CONFIG_DIR = dir;
    delete process.env.OVS_IMAGE_PROVIDER;
    delete process.env.OVS_VIDEO_PROVIDER;
    delete process.env.OVS_IMAGE_API_KEY;
    delete process.env.OVS_VIDEO_API_KEY;
    process.env.OPENROUTER_API_KEY = 'or-key';
    try {
      const c = loadConfig();
      expect(c.image?.provider).toBeUndefined();
      expect(c.image?.api_key).toBeUndefined();
      expect(c.video?.provider).toBeUndefined();
      expect(c.video?.api_key).toBeUndefined();
    } finally {
      for (const k of ['OVS_CONFIG_DIR', 'OVS_IMAGE_PROVIDER', 'OVS_VIDEO_PROVIDER', 'OVS_IMAGE_API_KEY', 'OVS_VIDEO_API_KEY', 'OPENROUTER_API_KEY']) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });

  it('resolves OPENROUTER_API_KEY only for an explicit openrouter selection, case-insensitively', () => {
    const prev = { ...process.env };
    process.env.OVS_CONFIG_DIR = dir;
    process.env.OVS_IMAGE_PROVIDER = 'OpenRouter';
    process.env.OVS_VIDEO_PROVIDER = 'openrouter';
    delete process.env.OVS_IMAGE_API_KEY;
    delete process.env.OVS_VIDEO_API_KEY;
    process.env.OPENROUTER_API_KEY = 'or-key';
    try {
      const c = loadConfig();
      expect(c.image).toMatchObject({ provider: 'openrouter', api_key: 'or-key' });
      expect(c.video).toMatchObject({ provider: 'openrouter', api_key: 'or-key' });
    } finally {
      for (const k of ['OVS_CONFIG_DIR', 'OVS_IMAGE_PROVIDER', 'OVS_VIDEO_PROVIDER', 'OVS_IMAGE_API_KEY', 'OVS_VIDEO_API_KEY', 'OPENROUTER_API_KEY']) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });

  it('does not select ImagineArt from IMAGINE_API_KEY without an explicit provider', () => {
    const prev = { ...process.env };
    process.env.OVS_CONFIG_DIR = dir;
    delete process.env.OVS_IMAGE_PROVIDER;
    delete process.env.OVS_VIDEO_PROVIDER;
    delete process.env.OVS_IMAGE_API_KEY;
    delete process.env.OVS_VIDEO_API_KEY;
    process.env.IMAGINE_API_KEY = 'ia-key';
    try {
      const c = loadConfig();
      expect(c.image?.provider).toBeUndefined();
      expect(c.image?.api_key).toBeUndefined();
      expect(c.video?.provider).toBeUndefined();
      expect(c.video?.api_key).toBeUndefined();
    } finally {
      for (const k of ['OVS_CONFIG_DIR', 'OVS_IMAGE_PROVIDER', 'OVS_VIDEO_PROVIDER', 'OVS_IMAGE_API_KEY', 'OVS_VIDEO_API_KEY', 'IMAGINE_API_KEY']) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });

  it('resolves IMAGINE_API_KEY only for an explicit imagineart selection, case-insensitively', () => {
    const prev = { ...process.env };
    process.env.OVS_CONFIG_DIR = dir;
    process.env.OVS_IMAGE_PROVIDER = 'ImagineArt';
    process.env.OVS_VIDEO_PROVIDER = 'imagineart';
    delete process.env.OVS_IMAGE_API_KEY;
    delete process.env.OVS_VIDEO_API_KEY;
    process.env.IMAGINE_API_KEY = 'ia-key';
    try {
      const c = loadConfig();
      expect(c.image).toMatchObject({ provider: 'imagineart', api_key: 'ia-key' });
      expect(c.video).toMatchObject({ provider: 'imagineart', api_key: 'ia-key' });
    } finally {
      for (const k of ['OVS_CONFIG_DIR', 'OVS_IMAGE_PROVIDER', 'OVS_VIDEO_PROVIDER', 'OVS_IMAGE_API_KEY', 'OVS_VIDEO_API_KEY', 'IMAGINE_API_KEY']) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });

  it('does not select MuAPI from MUAPI_API_KEY without an explicit provider', () => {
    const prev = { ...process.env };
    process.env.OVS_CONFIG_DIR = dir;
    delete process.env.OVS_VIDEO_PROVIDER;
    delete process.env.OVS_VIDEO_API_KEY;
    delete process.env.OVS_VIDEO_BASE_URL;
    delete process.env.OVS_VIDEO_MODEL;
    process.env.MUAPI_API_KEY = 'mu-key';
    try {
      const c = loadConfig();
      expect(c.video?.provider).toBeUndefined();
      expect(c.video?.api_key).toBeUndefined();
    } finally {
      for (const k of ['OVS_CONFIG_DIR', 'OVS_VIDEO_PROVIDER', 'OVS_VIDEO_API_KEY', 'OVS_VIDEO_BASE_URL', 'OVS_VIDEO_MODEL', 'MUAPI_API_KEY']) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });

  it('normalizes the provider and gives the explicit MuAPI key precedence', () => {
    const prev = { ...process.env };
    const configDir = mkdtempSync(join(tmpdir(), 'ovs-muapi-config-'));
    process.env.OVS_CONFIG_DIR = configDir;
    process.env.OVS_VIDEO_PROVIDER = 'MuAPI';
    process.env.OVS_VIDEO_API_KEY = 'generic-key';
    process.env.MUAPI_API_KEY = 'mu-key';
    try {
      writeFileSync(join(configDir, 'config.json'), JSON.stringify({ video: { provider: 'muapi', api_key: 'file-key' } }));
      expect(loadConfig().video).toMatchObject({ provider: 'muapi', api_key: 'mu-key' });
    } finally {
      rmSync(configDir, { recursive: true, force: true });
      for (const k of ['OVS_CONFIG_DIR', 'OVS_VIDEO_PROVIDER', 'OVS_VIDEO_API_KEY', 'OVS_VIDEO_BASE_URL', 'OVS_VIDEO_MODEL', 'MUAPI_API_KEY']) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });

  it('does not apply MUAPI_API_KEY when the environment selects another provider', () => {
    const prev = { ...process.env };
    const configDir = mkdtempSync(join(tmpdir(), 'ovs-muapi-config-'));
    process.env.OVS_CONFIG_DIR = configDir;
    process.env.OVS_VIDEO_PROVIDER = 'atlas';
    delete process.env.OVS_VIDEO_API_KEY;
    process.env.MUAPI_API_KEY = 'mu-key';
    try {
      writeFileSync(join(configDir, 'config.json'), JSON.stringify({ video: { provider: 'muapi', api_key: 'file-key' } }));
      expect(loadConfig().video).toMatchObject({ provider: 'atlas', api_key: 'file-key' });
      expect(loadConfig().video?.api_key).not.toBe('mu-key');
    } finally {
      rmSync(configDir, { recursive: true, force: true });
      for (const k of ['OVS_CONFIG_DIR', 'OVS_VIDEO_PROVIDER', 'OVS_VIDEO_API_KEY', 'OVS_VIDEO_BASE_URL', 'OVS_VIDEO_MODEL', 'MUAPI_API_KEY']) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });

  it('keeps an unknown video.provider for the video adapter to reject instead of failing loadConfig', async () => {
    const prev = { ...process.env };
    const configDir = mkdtempSync(join(tmpdir(), 'ovs-badprovider-config-'));
    process.env.OVS_CONFIG_DIR = configDir;
    delete process.env.OVS_VIDEO_PROVIDER;
    delete process.env.OVS_VIDEO_API_KEY;
    delete process.env.MUAPI_API_KEY;
    try {
      writeFileSync(join(configDir, 'config.json'), JSON.stringify({
        video: { provider: ' Seedance ', api_key: 'file-key' },
        image: { provider: 'openai', api_key: 'image-key' },
      }));
      // A typo in video.provider must not take image / TTS down with it.
      const c = loadConfig();
      expect(c.image).toMatchObject({ provider: 'openai', api_key: 'image-key' });
      expect(c.video).toMatchObject({ provider: 'seedance', api_key: 'file-key' });
      // MUAPI_API_KEY still only applies to an explicit muapi selection.
      process.env.MUAPI_API_KEY = 'mu-key';
      expect(loadConfig().video?.api_key).toBe('file-key');
      await expect(generateVideo({ prompt: 'p', output: join(dir, 'bad-provider.mp4') }, c)).rejects.toThrow(/unsupported provider "seedance"/);
    } finally {
      rmSync(configDir, { recursive: true, force: true });
      for (const k of ['OVS_CONFIG_DIR', 'OVS_VIDEO_PROVIDER', 'OVS_VIDEO_API_KEY', 'OVS_VIDEO_BASE_URL', 'OVS_VIDEO_MODEL', 'MUAPI_API_KEY']) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });

  it('loads an explicitly selected MuAPI key from a config file', () => {
    const prev = { ...process.env };
    const configDir = mkdtempSync(join(tmpdir(), 'ovs-muapi-config-'));
    process.env.OVS_CONFIG_DIR = configDir;
    delete process.env.OVS_VIDEO_PROVIDER;
    delete process.env.OVS_VIDEO_API_KEY;
    process.env.MUAPI_API_KEY = 'mu-key';
    try {
      writeFileSync(join(configDir, 'config.json'), JSON.stringify({ video: { provider: 'muapi' } }));
      expect(loadConfig().video).toMatchObject({ provider: 'muapi', api_key: 'mu-key' });
    } finally {
      rmSync(configDir, { recursive: true, force: true });
      for (const k of ['OVS_CONFIG_DIR', 'OVS_VIDEO_PROVIDER', 'OVS_VIDEO_API_KEY', 'OVS_VIDEO_BASE_URL', 'OVS_VIDEO_MODEL', 'MUAPI_API_KEY']) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });
});

describe('Orkas image generation', () => {
  it('sends the public image contract with a local reference and saves the result of the accepted task', async () => {
    const reference = join(dir, 'orkas-reference.png');
    const output = join(dir, 'orkas-output.png');
    writeFileSync(reference, VALID_PNG);
    const requests: Array<{ path: string; body: string; authorization: string | null }> = [];
    const fetchProvider = vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      requests.push({ path, body: String(init.body ?? ''), authorization: new Headers(init.headers).get('authorization') });
      if (path === '/v1/images/generations') return Response.json({ id: 'image-1', status: 'processing' }, { status: 202 });
      if (path === '/v1/images/generations/image-1') {
        return Response.json({ id: 'image-1', status: 'succeeded', data: [{ url: 'https://images.example.invalid/result.png' }] });
      }
      if (path === '/result.png') return new Response(new Uint8Array(VALID_PNG));
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchProvider);
    try {
      await generateImage({ prompt: 'Use the attached reference', output, reference_images: [reference] },
        { image: { provider: 'orkas', api_key: 'fixture' } });
      expect(requests.map(({ path, authorization }) => [path, authorization])).toEqual([
        ['/v1/images/generations', 'Bearer fixture'], ['/v1/images/generations/image-1', 'Bearer fixture'], ['/result.png', null],
      ]);
      expect(JSON.parse(requests[0].body)).toEqual({
        prompt: 'Use the attached reference', size: '1024x1024', response_format: 'url', async: true,
        reference_images: [`data:image/png;base64,${VALID_PNG.toString('base64')}`],
      });
      expect(readFileSync(output)).toEqual(VALID_PNG);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('resumes an accepted image task on the same output after a lost query', async () => {
    const output = join(dir, 'orkas-resumed.png');
    const params = { prompt: 'A plain background', output };
    const config = { image: { provider: 'orkas' as const, api_key: 'fixture' } };
    let submits = 0;
    let restored = false;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        submits++;
        return Response.json({ id: 'image-2', status: 'processing' }, { status: 202 });
      }
      if (!restored) throw new Error('Connection lost');
      return Response.json({ id: 'image-2', status: 'completed', data: [{ b64_json: VALID_PNG.toString('base64') }] });
    }));
    try {
      await expect(generateImage(params, config)).rejects.toThrow();
      restored = true;
      await generateImage(params, config);
      expect(submits).toBe(1);
      expect(readFileSync(output)).toEqual(VALID_PNG);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reuses the image idempotency key when the submission response is lost', async () => {
    const output = join(dir, 'orkas-replayed.png');
    const params = { prompt: 'A blue background', output };
    const config = { image: { provider: 'orkas' as const, api_key: 'fixture' } };
    const keys: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        keys.push(new Headers(init.headers).get('idempotency-key'));
        if (keys.length === 1) throw new Error('Response interrupted after dispatch');
        return Response.json({ id: 'image-3', status: 'processing' }, { status: 202 });
      }
      return Response.json({ id: 'image-3', status: 'succeeded', data: [{ b64_json: VALID_PNG.toString('base64') }] });
    }));
    try {
      await expect(generateImage(params, config)).rejects.toThrow();
      await expect(generateImage({ ...params, prompt: 'Changed' }, config)).rejects.toThrow('existing Orkas image task receipt');
      await generateImage(params, config);
      expect(keys).toHaveLength(2);
      expect(keys[0]).toMatch(/^[a-z0-9-]{8,128}$/i);
      expect(keys[1]).toBe(keys[0]);
      expect(readFileSync(output)).toEqual(VALID_PNG);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it('only resolves ORKAS_API_KEY for explicitly selected Orkas routes', () => {
  vi.stubEnv('OVS_CONFIG_DIR', join(dir, 'no-config'));
  vi.stubEnv('ORKAS_API_KEY', 'fixture-shared');
  vi.stubEnv('OVS_IMAGE_API_KEY', 'fixture-image');
  vi.stubEnv('OVS_VIDEO_API_KEY', 'fixture-video');
  vi.stubEnv('OVS_TTS_API_KEY', 'fixture-tts');
  vi.stubEnv('OVS_IMAGE_PROVIDER', 'openai');
  vi.stubEnv('OVS_VIDEO_PROVIDER', 'doubao');
  vi.stubEnv('OVS_TTS_PROVIDER', 'openai-compatible');
  vi.stubEnv('OVS_TTS_BASE_URL', 'https://tts.provider.invalid/v1');
  try {
    expect(loadConfig()).toMatchObject({ image: { api_key: 'fixture-image' }, video: { api_key: 'fixture-video' }, tts: { api_key: 'fixture-tts' } });
    vi.stubEnv('OVS_IMAGE_PROVIDER', 'orkas');
    vi.stubEnv('OVS_VIDEO_PROVIDER', 'orkas');
    vi.stubEnv('OVS_TTS_BASE_URL', 'https://orkas.ai/v1');
    expect(loadConfig()).toMatchObject({ image: { api_key: 'fixture-shared' }, video: { api_key: 'fixture-shared' }, tts: { api_key: 'fixture-shared' } });
  } finally {
    vi.unstubAllEnvs();
  }
});
