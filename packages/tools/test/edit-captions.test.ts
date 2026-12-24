import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveBinaries } from '@orkas/video-studio-core';
import { captionEm } from '../src/edit/args';
import {
  applyCaptionFixes,
  captionCueEm,
  captionsFromTranscript,
  captionsSrt,
  CAPTION_EMPHASIS_COLOR,
  unreadableSubtitleTimes,
} from '../src/edit/captions';
import { burnsubs, captions } from '../src/edit/edit';

// A talking-head retest: every run added captions, and four of six lost on them. With no tool
// that turns a transcript into captions, each run wrote its own caption file by script: words
// rewritten, a whole sentence on screen at once, or a line off the frame.

const w = (text: string, startSec: number, endSec: number) => ({ text, startSec, endSec });
// whisper.cpp on a synthesized 14 s 口播 with a restart, and silencedetect at -40 dB / 0.15 s
// on the same file.
const WORDS = [
  w('大家好,', 0.01, 1.14), w('今天', 1.14, 1.54), w('给', 1.58, 1.76), w('大家', 1.82, 2.21), w('介', 2.21, 2.42), w('绍', 2.42, 2.63),
  w('一', 2.63, 2.84), w('款', 2.84, 3.05), w('户', 3.05, 3.26), w('眼', 3.26, 3.47), w('台', 3.47, 3.59), w('灯。', 3.67, 4.11),
  w('它的', 5.16, 5.17), w('亮', 5.17, 5.28), w('度', 5.28, 5.57), w('可以', 5.67, 6.4), w('调', 6.4, 6.77), w('节,', 6.77, 7.21),
  w('呃,', 7.21, 7.91), w('它的', 7.91, 8.32), w('亮', 8.4, 8.58), w('度', 8.58, 8.75), w('可以', 8.8, 9.25), w('无', 9.25, 9.27),
  w('极', 9.27, 9.69), w('调', 9.69, 9.91), w('节。', 9.91, 10.44), w('现在', 11.72, 11.73), w('下', 11.72, 11.73), w('单', 11.73, 11.84),
  w('立', 11.84, 12.13), w('减50', 12.23, 13.23), w('元。', 13.23, 13.94),
];
const SILENCES = [
  { startSec: 0.752, endSec: 1.058 }, { startSec: 4.136, endSec: 5.265 }, { startSec: 6.946, endSec: 7.439 },
  { startSec: 7.719, endSec: 8.307 }, { startSec: 10.358, endSec: 11.76 },
];
const VERTICAL = { width: 1080, height: 1920 };
// whisper.cpp words and silencedetect pauses (-40 dB / 0.15 s) for 7–37 s of a 540x960 cut of
// a talking head's 口播 on the three pitfalls of a shop's membership.
const CUT_WORDS = [
  w('第1', 7.314, 7.776), w('个', 7.776, 7.971), w('坑,', 8.096, 8.3), w('规', 8.531, 8.602), w('则', 8.62, 8.754), w('太', 8.834, 9.038),
  w('复', 9.047, 9.278), w('杂、', 9.296, 9.634), w('机', 9.865, 9.963), w('分、', 9.963, 10.265), w('等', 10.567, 10.656), w('级、', 10.656, 10.976),
  w('折', 11.261, 11.332), w('上', 11.332, 11.563), w('折、', 11.563, 11.901), w('顾', 12.168, 12.239), w('客', 12.239, 12.47), w('根', 12.47, 12.701),
  w('本', 12.701, 12.932), w('记', 12.932, 13.128), w('不', 13.19, 13.394), w('住。', 13.394, 13.945), w('我们', 14.55, 14.94), w('点', 14.94, 15.18),
  w('现在', 15.18, 15.66), w('只有', 15.66, 16.07), w('一', 16.19, 16.37), w('条', 16.44, 16.62), w('规', 16.62, 16.86), w('则,', 16.86, 17.26),
  w('买', 17.26, 17.5), w('满', 17.5, 17.74), w('十', 17.74, 17.91), w('次、', 18.02, 18.46), w('送', 18.62, 18.7), w('一次,', 18.7, 19.21),
  w('第2', 19.43, 19.747), w('个', 19.793, 20.017), w('坑、', 20.017, 20.464), w('知', 20.557, 20.687), w('半', 20.687, 20.91), w('卡、', 20.91, 21.208),
  w('不', 21.516, 21.581), w('联', 21.581, 21.804), w('系、', 21.804, 22.121), w('办', 22.354, 22.475), w('完', 22.475, 22.698), w('卡', 22.698, 22.922),
  w('就', 22.922, 23.145), w('在', 23.145, 23.369), w('也', 23.369, 23.592), w('没', 23.592, 23.778), w('跟', 23.844, 23.983), w('顾', 24.039, 24.263),
  w('客', 24.272, 24.467), w('说', 24.495, 24.644), w('过', 24.719, 24.849), w('话。', 24.924, 25.528), w('其实', 26.129, 26.469), w('每', 26.469, 26.702),
  w('个', 26.702, 26.935), w('月', 26.935, 27.169), w('发', 27.169, 27.402), w('一', 27.402, 27.509), w('条', 27.509, 27.887), w('新', 27.887, 28.101),
  w('品', 28.101, 28.247), w('消', 28.344, 28.568), w('息,', 28.568, 28.927), w('回', 28.995, 29.16), w('头', 29.199, 29.345), w('的人', 29.442, 29.86),
  w('就', 29.986, 30.122), w('能', 30.122, 30.209), w('多', 30.559, 30.588), w('两', 30.588, 30.734), w('成,', 30.831, 31.21), w('第3', 31.411, 31.857),
  w('个', 31.857, 32.081), w('坑,', 32.081, 32.454), w('把', 32.454, 32.65), w('会', 32.65, 32.901), w('员', 32.901, 33.125), w('当', 33.237, 33.348),
  w('成', 33.348, 33.572), w('打', 33.572, 33.796), w('折', 33.796, 33.973), w('工', 33.973, 34.308), w('具,', 34.308, 34.616), w('折', 34.616, 34.839),
  w('扣', 34.839, 35.063), w('给', 35.063, 35.287), w('多', 35.287, 35.371), w('了,', 35.622, 35.883), w('利', 35.883, 36.032), w('润', 36.256, 36.33),
  w('就', 36.349, 36.517), w('没', 36.582, 36.768), w('了。', 36.768, 37.224),
];
const CUT_SILENCES = [
  { startSec: 6.713, endSec: 7.313 }, { startSec: 13.946, endSec: 14.546 }, { startSec: 19.227, endSec: 19.427 },
  { startSec: 25.529, endSec: 26.129 }, { startSec: 31.21, endSec: 31.41 }, { startSec: 37.225, endSec: 37.825 },
];
const cutEm = captionCueEm({ width: 540, height: 960 }, true);
// whisper.cpp words and silencedetect pauses (-40 dB / 0.15 s) for 14.5–36.8 s of another cut of
// the same 口播 that joined the sentences with no pause: the transcript has no stop after 一次 or
// 两成, where the second and third pitfalls start.
const JOINED_WORDS = [
  w('我们', 14.54, 14.927), w('点', 14.927, 15.144), w('现在', 15.182, 15.616), w('只', 15.616, 15.843), w('有一', 15.843, 16.305), w('条', 16.305, 16.532),
  w('规', 16.532, 16.758), w('则,', 16.758, 17.136), w('买', 17.136, 17.362), w('满10', 17.362, 18.052), w('次,', 18.052, 18.429), w('送', 18.429, 18.505),
  w('一次', 18.863, 19.118), w('第2', 19.118, 19.524), w('个', 19.6, 19.798), w('坑,', 19.798, 20.175), w('知', 20.175, 20.336), w('半', 20.421, 20.629),
  w('卡,', 20.629, 21.006), w('不', 21.006, 21.308), w('联', 21.308, 21.459), w('系,', 21.459, 21.723), w('半', 21.846, 22.063), w('完', 22.063, 22.073),
  w('卡', 22.403, 22.516), w('就', 22.516, 22.743), w('在', 22.743, 22.97), w('也', 22.97, 23.196), w('没', 23.196, 23.423), w('跟', 23.423, 23.479),
  w('顾', 23.734, 23.876), w('客', 23.951, 24.102), w('说', 24.102, 24.149), w('过', 24.48, 24.555), w('话。', 24.555, 25.282), w('其实', 26, 26.387),
  w('每', 26.387, 26.604), w('个', 26.642, 26.793), w('月', 26.868, 27.067), w('发', 27.067, 27.293), w('一', 27.293, 27.331), w('条', 27.699, 27.746),
  w('新', 27.746, 27.973), w('品', 27.973, 28.199), w('消', 28.199, 28.426), w('息,', 28.426, 28.803), w('回', 28.803, 29.03), w('头', 29.03, 29.256),
  w('的人', 29.256, 29.615), w('就', 29.738, 29.945), w('能', 29.945, 29.964), w('多', 30.314, 30.399), w('两', 30.399, 30.625), w('成', 30.625, 30.852),
  w('第三', 30.852, 31.257), w('个', 31.333, 31.541), w('坑,', 31.541, 31.918), w('把', 31.918, 32.145), w('会', 32.145, 32.192), w('员', 32.192, 32.598),
  w('当', 32.768, 32.824), w('成', 32.824, 33.041), w('打', 33.089, 33.174), w('折', 33.306, 33.504), w('工', 33.504, 33.532), w('具,', 33.863, 34.108),
  w('折', 34.108, 34.335), w('扣', 34.335, 34.561), w('给', 34.58, 34.788), w('多', 34.788, 34.939), w('了,', 35.193, 35.335), w('利', 35.411, 35.599),
  w('润', 35.599, 35.845), w('就', 35.939, 36.071), w('没', 36.071, 36.298), w('了。', 36.298, 36.798),
];
const JOINED_SILENCES = [
  { startSec: 13.889, endSec: 14.489 }, { startSec: 25.282, endSec: 25.882 }, { startSec: 36.798, endSec: 37.398 },
];

