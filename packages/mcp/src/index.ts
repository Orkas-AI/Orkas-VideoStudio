#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  doctor as runDoctor,
  summarizeEdl,
  assessDelivery,
  rankTakes,
  estimateNarrationDuration,
  preflightNarrationLines, MAX_NARRATION_PREFLIGHT_LINES, MAX_NARRATION_PREFLIGHT_CHARS,
  assessEstimatedNarrationFit,
  assessMeasuredNarrationFit,
  measureNarrationUnits,
  resolveGateTransition,
} from '@orkas/video-studio-core';
import type { VideoEdl } from '@orkas/video-studio-core';
import { edit, render as renderTool, composition as compositionTool, analyze, speech, image, video, verifyProductionDelivery, collectProducedSec, validatePlanWithProvider, storyboardTimingFile, autoOpenStudio, createClaudeChannelBridge } from '@orkas/video-studio-tools';
import type { EditProgressEvent } from '@orkas/video-studio-tools';
import { listSkills, readSkill } from './skills.js';

interface ToolReturn {
  // The MCP SDK's CallToolResult carries an open index signature; mirror it so
  // our result objects are structurally assignable to the tool callback return.
  [x: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

/** Run a producer, formatting its result (or error) as MCP text content. */
async function format(p: Promise<unknown> | unknown, production?: string): Promise<ToolReturn> {
  try {
    const r = await p;
    if (production && r && typeof r === 'object' && 'ok' in r && r.ok === true) { await channelReady.catch(() => {}); await autoOpenStudio(production); }
    const text = typeof r === 'string' ? r : JSON.stringify(r, null, 2);
    return { content: [{ type: 'text', text }] };
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
  }
}

const readPlan = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));
const toStderr = (c: string) => process.stderr.write(c); // never write progress to stdout (the protocol channel)
// ffmpeg progress → one JSON line per event on stderr (stdout is the MCP channel).
const editProgress = { onProgress: (e: EditProgressEvent) => toStderr(JSON.stringify(e) + '\n') };

// This only declares a channel when the operator explicitly configured one.
// Claude's interactive channel consent and organization policy still apply.
const channelEnabled = process.argv.slice(2).includes('--claude-channel');
const server = new McpServer({ name: 'orkas-video-studio', version: JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version },
  channelEnabled ? { capabilities: { experimental: { 'claude/channel': {} } } } : {});
let channel: Awaited<ReturnType<typeof createClaudeChannelBridge>> | undefined;
let channelReady: Promise<void> = Promise.resolve();
let channelClosed = false;
if (channelEnabled) {
  server.server.oninitialized = () => {
    channelReady = (async () => {
      channel = await createClaudeChannelBridge(async event => {
        if (channelClosed) throw new Error('Channel closed');
        await server.server.notification({ method: 'notifications/claude/channel', params: event });
      }, process.env.OVS_CONVERSATION_FILE);
      if (channelClosed) await channel.close();
      else process.env.OVS_CONVERSATION_FILE = channel.file;
    })();
    void channelReady.catch(() => process.stderr.write('Original conversation channel could not connect. Local video editing remains available.\n'));
  };
  const closeChannel = () => { channelClosed = true; void channel?.close(); };
  server.server.onclose = closeChannel;
  process.once('SIGTERM', () => { closeChannel(); void server.close(); });
  process.once('SIGINT', () => { closeChannel(); void server.close(); });
}


server.tool('narration_timing', 'Read-only segment timing estimates; crowded segments are advisory.', { input: z.string() }, ({ input }) => format(storyboardTimingFile(input)));
server.tool('image_prepare', 'Inspect or prepare a local image, preserving its source and existing outputs.', { project: z.string(), request: z.unknown().optional(), request_file: z.string().optional() }, (params) => format(image.prepareImage(params)));
server.tool('analyze_phrases', 'Read transcript phrases at measured pauses.', { input: z.string(), transcript: z.string(), break_sec: z.number().optional(), noise_db: z.number().optional() }, (p) => format(analyze.phrases(p, editProgress)));
server.tool('analyze_beats', 'Measure beats, tempo and cut offsets in up to 600 seconds of sound.', { input: z.string(), fps: z.number().optional() }, (p) => format(analyze.beats(p, editProgress)));
server.tool('analyze_activity', 'Measure region motion and propose framing turns for review.', { input: z.string(), regions: z.unknown(), window_sec: z.number().optional(), lead_ratio: z.number().optional(), min_turn_sec: z.number().optional() }, (p) => format(analyze.activity(p, editProgress)));

