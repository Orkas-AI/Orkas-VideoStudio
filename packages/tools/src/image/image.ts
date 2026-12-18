import { request } from 'undici';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { downloadOrkasAsset, orkasEndpoint, orkasJson } from '../orkas-api.js';
import { downloadOpenRouterAsset, openRouterEndpoint, openRouterImageReference } from '../openrouter.js';
import { buildImagineArtImageRequest, downloadImagineArtAsset, imagineArtCatalog, imagineArtEndpoint, imagineArtImageModel, imagineArtJson, imagineArtPublicUrl, uploadImagineArtAsset, IMAGINEART_DEFAULT_IMAGE_EDIT_MODEL, IMAGINEART_DEFAULT_IMAGE_MODEL } from '../imagineart.js';
import { writeGenerationRecord } from '../generation-record.js';
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig, ensureParentDir, fetchAndReadWithTimeout, fetchWithTimeout, parseProviderJson, postJson, ProviderHttpError, readResponseBytes, RequestTimeoutError } from '@orkas/video-studio-core';
import type { OvsConfig, ImageProviderConfig } from '@orkas/video-studio-core';

export const ORKAS_IMAGE_REFERENCE_LIMIT = 4;
export const IMAGINEART_IMAGE_REFERENCE_LIMIT = 3;
const IMAGE_TIMEOUT_MS = 120_000;
const H3_TIMEOUT_MS = 600_000;
const H3_DEFAULT_MODEL = 'MiniMax-H3-Image';
const H3_MODELS = new Set([H3_DEFAULT_MODEL, 'MiniMax-H3-Image-Highspeed']);

export interface ImageParams {
  prompt: string;
  output: string;
  model?: string;
  size?: string;
  /** Public image URLs, ordered exactly as referenced by `reference_bindings`. */
  reference_image_urls?: string[];
  /** Local image paths, ordered before URL references in `reference_bindings`. */
  reference_images?: string[];
  /** Provider-neutral role and preservation contract for each reference. */
  reference_bindings?: ImageReferenceBinding[];
  /** Explicit concepts or artifacts the provider should avoid. */
  negative_prompt?: string[];
}

export const IMAGE_REFERENCE_ROLES = [
  'style',
  'identity',
  'composition',
  'structure',
  'content',
  'mask',
  'edit_source',
] as const;
export type ImageReferenceRole = typeof IMAGE_REFERENCE_ROLES[number];

export interface ImageReferenceBinding {
  index: number;
  role: ImageReferenceRole;
  strength?: number;
  preserve?: string[];
  may_change?: string[];
  region?: string;
}

export interface NormalizedImageReferenceBinding {
  index: number;
  role: ImageReferenceRole;
  strength: number;
  preserve: string[];
  mayChange: string[];
  region?: string;
}

export interface ProviderRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const DEFAULT_GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const OPENROUTER_DEFAULT_MODEL = 'black-forest-labs/flux.2-klein-4b';
const IMAGE_REFERENCE_ROLE_SET = new Set<string>(IMAGE_REFERENCE_ROLES);
const MAX_IMAGE_REFERENCES = 4;