const plain = (text: string) => text.replace(/<[^>]+>/g, '');
const spoken = (text: string) => plain(text).replace(/[\s\p{P}]/gu, '');
const highlighted = (term: string) => `<font color="${CAPTION_EMPHASIS_COLOR}"><b>${term}</b></font>`;

describe('captions from a transcript', () => {
  const maxEm = captionCueEm(VERTICAL, true);

  it('shows the words as said, in order, a short phrase at a time inside the frame', () => {
    const { cues } = captionsFromTranscript(WORDS, SILENCES, { maxEm, durationSec: 14 });
    expect(cues.map((cue) => spoken(cue.text)).join('')).toBe(spoken(WORDS.map((word) => word.text).join('')));
    for (const cue of cues) expect(captionEm(cue.text)).toBeLessThanOrEqual(maxEm);
    // Four spoken lines; the 16-character opening sentence does not go up at once.
    expect(cues.length).toBeGreaterThan(4);
    expect(cues.some((cue) => spoken(cue.text) === '大家好今天给大家介绍一款户眼台灯')).toBe(false);
    // The 17.6-em opening sentence breaks at its comma first, then the rest in two even pieces that fit.
    const opening = cues.filter((cue) => cue.startSec < 4.2);
    expect(opening.map((cue) => spoken(cue.text))).toEqual(['大家好', '今天给大家介绍', '一款户眼台灯']);
    // Chinese captions drop the commas and full stops that close a phrase.
    for (const cue of cues) expect(cue.text).not.toMatch(/[,，。]$/u);
  });

  it('keeps each caption on screen while its words are spoken and off during long pauses', () => {
    const { cues } = captionsFromTranscript(WORDS, SILENCES, { maxEm, durationSec: 14 });
    for (let i = 0; i < cues.length; i++) {
      expect(cues[i].endSec).toBeGreaterThan(cues[i].startSec);
      if (i) expect(cues[i].startSec).toBeGreaterThanOrEqual(cues[i - 1].endSec);
    }
    // Every word is under a caption that names it, at the time it is said.
    const at = (sec: number) => cues.find((cue) => cue.startSec <= sec && sec < cue.endSec);
    expect(spoken(at(9.5)!.text)).toContain('无极');
    expect(spoken(at(12.5)!.text)).toContain('减50');
    // The 1.1 s pause before the second sentence and the 1.4 s one before the offer are bare.
    expect(at(4.8)).toBeUndefined();
    expect(at(11.2)).toBeUndefined();
    expect(cues[cues.length - 1].endSec).toBeLessThanOrEqual(14);
  });

  it('highlights the asked-for words and numbers wherever heard and names those never heard', () => {
    const result = captionsFromTranscript(WORDS, SILENCES, { maxEm, durationSec: 14, emphasis: ['50元', '50', '亮度', '会员'] });
    const srt = captionsSrt(result.cues);
    expect(srt.split(highlighted('亮度')).length - 1).toBe(2);
    expect(srt).toContain(highlighted('50元'));
    // The longer term wins and is not wrapped twice; the shorter one inside it was heard.
    expect(srt).not.toContain(highlighted('50'));
    expect(result.unmatchedEmphasis).toEqual(['会员']);
    for (const cue of result.cues) expect(captionEm(cue.text)).toBeLessThanOrEqual(maxEm);
  });

  it('corrects a misheard word across word boundaries and keeps the time it was said', () => {
    const fixed = applyCaptionFixes(WORDS, { 户眼: '护眼', 不在这里: '不在' });
    const eye = fixed.words.find((word) => word.text === '护眼');
    expect(eye).toEqual({ text: '护眼', startSec: 3.05, endSec: 3.47 });
    expect(fixed.words.some((word) => word.text.includes('户'))).toBe(false);
    expect(fixed.unmatched).toEqual(['不在这里']);
    const { cues, unmatchedFixes } = captionsFromTranscript(WORDS, SILENCES, { maxEm, durationSec: 14, fixes: { 户眼: '护眼' } });
    expect(cues.map((cue) => spoken(cue.text)).join('')).toContain('一款护眼台灯');
    expect(unmatchedFixes).toEqual([]);
  });

  it('keeps English words spaced and lines within a readable width', () => {
    const words = 'So here is the thing nobody tells you about loyalty cards, they only work when people come back.'
      .split(' ').map((text, i) => w(text, i * 0.3, i * 0.3 + 0.28));
    const narrowMax = captionCueEm({ width: 1920, height: 1080 }, false);
    const { cues } = captionsFromTranscript(words, [], { maxEm: narrowMax, durationSec: 6 });
    expect(cues.map((cue) => cue.text).join(' ')).toBe('So here is the thing nobody tells you about loyalty cards, they only work when people come back.');
    expect(cues.length).toBeGreaterThan(1);
    for (const cue of cues) expect(captionEm(cue.text)).toBeLessThanOrEqual(narrowMax);
    // The break lands on the comma rather than inside the clause.
    expect(cues.some((cue) => cue.text.endsWith('cards,'))).toBe(true);
  });

  it('breaks a Chinese line after the last punctuation that fits rather than inside a word', () => {
    // 第3个坑 把会员当成打折工 / 具 折扣给多了 came out of an even split.
    const { cues } = captionsFromTranscript(CUT_WORDS, CUT_SILENCES, { maxEm: cutEm, durationSec: 45.4 });
    const third = cues.filter((cue) => cue.startSec >= 31.4 && cue.startSec < 37.3).map((cue) => spoken(cue.text));
    expect(third).toEqual(['第3个坑', '把会员当成打折工具', '折扣给多了利润就没了']);
    expect(cues.map((cue) => spoken(cue.text)).join('')).toBe(spoken(CUT_WORDS.map((word) => word.text).join('')));
    for (const cue of cues) expect(captionEm(cue.text)).toBeLessThanOrEqual(cutEm);
  });

  it('highlights a number written the other way from how the transcript writes it, and nothing else', () => {
    const result = captionsFromTranscript(CUT_WORDS, CUT_SILENCES, { maxEm: cutEm, durationSec: 45.4,
      emphasis: ['第一个坑', '10次', '两成', '20%', '第三个坑', '第五个坑'] });
    const srt = captionsSrt(result.cues);
    for (const said of ['第1个坑', '十次', '两成', '第3个坑']) expect(srt).toContain(highlighted(said));
    // 第2个坑 is neither the first nor the third.
    expect(srt).not.toContain(highlighted('第2个坑'));
    expect(result.unmatchedEmphasis).toEqual(['第五个坑', '20%']);
  });

  it('shows each heading from when its words are said until the next one, and names those never said', () => {
    const plainRun = captionsFromTranscript(CUT_WORDS, CUT_SILENCES, { maxEm: cutEm, durationSec: 45.4 });
    const result = captionsFromTranscript(CUT_WORDS, CUT_SILENCES, { maxEm: cutEm, durationSec: 45.4,
      headings: { 第二个坑: '坑二：办了卡不联系', 第一个坑: '坑一：规则太复杂', '第3个坑': '坑三：只靠打折', 第四个坑: '坑四' } });
    expect(result.headings).toEqual([
      { startSec: 7.314, endSec: 19.43, text: '坑一：规则太复杂' },
      { startSec: 19.43, endSec: 31.411, text: '坑二：办了卡不联系' },
      { startSec: 31.411, endSec: 45.4, text: '坑三：只靠打折' },
    ]);
    expect(result.unmatchedHeadings).toEqual(['第四个坑']);
    // The spoken captions are the same with or without headings.
    expect(result.cues).toEqual(plainRun.cues);
  });

  it('starts a new caption where a heading starts when the speech runs straight into it', () => {
    const opts = { maxEm: cutEm, durationSec: 44.9 };
    const said = spoken(JOINED_WORDS.map((word) => word.text).join(''));
    const plainRun = captionsFromTranscript(JOINED_WORDS, JOINED_SILENCES, opts);
    expect(plainRun.cues.map((cue) => spoken(cue.text)).join('')).toBe(said);
    const result = captionsFromTranscript(JOINED_WORDS, JOINED_SILENCES, { ...opts, emphasis: ['第三个坑'],
      headings: { 第二个坑: '坑二：办完卡就失联', 第三个坑: '坑三：只会打折' } });
    expect(result.headings.map((heading) => heading.startSec)).toEqual([19.118, 30.852]);
    expect(result.cues.map((cue) => spoken(cue.text)).join('')).toBe(said);
    for (const [start, words] of [[19.118, '第2个坑'], [30.852, '第三个坑']] as const) {
      // Nothing said before the heading is still on screen when it comes in, and its words open a caption.
      expect(result.cues.filter((cue) => cue.startSec < start).every((cue) => cue.endSec <= start)).toBe(true);
      expect(spoken(result.cues.find((cue) => cue.startSec === start)?.text ?? '')).toMatch(new RegExp(`^${words}`));
    }
    expect(captionsSrt(result.cues)).toContain(highlighted('第三个坑'));
    expect(result.unmatchedEmphasis).toEqual([]);
    for (const cue of result.cues) expect(captionEm(cue.text)).toBeLessThanOrEqual(cutEm);
  });

  it('drops characters that would turn into subtitle markup', () => {
    const { cues } = captionsFromTranscript([w('<i>注意', 0, 0.8), w('{\\b1}这里', 0.8, 1.6)], [], { maxEm, durationSec: 2 });
    expect(cues.map((cue) => cue.text).join('')).toBe('i注意b1这里');
    for (const cue of cues) expect(cue.text).not.toMatch(/[<>{}\\]/);
  });

  it('counts a numbered cue with missing timing on either side of a readable cue', () => {
    const malformed = 'missing timing\nFirst caption';
    const readable = '00:00:01,000 --> 00:00:02,000\nSecond caption';
    for (const [first, second] of [[malformed, readable], [readable, malformed]]) {
      const srt = `1\n${first}\n\n2\n${second}\n`;
      expect(unreadableSubtitleTimes(srt, 'captions.srt')).toEqual({ bad: 1, total: 2 });
    }
  });

  it('recognizes unnumbered cues and preserves continuation paragraphs with literal arrows', () => {
    const first = '00:00:00,000 --> 00:00:01,000\nFirst line';
    const second = '00:00:01,000 --> 00:00:02,000\nSecond cue';
    for (const paragraph of ['Step 1 --> Step 2', 'More text\nStep 1 --> Step 2', '2025 sales --> 2026 sales']) {
      expect(unreadableSubtitleTimes(`${first}\n\n${paragraph}\n\n${second}`, 'captions.srt'))
        .toEqual({ bad: 0, total: 2 });
    }
    expect(unreadableSubtitleTimes(`Cue label\n${first}`, 'captions.srt')).toEqual({ bad: 0, total: 1 });
  });

  it('reads an arrow in a caption line as text, not as a time that cannot be read', () => {
    // FFmpeg shows "Step 1 --> Step 2" as caption text.
    const srt = '1\n00:00:00,000 --> 00:00:01,000\nStep 1 --> Step 2\n\n2\n00:00:01,000 --> 00:00:02,000\nDone\n';
    expect(unreadableSubtitleTimes(srt, 'c.srt')).toEqual({ bad: 0, total: 2 });
    expect(unreadableSubtitleTimes(srt.replace('00:00:01,000 --> 00:00:02,000', '1.0 --> 2.0'), 'c.srt')).toEqual({ bad: 1, total: 2 });
    expect(unreadableSubtitleTimes('1\nStep 1 --> Step 2\nhello\n', 'c.srt')).toEqual({ bad: 1, total: 1 });
  });
});

