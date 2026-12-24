import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { deriveVideoTimeline, editableManifest, type EditableVideoManifest, type VideoScene } from './timeline-v3.js';

const words = z.string().max(1600);
const row = z.object({
  id: z.string().min(1).max(200), action: words, camera: words, purpose: words, scene: words, sound: words,
  start: words, end: words, feedback: words, screen: words, line: words,
  join: z.enum(['cut', 'match', 'action', 'sound', 'occlusion', 'reset']),
  need: z.enum(['edit', 'graphics', 'motion', 'still']), locked: z.boolean(),
  frames: z.number().int().positive().max(36000),
  transition_frames: z.number().int().nonnegative().max(36000),
}).strict().partial().required({ id: true });
const edits = z.array(row).min(1).max(300);

export function storyboardState(cut: EditableVideoManifest, receipt: { requested?: boolean; confirmed?: string }, delivered: boolean) {
  const timeline = deriveVideoTimeline(cut);
  const revision = createHash('sha256').update(JSON.stringify(cut)).digest('hex');
  const approved = receipt.confirmed === revision && !receipt.requested;
  const known = delivered || !!receipt.confirmed;
  const large = cut.schema_version === 4 && (timeline.scenes.length > 15 || timeline.totalFrames > timeline.fps * 60);
  return {
    revision, approved, required: !!receipt.requested || (large && !known),
    fps: timeline.fps, pending: cut.scenes.filter(s => s.design?.pending).map(s => s.id),
  };
}

export function storyboardShots(cut: EditableVideoManifest) {
  const timeline = deriveVideoTimeline(cut);
  return cut.scenes.map((scene, i) => {
    const title = scene.text?.screen ?? scene.text?.title;
    const { action, camera, scene: setting, purpose, sound, start, end, feedback, join, need,
      locked, pending, transition_frames, dialogue, dialogue_line, screen_summary } = scene.design ?? {};
    return {
      id: scene.id, frames: timeline.scenes[i].frameCount, action, camera, scene: setting, purpose,
      sound, start, end, feedback, join, need, locked, pending, transition_frames,
      screen: title && 'value' in title ? title.value : screen_summary,
      line: dialogue ? dialogue_line : scene.narration?.text,
      source: scene.clips?.find(c => c.at === undefined)?.asset,
    };
  });
}

// Shared by ordinary canvas actions and storyboard edits. A lock also fixes
// a shot's timeline position, including cuts made before it.
export function preservesLocks(before: EditableVideoManifest, after: EditableVideoManifest) {
  const old = deriveVideoTimeline(before), next = deriveVideoTimeline(after);
  return before.scenes.every((scene, index) => {
    if (!scene.design?.locked) return true;
    const changed = after.scenes[index];
    if (!changed || next.scenes[index].startFrame !== old.scenes[index].startFrame) return false;
    return isDeepStrictEqual(scene, changed) || isDeepStrictEqual(changed, {
      ...scene, design: { ...scene.design, locked: false },
    });
  });
}

export function reviseStoryboard(before: EditableVideoManifest, input: unknown): EditableVideoManifest | null {
  const parsed = edits.safeParse(input);
  if (!parsed.success || new Set(parsed.data.map(r => r.id)).size !== parsed.data.length) return null;
  const cut = structuredClone(before);
  cut.schema_version = 4;
  const byId = new Map(cut.scenes.map((s, i) => [s.id, i]));
  for (const change of parsed.data) {
    const { id, frames, line, screen, ...notes } = change;
    const index = byId.get(id);
    if (index === undefined || Object.keys(change).length < 2) return null;
    const scene = cut.scenes[index];
    if (scene.design?.locked && !(change.locked === false && Object.keys(change).length === 2)) return null;
    if (frames !== undefined) {
      const clips = scene.clips ?? [];
      if (cut.absolute_page || clips.length > 1 || clips[0]?.at !== undefined) return null;
      if (clips.length) clips[0].dur = frames / cut.canvas.fps;
      else scene.duration = frames / cut.canvas.fps;
    }
    const design: NonNullable<VideoScene['design']> = { ...scene.design, ...notes };
    if (notes.join !== undefined && notes.join !== 'match') delete design.align;
    if (notes.join && !['match', 'action', 'occlusion'].includes(notes.join)) delete design.carry;
    if (['action', 'camera', 'scene', 'start', 'end', 'join', 'need'].some(k => k in notes)) delete design.framing;
    if (screen !== undefined) {
      const slot = scene.text?.screen ?? scene.text?.title;
      if (slot && 'value' in slot) slot.value = screen;
      else design.screen_summary = screen;
    }
    if (line !== undefined) {
      if (design.dialogue) design.dialogue_line = line;
      else if (line.trim()) scene.narration = { ...scene.narration, text: line.trim() };
      else if (!scene.narration?.asset) delete scene.narration;
      else return null;
    }
    scene.design = design;
  }
  const times = deriveVideoTimeline(cut);
  if (times.totalFrames > times.fps * 600 || !preservesLocks(before, cut)) return null;
  for (const { id, transition_frames: frames } of parsed.data) {
    const i = byId.get(id)!;
    if (frames !== undefined && (!i || cut.scenes[i - 1].design?.locked ||
        frames > Math.min(times.scenes[i - 1].frameCount, times.scenes[i].frameCount))) return null;
  }
  return editableManifest(cut);
}
