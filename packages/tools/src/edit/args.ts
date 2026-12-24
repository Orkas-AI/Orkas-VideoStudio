/**
 * Pure ffmpeg/ffprobe argument builders for the edit operations. Kept free of IO
 * and of any process spawning so they can be unit-tested directly. The executor
 * layer (`edit.ts`) resolves binaries and runs these.
 *
 * Encoding defaults: re-encode to H.264 + AAC at 48 kHz so heterogeneous inputs
 * concatenate/mix cleanly and outputs are broadly playable. `+faststart` moves
 * the moov atom for web playback. Loudness target is −14 LUFS / −1 dBTP, the
 * common social/web delivery floor.
 */

import { piecewiseExpr, type FocusStep } from '@orkas/video-studio-core';

export const MIX_OUTPUT_SR = 48_000;
export const LOUDNORM = { I: -14, TP: -1, LRA: 11 } as const;

const VIDEO_ENCODE = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p'];
const AUDIO_ENCODE = ['-c:a', 'aac', '-ar', String(MIX_OUTPUT_SR)];
const FASTSTART = ['-movflags', '+faststart'];

/** A finite, non-NaN number guard — rejects NaN/Infinity that would poison ffmpeg args. */
export function finiteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Format seconds for an ffmpeg time arg (plain seconds, clamped to >= 0). */
export function secArg(sec: number): string {
  const n = finiteNum(sec) ? Math.max(0, sec) : 0;
  return n.toFixed(3);
}

export function buildProbeArgs(input: string): string[] {
  return ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', input];
}

export interface TrimParams {
  input: string;
  start_sec: number;
  /** Either duration_sec or end_sec; duration wins if both are given. */
  duration_sec?: number;
  end_sec?: number;
  output: string;
}

export function buildTrimArgs(p: TrimParams): string[] {
  if (!finiteNum(p.start_sec) || p.start_sec < 0) throw new Error('trim: start_sec must be a finite number >= 0');
  let dur = p.duration_sec;
  if (!finiteNum(dur)) {
    if (finiteNum(p.end_sec)) dur = p.end_sec - p.start_sec;
  }
  if (!finiteNum(dur) || dur <= 0) throw new Error('trim: need a positive duration_sec or an end_sec greater than start_sec');
  // -ss/-t as OUTPUT options (after -i) for frame-accurate seeking with re-encode.
  return ['-y', '-i', p.input, '-ss', secArg(p.start_sec), '-t', secArg(dur), ...VIDEO_ENCODE, ...AUDIO_ENCODE, ...FASTSTART, p.output];
}

/** Concat via the demuxer + a list file (built by the executor). Inputs should
 *  share stream layout (e.g. trims of the same source); we re-encode for safety.
 *  Re-encoding does NOT fix a mixed set: the demuxer takes its canvas and time
 *  base from the FIRST input and reinterprets the rest against it, so the
 *  executor conforms mismatched inputs first (see `chooseConcatTarget`). */
export function buildConcatArgs(listFile: string, output: string): string[] {
  return ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-fps_mode', 'passthrough', '-vf', 'setpts=PTS-STARTPTS', ...VIDEO_ENCODE, ...AUDIO_ENCODE, ...FASTSTART, output];
}

/** Width/height/frame-rate of one concat input's video stream. */
export interface ConcatInputSpec {
  width: number;
  height: number;
  fps: number;
}

/**
 * Decide the shared canvas + frame rate a concat set must be conformed onto.
 * Returns null when nothing needs conforming: the set is already uniform, or
 * any input's spec is unknown (a guard that cannot see must not rewrite a
 * legitimate join). The target is the largest canvas (rounded up to even, as
 * libx264 requires) at the highest rate — conforming upgrades a part and never
 * crops a designed frame.
 */
export function chooseConcatTarget(specs: Array<ConcatInputSpec | null>): ConcatInputSpec | null {
  if (!specs.length || specs.some((s) => s === null)) return null;
  const known = specs as ConcatInputSpec[];
  const first = known[0];
  const uniform = known.every((s) => s.width === first.width && s.height === first.height && s.fps === first.fps);
  if (uniform) return null;
  const even = (n: number) => n + (n % 2);
  return {
    width: even(Math.max(...known.map((s) => s.width))),
    height: even(Math.max(...known.map((s) => s.height))),
    fps: Math.max(...known.map((s) => s.fps)),
  };
}