function normalizeStringList(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${label} must be an array of non-empty strings`);
  }
  return value.map((item) => String(item).trim());
}

export function normalizeImageReferenceBindings(
  value: unknown,
  referenceCount: number,
): NormalizedImageReferenceBinding[] {
  if (!Number.isInteger(referenceCount) || referenceCount < 0) {
    throw new Error('referenceCount must be a non-negative integer');
  }
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('reference_bindings must be an array');
  const seen = new Set<number>();
  return value.map((raw, itemIndex) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`reference_bindings[${itemIndex}] must be an object`);
    }
    const binding = raw as Record<string, unknown>;
    const index = Number(binding.index);
    const role = String(binding.role || '') as ImageReferenceRole;
    const strength = binding.strength === undefined ? 1 : Number(binding.strength);
    if (!Number.isInteger(index) || index < 0 || index >= referenceCount) {
      throw new Error(`reference_bindings[${itemIndex}].index is outside the reference list`);
    }
    if (seen.has(index)) throw new Error(`reference_bindings repeats reference index ${index}`);
    seen.add(index);
    if (!IMAGE_REFERENCE_ROLE_SET.has(role)) throw new Error(`reference_bindings[${itemIndex}].role is invalid`);
    if (!Number.isFinite(strength) || strength < 0 || strength > 1) {
      throw new Error(`reference_bindings[${itemIndex}].strength must be from 0 to 1`);
    }
    const preserve = normalizeStringList(binding.preserve, `reference_bindings[${itemIndex}].preserve`);
    const mayChange = normalizeStringList(
      binding.may_change ?? binding.mayChange,
      `reference_bindings[${itemIndex}].may_change`,
    );
    const region = binding.region === undefined ? undefined : String(binding.region).trim();
    if (binding.region !== undefined && !region) {
      throw new Error(`reference_bindings[${itemIndex}].region must be non-empty`);
    }
    return { index, role, strength, preserve, mayChange, ...(region ? { region } : {}) };
  });
}

export function compileImagePromptContract(
  prompt: string,
  bindings: readonly NormalizedImageReferenceBinding[],
  negativePrompt: readonly string[],
): string {
  const thesis = String(prompt || '').trim();
  if (!thesis) throw new Error('image: prompt is required');
  const sections = [thesis];
  if (bindings.length) {
    sections.push([
      'Reference contract:',
      ...bindings.map((binding) => {
        const details = [
          `Reference ${binding.index + 1}: role=${binding.role}; strength=${binding.strength.toFixed(2)}`,
          ...(binding.region ? [`target region=${binding.region}`] : []),
          ...(binding.preserve.length ? [`preserve=${binding.preserve.join(', ')}`] : []),
          ...(binding.mayChange.length ? [`may change=${binding.mayChange.join(', ')}`] : []),
        ];
        return `- ${details.join('; ')}.`;
      }),
    ].join('\n'));
  }
  if (negativePrompt.length) sections.push(`Avoid: ${negativePrompt.join('; ')}.`);
  return sections.join('\n\n');
}

function normalizedPrompt(p: ImageParams): string {
  const localReferences = p.reference_images ?? [];
  const remoteReferences = p.reference_image_urls ?? [];
  const referenceCount = localReferences.length + remoteReferences.length;
  if (referenceCount > MAX_IMAGE_REFERENCES) {
    throw new Error(`image: at most ${MAX_IMAGE_REFERENCES} reference images across local paths and URLs combined`);
  }
  if ([...localReferences, ...remoteReferences].some((value) => typeof value !== 'string' || !value.trim())) {
    throw new Error('image: reference image paths and URLs must be non-empty strings');
  }
  const bindings = normalizeImageReferenceBindings(p.reference_bindings, referenceCount);
  const negative = normalizeStringList(p.negative_prompt, 'negative_prompt');
  return compileImagePromptContract(p.prompt, bindings, negative);
}

/** OpenAI-compatible image request (`POST {base}/images/generations`). Also
 *  covers Volcengine/Doubao Seedream, which speaks the same shape. */
export function buildOpenAIImageRequest(cfg: ImageProviderConfig, p: ImageParams): ProviderRequest {
  if (!cfg.base_url) throw new Error('image: no base_url configured');
  if (!cfg.api_key) throw new Error('image: no api_key configured');
  return {
    url: `${cfg.base_url.replace(/\/+$/, '')}/images/generations`,
    headers: { authorization: `Bearer ${cfg.api_key}`, 'content-type': 'application/json' },
    body: {
      model: p.model ?? cfg.model ?? 'gpt-image-1',
      prompt: normalizedPrompt(p),
      size: p.size ?? '1024x1024',
      n: 1,
      response_format: 'b64_json',
    },
  };
}

/** Google Gemini image generation via `:generateContent` (x-goog-api-key). */
export function buildGeminiImageRequest(cfg: ImageProviderConfig, p: ImageParams): ProviderRequest {
  if (!cfg.api_key) throw new Error('image: no api_key configured');
  const base = (cfg.base_url ?? DEFAULT_GEMINI_BASE).replace(/\/+$/, '');
  const model = p.model ?? cfg.model ?? 'gemini-2.0-flash-preview-image-generation';
  return {
    url: `${base}/models/${model}:generateContent`,
    headers: { 'x-goog-api-key': cfg.api_key, 'content-type': 'application/json' },
    body: {
      contents: [{ parts: [{ text: normalizedPrompt(p) }] }],
      generationConfig: { responseModalities: ['IMAGE'] },
    },
  };
}

/** OpenRouter image generation (`POST {base}/images`, OpenAI-compatible response).
 *  Unlike the plain OpenAI-compatible route this accepts `input_references`
 *  (local data-URIs and remote URLs), so reference images are forwarded. */
export function buildOpenRouterImageRequest(cfg: ImageProviderConfig, p: ImageParams): ProviderRequest {
  const { base, headers } = openRouterEndpoint(cfg);
  return {
    url: `${base}/images`,
    headers,
    body: {
      model: p.model ?? cfg.model ?? OPENROUTER_DEFAULT_MODEL,
      prompt: normalizedPrompt(p),
      size: p.size,
      n: 1,
      response_format: 'b64_json',
    },
  };
}

function openRouterInputReferences(p: ImageParams) {
  const refs = [];
  for (const path of p.reference_images ?? []) {
    const buf = readReferenceImage(path, 12 * 1024 * 1024);
    const { mime_type } = validateGeneratedImage(buf);
    refs.push(openRouterImageReference(`data:${mime_type};base64,${buf.toString('base64')}`));
  }
  for (const url of p.reference_image_urls ?? []) {
    if (url.length > 8192 || /^data:/i.test(url)) throw new Error('Use a public URL for remote OpenRouter image references.');
    refs.push(openRouterImageReference(url));
  }
  return refs;
}

// fetch gives up waiting for headers after five minutes, so H3 goes through undici directly.
// The deadline covers the whole exchange; errors read as they do through postJson.
async function postH3Generation(req: ProviderRequest): Promise<unknown> {
  const deadline = AbortSignal.timeout(H3_TIMEOUT_MS);
  let status: number;
  let text: string;
  try {
    const { statusCode, body } = await request(req.url, {
      method: 'POST',
      headers: req.headers,
      body: JSON.stringify(req.body),
      idempotent: false,
      headersTimeout: 0,
      bodyTimeout: 0,
      signal: deadline,
    });
    status = statusCode;
    text = await body.text();
  } catch {
    if (deadline.aborted) throw new RequestTimeoutError(H3_TIMEOUT_MS);
    // A configured endpoint may appear in client diagnostics.
    throw new Error('network request failed');
  }
  return parseProviderJson(status, text);
}

async function fetchBytes(url: string): Promise<Buffer> {
  const res = await fetchWithTimeout(url, { method: 'GET', timeoutMs: IMAGE_TIMEOUT_MS });
  if (!res.ok) throw new Error(`image download failed with HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

interface OpenAIImageResp {
  data?: Array<{ b64_json?: string; url?: string }>;
}
interface GeminiImageResp {
  candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string } }> } }>;
}