// --- environment -----------------------------------------------------------
server.tool('ovs_doctor', 'Check that Node.js 22+ and ffmpeg/ffprobe are available.', {}, () => format(runDoctor()));

// --- compose / render ------------------------------------------------------
server.tool(
  'render',
  'Render a HyperFrames composition directory to a video file.',
  { project: z.string(), out: z.string(), quality: z.enum(['draft', 'high']).optional() },
  ({ project, out, quality }) => format(renderTool.render({ project, output: out, quality, onProgress: toStderr })),
);
server.tool(
  'draft',
  'Run the VideoStudio draft gate for a composition, using HyperFrames as the render backend.',
  {
    project: z.string(),
    out: z.string(),
    quality: z.enum(['draft', 'high']).optional(),
    report_path: z.string().optional(),
    findings_path: z.string().optional(),
    frame_evidence_dir: z.string().optional(),
  },
  ({ project, out, quality, report_path, findings_path, frame_evidence_dir }) =>
    format(renderTool.draft({
      project,
      output: out,
      quality,
      reportPath: report_path,
      findingsPath: findings_path,
      frameEvidenceDir: frame_evidence_dir,
      onProgress: toStderr,
    })),
);
server.tool('lint', 'Structural QA of a composition.', { project: z.string() }, ({ project }) => format(renderTool.lint(project)));
server.tool('check', 'Final browser/runtime/layout QA of a composition; includes lint.', { project: z.string() }, ({ project }) => format(renderTool.check(project)));
server.tool('inspect', 'Deprecated compatibility alias for check.', { project: z.string() }, ({ project }) => format(renderTool.check(project)));
server.tool(
  'snapshot',
  'Capture whole-composition preview frames, or selected scenes for authoring evidence only.',
  { project: z.string(), out: z.string(), scene_ids: z.array(z.string()).min(1).max(4).optional() },
  ({ project, out, scene_ids }) => format(renderTool.snapshot({ project, output: out, sceneIds: scene_ids })),
);
server.tool('composition_prepare', 'Create a HyperFrames scaffold from composition-manifest.json without overwriting authored HTML.', { project: z.string() }, ({ project }) => format(compositionTool.prepareComposition(project), project));
server.tool('composition_reconcile', 'Apply manifest timing/audio metadata while preserving authored visual content.', { project: z.string() }, ({ project }) => format(compositionTool.reconcileComposition(project), project));

server.tool('timeline_storyboard', 'Review shots in the browser. Confirm a displayed revision only after user approval.', {
  production: z.string(), video_id: z.string().optional(), user_review: z.boolean().optional(),
  confirm: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}, p => format(compositionTool.reviewStoryboard(p), p.production));
server.tool('timeline_prepare', 'Timeline prepare.', { production: z.string(), video_id: z.string().optional().describe(compositionTool.TIMELINE_VIDEO_ID_DESCRIPTION) }, (p) => format(compositionTool.prepareTimeline(p), p.production));
server.tool('timeline_status', 'Timeline status.', { production: z.string(), video_id: z.string().optional().describe(compositionTool.TIMELINE_VIDEO_ID_DESCRIPTION) }, (p) => format(compositionTool.timelineStatus(p)));
server.tool('timeline_check', 'Timeline check.', { production: z.string(), video_id: z.string().optional().describe(compositionTool.TIMELINE_VIDEO_ID_DESCRIPTION) }, (p) => format(compositionTool.checkTimeline(p)));
server.tool('timeline_snapshot', 'Timeline snapshot.', { production: z.string(), video_id: z.string().optional().describe(compositionTool.TIMELINE_VIDEO_ID_DESCRIPTION), output: z.string() }, (p) => format(compositionTool.snapshotTimeline(p)));
server.tool('timeline_render', 'Timeline render.', { production: z.string(), video_id: z.string().optional().describe(compositionTool.TIMELINE_VIDEO_ID_DESCRIPTION), output: z.string(), quality: z.enum(['draft', 'high']).optional() }, (p) => format(compositionTool.renderTimeline(p), p.production));
server.tool('timeline_ship', 'Timeline ship.', { production: z.string(), video_id: z.string().optional().describe(compositionTool.TIMELINE_SHIP_VIDEO_ID_DESCRIPTION), input: z.string(), accept_findings: z.array(z.string()).max(32).optional(), accept_reason: z.string().optional(), cut_to_beat: z.boolean().optional(), reference: z.string().optional().describe('Video this one was made from; delivery sets the two side by side and names the quarters that move much less'), expect: z.object({ durationSec: z.number().positive().optional().describe('Requested duration in seconds, if known. A difference is advisory, including when video_id is set.'), aspect: z.string().optional(), audio: z.boolean().optional(), captions: z.boolean().optional().describe('Deprecated and ignored: burned captions cannot be read from the container') }).strict().optional() }, (p) => format(compositionTool.shipTimeline(p), p.production));
server.tool('timeline_import', 'Timeline import.', { production: z.string(), video_id: z.string().optional(), inputs: z.array(z.string()).min(1).max(100) }, (p) => format(compositionTool.importTimelineAssets(p), p.production));