/** Re-encode one input onto the shared canvas and frame rate, letterboxing
 *  rather than cropping so a designed frame keeps every pixel it composed. */
export function buildConformArgs(input: string, target: ConcatInputSpec, output: string): string[] {
  const filter = [
    `scale=${target.width}:${target.height}:force_original_aspect_ratio=decrease`,
    `pad=${target.width}:${target.height}:(ow-iw)/2:(oh-ih)/2`,
    'setsar=1',
    `fps=${target.fps}`,
  ].join(',');
  return ['-y', '-i', input, '-vf', filter, ...VIDEO_ENCODE, '-c:a', 'copy', ...FASTSTART, output];
}

/**
 * Message for a joined output whose duration does not match its parts, or null
 * when the join is sound (or either duration is unknown — fail open). A joined
 * timeline that does not match the material it was built from is corrupt
 * however it happened; saying so here costs one probe instead of a repair loop
 * discovered at the draft.
 */
export function concatDurationDriftError(expectedSec: number | null, actualSec: number): string | null {
  if (!expectedSec || !finiteNum(expectedSec) || expectedSec <= 0 || !finiteNum(actualSec) || actualSec <= 0) return null;
  const driftSec = Math.abs(actualSec - expectedSec);
  if (driftSec <= Math.max(0.5, expectedSec * 0.02)) return null;
  return (
    `concat produced a ${actualSec.toFixed(2)}s video from parts totalling ${expectedSec.toFixed(2)}s`
    + ` (off by ${driftSec.toFixed(2)}s). The output was written but does not match its material, so anything`
    + ` timed against the plan — narration, captions — will drift. Re-check the parts before using it.`
  );
}

/** Caption font family for `burnsubs`, chosen by the caption text's script.
 *
 * Left unset, libass resolves a default family per platform — on macOS that is
 * a Japanese-coverage font, which renders Simplified-only characters as tofu
 * boxes while shared-with-Japanese characters look fine, so nothing fails and
 * the video ships. libass does not fall back across families, so the ONE
 * family named here must cover the deliverable script. Kana wins over Han
 * because Japanese text contains both. Latin-only captions keep the platform
 * default. */
export function captionFontForText(text: string, platform: NodeJS.Platform): string {
  const hasKana = /[\u3040-\u30ff]/u.test(text);
  const hasHan = /[\u4e00-\u9fff]/u.test(text);
  if (hasKana) {
    if (platform === 'darwin') return 'Hiragino Sans';
    if (platform === 'win32') return 'Yu Gothic UI';
    return 'Noto Sans CJK JP';
  }
  if (hasHan) {
    if (platform === 'darwin') return 'PingFang SC';
    if (platform === 'win32') return 'Microsoft YaHei';
    return 'Noto Sans CJK SC';
  }
  return '';
}

/** Escape an unquoted option value through both FFmpeg parsers: the option
 * parser consumes colon/backslash/quote escapes after the filtergraph parser. */
