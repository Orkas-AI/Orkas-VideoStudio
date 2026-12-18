import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * BYO provider configuration. Generation (image/video) and TTS are opt-in and
 * use the user's OWN keys/endpoints — OrkasVideoStudio ships no managed backend.
 * The zero-key trunk (compose / edit / transcribe) needs none of this.
 */
export interface TtsProviderConfig {
  provider?: 'openai-compatible' | 'openai' | 'doubao' | 'minimax' | 'aliyun' | 'google' | 'elevenlabs';
  proxy_url?: string;
  resource_id?: string;
  /** OpenAI-compatible base URL, e.g. https://api.openai.com/v1 */
  base_url?: string;
  api_key?: string;
  model?: string;
  voice?: string;
  format?: string;
}
export interface ImageProviderConfig {
  provider?: 'openai' | 'gemini' | 'doubao' | 'minimax' | 'openrouter' | 'imagineart' | 'orkas';
  base_url?: string;
  api_key?: string;
  model?: string;
}
export interface VideoProviderConfig {
  provider?: 'doubao' | 'atlas' | 'muapi' | 'minimax' | 'vidu' | 'kling' | 'google' | 'google-cloud' | 'runway' | 'aliyun' | 'openrouter' | 'imagineart' | 'orkas';
  workspace_id?: string;
  region?: string;
  base_url?: string;
  api_key?: string;
  model?: string;
}
export interface OvsConfig {
  tts?: TtsProviderConfig;
  image?: ImageProviderConfig;
  video?: VideoProviderConfig;
}

/**
 * Lower-case and trim a provider name so `MuAPI` / ` muapi ` select the same
 * adapter. Unknown names are passed through, not rejected: the provider adapter
 * reports them when generation is actually requested, so a typo in one
 * provider's name cannot break the other commands that share this config.
 */
function normalizeProvider<T extends string>(value: unknown): T | undefined {
  if (value === undefined || value === null) return undefined;
  const normalized = String(value).trim().toLowerCase();
  return normalized ? (normalized as T) : undefined;
}

/** Config file location: $OVS_CONFIG_DIR/config.json, else ~/.config/orkas-video-studio/config.json */
export function configPath(): string {
  const dir =
    process.env.OVS_CONFIG_DIR ||
    join(process.env.HOME || process.env.USERPROFILE || '.', '.config', 'orkas-video-studio');
  return join(dir, 'config.json');
}

/**
 * Load BYO config from disk, then overlay env vars (env wins). Missing file is
 * fine — returns `{}` and the env overlay still applies. A malformed file is a
 * thrown error (the user asked to configure providers; silently ignoring it
 * would be worse than failing loudly).
 */