// --- edit (ffmpeg) ---------------------------------------------------------
server.tool('edit_probe', 'Probe duration/resolution/fps/audio.', { input: z.string() }, ({ input }) => format(edit.probeInput(input)));
server.tool(
  'edit_trim',
  'Cut [start, start+duration] (or [start, end]) into a new clip.',
  { input: z.string(), start_sec: z.number(), duration_sec: z.number().optional(), end_sec: z.number().optional(), output: z.string() },
  (a) => format(edit.trim(a, editProgress)),
);
server.tool('edit_concat', 'Join clips and keep audio across silent and narrated parts.', { inputs: z.array(z.string()), output: z.string() }, ({ inputs, output }) => format(edit.concat(inputs, output, editProgress)));
server.tool(
  'edit_reframe',
  'Fit a clip to an aspect ratio or explicit canvas while keeping its timeline and audio.',
  {
    input: z.string(), output: z.string(), aspect: z.string().optional(),
    width: z.number().optional(), height: z.number().optional(),
    mode: z.enum(['pad', 'crop', 'blur']).optional(),
    focus_x: z.number().optional(), focus_y: z.number().optional(), pad_color: z.string().optional(),
    plan: z.unknown().optional(),
  },
  (a) => format(edit.reframe(a, editProgress)),
);
server.tool('edit_cutaways', 'Insert timed stills over a recording, retaining speech.', {
  input: z.string(), output: z.string(), srt: z.string().optional(), audio: z.string().optional(),
  inserts: z.array(z.object({ path: z.string(), start: z.number(), end: z.number() })).min(1).max(64),
}, p => format(edit.cutaways(p, editProgress)));
server.tool('edit_burnsubs', 'Burn captions, optionally covering a measured band of old captions.', { input: z.string(), srt: z.string(), output: z.string(), cover: z.object({ top: z.number(), bottom: z.number() }).optional() }, ({ input, srt, output, cover }) => format(edit.burnsubs(input, srt, output, { ...editProgress, cover })));
server.tool(
  'edit_captions',
  'Write an .srt of the words said in a finished cut from its word-level transcript: short phrases in step with the speech, each line fitting the frame; optional highlighted terms, corrected words and headings at the top. Burn it with edit_burnsubs.',
  {
    input: z.string(), transcript: z.string(), output: z.string(),
    emphasis: z.array(z.string()).optional().describe('Words or numbers to highlight wherever they are said'),
    fixes: z.record(z.string(), z.string()).optional().describe('What the transcript misheard, mapped to what was said'),
    headings: z.record(z.string(), z.string()).optional().describe('The words that bring a heading in, mapped to the heading shown at the top until the next'),
  },
  (a) => format(edit.captions(a, editProgress)),
);
server.tool(
  'edit_overlay',
  'Composite an overlay image/video at (x,y).',
  { base: z.string(), overlay: z.string(), x: z.number().optional(), y: z.number().optional(), output: z.string() },
  ({ base, overlay, x, y, output }) => format(edit.overlay(base, overlay, x ?? 0, y ?? 0, output, editProgress)),
);
server.tool('edit_extract_frame', 'Save a still frame at a timestamp.', { input: z.string(), at_sec: z.number(), output: z.string() }, ({ input, at_sec, output }) => format(edit.extractFrame(input, at_sec, output)));
server.tool('edit_loudness', 'Measure integrated loudness / true peak.', { input: z.string() }, ({ input }) => format(edit.loudness(input, editProgress)));
server.tool(
  'edit_normalize_loudness',
  'Normalize audio loudness and write a new media file.',
  { input: z.string(), output: z.string() },
  ({ input, output }) => format(edit.normalizeLoudness(input, output, editProgress)),
);
server.tool('edit_select', 'List measured phrases; execute only explicit IDs from the unchanged selection.', { input: z.string(), transcript: z.string(), keep: z.array(z.number().int()).optional(), selection_id: z.string().optional(), output: z.string().optional() }, a => format(edit.cutSelection(a, editProgress)));
server.tool(
  'edit_mix',
  'Lay timed audio segments onto a base video, then loudness-normalize.',
  {
    base: z.string(),
    segments: z.array(z.object({
      path: z.string(), start_sec: z.number(), volume: z.number().optional(), end_sec: z.number().optional(),
      caption: z.string().optional(), source_start: z.number().optional(), source_end: z.number().optional(),
    })).min(1).max(1000),
    fit_dub: z.boolean().optional(),
    cover: z.object({ top: z.number(), bottom: z.number() }).optional(),
    duck: z.boolean().optional(), narration: z.boolean().optional(),
    on_existing_audio: z.enum(['reject', 'mix', 'replace']).optional(),
    output: z.string(),
  },
  async a => {
    try {
      const result = await edit.mix(a, editProgress);
      return { ...await format(result), ...('ok' in result && !result.ok ? { isError: true } : {}) };
    } catch (error) { return format(Promise.reject(error)); }
  },
);
server.tool(
  'edit_trim_silence',
  'Drop silent gaps (deterministic auto-cut → tightened jump-cut); returns auditable evidence.',
  { input: z.string(), output: z.string(), noise_db: z.number().optional(), min_silence_sec: z.number().optional(), pad_sec: z.number().optional(), min_keep_sec: z.number().optional() },
  (a) => format(edit.trimSilence(a, editProgress)),
);
server.tool(
  'edit_remove_fillers',
  'Drop filler words ("um", "uh", …) using a word-level transcript JSON; returns evidence.',
  { input: z.string(), transcript: z.string(), output: z.string(), fillers: z.array(z.string()).optional(), pad_sec: z.number().optional(), min_keep_sec: z.number().optional() },
  (a) => format(edit.removeFillers(a, editProgress)),
);