const bins = resolveBinaries();
const haveFfmpeg = Boolean(bins.ffmpeg) && Boolean(bins.ffprobe);
const tmpRoots: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ovs-captions-'));
  tmpRoots.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

/** A 6 s vertical clip whose sound is on 0–2 s and 2.8–5 s: two spoken lines and a pause. */
function speakingClip(dir: string): string {
  const input = join(dir, 'cut.mp4');
  const made = spawnSync(bins.ffmpeg as string, ['-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=0x304050:s=360x640:r=30:d=6',
    '-f', 'lavfi', '-i', "aevalsrc='0.3*sin(2*PI*440*t)*(lt(t,2)+between(t,2.8,5))':s=48000:d=6",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', input], { encoding: 'utf8' });
  expect(made.status, made.stderr).toBe(0);
  return input;
}
const CLIP_WORDS = [
  w('我们', 0.1, 0.6), w('今天', 0.6, 1.1), w('讲', 1.1, 1.4), w('三个坑，', 1.4, 1.95),
  w('第一', 2.85, 3.3), w('个', 3.3, 3.5), w('坑', 3.5, 3.8), w('是', 3.8, 4.0), w('会员卡', 4.0, 4.5), w('没人用。', 4.5, 4.95),
];
/** The transcript as `ovs transcribe --out` writes it: the HyperFrames receipt with its words. */
function writeTranscript(dir: string, words = CLIP_WORDS): string {
  const file = join(dir, 'cut.transcript.json');
  writeFileSync(file, JSON.stringify({ ok: true, wordCount: words.length, words: words.map((word) => ({ text: word.text, start: word.startSec, end: word.endSec })) }));
  return file;
}

describe.skipIf(!haveFfmpeg)('captions on a finished cut (real ffmpeg)', () => {
  function rgbFrame(file: string, at: number): Buffer {
    const r = spawnSync(bins.ffmpeg as string, ['-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 1 << 26 });
    expect(r.status).toBe(0);
    return r.stdout as Buffer;
  }
  const count = (px: Buffer, width: number, columns: [number, number], test: (r: number, g: number, b: number) => boolean) => {
    let n = 0;
    for (let i = 0; i + 2 < px.length; i += 3) {
      const x = (i / 3) % width;
      if (x >= columns[0] && x < columns[1] && test(px[i], px[i + 1], px[i + 2])) n += 1;
    }
    return n;
  };
  const yellow = (r: number, g: number, b: number) => r > 200 && g > 160 && b < 120;
  const white = (r: number, g: number, b: number) => r > 200 && g > 200 && b > 200;
  const lit = (r: number, g: number, b: number) => white(r, g, b) || yellow(r, g, b);

  it('writes timed captions that burn in readable, with the key words highlighted', async () => {
    const dir = tmp();
    const input = speakingClip(dir);
    const srt = join(dir, 'subs', 'captions.srt');
    const result = await captions({ input, transcript: writeTranscript(dir), output: srt, emphasis: ['三个坑', '会员卡', '二十个点'] });
    expect(result).toMatchObject({ output: srt, captions: 2, unmatched_emphasis: ['二十个点'] });
    const body = readFileSync(srt, 'utf8');
    expect(body.replace(/<[^>]+>/g, '')).toBe([
      '1', '00:00:00,100 --> 00:00:02,150', '我们今天讲三个坑', '',
      '2', '00:00:02,850 --> 00:00:05,150', '第一个坑是会员卡没人用', '',
    ].join('\n'));

    const out = join(dir, 'captioned.mp4');
    await burnsubs(input, srt, out);
    for (const at of [1, 4]) {
      const px = rgbFrame(out, at);
      expect(count(px, 360, [0, 360], yellow)).toBeGreaterThan(30);
      expect(count(px, 360, [0, 360], white)).toBeGreaterThan(30);
      // Nothing runs off the sides of the phone frame.
      expect(count(px, 360, [0, 6], lit)).toBe(0);
      expect(count(px, 360, [354, 360], lit)).toBe(0);
    }
    // The pause between the lines has no caption.
    expect(count(rgbFrame(out, 2.5), 360, [0, 360], lit)).toBe(0);
  }, 60_000);

  it('corrects misheard words, adds headings, and says which highlighted words and headings were never said', async () => {
    const dir = tmp();
    const input = speakingClip(dir);
    const srt = join(dir, 'subs', 'captions.srt');
    const result = await captions({ input, transcript: writeTranscript(dir), output: srt,
      emphasis: ['会员卡，二十个点'], fixes: { 没人用: '没人来用', 不存在: 'x' }, headings: { 第一个坑: '坑一：会员卡没人用', 第九个坑: '坑九' } });
    expect(result).toEqual({
      output: srt, captions: 2, headings: 1,
      unmatched_emphasis: ['二十个点'], unmatched_fixes: ['不存在'], unmatched_headings: ['第九个坑'],
      note: 'Not in the transcript, so not highlighted: 二十个点; use the words as the captions write them. '
        + 'Not in the transcript, so not corrected: 不存在. Not in the transcript, so not shown: 第九个坑.',
    });
    const body = readFileSync(srt, 'utf8');
    expect(body).toContain('没人来用');
    expect(body).toContain(highlighted('会员卡'));
    expect(body).toContain('{\\an8}');
    expect(body).toContain('坑一：会员卡没人用');
  }, 60_000);

  it('burns a heading at the top from when its words are said, with the captions below', async () => {
    const dir = tmp();
    const input = speakingClip(dir);
    const srt = join(dir, 'subs', 'captions.srt');
    const result = await captions({ input, transcript: writeTranscript(dir), output: srt, headings: { 第一个坑: '坑一：会员卡没人用' } });
    expect(result).toMatchObject({ captions: 2, headings: 1 });
    const out = join(dir, 'captioned.mp4');
    await burnsubs(input, srt, out);
    const top = (px: Buffer) => px.subarray(0, 360 * 320 * 3);
    const bottom = (px: Buffer) => px.subarray(360 * 320 * 3);
    // Before 第一个坑 is said only the caption shows; from then on the heading is up top in yellow.
    expect(count(top(rgbFrame(out, 1)), 360, [0, 360], lit)).toBe(0);
    expect(count(bottom(rgbFrame(out, 1)), 360, [0, 360], lit)).toBeGreaterThan(30);
    for (const at of [3.2, 5.6]) expect(count(top(rgbFrame(out, at)), 360, [0, 360], yellow)).toBeGreaterThan(30);
    expect(count(bottom(rgbFrame(out, 4)), 360, [0, 360], white)).toBeGreaterThan(30);
  }, 60_000);

  it('refuses to burn a subtitle file whose times cannot be read, and burns a well-formed .ass', async () => {
    const dir = tmp();
    const input = speakingClip(dir);
    const header = '[Script Info]\nScriptType: v4.00+\nPlayResX: 360\nPlayResY: 640\n\n[V4+ Styles]\n'
      + 'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n'
      + 'Style: Default,Arial,30,&H00FFFFFF,&H0000FFFF,&H00111111,&H80000000,-1,0,1,2,1,2,32,32,150,1\n\n'
      + '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
    // As a run wrote it: times in seconds, so not one caption showed.
    const seconds = join(dir, 'seconds.ass');
    writeFileSync(seconds, `${header}Dialogue: 0,0.10,2.00,Default,,0,0,0,,我们今天讲三个坑\nDialogue: 0,2.85,4.95,Default,,0,0,0,,第一个坑\nDialogue: 1,2.85,6.00,Default,,0,0,0,,坑一，会员卡\n`);
    const halfSrt = join(dir, 'half.srt');
    writeFileSync(halfSrt, '1\n00:00:00,100 --> 00:00:02,000\n我们今天讲三个坑\n\n2\n2.85 --> 4.95\n第一个坑\n');
    const missingTiming = join(dir, 'missing-timing.srt');
    writeFileSync(missingTiming, '1\nmissing timing\nFirst caption\n\n2\n00:00:02,850 --> 00:00:04,950\n第二句\n');
    for (const [file, counted] of [[seconds, '3 of the 3'], [halfSrt, '1 of the 2'], [missingTiming, '1 of the 2']] as const) {
      const out = join(dir, 'burned', `${basename(file)}.mp4`);
      const refused = await burnsubs(input, file, out).then(() => null, (error: Error) => error.message);
      expect(refused).toBe(`${counted} subtitle lines in this file have a start or end time that cannot be read, so they would not show. `
        + 'Write .ass times as H:MM:SS.cc, such as 0:00:07.25, and .srt times as HH:MM:SS,mmm --> HH:MM:SS,mmm, such as 00:00:07,250 --> 00:00:09,860.');
      expect(existsSync(join(dir, 'burned'))).toBe(false);
    }
    // The same lines with readable times, a comma in the text, burn.
    const timed = join(dir, 'timed.ass');
    writeFileSync(timed, `${header}Dialogue: 0,0:00:00.10,0:00:02.00,Default,,0,0,0,,我们今天讲三个坑\nDialogue: 1,0:00:02.85,0:00:06.00,Default,,0,0,0,,坑一，会员卡, 没人用\n`);
    const out = join(dir, 'timed.mp4');
    await burnsubs(input, timed, out);
    expect(count(rgbFrame(out, 1), 360, [0, 360], white)).toBeGreaterThan(30);
  }, 60_000);

  it('refuses the transcript of another file and a transcript without word times', async () => {
    const dir = tmp();
    const input = speakingClip(dir);
    const longer = writeTranscript(dir, [...CLIP_WORDS, w('还有', 8.2, 8.9)]);
    await expect(captions({ input, transcript: longer, output: join(dir, 'a.srt') }))
      .rejects.toThrow(/runs to 8\.9s but this video is 6(\.\d+)?s long, so it is the transcript of another file.*Transcribe this video/);
    const textOnly = join(dir, 'text.json');
    writeFileSync(textOnly, JSON.stringify({ text: '我们今天讲三个坑' }));
    await expect(captions({ input, transcript: textOnly, output: join(dir, 'b.srt') })).rejects.toThrow(/has no word timings/);
    expect(existsSync(join(dir, 'a.srt'))).toBe(false);
    expect(existsSync(join(dir, 'b.srt'))).toBe(false);
  }, 60_000);

  it.each([
    ['headings that are not an object', { headings: ['坑一'] }, /^--headings takes a JSON object from the words said to the heading shown from then on/],
    ['no transcript', { transcript: undefined }, /^captions requires --transcript \(transcript\): the `ovs transcribe` \(transcribe\) JSON of this video/],
    ['an output that is not .srt', { output: 'subs/c.mp4' }, /^captions writes an \.srt file: give --out \(output\) a path ending in \.srt/],
    ['fixes that are not an object', { fixes: ['没人用'] }, /^--fixes takes a JSON object from what the transcript heard to what was said/],
  ])('refuses %s with what to pass instead and writes nothing', async (_label, change, message) => {
    const dir = tmp();
    const input = speakingClip(dir);
    const params = { input, transcript: writeTranscript(dir), output: join(dir, 'subs', 'c.srt'), ...change };
    if (typeof params.output === 'string' && !params.output.startsWith(dir)) params.output = join(dir, params.output);
    await expect(captions(params as Parameters<typeof captions>[0])).rejects.toThrow(message);
    expect(existsSync(join(dir, 'subs'))).toBe(false);
  }, 60_000);
});

it('spaces Korean words and highlights whole Latin words regardless of case', () => {
  const words = ['오늘', '날씨', 'product', 'PRO', '($5)', '!'].map((s, i) => w(s, i * .25, i * .25 + .24));
  const result = captionsFromTranscript(words, [], { durationSec: 2, maxEm: 60, emphasis: ['pro'] });
  expect(result.cues.map(c => c.text).join(' ')).toContain('오늘 날씨 product ' + highlighted('PRO') + ' ($5)');
  expect(result.unmatchedEmphasis).toEqual([]);
});
