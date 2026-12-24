/**
 * Captions for the words someone says in a finished cut, made from its word-level transcript:
 * the pure part of `ovs edit captions` (edit.ts probes the video, measures its pauses and writes
 * the SRT). A talking-head retest lost four of six runs on captions written by hand: words
 * rewritten, a whole sentence on screen at once, or a line off the frame. These captions show the
 * words as heard, one short phrase at a time in step with the speech, each line within the width
 * `burnsubs` lays out on that frame. Also the check `burnsubs` makes on a subtitle file's times.
 */

import { joinTokens, packTranscriptPhrases, PHRASE_MIN_PAUSE_SEC, type Span, type Word } from '@orkas/video-studio-core';
import { captionEm, captionFontSize, captionLineEm, WIDE_CHAR } from './args.js';

/** A caption line reads this wide at most even where the frame fits more: Netflix's limit is 16
 *  characters a line for Simplified Chinese and 42 for English (three fifths of an em each). */
const CAPTION_READ_EM_WIDE = 16;
const CAPTION_READ_EM_NARROW = 25;
/** A pause up to this long keeps a caption up until the next one starts. */
const CAPTION_HOLD_GAP_SEC = 0.5;
/** Past a longer pause, a caption stays this long after its last word. */
const CAPTION_TAIL_SEC = 0.2;
/** A caption shorter than this joins its neighbour in the same phrase when both fit one line. */
const CAPTION_MIN_SEC = 0.7;
/** The shortest a caption is shown. */
const CAPTION_FLOOR_SEC = 0.3;
/** A transcript ending this far past the video's end belongs to another file. */
export const CAPTION_TRANSCRIPT_SLACK_SEC = 0.5;
export const CAPTION_EMPHASIS_COLOR = '#FFD23F';

export type CaptionCue = { startSec: number; endSec: number; text: string };

/** Mostly Chinese, Japanese or Korean text, which is set without spaces. Pure. */
export function wideScript(words: readonly Word[]): boolean {
  const letters = words.map((w) => w.text).join('').replace(/[\s\p{P}\p{S}\d]/gu, '');
  if (!letters) return false;
  return [...letters].filter((ch) => WIDE_CHAR.test(ch)).length * 2 > [...letters].length;
}

/** How wide one caption line may be on a frame, in em: what fits at burnsubs' size there, and
 *  no more than a line reads. Pure. */
export function captionCueEm(displaySize: { width: number; height: number }, wide: boolean): number {
  const frame = captionLineEm(displaySize, captionFontSize(displaySize.height > displaySize.width));
  return Math.min(frame, wide ? CAPTION_READ_EM_WIDE : CAPTION_READ_EM_NARROW);
}

/** Text that would turn into subtitle markup is dropped from what was heard. */
const sanitizeHeard = (text: string) => text.replace(/[<>{}\\]/g, '');

/** Corrections applied to the words in order, across word boundaries; a corrected stretch keeps
 *  the time of the words it replaces. Returns the words and the corrections never found. Pure. */
export function applyCaptionFixes(words: readonly Word[], fixes: Record<string, string>): { words: Word[]; unmatched: string[] } {
  let out = words.map((w) => ({ text: w.text, startSec: w.startSec, endSec: w.endSec }));
  const unmatched: string[] = [];
  for (const [from, to] of Object.entries(fixes)) {
    if (!from) continue;
    let found = false;
    let searchFrom = 0;
    for (;;) {
      let text = '';
      const starts: number[] = [];
      for (const w of out) { text = joinTokens(text, w.text); starts.push(text.length - w.text.length); }
      const at = text.indexOf(from, searchFrom);
      if (at < 0) break;
      found = true;
      const end = at + from.length;
      let first = 0;
      while (first + 1 < out.length && starts[first + 1] <= at) first += 1;
      if (at >= starts[first] + out[first].text.length) first += 1;
      let last = first;
      while (last + 1 < out.length && starts[last + 1] < end) last += 1;
      const prefix = out[first].text.slice(0, Math.max(0, at - starts[first]));
      const suffix = out[last].text.slice(Math.max(0, end - starts[last]));
      const merged = { text: `${prefix}${to}${suffix}`, startSec: out[first].startSec, endSec: out[last].endSec };
      out = [...out.slice(0, first), ...(merged.text.trim() ? [merged] : []), ...out.slice(last + 1)];
      searchFrom = starts[first] + prefix.length + to.length;
    }
    if (!found) unmatched.push(from);
  }
  return { words: out, unmatched };
}