// --- analyze ---------------------------------------------------------------
server.tool(
  'transcribe',
  'Transcribe speech to word-level timed segments (whisper.cpp), optionally writing transcript JSON.',
  { input: z.string(), model: z.string().optional(), language: z.string().optional(), transcript_path: z.string().optional() },
  ({ input, model, language, transcript_path }) => format(analyze.transcribe({ input, model, language, output: transcript_path })),
);
server.tool('silence', 'Detect silent spans.', { input: z.string(), noise_db: z.number().optional(), min_sec: z.number().optional() }, (a) => format(analyze.silence(a, editProgress)));
server.tool('scenes', 'Detect scene/shot boundaries → cut candidates (for reducing long footage).', { input: z.string(), threshold: z.number().optional() }, (a) => format(analyze.scenes(a, editProgress)));
server.tool(
  'quality',
  'Score footage quality (blur/exposure/black/freeze) → flags ("blurry"/"too_dark"/…) + a 0..1 score.',
  { input: z.string(), thresholds: z.object({ blur: z.number().optional(), darkBelow: z.number().optional(), brightAbove: z.number().optional() }).optional() },
  (a) => format(analyze.quality(a, editProgress)),
);

// --- plan IR ---------------------------------------------------------------
server.tool('plan_validate', 'Validate a plan.json (structure, promise consistency, and the configured video provider\'s limits).', { file: z.string() }, ({ file }) => format(validatePlanWithProvider(readPlan(file))));
server.tool('plan_summarize', 'Render a human-readable timeline of a plan.json.', { file: z.string() }, ({ file }) => format(summarizeEdl(readPlan(file) as VideoEdl)));
server.tool(
  'plan_promise_check',
  'Production-method-aware delivery guard. Direct generation checks readability; local assembly checks the complete plan contract. Set probe_produced to assess the REAL produced cut.',
  { file: z.string(), probe_produced: z.boolean().optional(), video: z.string().optional() },
  ({ file, probe_produced, video: deliveredVideo }) =>
    format(
      (async () => {
        const plan = readPlan(file) as VideoEdl;
        const producedSec = probe_produced ? await collectProducedSec(plan, file) : undefined;
        const a = assessDelivery(plan, producedSec ? { producedSec } : {});
        const delivery = deliveredVideo ? await verifyProductionDelivery(plan, file, deliveredVideo) : undefined;
        return { ...a, ...(producedSec ? { produced_sec: producedSec } : {}), ...(delivery ? { delivery, verdict: delivery.ok ? a.verdict : 'fail' } : {}) };
      })(),
    ),
);
server.tool(
  'plan_rank_takes',
  'De-duplicate repeated takes (same line recorded several times) and pick the best of each by quality.',
  { takes: z.array(z.object({ id: z.string(), text: z.string().optional(), quality_score: z.number().optional(), duration_sec: z.number().optional() })) },
  ({ takes }) => format(rankTakes(takes)),
);