async function decodeOpenAI(resp: unknown): Promise<Buffer> {
  const d = (resp as OpenAIImageResp).data?.[0];
  if (d?.b64_json) return Buffer.from(d.b64_json, 'base64');
  if (d?.url) return fetchBytes(d.url);
  throw new Error('image: provider response had neither b64_json nor url');
}

function decodeGemini(resp: unknown): Buffer {
  const parts = (resp as GeminiImageResp).candidates?.[0]?.content?.parts ?? [];
  const inline = parts.find((p) => p.inlineData?.data)?.inlineData?.data;
  if (!inline) throw new Error('image: Gemini response had no inline image data');
  return Buffer.from(inline, 'base64');
}

function detectImageMimeType(buf: Buffer): string {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return '';
}

function parseImageDimensions(buf: Buffer, mimeType: string): { width: number; height: number } {
  try {
    if (mimeType === 'image/png') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (mimeType === 'image/jpeg') {
      let offset = 2;
      while (offset < buf.length - 9) {
        if (buf[offset] !== 0xff) { offset += 1; continue; }
        const marker = buf[offset + 1]!;
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
        }
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x00) {
          offset += 2;
        } else {
          offset += 2 + buf.readUInt16BE(offset + 2);
        }
      }
    }
    if (mimeType === 'image/webp') {
      const format = buf.toString('ascii', 12, 16);
      if (format === 'VP8X') {
        return {
          width: 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16)),
          height: 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16)),
        };
      }
      if (format === 'VP8 ') {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      }
      if (format === 'VP8L') {
        return {
          width: 1 + (((buf[22]! & 0x3f) << 8) | buf[21]!),
          height: 1 + (((buf[24]! & 0x0f) << 10) | (buf[23]! << 2) | ((buf[22]! & 0xc0) >> 6)),
        };
      }
    }
  } catch {
    return { width: 0, height: 0 };
  }
  return { width: 0, height: 0 };
}