const CAPTION_BREAK_PUNCT = /[，,。.、；;：:！!？?…]$/u;

/** A phrase's words in pieces no wider than `maxEm`, in even parts, each break after punctuation
 *  or a pause when one is near its place. Chinese, Japanese and Korean, set without spaces, break
 *  after the last punctuation that fits whenever there is one: an even break fell inside a word
 *  (打折工 / 具). Pure. */
function splitCaptionPhrase(words: readonly Word[], maxEm: number, wide = false): Word[][] {
  const widths = words.map((w, i) => captionEm(i ? joinTokens(words[i - 1].text, w.text).slice(words[i - 1].text.length) : w.text));
  let remaining = widths.reduce((sum, width) => sum + width, 0);
  const pieces: Word[][] = [];
  let start = 0;
  while (remaining > maxEm && start < words.length - 1) {
    const target = remaining / Math.ceil(remaining / maxEm);
    let width = 0;
    let best = -1;
    let bestScore = Infinity;
    let lastFit = start;
    let lastPunctuation = -1;
    for (let i = start; i + 1 < words.length; i++) {
      width += i === start ? captionEm(words[i].text) : widths[i];
      if (width > maxEm && i > start) break;
      lastFit = i;
      const punctuation = CAPTION_BREAK_PUNCT.test(words[i].text);
      if (punctuation && width <= maxEm) lastPunctuation = i;
      const pause = words[i + 1].startSec - words[i].endSec >= PHRASE_MIN_PAUSE_SEC;
      const score = Math.abs(width - target) - (punctuation ? target * 0.35 : 0) - (pause ? target * 0.2 : 0);
      if (score < bestScore) { bestScore = score; best = i; }
      if (width > maxEm) break;
    }
    const end = (wide && lastPunctuation >= 0 ? lastPunctuation : best >= 0 ? best : lastFit) + 1;
    pieces.push(words.slice(start, end));
    for (let i = start; i < end; i++) remaining -= i === start ? captionEm(words[i].text) : widths[i];
    remaining += end < words.length ? captionEm(words[end].text) - widths[end] : 0;
    start = end;
  }
  pieces.push(words.slice(start));
  return pieces.filter((piece) => piece.length);
}

/** What a caption shows: the words as heard. Chinese, Japanese and Korean captions put a space
 *  for the commas and full stops between phrases and drop those that close the line. Pure. */
function captionText(words: readonly Word[], wide: boolean): string {
  let text = sanitizeHeard(words.reduce((acc, w) => joinTokens(acc, w.text), ''));
  if (wide) text = text.replace(/(?<!\d)[，,、；;](?!\d)|。/gu, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  return wide ? text.replace(/[\s，,。.、；;：:]+$/u, '') : text;
}

const CHINESE_DIGITS: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CHINESE_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };
const CHINESE_NUMERAL_RUN = /[零〇一二两三四五六七八九十百千]+/gu;

/** The whole number a run of Chinese numerals writes (十五, 一百零五, 二零二六), or null. Pure. */
function chineseNumber(run: string): number | null {
  const chars = [...run];
  if (!chars.some((ch) => ch in CHINESE_UNITS)) {
    return chars.length && !chars.includes('两') ? Number(chars.map((ch) => CHINESE_DIGITS[ch]).join('')) : null;
  }
  let total = 0;
  let digit: number | null = null;
  let lastUnit = Infinity;
  for (const [i, ch] of chars.entries()) {
    if (ch in CHINESE_UNITS) {
      const unit = CHINESE_UNITS[ch];
      if (unit >= lastUnit || (digit === null && !(i === 0 && unit === 10))) return null;
      total += (digit ?? 1) * unit;
      digit = null;
      lastUnit = unit;
    } else if (CHINESE_DIGITS[ch] === 0) {
      if (digit !== null) return null;
    } else {
      if (digit !== null) return null;
      digit = CHINESE_DIGITS[ch];
    }
  }
  return total + (digit ?? 0);
}