server.tool(
  'narration_fit',
  'Check narration text against an immutable target duration before or after synthesis.',
  {
    text: z.string().optional(),
    target_sec: z.number().positive().optional(),
    lines: z.array(z.object({
      text: z.string().min(1).max(MAX_NARRATION_PREFLIGHT_CHARS),
      target_duration: z.number().positive(),
    })).min(1).max(MAX_NARRATION_PREFLIGHT_LINES).optional(),
    speed: z.number().positive().optional(),
    measured_sec: z.number().positive().optional(),
    duration_scale: z.number().positive().optional(),
    fills: z.number().int().min(0).optional(),
  },
  ({ text, target_sec, lines, speed, measured_sec, duration_scale, fills }) => format(Promise.resolve().then(() => {
    if (lines !== undefined) {
      if (text !== undefined || target_sec !== undefined || measured_sec !== undefined || fills !== undefined) {
        throw new Error('lines preflights estimates independently of single-line fields.');
      }
      return preflightNarrationLines(lines, { speed, durationScale: duration_scale });
    }
    if (!text?.trim() || target_sec === undefined) throw new Error('Provide text and target_sec for a single line.');
    if (measured_sec !== undefined) {
      const units = measureNarrationUnits(text);
      return assessMeasuredNarrationFit({ measuredSec: measured_sec, targetSec: target_sec, units: units.units, unit: units.unit, fills });
    }
    const estimate = estimateNarrationDuration(text, speed);
    return { estimate, fit: assessEstimatedNarrationFit({ estimate, targetSec: target_sec, durationScale: duration_scale }) };
  })),
);

server.tool(
  'gate_transition',
  'Resolve the single canonical review/approval transition without performing it.',
  {
    line: z.enum(['unknown', 'compose', 'auto', 'generate', 'edit']).optional(),
    artifact: z.enum(['unknown', 'composition', 'production']).optional(),
    gate: z.enum(['none', 'gate_a', 'gate_b', 'gate_c', 'preview', 'gate_d']).optional(),
    decision: z.enum(['none', 'approve', 'revise']).optional(),
    origin: z.enum(['user', 'model', 'unknown']).optional(),
    scope: z.enum(['unknown', 'none', 'visual_only', 'gate_b_payload']).optional(),
    recovery: z.enum(['unknown', 'available', 'not_available']).optional(),
    recoveryDecision: z.enum(['none', 'new_visual_revision', 'pause']).optional(),
    artifactState: z.enum(['unknown', 'new', 'unchanged', 'changed']).optional(),
    approvalStatus: z.enum(['unknown', 'none', 'pending', 'approved']).optional(),
    errorCode: z.string().optional(),
  },
  (input) => format(resolveGateTransition(input)),
);

