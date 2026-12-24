#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { defineCommand, runMain } from 'citty';
import {
  doctor as runDoctor,
  summarizeEdl,
  assessDelivery,
  rankTakes,
  estimateNarrationDuration,
  preflightNarrationLines,
  assessEstimatedNarrationFit,
  assessMeasuredNarrationFit,
  measureNarrationUnits,
  resolveGateTransition,
} from '@orkas/video-studio-core';
import type { VideoEdl, Take, QualityThresholds, GateTransitionInput } from '@orkas/video-studio-core';
import { edit, render as renderTool, composition as compositionTool, analyze, speech, image, video, verifyProductionDelivery, collectProducedSec, validatePlanWithProvider, storyboardTimingFile, startStudio, autoOpenStudio, openStudioUrl, studioAutoOpenEnabled } from '@orkas/video-studio-tools';
import type { EditProgressEvent } from '@orkas/video-studio-tools';
import { listSkills, readSkill, installSkills, type InstallTarget, type InstallScope } from './skills.js';

function printJson(x: unknown): void {
  process.stdout.write(JSON.stringify(x, null, 2) + '\n');
}
function out(s: string): void {
  process.stdout.write(s + '\n');
}
function num(v: unknown, name: string): number {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`--${name} must be a number`);
  return n;
}
function optNum(v: unknown): number | undefined {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
function readPlan(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8'));
}
/** A JSON option that does not parse names the option, its shape and the way forward:
 *  a run passed paths where JSON was asked for and then reported the edit tool as broken. */
function jsonArg(raw: unknown, label: string): unknown {
  try {
    return JSON.parse(String(raw));
  } catch (err) {
    const example = label === '--segments' ? `, for example '[{"path": "voice/1.mp3", "start_sec": 0}]'` : '';
    throw new Error(`${label} is not valid JSON (${(err as Error).message}). Pass the JSON itself${example}, and run it again.`);
  }
}
// Stream ffmpeg progress as one JSON line per event on stderr — stdout carries
// the JSON result, so progress never corrupts a piped `ovs` invocation.
const editProgress: { onProgress: (e: EditProgressEvent) => void } = {
  onProgress: (e) => process.stderr.write(JSON.stringify(e) + '\n'),
};

const studio = defineCommand({
  meta: { name: 'studio', description: 'Open the production canvas in a browser, with an optional native Codex or Claude Code session.' },
  args: {
    production: { type: 'string', required: true, description: 'Existing production directory' },
    agent: { type: 'string', description: 'codex | claude (uses the native CLI configuration)' },
    resume: { type: 'string', description: 'Exact native session to resume, exclusively handed over to this canvas' },
    'new-session': { type: 'boolean', default: false, description: 'Explicitly start a new native session instead of restoring the saved one' },
    recover: { type: 'boolean', default: false, description: 'Recover stale canvas ownership only when its recorded processes have exited' },
    port: { type: 'string', description: 'Loopback port (default: automatically selected)' },
    open: { type: 'boolean', default: true, description: 'Open the browser; --no-open prints the link for headless use' },
  },
  async run({ args }) {
    if (args.agent && args.agent !== 'codex' && args.agent !== 'claude') throw new Error('--agent must be codex or claude');
    if (args.resume && (!args.agent || args['new-session'])) throw new Error('--resume requires --agent and cannot be combined with --new-session');
    const port = args.port === undefined ? undefined : num(args.port, 'port');
    if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new Error('--port must be between 0 and 65535');
    const service = await startStudio({ production: String(args.production), agent: args.agent as 'codex' | 'claude' | undefined,
      resume: args.resume, newSession: args['new-session'], recover: args.recover, port });
    out(service.url);
    let stopping = false;
    const stop = async () => { if (stopping) return; stopping = true; await service.close(); };
    process.once('SIGINT', () => { void stop(); }); process.once('SIGTERM', () => { void stop(); });
    if (args.open && studioAutoOpenEnabled() && !await openStudioUrl(service.url)) {
      process.stderr.write('Canvas browser could not open. Use the link printed above.\n');
    }
  },
});

// --- doctor ----------------------------------------------------------------

const doctor = defineCommand({
  meta: { name: 'doctor', description: 'Check that Node.js 22+ and ffmpeg/ffprobe are available.' },
  run() {
    const r = runDoctor();
    printJson(r);
    if (!r.ok) process.exitCode = 1;
  },
});

// --- compose / render ------------------------------------------------------

const render = defineCommand({
  meta: { name: 'render', description: 'Render a composition with the packaged HyperFrames runtime.' },
  args: {
    project: { type: 'positional', required: true, description: 'composition directory (contains index.html)' },
    out: { type: 'string', required: true, description: 'output video path' },
    quality: { type: 'string', default: 'high', description: 'draft | high' },
  },
  async run({ args }) {
    const r = await renderTool.render({
      project: String(args.project),
      output: String(args.out),
      quality: args.quality === 'draft' ? 'draft' : 'high',
      onProgress: (c) => process.stderr.write(c),
    });
    printJson(r);
  },
});

const draft = defineCommand({
  meta: { name: 'draft', description: 'Run the VideoStudio draft gate, backed by HyperFrames render.' },
  args: {
    project: { type: 'positional', required: true, description: 'composition directory (contains index.html)' },
    out: { type: 'string', required: true, description: 'output video path' },
    quality: { type: 'string', default: 'draft', description: 'draft | high' },
    report: { type: 'string', description: 'write the full draft QA report to this JSON path' },
    findings: { type: 'string', description: 'write check findings JSON to this path' },
    'evidence-dir': { type: 'string', description: 'directory for sampled frame evidence/contact sheet' },
  },
  async run({ args }) {
    const r = await renderTool.draft({
      project: String(args.project),
      output: String(args.out),
      quality: args.quality === 'high' ? 'high' : 'draft',
      reportPath: args.report ? String(args.report) : undefined,
      findingsPath: args.findings ? String(args.findings) : undefined,
      frameEvidenceDir: args['evidence-dir'] ? String(args['evidence-dir']) : undefined,
      onProgress: (c) => process.stderr.write(c),
    });
    printJson(r);
    if (!r.ok) process.exitCode = 1;
  },
});

const lint = defineCommand({
  meta: { name: 'lint', description: 'Fast structural QA of a composition (HyperFrames lint).' },
  args: { project: { type: 'positional', required: true } },
  async run({ args }) {
    printJson(await renderTool.lint(String(args.project)));
  },
});

const snapshot = defineCommand({
  meta: { name: 'snapshot', description: 'Capture hook, per-scene, and payoff preview frames plus a contact sheet.' },
  args: {
    project: { type: 'positional', required: true, description: 'composition directory (contains index.html)' },
    out: { type: 'string', required: true, description: 'output PNG path' },
    scenes: { type: 'string', description: 'Comma-separated scene IDs for authoring evidence only (max 4).' },
  },
  async run({ args }) {
    const sceneIds = typeof args.scenes === 'string' ? args.scenes.split(',') : undefined;
    printJson(await renderTool.snapshot({ project: String(args.project), output: String(args.out), sceneIds }));
  },
});

const check = defineCommand({
  meta: { name: 'check', description: 'Final browser/runtime/layout QA; includes lint.' },
  args: { project: { type: 'positional', required: true } },
  async run({ args }) {
    printJson(await renderTool.check(String(args.project)));
  },
});

const inspect = defineCommand({
  meta: { name: 'inspect', description: 'Deprecated alias for check.' },
  args: { project: { type: 'positional', required: true } },
  async run({ args }) {
    printJson(await renderTool.check(String(args.project)));
  },
});

const composition = defineCommand({
  meta: { name: 'composition', description: 'Prepare or reconcile a manifest-owned HyperFrames composition.' },
  subCommands: {
    prepare: defineCommand({
      meta: { name: 'prepare', description: 'Create index.html from composition-manifest.json without overwriting authored HTML.' },
      args: { project: { type: 'positional', required: true } },
      async run({ args }) {
        const result = await compositionTool.prepareComposition(String(args.project));
        if (result.ok) await autoOpenStudio(String(args.project));
        printJson(result);
        if (!result.ok) process.exitCode = 1;
      },
    }),
    reconcile: defineCommand({
      meta: { name: 'reconcile', description: 'Apply manifest timing/audio metadata while preserving authored visuals.' },
      args: { project: { type: 'positional', required: true } },
      async run({ args }) {
        const result = await compositionTool.reconcileComposition(String(args.project));
        if (result.ok) await autoOpenStudio(String(args.project));
        printJson(result);
        if (!result.ok) process.exitCode = 1;
      },
    }),
  },
});

// --- edit ------------------------------------------------------------------

const edit_ = defineCommand({
  meta: { name: 'edit', description: 'Edit real footage with ffmpeg (probe/trim/concat/reframe/captions/burnsubs/cutaways/overlay/extract-frame/loudness/mix).' },
  // Undeclared options pass through, so a range given to an op that works on the whole input
  // was ignored: reframe with --start and --duration reframed a whole podcast.
  setup({ rawArgs, args, cmd }) {
    const op = rawArgs.find((a) => !a.startsWith('-'));
    if (!op || !(op in ((cmd.subCommands ?? {}) as Record<string, unknown>))) return;
    // A run passed its highlights, corrections and headings to burnsubs, which ignored them, and
    // shipped captions with none of them.
    const captionOptions = op === 'captions' ? [] : ['emphasis', 'fixes', 'headings'].filter((k) => (args as Record<string, unknown>)[k] !== undefined).map((k) => `--${k}`);
    if (captionOptions.length) {
      const many = captionOptions.length > 1;
      const named = many ? `${captionOptions.slice(0, -1).join(', ')} and ${captionOptions[captionOptions.length - 1]}` : captionOptions[0];
      throw new Error(`${named} ${many ? 'are options' : 'is an option'} of \`ovs edit captions\`; ${op} would ignore ${many ? 'them' : 'it'}. Pass ${many ? 'them' : 'it'} to the captions call, then burn the .srt it writes.`);
    }
    if (op === 'trim') return;
    const given = ['start', 'duration', 'end'].filter((k) => (args as Record<string, unknown>)[k] !== undefined).map((k) => `--${k}`);
    if (!given.length) return;
    if (op === 'extract-frame') throw new Error(`extract-frame takes --at, not ${given.join(' or ')}.`);
    throw new Error(`${op} does not take ${given.join(' or ')}: it works on the whole input. Cut the part you want with \`ovs edit trim\` first, then run ${op} on that file.`);
  },
  subCommands: {
    probe: defineCommand({
      meta: { name: 'probe', description: 'Probe duration/resolution/fps/audio.' },
      args: { input: { type: 'positional', required: true } },
      async run({ args }) {
        printJson(await edit.probeInput(String(args.input)));
      },
    }),
    trim: defineCommand({
      meta: { name: 'trim', description: 'Cut [start, start+duration] (or [start, end]).' },
      args: {
        input: { type: 'positional', required: true },
        start: { type: 'string', required: true },
        duration: { type: 'string' },
        end: { type: 'string' },
        out: { type: 'string', required: true },
      },
      async run({ args }) {
        printJson(
          await edit.trim({
            input: String(args.input),
            start_sec: num(args.start, 'start'),
            duration_sec: optNum(args.duration),
            end_sec: optNum(args.end),
            output: String(args.out),
          }, editProgress),
        );
      },
    }),
    concat: defineCommand({
      meta: { name: 'concat', description: 'Join clips (comma-separated --inputs).' },
      args: {
        inputs: { type: 'string', required: true, description: 'comma-separated input paths' },
        out: { type: 'string', required: true },
      },
      async run({ args }) {
        const inputs = String(args.inputs).split(',').map((s) => s.trim()).filter(Boolean);
        printJson(await edit.concat(inputs, String(args.out), editProgress));
      },
    }),
    reframe: defineCommand({
      meta: { name: 'reframe', description: 'Fit a clip to an aspect ratio or explicit canvas.' },
      args: {
        input: { type: 'positional', required: true },
        aspect: { type: 'string' },
        width: { type: 'string' },
        height: { type: 'string' },
        mode: { type: 'string', description: 'pad (default), crop, or blur' },
        'focus-x': { type: 'string' },
        'focus-y': { type: 'string' },
        'pad-color': { type: 'string' },
        plan: { type: 'string', description: 'JSON array of measured crop centre changes.' },
        out: { type: 'string', required: true },
      },
      async run({ args }) {
        const mode = args.mode;
        if (mode !== undefined && mode !== 'pad' && mode !== 'crop' && mode !== 'blur') {
          throw new Error('--mode must be pad, crop, or blur');
        }
        printJson(await edit.reframe({
          input: String(args.input), output: String(args.out), aspect: typeof args.aspect === 'string' ? args.aspect : undefined,
          width: args.width === undefined ? undefined : num(args.width, 'width'),
          height: args.height === undefined ? undefined : num(args.height, 'height'),
          mode, focus_x: args['focus-x'] === undefined ? undefined : num(args['focus-x'], 'focus-x'),
          focus_y: args['focus-y'] === undefined ? undefined : num(args['focus-y'], 'focus-y'),
          pad_color: typeof args['pad-color'] === 'string' ? args['pad-color'] : undefined,
          plan: args.plan === undefined ? undefined : jsonArg(args.plan, '--plan'),
        }, editProgress));
      },
    }),
    cutaways: defineCommand({
      meta: { name: 'cutaways', description: 'Insert timed stills over a recording, retaining speech.' },
      args: {
        input: { type: 'positional', required: true }, out: { type: 'string', required: true },
        inserts: { type: 'string', required: true, description: 'JSON array of {path,start,end} in seconds.' },
        srt: { type: 'string' }, audio: { type: 'string' },
      },
      async run({ args }) {
        printJson(await edit.cutaways({ input: String(args.input), output: String(args.out),
          inserts: jsonArg(args.inserts, '--inserts') as edit.CutawayParams['inserts'],
          srt: args.srt ? String(args.srt) : undefined, audio: args.audio ? String(args.audio) : undefined }, editProgress));
      },
    }),
    burnsubs: defineCommand({
      meta: { name: 'burnsubs', description: 'Burn an .srt/.ass subtitle file into the picture.' },
      args: {
        input: { type: 'positional', required: true },
        srt: { type: 'string', required: true },
        cover: { type: 'string', description: 'JSON object {top,bottom}, fractions of frame height.' },
        out: { type: 'string', required: true },
      },
      async run({ args }) {
        printJson(await edit.burnsubs(String(args.input), String(args.srt), String(args.out), { ...editProgress, cover: args.cover === undefined ? undefined : jsonArg(args.cover, '--cover') as { top: number; bottom: number } }));
      },
    }),
    captions: defineCommand({
      meta: { name: 'captions', description: 'Write an .srt of the words said in a finished cut, from its word-level transcript.' },
      args: {
        input: { type: 'positional', required: true, description: 'the finished video' },
        transcript: { type: 'string', description: 'its word-level transcript JSON, from `ovs transcribe`' },
        emphasis: { type: 'string', description: 'comma-separated words or numbers to highlight wherever said' },
        fixes: { type: 'string', description: 'JSON object from what the transcript misheard to what was said' },
        headings: { type: 'string', description: 'JSON object from the words that bring a heading in to the heading shown at the top' },
        out: { type: 'string', required: true, description: '.srt file to write' },
      },
      async run({ args }) {
        printJson(await edit.captions({
          input: String(args.input),
          transcript: args.transcript === undefined ? undefined : String(args.transcript),
          output: String(args.out),
          emphasis: args.emphasis === undefined ? undefined : String(args.emphasis).split(',').map((s) => s.trim()).filter(Boolean),
          fixes: args.fixes === undefined ? undefined : jsonArg(args.fixes, '--fixes') as Record<string, string>,
          headings: args.headings === undefined ? undefined : jsonArg(args.headings, '--headings') as Record<string, string>,
        }, editProgress));
      },
    }),
    overlay: defineCommand({
      meta: { name: 'overlay', description: 'Composite an overlay image/video at (x,y).' },
      args: {
        base: { type: 'string', required: true },
        overlay: { type: 'string', required: true },
        x: { type: 'string', default: '0' },
        y: { type: 'string', default: '0' },
        out: { type: 'string', required: true },
      },
      async run({ args }) {
        printJson(await edit.overlay(String(args.base), String(args.overlay), num(args.x, 'x'), num(args.y, 'y'), String(args.out), editProgress));
      },
    }),
    'extract-frame': defineCommand({
      meta: { name: 'extract-frame', description: 'Save a still frame at a timestamp.' },
      args: {
        input: { type: 'positional', required: true },
        at: { type: 'string', required: true },
        out: { type: 'string', required: true },
      },
      async run({ args }) {
        printJson(await edit.extractFrame(String(args.input), num(args.at, 'at'), String(args.out)));
      },
    }),
    loudness: defineCommand({
      meta: { name: 'loudness', description: 'Measure integrated loudness / true peak.' },
      args: { input: { type: 'positional', required: true } },
      async run({ args }) {
        printJson(await edit.loudness(String(args.input), editProgress));
      },
    }),
    'normalize-loudness': defineCommand({
      meta: { name: 'normalize-loudness', description: 'Normalize audio loudness and write a new media file.' },
      args: {
        input: { type: 'positional', required: true },
        out: { type: 'string', required: true },
      },
      async run({ args }) {
        printJson(await edit.normalizeLoudness(String(args.input), String(args.out), editProgress));
      },
    }),
    select: defineCommand({
      meta: { name: 'select', description: 'List measured phrases, then cut explicitly selected IDs into a new file.' },
      args: { input: { type: 'string', required: true }, transcript: { type: 'string', required: true }, keep: { type: 'string' }, 'selection-id': { type: 'string' }, out: { type: 'string' } },
      async run({ args }) { printJson(await edit.cutSelection({ input: String(args.input), transcript: String(args.transcript), keep: args.keep ? jsonArg(args.keep, '--keep') as number[] : undefined, selection_id: args['selection-id'] ? String(args['selection-id']) : undefined, output: args.out ? String(args.out) : undefined }, editProgress)); },
    }),
    mix: defineCommand({
      meta: { name: 'mix', description: 'Lay timed audio onto a base video (--segments JSON).' },
      args: {
        base: { type: 'string', required: true },
        segments: { type: 'string', required: true, description: 'JSON rows with path, start_sec, end_sec?, volume?, caption?, source_start?, source_end?' },
        duck: { type: 'boolean', default: false },
        narration: { type: 'boolean', default: false, description: 'Reject narration extending past the picture.' },
        'fit-dub': { type: 'boolean', default: false, description: 'Fit captioned dub lines to measured pauses without changing the picture.' },
        cover: { type: 'string', description: 'For a captioned dub, JSON {top,bottom} over the old caption band.' },
        'on-existing-audio': { type: 'string', default: 'reject', description: 'reject | mix | replace' },
        out: { type: 'string', required: true },
      },
      async run({ args }) {
        const segments = jsonArg(args.segments, '--segments') as edit.AudioSegment[];
        const policy = String(args['on-existing-audio']) as edit.OnExistingAudio;
        const result = await edit.mix({
          base: String(args.base), segments, duck: args.duck === true, narration: args.narration === true,
          fit_dub: args['fit-dub'] === true, on_existing_audio: policy, output: String(args.out),
          cover: args.cover === undefined ? undefined : jsonArg(args.cover, '--cover') as { top: number; bottom: number },
        }, editProgress);
        printJson(result);
        if ('ok' in result && !result.ok) process.exitCode = 1;
      },
    }),
    'trim-silence': defineCommand({
      meta: { name: 'trim-silence', description: 'Drop silent gaps (deterministic auto-cut → tightened jump-cut); returns evidence.' },
      args: {
        input: { type: 'positional', required: true },
        out: { type: 'string', required: true },
        'noise-db': { type: 'string', description: 'silence threshold dB (default -40)' },
        'min-silence': { type: 'string', description: 'shortest silence to cut, seconds (default 0.5)' },
        pad: { type: 'string', description: 'breathing room kept at each cut, seconds (default 0.1)' },
        'min-keep': { type: 'string' },
      },
      async run({ args }) {
        printJson(await edit.trimSilence({
          input: String(args.input),
          output: String(args.out),
          noise_db: optNum(args['noise-db']),
          min_silence_sec: optNum(args['min-silence']),
          pad_sec: optNum(args.pad),
          min_keep_sec: optNum(args['min-keep']),
        }, editProgress));
      },
    }),
    'remove-fillers': defineCommand({
      meta: { name: 'remove-fillers', description: 'Drop filler words (um/uh) using a transcript JSON; returns evidence.' },
      args: {
        input: { type: 'positional', required: true },
        transcript: { type: 'string', required: true, description: 'transcript.json from `ovs transcribe`' },
        out: { type: 'string', required: true },
        fillers: { type: 'string', description: 'comma-separated tokens (default um/uh/erm/…)' },
        pad: { type: 'string' },
        'min-keep': { type: 'string' },
      },
      async run({ args }) {
        const fillers = args.fillers ? String(args.fillers).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
        printJson(await edit.removeFillers({
          input: String(args.input),
          transcript: String(args.transcript),
          output: String(args.out),
          ...(fillers ? { fillers } : {}),
          pad_sec: optNum(args.pad),
          min_keep_sec: optNum(args['min-keep']),
        }, editProgress));
      },
    }),
  },
});

// --- analyze ---------------------------------------------------------------

const transcribe = defineCommand({
  meta: { name: 'transcribe', description: 'Transcribe speech (packaged HyperFrames / whisper.cpp).' },
  args: {
    input: { type: 'positional', required: true },
    model: { type: 'string', description: 'whisper model (use large-v3 for non-English)' },
    language: { type: 'string' },
    out: { type: 'string', description: 'write transcript JSON to this path' },
  },
  async run({ args }) {
    printJson(await analyze.transcribe({
      input: String(args.input),
      model: args.model ? String(args.model) : undefined,
      language: args.language ? String(args.language) : undefined,
      output: args.out ? String(args.out) : undefined,
    }));
  },
});

const silence = defineCommand({
  meta: { name: 'silence', description: 'Detect silent spans (ffmpeg silencedetect).' },
  args: {
    input: { type: 'positional', required: true },
    'noise-db': { type: 'string', default: '-40' },
    'min-sec': { type: 'string', default: '0.5' },
  },
  async run({ args }) {
    printJson(await analyze.silence({ input: String(args.input), noise_db: optNum(args['noise-db']), min_sec: optNum(args['min-sec']) }, editProgress));
  },
});

const scenes = defineCommand({
  meta: { name: 'scenes', description: 'Detect scene/shot boundaries → cut candidates (for reducing long footage).' },
  args: {
    input: { type: 'positional', required: true },
    threshold: { type: 'string', description: 'scene sensitivity 0..1 (default 0.4; lower = more cuts)' },
  },
  async run({ args }) {
    printJson(await analyze.scenes({ input: String(args.input), threshold: optNum(args.threshold) }, editProgress));
  },
});

const quality = defineCommand({
  meta: { name: 'quality', description: 'Score footage quality (blur/exposure/black/freeze) → flags + 0..1 score.' },
  args: {
    input: { type: 'positional', required: true },
    'blur-threshold': { type: 'string', description: 'mean blur above this flags "blurry" (default 15)' },
    'dark-below': { type: 'string', description: 'mean luma below this flags "too_dark" (default 50)' },
    'bright-above': { type: 'string', description: 'mean luma above this flags "too_bright" (default 200)' },
  },
  async run({ args }) {
    const t: QualityThresholds = {};
    const blur = optNum(args['blur-threshold']); if (blur !== undefined) t.blur = blur;
    const dark = optNum(args['dark-below']); if (dark !== undefined) t.darkBelow = dark;
    const bright = optNum(args['bright-above']); if (bright !== undefined) t.brightAbove = bright;
    printJson(await analyze.quality({ input: String(args.input), ...(Object.keys(t).length ? { thresholds: t } : {}) }, editProgress));
  },
});

// --- plan (the plan.json IR) ----------------------------------------------

const phrases = defineCommand({
  meta: { name: 'phrases', description: 'Read transcript phrases at measured pauses.' },
  args: { input: { type: 'positional', required: true }, transcript: { type: 'string', required: true }, 'break-sec': { type: 'string' }, 'noise-db': { type: 'string' }, out: { type: 'string' } },
  async run({ args }) {
    const result = await analyze.phrases({ input: String(args.input), transcript: String(args.transcript), break_sec: optNum(args['break-sec']), noise_db: optNum(args['noise-db']) }, editProgress);
    if (args.out) {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(String(args.out), JSON.stringify(result, null, 2), { flag: 'wx' });
    }
    printJson(result);
  },
});
const beats = defineCommand({
  meta: { name: 'beats', description: 'Measure beats, tempo and cut offsets in up to 600 seconds of sound.' },
  args: { input: { type: 'positional', required: true }, fps: { type: 'string' } },
  async run({ args }) { printJson(await analyze.beats({ input: String(args.input), fps: optNum(args.fps) }, editProgress)); },
});
const activity = defineCommand({
  meta: { name: 'activity', description: 'Measure region motion and propose framing turns for review.' },
  args: { input: { type: 'positional', required: true }, regions: { type: 'string', required: true }, 'window-sec': { type: 'string' }, 'lead-ratio': { type: 'string' }, 'min-turn-sec': { type: 'string' } },
  async run({ args }) { printJson(await analyze.activity({ input: String(args.input), regions: JSON.parse(String(args.regions)), window_sec: optNum(args['window-sec']), lead_ratio: optNum(args['lead-ratio']), min_turn_sec: optNum(args['min-turn-sec']) }, editProgress)); },
});

const plan = defineCommand({
  meta: { name: 'plan', description: 'Work with the plan.json video IR.' },
  subCommands: {
    validate: defineCommand({
      meta: { name: 'validate', description: 'Validate a plan.json (structure, promise, and the configured video provider); exit 1 on errors.' },
      args: { file: { type: 'positional', required: true } },
      run({ args }) {
        const r = validatePlanWithProvider(readPlan(String(args.file)));
        printJson(r);
        if (!r.ok) process.exitCode = 1;
      },
    }),
    summarize: defineCommand({
      meta: { name: 'summarize', description: 'Print a human-readable timeline of a plan.json.' },
      args: { file: { type: 'positional', required: true } },
      run({ args }) {
        out(summarizeEdl(readPlan(String(args.file)) as VideoEdl));
      },
    }),
    'promise-check': defineCommand({
      meta: { name: 'promise-check', description: 'Production-method-aware delivery guard; exit 1 on a fail verdict.' },
      args: {
        file: { type: 'positional', required: true },
        video: { type: 'string', description: 'Verify direct generation for readability, or local assembly against timing, canvas, narration and captions.' },
        'probe-produced': {
          type: 'boolean',
          description: 'probe each primary segment\'s produced_path and assess the real cut, not the planned target_sec',
        },
      },
      async run({ args }) {
        const file = String(args.file);
        const plan = readPlan(file) as VideoEdl;
        const producedSec = args['probe-produced'] ? await collectProducedSec(plan, file) : undefined;
        const a = assessDelivery(plan, producedSec ? { producedSec } : {});
        const delivery = args.video ? await verifyProductionDelivery(plan, file, String(args.video)) : undefined;
        printJson({ ...a, ...(producedSec ? { produced_sec: producedSec } : {}), ...(delivery ? { delivery, verdict: delivery.ok ? a.verdict : 'fail' } : {}) });
        if (a.verdict === 'fail' || delivery?.ok === false) process.exitCode = 1;
      },
    }),
    'rank-takes': defineCommand({
      meta: { name: 'rank-takes', description: 'De-duplicate repeated takes and pick the best (reads a takes.json).' },
      args: { file: { type: 'positional', required: true, description: 'JSON array of {id, text, quality_score, duration_sec}' } },
      run({ args }) {
        const takes = readPlan(String(args.file));
        if (!Array.isArray(takes)) {
          process.stderr.write('rank-takes: file must be a JSON array of takes\n');
          process.exitCode = 1;
          return;
        }
        printJson(rankTakes(takes as Take[]));
      },
    }),
  },
});

// --- narration planning ----------------------------------------------------

const narration = defineCommand({
  meta: { name: 'narration', description: 'Plan and verify narration timing before or after synthesis.' },
  subCommands: {
    timing: defineCommand({
      meta: { name: 'timing', description: 'Estimate each storyboard segment without changing its text; findings are advisory.' },
      args: { input: { type: 'string', required: true, description: 'Timing JSON file, at most 1 MiB.' } },
      run({ args }) {
        const result = storyboardTimingFile(String(args.input));
        printJson(result);
        if (!result.ok) process.exitCode = 1;
      },
    }),
    fit: defineCommand({
      meta: { name: 'fit', description: 'Check narration text against an immutable target duration.' },
      args: {
        text: { type: 'string', description: 'narration text (or use --file)' },
        file: { type: 'string', description: 'UTF-8 text file containing narration' },
        target: { type: 'string', description: 'target duration in seconds for a single line' },
        lines: { type: 'string', description: 'Preflight JSON rows with text and target_duration; estimates only.' },
        speed: { type: 'string', default: '1', description: 'planned synthesis speed' },
        measured: { type: 'string', description: 'actual produced duration; switches to measured fit' },
        'duration-scale': { type: 'string', description: 'observed voice calibration scale from an earlier synthesis' },
        fills: { type: 'string', description: 'with --measured: times this line was already generated again to fill its scene' },
      },
      run({ args }) {
        if (args.lines !== undefined) {
          if (args.text !== undefined || args.file !== undefined || args.target !== undefined || args.measured !== undefined || args.fills !== undefined) {
            throw new Error('--lines is a separate estimate from --text, --file, --target, --measured and --fills.');
          }
          printJson(preflightNarrationLines(jsonArg(args.lines, '--lines'), {
            speed: num(args.speed, 'speed'), durationScale: optNum(args['duration-scale']),
          }));
          return;
        }
        const sourceText = args.file ? readFileSync(String(args.file), 'utf8') : String(args.text ?? '');
        if (!sourceText.trim()) throw new Error('narration fit requires --text or --file');
        const targetSec = num(args.target, 'target');
        const measuredSec = optNum(args.measured);
        const fills = optNum(args.fills);
        if (args.fills !== undefined && (fills === undefined || !Number.isInteger(fills) || fills < 0)) throw new Error('--fills must be a whole number of 0 or more');
        if (measuredSec !== undefined) {
          const units = measureNarrationUnits(sourceText);
          printJson(assessMeasuredNarrationFit({ measuredSec, targetSec, units: units.units, unit: units.unit, fills }));
          return;
        }
        const estimate = estimateNarrationDuration(sourceText, num(args.speed, 'speed'));
        printJson({
          estimate,
          fit: assessEstimatedNarrationFit({
            estimate,
            targetSec,
            durationScale: optNum(args['duration-scale']),
          }),
        });
      },
    }),
  },
});

// --- canonical gate authorization -----------------------------------------

const gate = defineCommand({
  meta: { name: 'gate', description: 'Resolve one canonical review/approval transition.' },
  subCommands: {
    transition: defineCommand({
      meta: { name: 'transition', description: 'Map explicit user authority and artifact state to one next action.' },
      args: {
        line: { type: 'string', default: 'unknown', description: 'compose | auto | generate | edit' },
        artifact: { type: 'string', default: 'unknown', description: 'composition | production' },
        gate: { type: 'string', default: 'none', description: 'gate_a | gate_b | gate_c | preview | gate_d' },
        decision: { type: 'string', default: 'none', description: 'approve | revise | none' },
        origin: { type: 'string', default: 'unknown', description: 'user | model | unknown; authority for a signed plan revision' },
        scope: { type: 'string', default: 'unknown', description: 'visual_only | gate_b_payload | none | unknown' },
        recovery: { type: 'string', default: 'unknown', description: 'available | not_available | unknown' },
        'recovery-decision': { type: 'string', default: 'none', description: 'legacy input only: new_visual_revision | pause | none; never emit a new recovery form' },
        'artifact-state': { type: 'string', default: 'unknown', description: 'new | unchanged | changed | unknown' },
        'approval-status': { type: 'string', default: 'unknown', description: 'none | pending | approved | unknown' },
        'error-code': { type: 'string', default: '' },
      },
      run({ args }) {
        printJson(resolveGateTransition({
          line: String(args.line) as GateTransitionInput['line'],
          artifact: String(args.artifact) as GateTransitionInput['artifact'],
          gate: String(args.gate) as GateTransitionInput['gate'],
          decision: String(args.decision) as GateTransitionInput['decision'],
          origin: String(args.origin) as GateTransitionInput['origin'],
          scope: String(args.scope) as GateTransitionInput['scope'],
          recovery: String(args.recovery) as GateTransitionInput['recovery'],
          recoveryDecision: String(args['recovery-decision']) as GateTransitionInput['recoveryDecision'],
          artifactState: String(args['artifact-state']) as GateTransitionInput['artifactState'],
          approvalStatus: String(args['approval-status']) as GateTransitionInput['approvalStatus'],
          errorCode: String(args['error-code']),
        }));
      },
    }),
  },
});

// --- skills ----------------------------------------------------------------

const skills = defineCommand({
  meta: { name: 'skills', description: 'List or install the video skill pack.' },
  args: {
    install: { type: 'boolean', description: 'install the skill pack instead of listing' },
    target: { type: 'string', default: 'claude', description: 'claude | codex' },
    scope: { type: 'string', default: 'user', description: 'user | repo' },
    dir: { type: 'string', description: 'override install directory' },
  },
  run({ args }) {
    if (args.install) {
      const r = installSkills(String(args.target) as InstallTarget, String(args.scope) as InstallScope, args.dir ? String(args.dir) : undefined);
      out(`Installed ${r.installed.length} skill(s) to ${r.dest}:`);
      for (const n of r.installed) out(`  - ${n}`);
      return;
    }
    for (const n of listSkills()) out(n);
  },
});

const skill = defineCommand({
  meta: { name: 'skill', description: 'Print one skill’s full instructions.' },
  args: { name: { type: 'positional', required: true } },
  run({ args }) {
    out(readSkill(String(args.name)));
  },
});

// --- BYO generation (uses the user's own provider keys) --------------------

const speak = defineCommand({
  meta: { name: 'speak', description: 'Synthesize narration to audio via your configured TTS provider.' },
  args: {
    text: { type: 'string', required: true },
    out: { type: 'string', required: true },
    language: { type: 'string', description: 'Approved narration language tag for the reusable receipt' },
    voice: { type: 'string' },
    model: { type: 'string' },
    format: { type: 'string' },
    speed: { type: 'string' },
  },
  async run({ args }) {
    printJson(
      await speech.speak({
        text: String(args.text),
        output: String(args.out),
        language: args.language ? String(args.language) : undefined,
        voice: args.voice ? String(args.voice) : undefined,
        model: args.model ? String(args.model) : undefined,
        format: args.format ? String(args.format) : undefined,
        speed: optNum(args.speed),
      }),
    );
  },
});

const speechCapabilities = defineCommand({
  meta: { name: 'speech-capabilities', description: 'Show the configured executable BYO narration profile without exposing secrets.' },
  args: {
    language: { type: 'string', description: 'narration language tag, such as zh-CN; adds how much a scene holds' },
  },
  run({ args }) {
    printJson(speech.capabilities(undefined, { language: args.language ? String(args.language) : undefined }));
  },
});

const imageCmd = defineCommand({
  meta: { name: 'image', description: 'Generate an image via your configured image provider (BYO key).' },
  args: {
    prompt: { type: 'string', required: true },
    out: { type: 'string', required: true },
    model: { type: 'string' },
    size: { type: 'string' },
    'reference-images': { type: 'string', description: 'comma-separated local reference image paths (Gemini, OpenRouter, ImagineArt or Orkas; max 4 across paths and URLs combined)' },
    'reference-image-urls': { type: 'string', description: 'comma-separated public reference image URLs (Gemini, OpenRouter, ImagineArt or Orkas; max 4 across paths and URLs combined)' },
    'reference-bindings': { type: 'string', description: 'JSON array of reference role/preservation bindings; zero-based index, local paths before URLs' },
    negative: { type: 'string', description: 'comma-separated concepts or artifacts to avoid' },
  },
  async run({ args }) {
    const referenceImageUrls = args['reference-image-urls']
      ? String(args['reference-image-urls']).split(',').map((value) => value.trim()).filter(Boolean)
      : undefined;
    const referenceImages = args['reference-images']
      ? String(args['reference-images']).split(',').map((value) => value.trim()).filter(Boolean)
      : undefined;
    const referenceBindings = args['reference-bindings']
      ? JSON.parse(String(args['reference-bindings'])) as image.ImageReferenceBinding[]
      : undefined;
    const negativePrompt = args.negative
      ? String(args.negative).split(',').map((value) => value.trim()).filter(Boolean)
      : undefined;
    printJson(await image.generateImage({
      prompt: String(args.prompt),
      output: String(args.out),
      model: args.model ? String(args.model) : undefined,
      size: args.size ? String(args.size) : undefined,
      reference_images: referenceImages,
      reference_image_urls: referenceImageUrls,
      reference_bindings: referenceBindings,
      negative_prompt: negativePrompt,
    }));
  },
});

const videoCmd = defineCommand({
  meta: { name: 'video', description: 'Generate or collect a video clip via your configured video provider (BYO key).' },
  args: {
    prompt: { type: 'string', description: 'Required for generation, quotes, and native task recovery.' },
    out: { type: 'string', description: 'Output path for generation or recovery.' },
    quote: { type: 'boolean', description: 'Get an Orkas video quote without generating.' },
    'quote-id': { type: 'string', description: 'Approved quote ID for an Orkas video request.' },
    'resume-task-id': { type: 'string', description: 'Collect a previously accepted task using its original provider. For legacy tasks, pass the ID and a new output without generation inputs.' },
    model: { type: 'string' },
    'first-frame-url': { type: 'string' },
    'last-frame-url': { type: 'string' },
    seed: { type: 'string' },
    'image-url': { type: 'string', description: 'public image URL for image-to-video' },
    'image-urls': { type: 'string', description: 'comma-separated public reference image URLs (model-specific limit)' },
    'video-urls': { type: 'string', description: 'comma-separated public source video URLs (model-specific limit)' },
    operation: { type: 'string', default: 'generate', description: 'Generate a clip, or edit with the source video first in --video-urls. First and last frames apply to generation.' },
    quality: { type: 'string', description: 'economy | balanced | quality (provider-neutral intent)' },
    ratio: { type: 'string', default: '16:9', description: '16:9 | 9:16 | 1:1 | 4:3 | 3:4 | 21:9' },
    duration: { type: 'string', default: '5', description: 'model-specific duration, -1 when automatic is supported' },
    resolution: { type: 'string', description: 'model-specific resolution' },
    'generate-audio': { type: 'boolean', description: 'request provider-generated audio when supported' },
  },
  async run({ args }) {
    const referenceImageUrls = args['image-urls']
      ? String(args['image-urls']).split(',').map((value) => value.trim()).filter(Boolean)
      : undefined;
    const referenceVideoUrls = args['video-urls']
      ? String(args['video-urls']).split(',').map((value) => value.trim()).filter(Boolean)
      : undefined;
    const request: Omit<video.VideoParams, 'output'> = {
      prompt: String(args.prompt ?? ''),
      model: args.model ? String(args.model) : undefined,
      image_url: args['image-url'] ? String(args['image-url']) : undefined,
      first_frame_url: args['first-frame-url'] ? String(args['first-frame-url']) : undefined,
      last_frame_url: args['last-frame-url'] ? String(args['last-frame-url']) : undefined,
      seed: optNum(args.seed),
      reference_image_urls: referenceImageUrls,
      reference_video_urls: referenceVideoUrls,
      operation: String(args.operation) as 'generate' | 'edit',
      quality: args.quality ? String(args.quality) as 'economy' | 'balanced' | 'quality' : undefined,
      ratio: String(args.ratio) as '16:9' | '9:16' | '1:1' | '4:3' | '3:4' | '21:9',
      duration: num(args.duration, 'duration'),
      resolution: args.resolution ? String(args.resolution) as '480p' | '720p' | '1080p' : undefined,
      generate_audio: args['generate-audio'] === undefined ? undefined : args['generate-audio'] !== false,
    };
    if (args.quote) {
      if (!request.prompt.trim()) throw new Error('Provide a video prompt to request a quote.');
      printJson(await video.estimateVideo(request));
      return;
    }
    if (!args.out) throw new Error('Pass --out to generate or recover a video.');
    printJson(await video.generateVideo({
      ...request, output: String(args.out), quote_id: args['quote-id'] ? String(args['quote-id']) : undefined,
    }, undefined, { resumeTaskId: args['resume-task-id'] }));
  },
});

const timeline = defineCommand({
  meta: { name: 'timeline', description: 'Prepare, inspect, render and deliver a scene-based manifest v3 production.' },
  subCommands: {
    storyboard: defineCommand({
      meta: { name: 'storyboard', description: 'Review shots in the browser. Confirm a displayed revision only after user approval.' },
      args: { production: { type: 'string', required: true }, 'video-id': { type: 'string' },
        'user-review': { type: 'boolean' }, confirm: { type: 'string' } },
      async run({ args }) {
        const result = await compositionTool.reviewStoryboard({ production: String(args.production), video_id: args['video-id'] ? String(args['video-id']) : undefined,
          user_review: args['user-review'] === true, confirm: args.confirm === undefined ? undefined : String(args.confirm) });
        if (result.ok) await autoOpenStudio(String(args.production));
        printJson(result);
        if (!result.ok) process.exitCode = 1;
      },
    }),
    'prepare': defineCommand({ meta: { name: 'prepare', description: 'Timeline prepare.' }, args: { production: { type: 'string', required: true }, 'video-id': { type: 'string', description: compositionTool.TIMELINE_VIDEO_ID_DESCRIPTION } }, async run({ args }) { const result = await compositionTool.prepareTimeline({ production: String(args.production), video_id: args['video-id'] ? String(args['video-id']) : undefined }); if (result.ok) await autoOpenStudio(String(args.production)); printJson(result); if ('ok' in result && !result.ok) process.exitCode = 1; } }),
    'status': defineCommand({ meta: { name: 'status', description: 'Timeline status.' }, args: { production: { type: 'string', required: true }, 'video-id': { type: 'string', description: compositionTool.TIMELINE_VIDEO_ID_DESCRIPTION } }, async run({ args }) { const result = await compositionTool.timelineStatus({ production: String(args.production), video_id: args['video-id'] ? String(args['video-id']) : undefined }); printJson(result); if ('ok' in result && !result.ok) process.exitCode = 1; } }),
    'check': defineCommand({ meta: { name: 'check', description: 'Timeline check.' }, args: { production: { type: 'string', required: true }, 'video-id': { type: 'string', description: compositionTool.TIMELINE_VIDEO_ID_DESCRIPTION } }, async run({ args }) { const result = await compositionTool.checkTimeline({ production: String(args.production), video_id: args['video-id'] ? String(args['video-id']) : undefined }); printJson(result); if ('ok' in result && !result.ok) process.exitCode = 1; } }),
    'snapshot': defineCommand({ meta: { name: 'snapshot', description: 'Timeline snapshot.' }, args: { production: { type: 'string', required: true }, 'video-id': { type: 'string', description: compositionTool.TIMELINE_VIDEO_ID_DESCRIPTION }, out: { type: 'string', required: true } }, async run({ args }) { const result = await compositionTool.snapshotTimeline({ production: String(args.production), video_id: args['video-id'] ? String(args['video-id']) : undefined, output: String(args.out) }); printJson(result); if ('ok' in result && !result.ok) process.exitCode = 1; } }),
    'render': defineCommand({ meta: { name: 'render', description: 'Timeline render.' }, args: { production: { type: 'string', required: true }, 'video-id': { type: 'string', description: compositionTool.TIMELINE_VIDEO_ID_DESCRIPTION }, out: { type: 'string', required: true }, quality: { type: 'string' } }, async run({ args }) { const result = await compositionTool.renderTimeline({ production: String(args.production), video_id: args['video-id'] ? String(args['video-id']) : undefined, output: String(args.out), quality: args.quality === 'draft' ? 'draft' : 'high', onProgress: (text: string) => process.stderr.write(text) }); if (result.ok) await autoOpenStudio(String(args.production)); printJson(result); if ('ok' in result && !result.ok) process.exitCode = 1; } }),
    'ship': defineCommand({ meta: { name: 'ship', description: 'Timeline ship.' }, args: { production: { type: 'string', required: true }, 'video-id': { type: 'string', description: compositionTool.TIMELINE_SHIP_VIDEO_ID_DESCRIPTION }, input: { type: 'string', required: true }, expect: { type: 'string', description: 'JSON expectations: durationSec is the requested duration in seconds, if known, and a difference is advisory, including with --video-id; aspect and audio for a file made without a timeline (captions is deprecated and ignored)' }, 'accept-findings': { type: 'string', description: 'JSON list of finding codes explicitly accepted by the user' }, 'accept-reason': { type: 'string' }, 'cut-to-beat': { type: 'boolean' }, reference: { type: 'string', description: 'Video this one was made from; delivery sets the two side by side and names the quarters that move much less' } }, async run({ args }) { const result = await compositionTool.shipTimeline({ production: String(args.production), video_id: args['video-id'] ? String(args['video-id']) : undefined, input: String(args.input), accept_findings: args['accept-findings'] ? JSON.parse(String(args['accept-findings'])) : undefined, accept_reason: args['accept-reason'] ? String(args['accept-reason']) : undefined, cut_to_beat: args['cut-to-beat'] === true, reference: args.reference ? String(args.reference) : undefined, expect: args.expect ? JSON.parse(String(args.expect)) : undefined }); if (result.ok) await autoOpenStudio(String(args.production)); printJson(result); if ('ok' in result && !result.ok) process.exitCode = 1; } }),
    'import': defineCommand({ meta: { name: 'import', description: 'Timeline import.' }, args: { production: { type: 'string', required: true }, 'video-id': { type: 'string' }, inputs: { type: 'string', required: true, description: 'JSON array of local file paths' } }, async run({ args }) { const result = await compositionTool.importTimelineAssets({ production: String(args.production), inputs: JSON.parse(String(args.inputs)) }); if (result.ok) await autoOpenStudio(String(args.production)); printJson(result); if ('ok' in result && !result.ok) process.exitCode = 1; } }),
  },
});

const main = defineCommand({
  meta: { name: 'ovs', description: 'OrkasVideoStudio — drive video compose/edit/generate from your coding agent.' },
  subCommands: {
    doctor,
    studio,
    draft,
    render,
    lint,
    check,
    inspect,
    snapshot,
    composition,
    timeline,
    edit: edit_,
    transcribe,
    silence,
    scenes,
    quality,
    phrases,
    beats,
    activity,
    plan,
    narration,
    gate,
    skills,
    skill,
    speak,
    'speech-capabilities': speechCapabilities,
    image: imageCmd,
    'image-prepare': defineCommand({
      meta: { name: 'image-prepare', description: 'Inspect or crop/resize/pad a local image without a model call.' },
      args: {
        project: { type: 'string', required: true },
        'request-file': { type: 'string' },
        'request-json': { type: 'string' },
      },
      async run({ args }) {
        const result = await image.prepareImage({ project: String(args.project), request_file: args['request-file'] ? String(args['request-file']) : undefined, request: args['request-json'] === undefined ? undefined : JSON.parse(String(args['request-json'])) });
        printJson(result);
        if (!result.ok) process.exitCode = 1;
      },
    }),
    'video-models': defineCommand({ meta: { name: 'video-models', description: 'List configured video capabilities. Orkas, OpenRouter and ImagineArt use live catalogs without generating.' }, async run() { printJson(await video.models()); } }),
    'video-params': defineCommand({ meta: { name: 'video-params', description: 'Compare wanted and representable native video settings without generating.' }, args: { request: { type: 'string', required: true, description: 'JSON VideoParameterInput' } }, run({ args }) { printJson(video.parameters(JSON.parse(String(args.request)))); } }),
    video: videoCmd,
  },
});

runMain(main);