export function loadConfig(): OvsConfig {
  const p = configPath();
  let fromFile: OvsConfig = {};
  if (existsSync(p)) {
    try {
      fromFile = JSON.parse(readFileSync(p, 'utf8')) as OvsConfig;
    } catch (err) {
      throw new Error(`failed to parse config at ${p}: ${(err as Error).message}`);
    }
  }
  const ttsBase = process.env.OVS_TTS_BASE_URL || fromFile.tts?.base_url;
  const ttsProvider = process.env.OVS_TTS_PROVIDER || fromFile.tts?.provider;
  const ttsUsesOrkas = ttsProvider === 'openai-compatible' && /^https:\/\/orkas\.(?:ai|work)\/v1\/?$/.test(ttsBase ?? '');
  const ttsApiKey = ttsUsesOrkas ? process.env.ORKAS_API_KEY || process.env.OVS_TTS_API_KEY : process.env.OVS_TTS_API_KEY;
  const tts: TtsProviderConfig = {
    ...fromFile.tts,
    ...(process.env.OVS_TTS_PROVIDER ? { provider: process.env.OVS_TTS_PROVIDER as TtsProviderConfig['provider'] } : {}),
    ...(process.env.OVS_TTS_PROXY_URL ? { proxy_url: process.env.OVS_TTS_PROXY_URL } : {}),
    ...(process.env.OVS_TTS_BASE_URL ? { base_url: process.env.OVS_TTS_BASE_URL } : {}),
    ...(ttsApiKey ? { api_key: ttsApiKey } : {}),
    ...(process.env.OVS_TTS_MODEL ? { model: process.env.OVS_TTS_MODEL } : {}),
    ...(process.env.OVS_TTS_VOICE ? { voice: process.env.OVS_TTS_VOICE } : {}),
    ...(process.env.OVS_TTS_FORMAT ? { format: process.env.OVS_TTS_FORMAT } : {}),
  };
  const configuredImageProvider = normalizeProvider<ImageProviderConfig['provider'] & string>(process.env.OVS_IMAGE_PROVIDER);
  const fileImageProvider = normalizeProvider<ImageProviderConfig['provider'] & string>(fromFile.image?.provider);
  const effectiveImageProvider = configuredImageProvider ?? fileImageProvider;
  // OPENROUTER_API_KEY / IMAGINE_API_KEY are intentionally opt-in (same rule as MUAPI_API_KEY):
  // an unrelated key in the shell must never turn a provider-less config into
  // a billable OpenRouter request. When OpenRouter is explicitly selected its
  // vendor key wins over the generic OVS_IMAGE_API_KEY.
  const imageApiKey = effectiveImageProvider === 'openrouter'
    ? process.env.OPENROUTER_API_KEY || process.env.OVS_IMAGE_API_KEY
    : effectiveImageProvider === 'imagineart'
      ? process.env.IMAGINE_API_KEY || process.env.IMAGINEART_API_KEY || process.env.OVS_IMAGE_API_KEY
      : effectiveImageProvider === 'orkas'
        ? process.env.ORKAS_API_KEY || process.env.OVS_IMAGE_API_KEY
        : process.env.OVS_IMAGE_API_KEY;
  const image: ImageProviderConfig = {
    ...fromFile.image,
    ...(effectiveImageProvider ? { provider: effectiveImageProvider } : {}),
    ...(process.env.OVS_IMAGE_BASE_URL ? { base_url: process.env.OVS_IMAGE_BASE_URL } : {}),
    ...(imageApiKey ? { api_key: imageApiKey } : {}),
    ...(process.env.OVS_IMAGE_MODEL ? { model: process.env.OVS_IMAGE_MODEL } : {}),
  };
  const configuredVideoProvider = normalizeProvider<VideoProviderConfig['provider'] & string>(process.env.OVS_VIDEO_PROVIDER);
  const fileVideoProvider = normalizeProvider<VideoProviderConfig['provider'] & string>(fromFile.video?.provider);
  const effectiveVideoProvider = configuredVideoProvider ?? fileVideoProvider;
  // MUAPI_API_KEY / OPENROUTER_API_KEY / IMAGINE_API_KEY are intentionally opt-in: an unrelated
  // key in the shell must never change a provider-less config into a billable
  // request. When the vendor is explicitly selected, its vendor-specific key
  // wins over the generic key so a stale OVS_VIDEO_API_KEY cannot silently 401.
  const videoApiKey = effectiveVideoProvider === 'muapi'
    ? process.env.MUAPI_API_KEY || process.env.OVS_VIDEO_API_KEY
    : effectiveVideoProvider === 'openrouter'
      ? process.env.OPENROUTER_API_KEY || process.env.OVS_VIDEO_API_KEY
      : effectiveVideoProvider === 'imagineart'
        ? process.env.IMAGINE_API_KEY || process.env.IMAGINEART_API_KEY || process.env.OVS_VIDEO_API_KEY
        : effectiveVideoProvider === 'orkas'
          ? process.env.ORKAS_API_KEY || process.env.OVS_VIDEO_API_KEY
          : process.env.OVS_VIDEO_API_KEY;
  const video: VideoProviderConfig = {
    ...fromFile.video,
    ...(effectiveVideoProvider ? { provider: effectiveVideoProvider } : {}),
    ...(process.env.OVS_VIDEO_BASE_URL ? { base_url: process.env.OVS_VIDEO_BASE_URL } : {}),
    ...(videoApiKey ? { api_key: videoApiKey } : {}),
    ...(process.env.OVS_VIDEO_MODEL ? { model: process.env.OVS_VIDEO_MODEL } : {}),
  };
  const out: OvsConfig = { ...fromFile };
  if (Object.keys(tts).length) out.tts = tts;
  if (Object.keys(image).length) out.image = image;
  if (Object.keys(video).length) out.video = video;
  return out;
}
