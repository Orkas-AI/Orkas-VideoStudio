import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const read = (name: string) => readFileSync(join(root, name, 'SKILL.md'), 'utf8');
function docs(dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(d => d.isDirectory() ? docs(join(dir, d.name)) : d.name.endsWith('.md') ? [join(dir, d.name)] : []);
}
describe('portable current production guidance', () => {
  it('starts with the current workflow and preserves script-only and long-production endpoints', () => {
    const main = read('video-studio');
    expect(main).toContain('Script or storyboard only');
    expect(main).toContain('Do not generate media');
    expect(main).toContain('2 minutes');
    expect(main).toMatch(/over 60 seconds or (?:over )?15 shots/i);
    expect(main).toContain('ovs timeline storyboard');
    // 2026-11-24: "a video that must follow an exact script shows the script first" stopped short
    // videos made from the user's own script; only a script the Agent writes for a long one is shown.
    expect(main).toContain('If it must follow a script you write word for word, show that script first instead. A script the user gave is theirs: make it as written, without showing it back.');
    expect(main).not.toContain('must follow an exact script shows the script first');
    expect(main).toContain('ovs timeline ship');
    expect(main).toContain('Do not present a plan or preview for approval');
    expect(readFileSync(join(root, '../../AGENTS.md'), 'utf8')).toContain('video-studio');
  });
  it('keeps a representative sample editable and checks the requested effects before approval', () => {
    const main = read('video-studio');
    const sample = main.split('## Finished video')[1].split('## Choose the production route')[0].replace(/\s+/g, ' ');
    expect(sample).toMatch(/before shipping[^.]*editable production/i);
    expect(sample).toMatch(/before asking for approval[^.]*exported sample[^.]*cutaways[^.]*caption[^.]*pace/i);
    expect(sample).toMatch(/once the user agrees[^.]*same production[^.]*extend/i);
    const route = main.split('## Choose the production route')[1].split('## Material')[0].replace(/\s+/g, ' ');
    expect(route).toMatch(/long video[^.]*timed[^.]*pictures[^.]*editable timeline/i);
    expect(route).toMatch(/simple[^.]*direct edit/i);
    expect(route).toContain('[audio](references/audio.md)');
    const edit = read('stage-edit').split('## Long-video sample continuation')[1]?.split('## Rules')[0] ?? '';
    expect(edit).toMatch(/before shipping[^.]*`edit-recipe\.md`/i);
    for (const item of ['source', 'inserted assets', 'time ranges', 'caption', 'mix settings', 'executed']) expect(edit).toContain(item);
    expect(edit.replace(/\s+/g, ' ')).toMatch(/older sample[^.]*no recipe[^.]*recover/i);
  });
  it('guides procedural explainers and recurring subjects through the public production routes', () => {
    const ref = (skill: string, name: string) => readFileSync(join(root, skill, 'references', name), 'utf8').replace(/\s+/g, ' ');
    const explainer = ref('video-craft', 'explainer.md');
    expect(explainer).toMatch(/each key step[^.]*object[^.]*action[^.]*result/i);
    expect(explainer).toMatch(/one complete step[^.]*sample[^.]*full video/i);
    expect(explainer).toMatch(/continuous take[^.]*narration track/i);
    expect(explainer).toMatch(/visuals and captions[^.]*measured speech timing/i);
    const material = read('video-studio').split('## Material')[1].split('## Make')[0].replace(/\s+/g, ' ');
    expect(material).toMatch(/`cast\.md`[^.]*before pricing/i);
    expect(material).toMatch(/look line verbatim[^.]*matching key images[^.]*`--image-urls`[^.]*`reference_image_urls`/i);
    const story = ref('video-craft', 'short-film.md');
    expect(story).toMatch(/existing `cast\.md`[^.]*read that sheet/i);
    expect(story).toMatch(/reuse the recorded look line verbatim and its key image/i);
    expect(story).toMatch(/appearance changes[^.]*user[^.]*storyboard/i);
    expect(story).toContain('`--first-frame-url`');
    expect(story).toContain('`first_frame_url`');
    expect(ref('video-studio', 'audio.md')).toMatch(/ordinary non-ad[^.]*reuse[^.]*licensed[^.]*free/i);
  });
  it('keeps metered access authority explicit and never treats keys as permission', () => {
    const budget = readFileSync(join(root, 'video-studio/references/generation.md'), 'utf8');
    for (const field of ['provider', 'model', 'purpose', 'request', 'retry', 'cost']) expect(budget).toContain(field);
    expect(budget).toContain('Credentials are not spending authority');
    expect(read('video-studio')).toContain('specific alternative');
  });
  it('teaches the real timeline, per-line speech and cheapest local revisions', () => {
    const timeline = readFileSync(join(root, 'video-studio/references/timeline.md'), 'utf8');
    expect(timeline).toContain('schema_version'); expect(timeline).toContain('data-slot');
    for (const op of ['prepare', 'check', 'snapshot', 'render', 'ship', 'import']) expect(timeline).toContain(`ovs timeline ${op}`);
    const edit = read('stage-edit');
    for (const op of ['ovs edit extract-frame', 'ovs edit normalize-loudness', 'ovs narration fit', 'ovs speech-capabilities', '--on-existing-audio replace', '--narration']) expect(edit).toContain(op);
    expect(read('stage-decide')).toContain('ovs edit select');
    expect(read('stage-decide')).toContain('selection-id');
  });
  it('captions a recording from its transcript and revises only the narration that changed', () => {
    const flat = (name: string) => readFileSync(join(root, name), 'utf8').replace(/\s+/g, ' ');
    // 2026-11-24: a talk to camera with a few misheard words stopped three turns asking for the script.
    expect(read('video-studio')).toContain('The words spoken in a recording are not such a fact: caption them from the transcript, which is not inventing them, and name in your reply any you were unsure of.');
    expect(flat('stage-edit/references/transcript-and-screen-grounded-editing.md')).toContain('With neither, correct what the sentence around a word makes plain (坑 heard as 康) and keep the rest as heard; do not stop to ask the user for a script.');
    // 2026-11-25: a recap revision remixed the last delivery, so the replaced voice was still heard.
    expect(flat('video-craft/references/commentary.md')).toMatch(/before adding narration[^.]*`render\/pre-narration\.mp4`/);
    const edit = read('stage-edit').replace(/\s+/g, ' ');
    expect(edit).toMatch(/narration-only recap revision[^.]*pre-narration cut[^.]*original dialogue/i);
    expect(edit).toMatch(/reuse unchanged voice files at their existing offsets[^.]*replace only the changed/i);
    // 2026-11-23: an ad's price correction revoices only the changed words, on a whole-video narration track.
    expect(flat('video-studio/references/audio.md')).toContain('For a change to specific words, such as a price, start from the saved script and replace only those words.');
    expect(flat('video-studio/references/timeline.md')).toContain('{ "kind": "narration", "asset": "voice-all", "volume": 1 }');
  });
  // Four of six talk-to-camera runs lost on captions each run wrote by script (words rewritten, a
  // sentence at once, a line off the frame). Spoken words go through `ovs edit captions`.
  it('captions spoken words with the captions op and other text with a written subtitle file', () => {
    const edit = read('stage-edit');
    expect(edit).toContain('Other ops: `captions`, `burnsubs`');
    expect(edit).toContain('To caption what someone says in the video, transcribe the finished cut with `ovs transcribe render/cut.mp4 --out subs/cut.transcript.json` and run `ovs edit captions render/cut.mp4 --transcript subs/cut.transcript.json --out subs/captions.srt`, then `burnsubs` that file. It writes the words as heard, one short phrase at a time in step with the speech, each line fitting the frame. `--emphasis 三个坑,20%` highlights those words or numbers wherever they are said; `--fixes \'{"户眼":"护眼"}\'` corrects words the transcript misheard; the result names any it did not find. `--headings \'{"第一个坑":"坑一：规则太复杂"}\'` shows each heading at the top of the frame from when its words are said until the next heading.');
    expect(edit).toContain('For other caption text, write the intended characters directly into a UTF-8 subtitle file');
    const grounded = readFileSync(join(root, 'stage-edit/references/transcript-and-screen-grounded-editing.md'), 'utf8').replace(/\s+/g, ' ');
    expect(grounded).toContain('**Auto-captions:** make the `.srt` with `ovs edit captions` from a transcript of the finished cut, not of the source: every cut moves the times after it. Pass misheard names, numbers and product words in `--fixes`');
    expect(grounded).not.toContain('Break captions at punctuation or a pause.');
  });
  // 2026-11-24: a length other than the one asked for is advice at delivery; the Agent decides.
  it('passes the requested length as advice and keeps a music cut on its beats', () => {
    const deliver = read('video-studio').split('## Check and deliver')[1]?.split('## Revise')[0] ?? '';
    expect(deliver).toMatch(/pass the user's requested length if known for either path/i);
    expect(deliver).toMatch(/decide whether to keep or recut an off-target version/);
    expect(deliver).not.toContain('supply `--expect` with `durationSec`');
    const music = readFileSync(join(root, 'video-craft/references/music-cut.md'), 'utf8').replace(/\s+/g, ' ');
    expect(music).toMatch(/Keep that beat timing when reviewing a duration warning/);
    expect(music).not.toContain('not the round number asked for');
  });
  // 2026-12-06: 6 of 32 production runs ended a turn with work they could do themselves (captions,
  // a long talk's next part, narration that ran long, a cut not yet made) and replied with it.
  it('ends a turn only on a delivery, a question it is told to ask or a blocker', () => {
    const deliver = read('video-studio').split('## Check and deliver')[1]?.split('## Revise')[0]?.replace(/\s+/g, ' ') ?? '';
    expect(deliver).toContain('End a turn only on a delivered video that meets the request, a question this skill tells you to ask, or a blocker: missing user input or authority, or a runtime blocker.');
    expect(deliver).toContain('Neither is work still to do, such as captions, cutting more footage, fitting or voicing the narration, or writing the timeline: take it now. A reply that the video is not finished, or that you will do it next, stops without doing it.');
    expect(deliver).not.toContain('If input, authority or runtime prevents completion');
  });
  it('keeps old skill names and their opt-in legacy APIs available', () => {
    for (const name of ['video-router', 'orchestration', 'gate-control', 'stage-plan', 'stage-assemble', 'stage-generate', 'stage-consistency', 'stage-compose', 'composition-design-review']) expect(existsSync(join(root, name, 'SKILL.md'))).toBe(true);
    expect(read('gate-control')).toContain('explicitly');
    expect(read('stage-compose')).toContain('ovs composition prepare');
    expect(read('stage-compose')).toContain('ovs draft');
    expect(existsSync(join(root, 'stage-compose/scripts/composition.mjs'))).toBe(true);
  });
  it('loads every referenced fragment locally and excludes commercial-host commands', () => {
    for (const path of docs()) {
      const body = readFileSync(path, 'utf8');
      for (const match of body.matchAll(/\]\(([^)]+\.md)(?:#[^)]*)?\)/g)) {
        if (/^https?:/.test(match[1])) continue;
        expect(existsSync(resolve(dirname(path), match[1])), `${path}: ${match[1]}`).toBe(true);
      }
      for (const token of ['ownerAgent:', '@skill/', 'video.request_budget', 'video.ship', 'video.check', 'generate_speech', 'run-skill', 'ORKAS_PC_DIR', '<plan-interaction']) expect(body, path).not.toContain(token);
    }
  });
  it('preserves reference/product fidelity, natural case and complete visual review', () => {
    expect(read('frontend-design')).toContain('sentence case');
    expect(read('composition-design-review')).toContain('complete reviewed frame set');
    const importer = read('design-system-importer');
    for (const intent of ['reproduce', 'edit', 'guide']) expect(importer).toContain(intent);
    expect(readFileSync(join(root, 'video-studio/references/product-fidelity.md'), 'utf8')).toContain('product');
    for (const ref of ['marketing', 'ecommerce', 'short-film', 'presenter', 'music-cut', 'commentary', 'explainer', 'product-source', 'reference-recreation']) expect(existsSync(join(root, 'video-craft/references', `${ref}.md`))).toBe(true);
  });
});