export function validateGeneratedImage(buf: Buffer): { mime_type: string; width: number; height: number } {
  const mime_type = detectImageMimeType(buf);
  if (!mime_type) throw new Error('image provider returned invalid or unsupported image bytes');
  const { width, height } = parseImageDimensions(buf, mime_type);
  if (width <= 0 || height <= 0) throw new Error(`image provider returned malformed ${mime_type} data`);
  return { mime_type, width, height };
}

export interface ImageResult {
  output: string;
  bytes: number;
  mime_type: string;
  width: number;
  height: number;
}

/** Generate an image with the configured BYO image provider. */
export async function generateImage(params: ImageParams, config: OvsConfig = loadConfig(), options: { signal?: AbortSignal } = {}): Promise<ImageResult> {
  const cfg = config.image;
  if (!cfg?.api_key) {
    throw new Error('No image provider configured. Set image.provider/base_url/api_key in config, or OVS_IMAGE_* env vars.');
  }
  const provider = cfg.provider ?? 'openai';
  const settings = provider === 'minimax'
    ? { ...cfg, base_url: cfg.base_url ?? 'https://api.minimax.io/v1', model: cfg.model ?? H3_DEFAULT_MODEL }
    : cfg;
  // Claim the output before dispatch so two calls cannot pay for the same file. A file already
  // at the output is replaced as before; one that appears while generating is never overwritten.
  try { ensureParentDir(params.output); }
  catch (error) { throw new Error('The image output folder could not be created; fix --out before generating. No image request was sent.', { cause: error }); }
  const lockPath = `${resolve(params.output)}.image.lock`;
  let lock: number;
  try { lock = openSync(lockPath, 'wx'); }
  catch (error) {
    // Like speech, never reclaim an unknown owner's claim: its paid request may have been sent.
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Another image request is in progress for this output; resolve its result before retrying. If no request is running, an interrupted one left ${lockPath}: remove it and run again.`);
    throw new Error('The image output could not be claimed; fix --out before generating. No image request was sent.', { cause: error });
  }
  try {
    return await generateClaimedImage(params, settings, provider, outputExists(params.output), options.signal);
  } finally { closeSync(lock); unlinkSync(lockPath); }
}

function outputExists(output: string): boolean {
  try { lstatSync(output); return true; } catch { return false; }
}

async function generateClaimedImage(params: ImageParams, cfg: ImageProviderConfig, provider: string, existedAtStart: boolean, signal?: AbortSignal): Promise<ImageResult> {
  let buf: Buffer;
  if (provider === 'orkas') {
    buf = await generateOrkasImage(params, cfg, signal);
  } else if (provider === 'imagineart') {
    buf = await generateImagineArtImage(params, cfg, signal);
  } else if (provider === 'gemini') {
    const req = buildGeminiImageRequest(cfg, params);
    const references = [
      ...(params.reference_images ?? []).map((path) => ({ kind: 'local' as const, value: path })),
      ...(params.reference_image_urls ?? []).map((url) => ({ kind: 'remote' as const, value: url })),
    ];
    if (references.length) {
      const contents = req.body.contents as Array<{ parts: Array<Record<string, unknown>> }>;
      const textPart = contents[0]!.parts[0]!;
      const inlineParts = await Promise.all(references.map(async ({ kind, value }) => {
        const reference = kind === 'local' ? readFileSync(value) : await fetchBytes(value);
        const metadata = validateGeneratedImage(reference);
        return { inlineData: { data: reference.toString('base64'), mimeType: metadata.mime_type } };
      }));
      contents[0]!.parts = [...inlineParts, textPart];
    }
    const resp = await postJson(req.url, req.body, req.headers, IMAGE_TIMEOUT_MS);
    buf = decodeGemini(resp);
  } else if (provider === 'openrouter') {
    const req = buildOpenRouterImageRequest(cfg, params);
    const inputReferences = openRouterInputReferences(params);
    if (inputReferences.length) req.body.input_references = inputReferences;
    const maxImageBytes = 32 * 1024 * 1024;
    const image = await fetchAndReadWithTimeout(req.url, { method: 'POST', headers: req.headers,
      body: JSON.stringify(req.body), redirect: 'error', signal, timeoutMs: IMAGE_TIMEOUT_MS }, async (res, deadline) => {
      if (!res.ok) { await res.body?.cancel(); throw new ProviderHttpError(res.status); }
      return (JSON.parse((await readResponseBytes(res, 2 * maxImageBytes, deadline)).toString('utf8')) as OpenAIImageResp).data?.[0];
    });
    if (typeof image?.b64_json === 'string' && image.b64_json.length <= Math.ceil(maxImageBytes / 3) * 4) buf = Buffer.from(image.b64_json, 'base64');
    else if (typeof image?.url === 'string') buf = await downloadOpenRouterAsset(image.url, signal, maxImageBytes);
    else throw new Error('OpenRouter returned no usable image.');
  } else {
    if (params.reference_images?.length || params.reference_image_urls?.length) {
      throw new Error('image: this OpenAI-compatible generation route does not support reference images; use Gemini or omit references');
    }
    const req = buildOpenAIImageRequest(cfg, params);
    const usesH3 = provider === 'minimax' || H3_MODELS.has(String(req.body.model));
    const resp = usesH3 ? await postH3Generation(req) : await postJson(req.url, req.body, req.headers, IMAGE_TIMEOUT_MS);
    buf = await decodeOpenAI(resp);
  }
  const metadata = validateGeneratedImage(buf);
  try {
    ensureParentDir(params.output);
    writeFileSync(params.output, buf, { flag: existedAtStart ? 'w' : 'wx' });
  } catch (error) {
    if (!existedAtStart && (error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(
        `Image was generated but not saved: ${resolve(params.output)} appeared while it was being generated and was kept unchanged. Choose another --out and run it again; the provider may already have charged for this request.`,
        { cause: error },
      );
    }
    throw new Error(
      'Image was generated but could not be saved; fix the output path before retrying because the provider may already have charged for this request',
      { cause: error },
    );
  }
  await writeGenerationRecord(params.output, { kind: 'image', prompt: params.prompt,
    model: `${provider}/${params.model ?? cfg.model ?? (provider === 'gemini' ? 'gemini-2.0-flash-preview-image-generation' : provider === 'openrouter' ? OPENROUTER_DEFAULT_MODEL : provider === 'imagineart' ? ((params.reference_images?.length || params.reference_image_urls?.length) ? IMAGINEART_DEFAULT_IMAGE_EDIT_MODEL : IMAGINEART_DEFAULT_IMAGE_MODEL) : provider === 'orkas' ? 'default' : 'gpt-image-1')}`,
    request: { size: params.size ?? '1024x1024', negative_prompt: params.negative_prompt, reference_bindings: params.reference_bindings, ...(params.reference_image_urls?.length ? { reference_image_urls: params.reference_image_urls } : {}) },
    reference_files: params.reference_images?.map(file => ({ path: resolve(file), role: 'reference' })) });
  if (provider === 'orkas') rmSync(orkasImageReceipt(params.output), { force: true });
  if (provider === 'imagineart') rmSync(imagineArtImageReceipt(params.output), { force: true });
  return { output: resolve(params.output), bytes: buf.byteLength, ...metadata };
}


function orkasImageReceipt(output: string) { return resolve(output) + '.image-task.json'; }

function readReferenceImage(path: string, maxBytes: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Use an image file within the provider reference size limit.');
    const bytes = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = readSync(fd, bytes, count, bytes.length - count, null);
      if (!read) break;
      count += read;
    }
    if (count !== stat.size) throw new Error('The reference image changed while it was read.');
    return bytes.subarray(0, count);
  } finally { closeSync(fd); }
}

async function generateOrkasImage(params: ImageParams, config: ImageProviderConfig, signal?: AbortSignal): Promise<Buffer> {
  const endpoint = orkasEndpoint(config);
  if (params.model !== undefined || config.model !== undefined) {
    throw new Error('Orkas image generation uses the service default. Remove the configured image model.');
  }
  const local = params.reference_images ?? [], remote = params.reference_image_urls ?? [];
  if (local.length + remote.length > ORKAS_IMAGE_REFERENCE_LIMIT) throw new Error('Orkas accepts up to four reference images.');
  for (const raw of remote) {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Use public HTTPS image references.');
  }
  const references: string[] = [];
  const maxEncodedLength = 64 * 1024 * 1024;
  let encodedLength = remote.reduce((total, value) => total + value.length, 0);
  if (encodedLength > maxEncodedLength) throw new Error('The Orkas reference images exceed the combined size limit.');
  for (const path of local) {
    const bytes = readReferenceImage(path, 24 * 1024 * 1024 - 64); // Orkas caps each encoded reference at 32 MiB.
    const ref = `data:${validateGeneratedImage(bytes).mime_type};base64,${bytes.toString('base64')}`;
    encodedLength += ref.length;
    if (encodedLength > maxEncodedLength) throw new Error('The Orkas reference images exceed the combined size limit.');
    references.push(ref);
  }
  references.push(...remote);
  const body = {
    prompt: normalizedPrompt(params), size: params.size ?? '1024x1024', response_format: 'url', async: true,
    ...(references.length ? { reference_images: references } : {}),
  };
  const signature = createHash('sha256').update(endpoint.base).update(JSON.stringify(body)).digest('hex');
  const receipt = orkasImageReceipt(params.output);
  let previous: { signature?: string; id?: string; key?: string } | undefined;
  try {
    if (lstatSync(receipt).size > 4096) throw new Error('Invalid Orkas image task receipt.');
    previous = JSON.parse(readFileSync(receipt, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let id = previous?.id;
  if (previous && (previous.signature !== signature || typeof previous.key !== 'string' || !previous.key ||
      (id !== undefined && (typeof id !== 'string' || !id || id.length > 128)))) {
    throw new Error('Inspect the existing Orkas image task receipt before submitting another generation to this file.');
  }
  if (!id) {
    signal?.throwIfAborted();
    const key = previous?.key ?? randomUUID();
    if (!previous) writeFileSync(receipt, JSON.stringify({ signature, key }), { flag: 'wx', mode: 0o600 });
    let created;
    try {
      created = await orkasJson(endpoint, '/images/generations', { body, signal, idempotencyKey: key });
    } catch (error) {
      if (!previous && error instanceof ProviderHttpError && [400, 401, 402, 403, 413, 422, 429].includes(error.status)) rmSync(receipt, { force: true });
      throw error;
    }
    if (typeof created.id !== 'string' || !created.id || created.id.length > 128) {
      throw new Error('Orkas did not return an image task ID. Inspect the receipt before trying again.');
    }
    id = created.id;
    const temporary = receipt + '.' + randomUUID();
    try {
      writeFileSync(temporary, JSON.stringify({ signature, key, id }), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, receipt);
    } finally { rmSync(temporary, { force: true }); }
  }
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const result = await orkasJson(endpoint, '/images/generations/' + encodeURIComponent(id), { signal, maxBytes: 32 * 1024 * 1024 });
    switch (result.status) {
      case 'succeeded': case 'success': case 'completed': case 'done': {
        const item = Array.isArray(result.data) ? result.data[0] : undefined;
        if (typeof item?.b64_json === 'string') return Buffer.from(item.b64_json, 'base64');
        if (typeof item?.url === 'string') return downloadOrkasAsset(item.url, signal, 32 * 1024 * 1024);
        throw new Error('The Orkas image task returned no image.');
      }
      case 'queued': case 'pending': case 'processing': case 'running':
        await delay(Math.min(3_000, Math.max(1, deadline - Date.now())), undefined, { signal });
        break;
      case 'failed': case 'cancelled': case 'canceled':
        rmSync(receipt, { force: true });
        throw new Error('Orkas could not complete the image task.');
      default: throw new Error('The Orkas image task could not be completed. Inspect its receipt before trying again.');
    }
  }
  throw new Error('The Orkas image task is still pending. Run the same request to collect its result.');
}

function imagineArtImageReceipt(output: string) { return resolve(output) + '.image-task.json'; }

/**
 * ImagineArt images are asynchronous like Orkas tasks, so they keep the
 * same receipt discipline: the signature and task id sit beside the output
 * before polling, an interrupted run collects the accepted task instead of
 * paying twice, and a failed task clears the receipt (credits refunded).
 * Local references are uploaded as assets first, because ImagineArt URL
 * inputs must be public https.
 */
async function generateImagineArtImage(params: ImageParams, config: ImageProviderConfig, signal?: AbortSignal): Promise<Buffer> {
  const endpoint = imagineArtEndpoint(config);
  const prompt = normalizedPrompt(params);
  const local = params.reference_images ?? [], remote = params.reference_image_urls ?? [];
  const model = imagineArtImageModel(config, params, local.length + remote.length);
  const signature = createHash('sha256').update(endpoint.base).update(model).update(prompt)
    .update(JSON.stringify({ size: params.size, local, remote })).digest('hex');
  const receipt = imagineArtImageReceipt(params.output);
  let previous: { signature?: string; id?: string } | undefined;
  try {
    if (lstatSync(receipt).size > 4096) throw new Error('Invalid ImagineArt image task receipt.');
    previous = JSON.parse(readFileSync(receipt, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let id = previous?.id;
  if (previous && (previous.signature !== signature ||
      (id !== undefined && (typeof id !== 'string' || !id || id.length > 128)))) {
    throw new Error('Inspect the existing ImagineArt image task receipt before submitting another generation to this file.');
  }
  if (!id) {
    signal?.throwIfAborted();
    const imageUrls: string[] = [];
    for (const path of local) {
      const bytes = readReferenceImage(path, 24 * 1024 * 1024);
      imageUrls.push(await uploadImagineArtAsset(endpoint, bytes, validateGeneratedImage(bytes).mime_type, signal));
    }
    for (const raw of remote) imageUrls.push(imagineArtPublicUrl(raw, 'reference image'));
    const catalog = await imagineArtCatalog(endpoint, signal);
    const req = buildImagineArtImageRequest(config, params, prompt, imageUrls, catalog);
    let created;
    try {
      created = await imagineArtJson(endpoint, '/image/generate', { body: req.body, signal });
    } catch (error) {
      // A rejected submission was never charged; anything else may have been.
      if (error instanceof ProviderHttpError && [400, 401, 402, 403, 410, 413, 422, 429, 451].includes(error.status)) {
        rmSync(receipt, { force: true });
      }
      throw error;
    }
    if (typeof created.id !== 'string' || !created.id || created.id.length > 128) {
      throw new Error('ImagineArt did not return an image task ID; do not automatically resubmit.');
    }
    id = created.id;
    const temporary = receipt + '.' + randomUUID();
    try {
      writeFileSync(temporary, JSON.stringify({ signature, id }), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, receipt);
    } finally { rmSync(temporary, { force: true }); }
  }
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const result = await imagineArtJson(endpoint, '/generations/' + encodeURIComponent(id) + '/status', { signal });
    switch (result.status) {
      case 'completed': {
        const item = Array.isArray(result.images) ? result.images[0] as Record<string, unknown> : undefined;
        if (typeof item?.url === 'string') return downloadImagineArtAsset(item.url, signal, 32 * 1024 * 1024);
        throw new Error('The ImagineArt image task returned no image.');
      }
      case 'pending': case 'processing':
        await delay(Math.min(3_000, Math.max(1, deadline - Date.now())), undefined, { signal });
        break;
      case 'failed':
        rmSync(receipt, { force: true });
        throw new Error('ImagineArt could not complete the image task; its credits are refunded.');
      default: throw new Error('The ImagineArt image task could not be completed. Inspect its receipt before trying again.');
    }
  }
  throw new Error('The ImagineArt image task is still pending. Run the same request to collect its result.');
}