// --- BYO generation --------------------------------------------------------
server.tool(
  'speech_capabilities',
  'Show the configured executable BYO narration profile without exposing secrets.',
  { language: z.string().optional() },
  ({ language }) => format(speech.capabilities(undefined, { language })),
);
server.tool('video_models', 'List configured video capabilities. Orkas, OpenRouter and ImagineArt use live catalogs without generating.', {}, () => format(video.models()));
server.tool('video_params', 'Compare desired and native video settings without generating.', { request: z.object({ duration: z.number().optional(), resolution: z.string().optional(), ratio: z.string().optional(), generateAudio: z.boolean().optional(), seed: z.number().optional(), operation: z.enum(['generate', 'edit']).optional(), firstFrameUrl: z.string().optional(), lastFrameUrl: z.string().optional(), referenceImageUrls: z.array(z.string()).max(30).optional(), referenceVideoUrls: z.array(z.string()).max(10).optional() }) }, a => format(video.parameters(a.request)));
server.tool(
  'speak',
  'Synthesize narration to an audio file via the configured BYO TTS provider.',
  { text: z.string(), output: z.string(), language: z.string().optional(), voice: z.string().optional(), model: z.string().optional(), format: z.string().optional(), speed: z.number().optional() },
  (a) => format(speech.speak(a)),
);
server.tool(
  'image',
  'Generate an image via the configured BYO provider.',
  {
    prompt: z.string(),
    output: z.string(),
    model: z.string().optional(),
    size: z.string().optional(),
    reference_images: z.array(z.string()).max(4).optional().describe('Local reference image paths. Max 4 across paths and URLs combined.'),
    reference_image_urls: z.array(z.string()).max(4).optional().describe('Public reference image URLs. Max 4 across paths and URLs combined.'),
    reference_bindings: z.array(z.object({
      index: z.number().int().nonnegative().describe('Zero-based; local paths come before URLs.'),
      role: z.enum(['style', 'identity', 'composition', 'structure', 'content', 'mask', 'edit_source']),
      strength: z.number().min(0).max(1).optional(),
      preserve: z.array(z.string()).optional(),
      may_change: z.array(z.string()).optional(),
      region: z.string().optional(),
    })).optional(),
    negative_prompt: z.array(z.string()).optional(),
  },
  (a) => format(image.generateImage(a)),
);
const videoRequestFields = {
  prompt: z.string(),
  model: z.string().optional(),
  image_url: z.string().optional(),
  first_frame_url: z.string().optional(),
  last_frame_url: z.string().optional(),
  seed: z.number().int().optional(),
  reference_image_urls: z.array(z.string()).max(30).optional(),
  reference_video_urls: z.array(z.string()).max(10).optional(),
  operation: z.enum(['generate', 'edit']).optional().describe('Edit requires a supported source video first in reference_video_urls. First and last frames apply to generation.'),
  quality: z.enum(['economy', 'balanced', 'quality']).optional(),
  ratio: z.enum(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', 'adaptive']).optional(),
  duration: z.number().finite().min(-1).max(30).optional(),
  resolution: z.enum(['360p', '480p', '540p', '720p', '768p', '1080p', '2k', '4k']).optional(),
  generate_audio: z.boolean().optional(),
};
server.tool(
  'video_quote',
  'Get an Orkas video quote without generating. Confirm the estimated cost before passing its quote_id and model to video.',
  videoRequestFields,
  (params) => format(video.estimateVideo(params)),
);
server.tool(
  'video',
  'Generate or collect a video clip via the configured BYO provider.',
  {
    ...videoRequestFields,
    prompt: z.string().optional().describe('Required for generation and native task recovery.'),
    output: z.string(),
    quote_id: z.string().optional().describe('Approved quote ID for an Orkas video request.'),
    resume_task_id: z.string().optional().describe('Collect a previously accepted task using its original provider. For legacy tasks, pass the ID and a new output without generation inputs.'),
  },
  ({ prompt, resume_task_id, ...params }) => format(video.generateVideo({ ...params, prompt: prompt ?? '' }, undefined, { resumeTaskId: resume_task_id })),
);

// --- skills ----------------------------------------------------------------
server.tool('list_skills', 'List the available video skills.', {}, () => format(listSkills()));
server.tool('get_skill', 'Print one skill’s full instructions.', { name: z.string() }, ({ name }) => format(readSkill(name)));

await server.connect(new StdioServerTransport());