/** A whole number below ten thousand in Chinese numerals: 10 十, 25 二十五, 105 一百零五. Pure. */
function chineseNumeral(n: number): string {
  const digits = '零一二三四五六七八九';
  if (n < 10) return digits[n];
  if (n < 20) return `十${n % 10 ? digits[n % 10] : ''}`;
  let out = '';
  let rest = n;
  let gap = false;
  for (const [value, unit] of [[1000, '千'], [100, '百'], [10, '十']] as const) {
    const q = Math.floor(rest / value);
    rest %= value;
    if (q) { out += `${gap ? '零' : ''}${digits[q]}${unit}`; gap = false; } else if (out) gap = true;
  }
  return rest ? `${out}${gap ? '零' : ''}${digits[rest]}` : out;
}

/** A term and the same term with its numbers written the other way, as a transcript may have them:
 *  第一个坑 and 第1个坑, 10次 and 十次, 2成 and 两成. Whole numbers below ten thousand. Pure. */
export function numeralVariants(term: string): string[] {
  const asDigits = term.replace(CHINESE_NUMERAL_RUN, (run) => {
    const n = chineseNumber(run);
    return n === null ? run : String(n);
  });
  const asChinese = (two: string) => term.replace(/(?<![\d.])\d{1,4}(?![\d.])/gu, (run) => (run === '2' ? two : chineseNumeral(Number(run))));
  return [...new Set([term, asDigits, asChinese('二'), asChinese('两')])];
}

/** Each heading from where the words that bring it in are first said, in either way of writing
 *  their numbers and with punctuation and spaces ignored, until the next heading or the end; and
 *  the index of the word each one starts at. Pure. */
function headingsFromWords(words: readonly Word[], headings: Record<string, string>, durationSec: number): { cues: CaptionCue[]; starts: number[]; unmatched: string[] } {
  const letters = (text: string) => [...text.normalize('NFKC').toLowerCase()].filter((ch) => /[\p{L}\p{N}]/u.test(ch)).join('');
  let said = '';
  const owner: number[] = [];
  words.forEach((word, i) => {
    const part = letters(word.text);
    said += part;
    for (let k = 0; k < part.length; k++) owner.push(i);
  });
  const found: CaptionCue[] = [];
  const starts = new Set<number>();
  const unmatched: string[] = [];
  for (const [key, heading] of Object.entries(headings)) {
    const text = sanitizeHeard(String(heading)).replace(/\s+/g, ' ').trim();
    const at = Math.min(...numeralVariants(letters(key)).filter(Boolean).map((variant) => said.indexOf(variant)).filter((index) => index >= 0));
    if (!text || !Number.isFinite(at)) { unmatched.push(key); continue; }
    found.push({ startSec: words[owner[at]].startSec, endSec: durationSec, text });
    starts.add(owner[at]);
  }
  found.sort((a, b) => a.startSec - b.startSec);
  for (let i = 0; i + 1 < found.length; i++) found[i].endSec = found[i + 1].startSec;
  return {
    cues: found.filter((cue) => cue.endSec > cue.startSec)
      .map((cue) => ({ ...cue, startSec: Math.round(cue.startSec * 1000) / 1000, endSec: Math.round(Math.min(cue.endSec, durationSec) * 1000) / 1000 })),
    starts: [...starts],
    unmatched,
  };
}

/** Captions for spoken words: one short phrase at a time, timed to the speech, each no wider than
 *  `maxEm`, with the `emphasis` terms highlighted (longest first) and the `fixes` applied; and the
 *  `headings`, each from when its words are said. Pure. */