export function escapeFfmpegFilterValue(value: string): string {
  return value
    .replace(/[\\':\s]/g, '\\$&')
    .replace(/[\\'\[\],;\s]/g, '\\$&');
}

/** Bottom margin for burned captions on a vertical frame, in libass script units
 *  (288 per frame height). Measured on 1080×1920: the default left the caption
 *  81 px above the bottom, under the buttons and text TikTok, Reels and Shorts lay
 *  over roughly the lowest 380 px; 60 puts it 415 px up, at any vertical size. */
export const VERTICAL_CAPTION_MARGIN_V = 60;
/** Script units per frame height that libass lays plain captions out on. */
const CAPTION_SCRIPT_HEIGHT = 288;
/** libass's caption size for a plain caption file, in script units. */
const DEFAULT_CAPTION_FONT_SIZE = 16;
/** Caption size on a vertical frame, in script units: about 73 px on 1920, the size short-video
 *  apps caption at. The default (107 px) fit about ten Chinese characters across 1080 px, and a
 *  longer line ran off both edges. */
export const VERTICAL_CAPTION_FONT_SIZE = 11;

/** The caption size libass uses for plain captions on a frame of this shape, in script units. */
export function captionFontSize(portrait: boolean): number {
  return portrait ? VERTICAL_CAPTION_FONT_SIZE : DEFAULT_CAPTION_FONT_SIZE;
}

/** Han, kana, Hangul and full-width forms: one em wide in a caption. */
export const WIDE_CHAR = /[ᄀ-ᅟ⺀-〾぀-ヿ㄀-ㇿ㐀-䶿一-鿿가-힣豈-﫿︰-﹏＀-｠￠-￦]/u;
/** Punctuation a line may end after; closing marks never start one. */
const BREAK_AFTER = /[\s，。、；：！？,.;:!?）)」』】》]/u;
const NO_LINE_START = /[，。、；：！？,.;:!?）)」』】》]/u;

// Keep inline markup together. Integer fifths of an em keep long lines and boundary comparisons exact.
const CAPTION_TOKEN = /<[^<>\r\n]+>|\{\\[^{}\r\n]*\}|[\s\S]/gu;
function tokenWidth(token: string): number {
  if (token.length > 1 && (token.startsWith('<') || token.startsWith('{'))) return 0;
  return WIDE_CHAR.test(token) ? 5 : 3;
}

/** Width of caption text in em: Han, kana, Hangul and full-width forms one em, anything else
 *  0.6 (a little wide for Latin, so a line errs short). Markup in <...> or {\...} takes none. Pure. */
export function captionEm(text: string): number {
  return (text.match(CAPTION_TOKEN) || []).reduce((sum, token) => sum + tokenWidth(token), 0) / 5;
}

/** How wide a burned caption line may be, in em, on a frame: its width less 5% each side, over
 *  the caption size there. Pure. */
export function captionLineEm(displaySize: { width: number; height: number }, fontSize: number): number {
  const px = fontSize * displaySize.height / CAPTION_SCRIPT_HEIGHT;
  return Math.max(4, Math.floor(displaySize.width * 0.9 / px));
}

/** One caption line broken into lines no wider than `maxEm`, in even parts, each break at
 *  punctuation or a space near its place when there is one, else between two wide characters,
 *  else where the width runs out. Pure. */
export function breakCaptionLine(line: string, maxEm: number): string[] {
  const tokens = line.match(CAPTION_TOKEN) || [];
  const widths = tokens.map(tokenWidth);
  let remaining = widths.reduce((sum, width) => sum + width, 0);
  const limit = Math.max(5, maxEm * 5);
  const out: string[] = [];
  let start = 0;
  while (remaining > limit) {
    const target = remaining / Math.ceil(remaining / limit);
    let width = 0;
    let best = -1;
    let bestScore = Infinity;
    let lastFit = start;
    for (let i = start; i + 1 < tokens.length; i++) {
      width += widths[i];
      if (width > limit) break;
      if (!widths[i]) continue;
      lastFit = i;
      const next = tokens[i + 1];
      const atPunctuation = BREAK_AFTER.test(tokens[i]) || /^\s$/u.test(next);
      const betweenWide = WIDE_CHAR.test(tokens[i]) && WIDE_CHAR.test(next);
      if ((!atPunctuation && !betweenWide) || NO_LINE_START.test(next)) continue;
      const score = Math.abs(width - target) - (atPunctuation ? target * 0.35 : 0);
      if (score < bestScore) { bestScore = score; best = i; }
    }
    const end = (best >= 0 ? best : lastFit) + 1;
    out.push(tokens.slice(start, end).join('').trimEnd());
    while (start < end) remaining -= widths[start++];
    while (start < tokens.length && /^\s$/u.test(tokens[start])) remaining -= widths[start++];
  }
  out.push(tokens.slice(start).join(''));
  return out.filter(Boolean);
}

/** Wrap only dialogue inside a timed SRT/VTT cue, retaining headers, identifiers and line endings.
 *  libass breaks lines only at spaces, so a Chinese or Japanese line wider than the frame ran off
 *  both edges. Pure. */
export function wrapCaptionText(text: string, maxEm: number): string {
  const lines = text.split(/(\r\n|\n|\r)/);
  const webvtt = /^﻿?WEBVTT\b/.test(lines[0]);
  let blockStart = true;
  let metadata = false;
  let dialogue = false;
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    if (!line.trim()) {
      blockStart = true;
      metadata = false;
      dialogue = false;
      continue;
    }
    if (blockStart && webvtt) metadata = i === 0 || /^(?:NOTE(?:[ \t]|$)|(?:STYLE|REGION)$)/.test(line.trim());
    blockStart = false;
    if (metadata) continue;
    if (dialogue) {
      if (captionEm(line) > maxEm) lines[i] = breakCaptionLine(line, maxEm).join(lines[i + 1] || lines[i - 1] || '\n');
    } else {
      dialogue = /^\s*(?:\d+:)?\d{2}:\d{2}[.,]\d{3}\s+-->\s+(?:\d+:)?\d{2}:\d{2}[.,]\d{3}(?:\s|$)/.test(line);
    }
  }
  return lines.join('');
}

/** `portrait` sets plain captions smaller and raised above the platform buttons; an .ass file
 *  keeps the size and margins its author set. */
export function buildBurnsubsArgs(input: string, srtPath: string, output: string, fontName?: string, options?: { cover?: { top: number; bottom: number }; portrait?: boolean; preserveFrameTiming?: boolean }): string[] {
  const escaped = escapeFfmpegFilterValue(srtPath);
  const authored = /\.(ass|ssa)$/i.test(srtPath);
  const styles = fontName ? [`FontName=${fontName}`] : [];
  if (options?.portrait && !authored) styles.push(`FontSize=${VERTICAL_CAPTION_FONT_SIZE}`);
  let cover = '';
  if (options?.cover) {
    const { top, bottom } = options.cover;
    if (!(Number.isFinite(top) && Number.isFinite(bottom) && top >= 0 && bottom <= 1 && bottom > top && bottom - top <= 0.5)) throw new Error('cover must be an ordered band of at most half the picture height.');
    const band = bottom - top;
    cover = `drawbox=x=0:y=ih*${top.toFixed(4)}:w=iw:h=ih*${band.toFixed(4)}:color=black@1:t=fill,`;
    if (!authored) styles.push('Alignment=2', `MarginV=${Math.max(0, Math.round((1 - bottom) * 288 + Math.max(3, (band * 288 - 20) / 2)))}`, 'BorderStyle=4', 'BackColour=&H00000000', 'Shadow=1');
  } else if (options?.portrait && !authored) styles.push(`MarginV=${VERTICAL_CAPTION_MARGIN_V}`);
  const style = styles.length ? `:force_style='${styles.join(',')}'` : '';
  return ['-y', '-i', input, '-vf', `${cover}subtitles=filename=${escaped}${style}`, ...(options?.preserveFrameTiming ? ['-fps_mode', 'passthrough'] : []), ...VIDEO_ENCODE, '-c:a', 'copy', ...FASTSTART, output];
}

/** Pixel formats that can carry transparency — the only overlays that can sit
 *  on a full frame without erasing it. */
const ALPHA_PIX_FMT_RE = /(yuva|argb|abgr|rgba|bgra|ya8|ya16|gbrap)/i;

export function pixFmtHasAlpha(pixFmt: string | null | undefined): boolean {
  return ALPHA_PIX_FMT_RE.test(String(pixFmt ?? ''));
}

/** Would `overlay` erase the base instead of compositing over it?
 *
 * True exactly when the overlay covers the whole base frame and its pixel
 * format carries no alpha — an opaque full-frame layer replaces every pixel.
 * Fail-open on missing probe data: a guard that cannot see must not block a
 * legitimate edit. Sub-frame opaque overlays (logo boxes, lower thirds) keep
 * working: they cover only the region they occupy, which is the intent. */
export function overlayWouldEraseBase(
  base: { width: number; height: number } | null,
  overlay: { width: number; height: number; hasAlpha: boolean } | null,
): boolean {
  if (!base || !overlay) return false;
  if (!(base.width > 0 && base.height > 0 && overlay.width > 0 && overlay.height > 0)) return false;
  return overlay.width >= base.width && overlay.height >= base.height && !overlay.hasAlpha;
}

export function buildOverlayArgs(base: string, overlay: string, x: number, y: number, output: string): string[] {
  const ix = finiteNum(x) ? Math.round(x) : 0;
  const iy = finiteNum(y) ? Math.round(y) : 0;
  return ['-y', '-i', base, '-i', overlay, '-filter_complex', `overlay=${ix}:${iy}`, ...VIDEO_ENCODE, '-c:a', 'copy', ...FASTSTART, output];
}

export function buildExtractFrameArgs(input: string, atSec: number, output: string): string[] {
  return ['-y', '-i', input, '-ss', secArg(atSec), '-frames:v', '1', '-q:v', '2', output];
}

export function buildLoudnessArgs(input: string): string[] {
  // First-pass measurement: loudnorm prints a JSON block on stderr; -f null discards video.
  return ['-i', input, '-af', `loudnorm=I=${LOUDNORM.I}:TP=${LOUDNORM.TP}:LRA=${LOUDNORM.LRA}:print_format=json`, '-f', 'null', '-'];
}

/** The publish-loudness audio chain. The trailing aformat pins a KNOWN stereo
 *  layout: a mono input (every TTS-only mix is mono) otherwise dies in layout
 *  negotiation between aresample and the aac encoder — "Cannot select channel
 *  layout for the link between Parsed_aresample_1 and format_out_0_1". Stereo
 *  is the delivery standard and a mono→stereo upmix is lossless channel
 *  duplication. */
export function normalizeLoudnessAudioFilter(measured?: string | null): string {
  return `loudnorm=I=${LOUDNORM.I}:TP=${LOUDNORM.TP}:LRA=${LOUDNORM.LRA}${measured ? `:${measured}` : ''},aresample=${MIX_OUTPUT_SR},aformat=channel_layouts=stereo`;
}

/** The loudnorm measurement a second pass takes back. */
export interface LoudnormMeasurement {
  input_i: number;
  input_tp: number;
  input_lra: number;
  input_thresh?: number;
  target_offset?: number;
}

/** Second-pass loudnorm options that apply a measurement of the same audio, or null when
 *  the measurement is missing or not finite (silence reads -inf). One pass falls short on a
 *  quiet mix with louder moments: a -18.4 LUFS ad normalized once reached only -16.6, still
 *  outside the delivery's 2 LU. Pure. */
export function loudnormSecondPassOptions(measured: LoudnormMeasurement | null | undefined): string | null {
  if (!measured) return null;
  const values = [measured.input_i, measured.input_tp, measured.input_lra, measured.input_thresh, measured.target_offset];
  if (!values.every((value) => typeof value === 'number' && Number.isFinite(value))) return null;
  const [i, tp, lra, thresh, offset] = values as number[];
  return `measured_I=${i}:measured_TP=${tp}:measured_LRA=${lra}:measured_thresh=${thresh}:offset=${offset}:linear=true`;
}

/** Second-pass options from the JSON a measuring loudnorm pass printed on stderr, or null. Pure. */
export function loudnormMeasuredOptions(stderr: string): string | null {
  const objects = String(stderr).match(/\{[^{}]*"input_i"[^{}]*\}/g);
  if (!objects?.length) return null;
  let json: Record<string, unknown>;
  try { json = JSON.parse(objects[objects.length - 1]) as Record<string, unknown>; } catch { return null; }
  const num = (key: string): number => Number(json[key]);
  return loudnormSecondPassOptions({ input_i: num('input_i'), input_tp: num('input_tp'), input_lra: num('input_lra'), input_thresh: num('input_thresh'), target_offset: num('target_offset') });
}

/** Dynamic loudnorm works in 100 ms blocks and flushes the last, partial one with a timestamp gap
 *  that could cut audible samples: the track is resampled and grouped into whole blocks first.
 *  Only when the source audio length is known, so the padding can be trimmed back off. */
function loudnormBlocks(audioDurationSec?: number): string {
  return finiteNum(audioDurationSec) && audioDurationSec > 0 ? `aresample=${MIX_OUTPUT_SR},asetnsamples=n=${MIX_OUTPUT_SR / 10}:p=1,` : '';
}

/** Measuring pass over the first audio stream only; loudnorm prints its JSON on stderr. */
export function buildLoudnessMeasureArgs(input: string, audioDurationSec?: number): string[] {
  return ['-hide_banner', '-nostats', '-i', input, '-map', '0:a:0', '-af', `${loudnormBlocks(audioDurationSec)}loudnorm=I=${LOUDNORM.I}:TP=${LOUDNORM.TP}:LRA=${LOUDNORM.LRA}:print_format=json`, '-f', 'null', '-'];
}

/** Whole audio frames on a branch that feeds asplit or sidechaincompress: a compressor
 *  draining on a partial last frame dropped the music after the duck released. */
export const WHOLE_AUDIO_FRAMES = 'asetnsamples=n=1024:p=1';

/** `audioDurationSec`, the first audio stream's own length, keeps the normalized track exactly
 *  that long, even where it differs from the picture. */
export function buildNormalizeLoudnessArgs(input: string, output: string, measured?: string | null, audioDurationSec?: number): string[] {
  const blocks = loudnormBlocks(audioDurationSec);
  return [
    '-y', '-i', input,
    '-map', '0:v?', '-map', '0:a:0',
    '-c:v', 'copy',
    '-filter:a:0', blocks ? `${blocks}${normalizeLoudnessAudioFilter(measured)},atrim=duration=${(audioDurationSec as number).toFixed(6)}` : normalizeLoudnessAudioFilter(measured),
    '-c:a', 'aac', '-ar', String(MIX_OUTPUT_SR),
    ...FASTSTART,
    output,
  ];
}

export type OnExistingAudio = 'reject' | 'mix' | 'replace';

export interface AudioSegment {
  path: string;
  start_sec: number;
  volume?: number;
  end_sec?: number;
  caption?: string;
  source_start?: number;
  source_end?: number;
}

export interface MixPlan {
  base: string;
  baseHasAudio: boolean;
  duration_sec?: number;
  duck?: boolean;
  segments: AudioSegment[];
  on_existing_audio: OnExistingAudio;
  output: string;
}

/**
 * Build the filter_complex string + map args for a mix. Each audio segment is
 * delayed to its start, volume-adjusted, then amix'd (optionally with the base
 * audio when policy is `mix`), and the result is loudness-normalized. Pure: the
 * executor probes the base for `baseHasAudio` and enforces the `reject` policy.
 */
export function buildMixFilter(plan: MixPlan): { filter: string; maps: string[] } {
  if (plan.on_existing_audio === 'reject' && plan.baseHasAudio) {
    throw new Error('mix: base already has audio and on_existing_audio="reject"; choose "mix" (keep under) or "replace" (drop it)');
  }
  if (!plan.segments.length) throw new Error('mix: at least one audio segment is required');

  const parts: string[] = [];
  const labels: string[] = [];
  plan.segments.forEach((seg, i) => {
    if (!finiteNum(seg.start_sec) || seg.start_sec < 0) throw new Error(`mix: segment[${i}].start_sec must be a finite number >= 0`);
    const ms = Math.round(seg.start_sec * 1000);
    const vol = finiteNum(seg.volume) ? seg.volume : 1;
    // input index is i+1 because input 0 is the base video.
    parts.push(`[${i + 1}:a]adelay=${ms}:all=1,volume=${vol}[a${i}]`);
    labels.push(`[a${i}]`);
  });

  const keepBase = plan.on_existing_audio === 'mix' && plan.baseHasAudio;
  const pad = finiteNum(plan.duration_sec) && plan.duration_sec > 0 ? `apad=whole_dur=${plan.duration_sec.toFixed(3)},` : '';
  parts.push(`${labels.join('')}amix=inputs=${labels.length}:duration=longest:normalize=0[bed]`);
  // Align the split bed, its padded key and the base on whole frames before either
  // branch drains; the known duration then trims the frame padding back off.
  const trimToDuration = keepBase && plan.duck && pad ? `,atrim=duration=${(plan.duration_sec as number).toFixed(3)}` : '';
  if (keepBase && plan.duck) {
    parts.push(`[bed]${WHOLE_AUDIO_FRAMES},asplit=2[bedmix][key0]`);
    parts.push(`[key0]${pad || 'apad,'}${WHOLE_AUDIO_FRAMES}[key]`);
    parts.push(`[0:a]aresample=48000,${WHOLE_AUDIO_FRAMES}[base0]`);
    parts.push('[base0][key]sidechaincompress=threshold=0.02:ratio=10:attack=20:release=400[base]');
    parts.push('[base][bedmix]amix=inputs=2:duration=longest:normalize=0[amixed]');
  } else if (keepBase) parts.push('[0:a][bed]amix=inputs=2:duration=longest:normalize=0[amixed]');
  else parts.push('[bed]anull[amixed]');
  parts.push(`[amixed]${pad}${normalizeLoudnessAudioFilter()}${trimToDuration}[outa]`);

  return { filter: parts.join(';'), maps: ['-map', '0:v', '-map', '[outa]'] };
}

export function buildMixArgs(plan: MixPlan): string[] {
  const { filter, maps } = buildMixFilter(plan);
  const inputs: string[] = ['-i', plan.base];
  for (const seg of plan.segments) inputs.push('-i', seg.path);
  return ['-y', ...inputs, '-filter_complex', filter, ...maps, '-c:v', 'copy', ...AUDIO_ENCODE, ...(plan.duration_sec ? ['-shortest'] : []), ...FASTSTART, plan.output];
}

export type ReframeMode = 'pad' | 'crop' | 'blur';

export function reframeFocus(value: number | undefined): number {
  return finiteNum(value) ? Math.min(1, Math.max(0, value)) : 0.5;
}

const REFRAME_STANDARD_CANVASES: ReadonlyArray<{ width: number; height: number }> = [
  { width: 1080, height: 1920 }, // 9:16
  { width: 1920, height: 1080 }, // 16:9
  { width: 1080, height: 1080 }, // 1:1
  { width: 1080, height: 1350 }, // 4:5
  { width: 1080, height: 1440 }, // 3:4
  { width: 1440, height: 1080 }, // 4:3
];
const REFRAME_LONG_SIDE = 1920;
const REFRAME_MIN_SIDE = 16;
const REFRAME_MAX_SIDE = 7680;

function evenFloor(n: number): number {
  return Math.floor(n / 2) * 2;
}

/** Resolve the reframe canvas from an explicit size or an aspect ratio.
 *  Sides are rounded down to even numbers (yuv420p H.264 needs them).
 *  Pure → unit-tested. */
export function reframeCanvas(opts: { aspect?: string; width?: number; height?: number }):
  { ok: true; width: number; height: number } | { ok: false; message: string } {
  const w = opts.width;
  const h = opts.height;
  const inRange = (width: number, height: number) => (
    width >= REFRAME_MIN_SIDE && height >= REFRAME_MIN_SIDE && width <= REFRAME_MAX_SIDE && height <= REFRAME_MAX_SIDE
  );
  if (w !== undefined || h !== undefined) {
    if (!finiteNum(w) || !finiteNum(h)) {
      return { ok: false, message: 'reframe needs both width and height, or an aspect such as 9:16.' };
    }
    const width = evenFloor(w);
    const height = evenFloor(h);
    if (!inRange(width, height)) {
      return { ok: false, message: `reframe canvas must be ${REFRAME_MIN_SIDE}-${REFRAME_MAX_SIDE}px per side; got ${w}x${h}.` };
    }
    return { ok: true, width, height };
  }
  const raw = String(opts.aspect ?? '').trim();
  const m = raw.match(/^(\d+(?:\.\d+)?)\s*[:x×/]\s*(\d+(?:\.\d+)?)$/i);
  const aw = m ? Number(m[1]) : NaN;
  const ah = m ? Number(m[2]) : NaN;
  if (!(aw > 0) || !(ah > 0)) {
    return { ok: false, message: `reframe needs an aspect such as 9:16, 1:1, 4:5 or 16:9, or both width and height; got ${raw || 'none'}.` };
  }
  const ratio = aw / ah;
  const standard = REFRAME_STANDARD_CANVASES.find((c) => Math.abs(c.width / c.height - ratio) < 1e-6);
  if (standard) return { ok: true, width: standard.width, height: standard.height };
  const width = ratio >= 1 ? REFRAME_LONG_SIDE : evenFloor(REFRAME_LONG_SIDE * ratio);
  const height = ratio >= 1 ? evenFloor(REFRAME_LONG_SIDE / ratio) : REFRAME_LONG_SIDE;
  if (!inRange(width, height)) {
    return { ok: false, message: `aspect ${raw} is too extreme for a ${REFRAME_LONG_SIDE}px long side.` };
  }
  return { ok: true, width, height };
}

/** Normalise a bar colour to an ffmpeg colour token, or null when it is not a
 *  plain name or 6-digit hex (the value goes into a filter graph). */
export function reframePadColor(raw: string | undefined): string | null {
  const value = String(raw ?? 'black').trim();
  const hex = value.match(/^(?:#|0x)?([0-9a-f]{6})$/i);
  if (hex) return `0x${hex[1].toLowerCase()}`;
  return /^[a-z]{3,20}$/i.test(value) ? value.toLowerCase() : null;
}

/** The ffmpeg filter for a reframe. Every chain first squares the pixels
 *  (anamorphic sources would otherwise come out stretched) and ends on
 *  square-pixel yuv420p so the result plays on every platform. `blur` needs a
 *  filter_complex whose output is `[rfv]`. Pure → unit-tested. */
export function buildReframeFilter(opts: {
  mode: ReframeMode;
  width: number;
  height: number;
  focusX?: number;
  focusY?: number;
  plan?: FocusStep[];
  padColor?: string;
}): { filter: string; complex: boolean } {
  const W = opts.width;
  const H = opts.height;
  const squarePixels = 'scale=trunc(iw*sar/2)*2:ih,setsar=1';
  const tail = 'setsar=1,format=yuv420p';
  const fit = `scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2`;
  const fill = `scale=${W}:${H}:force_original_aspect_ratio=increase`;
  if (opts.mode === 'crop') {
    if (opts.plan?.length) {
      const ex = piecewiseExpr(opts.plan, s => s.centreX);
      const ey = piecewiseExpr(opts.plan, s => s.centreY ?? 0.5);
      return { complex: false, filter: `${squarePixels},${fill},crop=${W}:${H}:x='clip(iw*${ex}-ow/2,0,iw-ow)':y='clip(ih*${ey}-oh/2,0,ih-oh)',${tail}` };
    }
    const fx = reframeFocus(opts.focusX);
    const fy = reframeFocus(opts.focusY);
    return { complex: false, filter: `${squarePixels},${fill},crop=${W}:${H}:(iw-ow)*${fx}:(ih-oh)*${fy},${tail}` };
  }
  if (opts.mode === 'blur') {
    const radius = Math.max(2, Math.floor(Math.min(W, H) / 24));
    return {
      complex: true,
      filter: `[0:v]${squarePixels},split=2[rfbg][rffg];`
        + `[rfbg]${fill},crop=${W}:${H},boxblur=${radius}:2[rfback];`
        + `[rffg]${fit}[rffront];`
        + `[rfback][rffront]overlay=(W-w)/2:(H-h)/2,${tail}[rfv]`,
    };
  }
  const color = reframePadColor(opts.padColor) ?? 'black';
  return { complex: false, filter: `${squarePixels},${fit},pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${color},${tail}` };
}

export function buildReframeArgs(input: string, output: string, opts: Parameters<typeof buildReframeFilter>[0]): string[] {
  const built = buildReframeFilter(opts);
  return [
    '-y', '-i', input,
    ...(built.complex ? ['-filter_complex', built.filter, '-map', '[rfv]'] : ['-map', '0:v:0', '-vf', built.filter]),
    '-map', '0:a:0?', ...VIDEO_ENCODE, ...AUDIO_ENCODE, ...FASTSTART, output,
  ];
}

export function buildConcatSilenceArgs(input: string, output: string, audio: { sampleRate: number; channels: number }): string[] {
  return [
    '-y', '-i', input, '-f', 'lavfi', '-i', `anullsrc=channel_layout=${audio.channels}c:sample_rate=${audio.sampleRate}`,
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-shortest', ...FASTSTART, output,
  ];
}
