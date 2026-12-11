import { fetchAndReadWithTimeout, parseProviderJson, ProviderHttpError, readResponseBytes } from '@orkas/video-studio-core';

const DEFAULT_BASE = 'https://orkas.ai/v1';
const ORKAS_ORIGINS = new Set(['https://orkas.ai', 'https://orkas.work']);

export function orkasEndpoint(config: { base_url?: string; api_key?: string }) {
  if (!config.api_key) throw new Error('Set ORKAS_API_KEY or configure the Orkas API key for this provider.');
  const base = new URL(config.base_url ?? DEFAULT_BASE);
  if (!ORKAS_ORIGINS.has(base.origin) || base.pathname.replace(/\/+$/, '') !== '/v1' ||
      base.username || base.password || base.search || base.hash) {
    throw new Error('Set the Orkas API base URL to https://orkas.ai/v1 or https://orkas.work/v1.');
  }
  return { base: base.origin + '/v1', headers: { authorization: `Bearer ${config.api_key}`, 'content-type': 'application/json' } };
}

type OrkasEndpoint = ReturnType<typeof orkasEndpoint>;

export async function orkasJson(endpoint: OrkasEndpoint, path: string, options: {
  body?: Record<string, unknown>;
  signal?: AbortSignal;
  maxBytes?: number;
  timeoutMs?: number;
  idempotencyKey?: string;
} = {}): Promise<Record<string, unknown>> {
  const { body, signal, idempotencyKey, maxBytes = 1024 * 1024, timeoutMs = body ? 60_000 : 30_000 } = options;
  return fetchAndReadWithTimeout(endpoint.base + path, {
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    headers: idempotencyKey ? { ...endpoint.headers, 'idempotency-key': idempotencyKey } : endpoint.headers,
    redirect: 'error', signal, timeoutMs,
  }, async (response, bounded) => {
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 402) throw new ProviderHttpError(402, 'Insufficient Orkas credits');
      throw new ProviderHttpError(response.status);
    }
    const result = parseProviderJson(response.status, (await readResponseBytes(response, maxBytes, bounded)).toString('utf8'));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid Orkas response.');
    return result as Record<string, unknown>;
  });
}

export async function downloadOrkasAsset(url: string, signal: AbortSignal | undefined, maxBytes: number) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.username || target.password) throw new Error('Invalid Orkas media download address.');
  return fetchAndReadWithTimeout(target.href, { method: 'GET', signal, redirect: 'error', timeoutMs: 600_000 }, async (response, bounded) => {
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ProviderHttpError(response.status);
    }
    return readResponseBytes(response, maxBytes, bounded);
  });
}

export async function downloadOrkasVideo(url: string, headers: Record<string, string>, signal: AbortSignal | undefined, maxBytes: number) {
  return fetchAndReadWithTimeout(url, { method: 'GET', headers, signal, redirect: 'manual', timeoutMs: 600_000 }, async (response, bounded) => {
    if (response.ok) return readResponseBytes(response, maxBytes, bounded);
    await response.body?.cancel().catch(() => {});
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) throw new ProviderHttpError(response.status);
    return downloadOrkasAsset(location, bounded, maxBytes);
  });
}