export function captionsFromTranscript(words: readonly Word[], silences: readonly Span[], opts: {
  maxEm: number;
  durationSec: number;
  fixes?: Record<string, string>;
  emphasis?: readonly string[];
  headings?: Record<string, string>;
}): { cues: CaptionCue[]; headings: CaptionCue[]; unmatchedEmphasis: string[]; unmatchedFixes: string[]; unmatchedHeadings: string[] } {
  const fixed = applyCaptionFixes(words, opts.fixes ?? {});
  const wide = wideScript(fixed.words);
  const lines = packTranscriptPhrases(fixed.words, [...silences], { withWords: true });
  const said = lines.flatMap((line) => line.words ?? []);
  const headings = headingsFromWords(said, opts.headings ?? {}, opts.durationSec);
  // A caption never runs into the next heading: where a cut leaves no pause and the transcript no
  // full stop, a phrase holds the end of one part and the start of the next (回头的人就能多两成第三个
  // / 坑 把会员当成打折工具).
  const opens = new Set(headings.starts);
  const runs: Word[][] = [];
  let index = 0;
  for (const line of lines) {
    (line.words ?? []).forEach((word, i) => {
      if (i === 0 || opens.has(index)) runs.push([]);
      runs[runs.length - 1].push(word);
      index += 1;
    });
  }
  const pieces: Word[][] = [];
  for (const run of runs) {
    const split = splitCaptionPhrase(run, opts.maxEm, wide);
    // A flash of one or two words joins its neighbour when both still fit one line.
    for (let i = 0; i < split.length; i++) {
      const piece = split[i];
      const short = piece[piece.length - 1].endSec - piece[0].startSec < CAPTION_MIN_SEC;
      const next = split[i + 1];
      if (short && next && captionEm(captionText([...piece, ...next], wide)) <= opts.maxEm) {
        split[i + 1] = [...piece, ...next];
        continue;
      }
      const previous = pieces.length && i > 0 ? pieces[pieces.length - 1] : null;
      if (short && previous && captionEm(captionText([...previous, ...piece], wide)) <= opts.maxEm) {
        pieces[pieces.length - 1] = [...previous, ...piece];
        continue;
      }
      pieces.push(piece);
    }
  }
  const terms = [...new Set((opts.emphasis ?? []).map((term) => sanitizeHeard(String(term)).trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const forms = new Map(terms.map((term) => [term, numeralVariants(term)]));
  const written = [...new Set([...forms.values()].flat())].sort((a, b) => b.length - a.length);
  // A term that starts or ends with a Latin letter or digit matches whole
  // words only ("pro" is not inside "product"); Latin matching ignores case.
  const bounded = (term: string) => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const edge = /[\p{Script=Latin}\d]/u;
    return `${edge.test(term[0] ?? '') ? '(?<![\\p{Script=Latin}\\d])' : ''}${escaped}${edge.test(term[term.length - 1] ?? '') ? '(?![\\p{Script=Latin}\\d])' : ''}`;
  };
  const pattern = written.length ? new RegExp(written.map(bounded).join('|'), 'giu') : null;
  const heard = new Set<string>();
  const cues: CaptionCue[] = [];
  for (const piece of pieces) {
    let text = captionText(piece, wide);
    if (!text) continue;
    if (pattern) {
      text = text.replace(pattern, (match) => {
        heard.add(match);
        return `<font color="${CAPTION_EMPHASIS_COLOR}"><b>${match}</b></font>`;
      });
    }
    const startSec = Math.max(piece[0].startSec, cues.length ? cues[cues.length - 1].endSec : 0);
    cues.push({ startSec, endSec: piece[piece.length - 1].endSec, text });
  }
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const nextStart = i + 1 < cues.length ? cues[i + 1].startSec : opts.durationSec;
    cue.endSec = i + 1 < cues.length && nextStart - cue.endSec <= CAPTION_HOLD_GAP_SEC
      ? nextStart
      : Math.min(cue.endSec + CAPTION_TAIL_SEC, nextStart);
    if (cue.endSec - cue.startSec < CAPTION_FLOOR_SEC) cue.endSec = Math.min(cue.startSec + CAPTION_FLOOR_SEC, nextStart);
    cue.endSec = Math.min(cue.endSec, opts.durationSec);
    cue.startSec = Math.round(cue.startSec * 1000) / 1000;
    cue.endSec = Math.round(cue.endSec * 1000) / 1000;
  }
  // A term inside a longer one that was highlighted, such as 50 in 50元, was heard too.
  const highlighted = [...heard];
  return {
    cues: cues.filter((cue) => cue.endSec > cue.startSec),
    headings: headings.cues,
    unmatchedEmphasis: terms.filter((term) => !highlighted.some((match) => (forms.get(term) ?? [term]).some((form) => match.toLowerCase().includes(form.toLowerCase())))),
    unmatchedFixes: fixed.unmatched,
    unmatchedHeadings: headings.unmatched,
  };
}

/** A heading is this much larger than the captions where its line still fits the frame. */
const HEADING_SCALE = 1.4;

/** A heading as an SRT line `burnsubs` puts at the top of the frame: highlighted, bold and larger
 *  than the captions when it fits. Pure. */
export function headingSubtitle(text: string, displaySize: { width: number; height: number }): string {
  const captionSize = captionFontSize(displaySize.height > displaySize.width);
  const fit = captionLineEm(displaySize, captionSize) * 0.9 / Math.max(captionEm(text), 1);
  const size = Math.max(captionSize, Math.floor(captionSize * Math.min(HEADING_SCALE, fit)));
  return `{\\an8}<font size="${size}" color="${CAPTION_EMPHASIS_COLOR}"><b>${text}</b></font>`;
}

/** How many of a subtitle file's lines have a start or end time FFmpeg cannot read, out of how
 *  many it has: such a line is dropped without a word (an .ass written with times in seconds
 *  burned no caption at all). .ass/.ssa and .srt only. Pure. */
export function unreadableSubtitleTimes(text: string, file: string): { bad: number; total: number } {
  if (/\.(ass|ssa)$/i.test(file)) {
    // FFmpeg reads the fields after the layer as H:MM:SS.cc, with any one character before the hundredths.
    const time = /^\s*\d+:\d+:\d+.\d+\s*$/;
    const lines = text.split(/\r?\n/).filter((line) => /^\s*Dialogue\s*:/i.test(line));
    const bad = lines.filter((line) => {
      const fields = line.replace(/^\s*Dialogue\s*:/i, '').split(',');
      return !(fields.length >= 3 && time.test(fields[1]) && time.test(fields[2]));
    }).length;
    return { bad, total: lines.length };
  }
  if (/\.srt$/i.test(file)) {
    const timing = /^\s*\d+:\d+:\d+[,.]\d+\s*-->\s*\d+:\d+:\d+[,.]\d+/;
    const blocks = text.replace(/^﻿/, '').split(/\r?\n\s*\r?\n/).filter((block) => block.trim());
    let bad = 0;
    let total = 0;
    let hasReadableCue = false;
    for (const block of blocks) {
      const [first, second = ''] = block.trim().split(/\r?\n/, 2);
      const readable = timing.test(first) || timing.test(second);
      const numbered = /^\d+$/.test(first.trim()) && second !== '';
      const timeLike = /^\s*\d+(?:[.:,]\d+)*\s*-->/.test(first);
      // FFmpeg keeps plain paragraphs in the preceding cue, including literal arrows.
      if (!readable && hasReadableCue && !numbered && !timeLike) continue;
      total++;
      if (readable) hasReadableCue = true;
      else bad++;
    }
    return { bad, total };
  }
  return { bad: 0, total: 0 };
}

/** What `burnsubs` says when a subtitle file has times FFmpeg would drop its lines for, or null. Pure. */
export function unreadableSubtitleTimesMessage(text: string, file: string): string | null {
  const { bad, total } = unreadableSubtitleTimes(text, file);
  if (!bad) return null;
  return `${bad} of the ${total} subtitle lines in this file have a start or end time that cannot be read, so they would not show. `
    + 'Write .ass times as H:MM:SS.cc, such as 0:00:07.25, and .srt times as HH:MM:SS,mmm --> HH:MM:SS,mmm, such as 00:00:07,250 --> 00:00:09,860.';
}

/** SRT time `HH:MM:SS,mmm`. Pure. */
export function subtitleTime(seconds: number): string {
  const ms = Math.round(seconds * 1000);
  const fields = [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60];
  return fields.map(value => String(value).padStart(2, '0')).join(':') + ',' + String(ms % 1000).padStart(3, '0');
}

/** Numbered SRT for caption cues. Pure. */
export function captionsSrt(cues: readonly CaptionCue[]): string {
  return cues.map((cue, i) => `${i + 1}\n${subtitleTime(cue.startSec)} --> ${subtitleTime(cue.endSec)}\n${cue.text}\n`).join('\n');
}
