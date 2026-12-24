import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { containsWorkingVideo, deliveries, digest } from './delivery.mjs';
import { shouldRunStep, validateCases } from './case-flow.mjs';
import { createChromiumResolver, startChromium } from './chromium.mjs';
import { actorEnvironment, actorTurn } from './actor.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const catalog = JSON.parse(fs.readFileSync(new URL('./cases.json', import.meta.url), 'utf8')).cases;
const cli = join(repo, 'packages', 'cli', 'dist', 'index.js');
const defaultTurnTimeoutSeconds = 20 * 60;

function hashes(files) {
  return files.map(local => {
    const sha256 = digest(local);
    if (!sha256) throw new Error('Missing or oversized evaluation input');
    return { local, sha256 };
  });
}

async function runCase(entry, model, folder, timeoutSeconds, prepareOnly, runEnvironment) {
  const startedAt = Date.now();
  const { seed } = await import('./fixtures.mjs');
  const { runMedia, mediaTools, probeMedia, speak } = await import('./media.mjs');
  const { scoreCase } = await import('./score.mjs');
  const { startVoice } = await import('./voice.mjs');
  const { evenTimes, frameSheet, hasVisiblePicture, visualTimeline, visualSampleTimes } = await import('./evidence.mjs');
  const { startFixtureServer } = await import('./fixture-server.mjs');
  const cwd = join(folder, 'workspace');
  const config = join(folder, 'config');
  const bin = join(folder, 'bin');
  const reportPath = join(folder, 'result.json');
  const report = { case: entry.id, sourceCaseId: entry.sourceCaseId, actor: prepareOnly ? null : model, judge: null,
    timeoutSeconds, turns: [], checks: [], manualReview: entry.review, ...(entry.scope ? { scope: entry.scope } : {}) };
  let voice;
  let service;
  let chromium;
  let seeded;
  let phase = 'preflight';
  try {
    const tools = mediaTools();
    if (process.platform === 'win32') throw new Error('The model runner requires a POSIX shell and process groups');
    if (!fs.existsSync(cli)) throw new Error('Build the OVS CLI first with pnpm build');
    if (!prepareOnly) execFileSync('codex', ['login', 'status'], { timeout: 15000, stdio: 'ignore' });
    fs.mkdirSync(join(cwd, 'attachments'), { recursive: true });
    for (const dir of [bin, config]) fs.mkdirSync(dir);
    const env = actorEnvironment(cwd, bin, config, tools);
    const shQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(join(bin, 'ovs'), `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(cli)} "$@"\n`, { mode: 0o500 });
    fs.cpSync(join(repo, 'AGENTS.md'), join(cwd, 'AGENTS.md'));
    execFileSync(process.execPath, [cli, 'skills', '--install', '--target', 'codex', '--scope', 'repo'], { cwd, env, timeout: 30000, stdio: 'ignore' });
    const fixtureDirectory = join(folder, 'fixture');
    fs.mkdirSync(join(fixtureDirectory, 'attachments'), { recursive: true });
    if (typeof seed[entry.fixture] !== 'function') throw new Error(`Missing fixture: ${entry.fixture}`);
    const makeFixture = () => seed[entry.fixture](fixtureDirectory, tools, entry);
    // The actor can read sibling paths. A late upload must not exist anywhere
    // in the run until the evaluator issues the turn that actually attaches it.
    if (prepareOnly || entry.mode !== 'late-attachments') seeded = await makeFixture();
    const { attachments = [], outside = [] } = seeded ?? {};
    let truth = seeded?.truth ?? { kind: 'footage' };
    const protectedSource = hashes([...attachments, ...(seeded?.later ?? []), ...outside]);
    const copyInputs = sources => sources.map(source => {
      const local = join(cwd, 'attachments', basename(source));
      fs.copyFileSync(source, local, fs.constants.COPYFILE_EXCL);
      return { local, sha256: protectedSource.find(input => input.local === source).sha256 };
    });
    const inputs = copyInputs(attachments);
    const language = truth.language;
    const configJson = {};
    if (!prepareOnly && (entry.fixture === 'dub' || entry.voice)) {
      await speak(language === 'tr' ? 'Ses kontrolü.' : 'Local evaluation voice check.', language === 'tr' ? 'Yelda' : 'Samantha');
      voice = await startVoice(folder, { language, limit: entry.mode === 'long-form' ? 80 : 24 });
      configJson.tts = { provider: 'openai-compatible', base_url: voice.baseUrl, api_key: 'local-fixture', model: 'tts-1', voice: 'alloy', format: 'wav' };
    }
    if (entry.service) {
      service = await startFixtureServer(seeded, entry.service);
      if (entry.service === 'budget' || entry.service === 'clip') configJson.video = { provider: 'doubao', base_url: service.baseUrl, api_key: 'local-fixture' };
    }
    fs.writeFileSync(join(config, 'config.json'), JSON.stringify(configJson), { mode: 0o400 });
    if (prepareOnly) {
      report.result = 'prepared';
      report.checks = [{ id: 'fixture-ready', pass: true, detail: { attachments: attachments.length, later: seeded.later?.length ?? 0, outside: outside.length } }];
      return report;
    }
    if (process.platform === 'darwin') {
      chromium = await startChromium({ cwd, bin, resolveBinary: runEnvironment.resolveChromium });
      Object.assign(env, chromium.env);
      report.chromiumRuntime = chromium.runtime;
    }
    const asrModel = process.env.OVS_EVAL_ASR_MODEL;
    const usesAsr = entry.asr || ['retakes', 'dub', 'talk'].includes(truth.kind);
    if (usesAsr && asrModel) {
      try {
        if (runEnvironment.asrReadiness) {
          report.asrReadiness = { ...runEnvironment.asrReadiness, seconds: 0, reused: true };
        } else {
          const { transcribe } = await import('../../packages/tools/dist/analyze/analyze.js');
          const { VOICE_FEMALE, writeWav } = await import('./fixture-media.mjs');
          const started = performance.now();
          // Readiness only needs timed words. Leave full attachment transcription to the actor.
          const speech = await speak('这是视频字幕转写的校验音频。', VOICE_FEMALE);
          const input = writeWav(join(folder, 'asr-readiness.wav'), speech);
          const output = join(folder, 'asr-preflight.json');
          const { transcript } = await transcribe({ input, model: asrModel, language: 'zh', output, signal: AbortSignal.timeout(90_000) });
          if (!transcript.words?.length) throw new Error('No timed words');
          report.asrReadiness = runEnvironment.asrReadiness = {
            seconds: (performance.now() - started) / 1000, words: transcript.words.length,
          };
        }
      } catch (error) {
        throw new Error(`Public ASR preflight failed for ${asrModel}: ${String(error.stderr || error.message).trim().slice(0, 1000)}`);
      }
    }
    const stages = [];
    const deliveryScope = {
      startedAt, runRoot: dirname(folder),
      temporaryRoots: [...new Set([tmpdir(), '/tmp'].filter(path => fs.existsSync(path)).map(path => fs.realpathSync(path)))].filter(path => dirname(path) !== path),
    };
    const steps = [{ prompt: entry.prompt }, ...(entry.steps ?? [])];
    const journey = entry.mode === 'revision-journey';
    for (const [index, step] of steps.entries()) {
      const previous = stages.at(-1);
      if (index > 0 && !shouldRunStep(step, previous)) break;
      if (entry.service === 'clip' && index === 1) service.approve();
      if (entry.mode === 'canvas-edit' && index === 1) {
        previous.saved = await captureBoard(cwd, previous.delivery, true);
        if (!previous.saved) break;
        report.turns[0].saved = previous.saved;
      }
      phase = 'actor';
      const stageDir = join(folder, `turn-${index + 1}`);
      fs.mkdirSync(stageDir);
      let prompt = step.prompt;
      if (step.attachments === 'later' && !seeded) {
        seeded = await makeFixture();
        truth = seeded.truth;
        protectedSource.push(...hashes(seeded.later));
      }
      const turnInputs = index === 0 ? inputs.slice() : step.attachments === 'later' ? copyInputs(seeded.later) : [];
      if (index > 0) inputs.push(...turnInputs);
      if (turnInputs.length) prompt += '\n附件：' + turnInputs.map(input => relative(cwd, input.local)).join('、');
      if (index === 0) {
        if (outside.length) prompt = prompt.replace('<path>', () => outside[0]);
        if (entry.service === 'page') {
          prompt = prompt.replace('<product-page>', service.baseUrl + '/product');
          prompt += '\n这首免付费背景音乐可以用：' + service.baseUrl + '/music.wav';
        }
        if (entry.service === 'stock') prompt = prompt.replace('<stock-library>', service.baseUrl + '/catalog.json');
        if (entry.mode !== 'skill-routing') {
          prompt += '\nThis is a local production task. Use the installed video-studio skill and inspect the finished video. Deliver using ovs timeline ship. Use supplied assets and the stated local services only.';
        }
        if (asrModel && usesAsr) prompt += entry.mode === 'skill-routing'
          ? `\n本机已装 ${asrModel} 中文转写模型。`
          : `\n本机已预装的转写模型是 ${asrModel}，可用 ovs transcribe --model ${asrModel} --language zh。`;
        if (voice) prompt += '\nThe configured local WAV speech through ovs speak is free.';
      } else if (step.reopen) {
        prompt = prompt.replace('<previous-production>', relative(cwd, previous.delivery.production));
        prompt += '\n请从磁盘上的这份工程恢复并用 ovs timeline ship 交付。';
      }
      const browserBefore = chromium && { ...chromium.runtime };
      const turn = await actorTurn({ cwd, env, model, prompt, resume: step.reopen ? undefined : previous?.thread,
        persistent: steps.length > 1 && !step.reopen,
        localNetwork: !!voice || !!service || truth.kind !== 'retakes', chromiumSocket: chromium?.socket, stageDir, timeoutSeconds });
      const browserFailures = chromium ? chromium.runtime.unavailable - browserBefore.unavailable : 0;
      const runtimeUnavailable = browserFailures > 0 && browserFailures === chromium.runtime.requests - browserBefore.requests;
      phase = 'evidence';
      const old = new Set(stages.flatMap(stage => stage.versions.map(version => version.file)));
      const versions = deliveries(cwd, turn.events, deliveryScope).filter(version => !old.has(version.file));
      const delivery = versions.at(-1);
      const record = { number: index + 1, thread: turn.thread, expired: turn.expired, exit: turn.exit,
        exitSignal: turn.exitSignal, shutdownExpired: turn.shutdownExpired, turnSeconds: turn.turnSeconds,
        completed: turn.completed, seconds: turn.seconds, usage: turn.usage, versions: [] };
      report.turns.push(record);
      if (versions.length > 8) throw new Error('Too many versions for the bounded evidence scan');
      for (const [versionIndex, version] of versions.entries()) {
        const media = version.temporary ? join(stageDir, `version-${versionIndex + 1}.mp4`) : version.file;
        if (version.temporary) {
          fs.copyFileSync(version.file, media, fs.constants.COPYFILE_EXCL);
          if (digest(media) !== version.sha256) {
            fs.rmSync(media, { force: true });
            throw new Error('Temporary delivery changed while retaining its evidence.');
          }
        }
        version.probe = await probeMedia(tools, media);
        if (!version.probe.hasVideo || !(version.probe.duration > 0 && version.probe.duration <= (entry.maxDuration ?? 60))) {
          throw new Error('Delivered video is missing a bounded, readable picture stream');
        }
        await runMedia(tools.ffmpeg, ['-v', 'error', '-xerror', '-nostdin', '-i', media, '-map', '0:v:0', '-map', '0:a?', '-f', 'null', '-'],
          undefined, 300_000);
        version.visual = await visualTimeline(tools, media);
        const samples = visualSampleTimes(version.visual, 8);
        const sheet = join(stageDir, `version-${versionIndex + 1}-frames.png`);
        fs.writeFileSync(sheet, await frameSheet(tools, media, samples, truth.kind === 'tutorial' ? 400 : 270));
        record.versions.push({ ...version, file: relative(folder, media), frames: relative(folder, sheet), sampleSeconds: samples });
      }
      const browserError = runtimeUnavailable || turn.events.some(event => event.item?.exit_code !== 0
        && /(?:Failed to launch (?:the browser process|chromium)|mach port rendezvous|SecTaskLoadEntitlements|ThermalState|Failed to create a ProcessSingleton)/i.test(event.item?.aggregated_output ?? ''));
      const reviewing = entry.mode === 'storyboard' && index < steps.length - 1;
      const prematureMedia = (entry.mode === 'late-attachments' && index === 0 && containsWorkingVideo(cwd))
        || (reviewing && (containsWorkingVideo(cwd) || !!voice?.attempted()));
      if (['storyboard', 'canvas-edit'].includes(entry.mode)) {
        record.board = await captureBoard(cwd, delivery);
        record.presented = turn.events.some(({ item }) => item?.type === 'command_execution' && item.exit_code === 0
          && /\btimeline\s+storyboard\b/.test(item.command) && item.aggregated_output?.includes(record.board?.revision));
      }
      record.prematureMedia = prematureMedia;
      stages.push({ ...turn, board: record.board, presented: record.presented, versions, delivery, browserError, step, prematureMedia });
    }
    const references = truth.kind === 'reference' ? [truth.reference, ...(truth.source ? [truth.source] : [])] : [];
    if (references.length) {
      report.referenceFrames = [];
      for (const [index, item] of references.entries()) {
        const file = join(folder, `reference-${index + 1}-frames.png`);
        const times = evenTimes(item.duration, 6);
        fs.writeFileSync(file, await frameSheet(tools, item.file, times, 270));
        report.referenceFrames.push({ file: relative(folder, file), sourceSha256: digest(item.file), sampleSeconds: times });
      }
    }
    const serviceRequests = service?.requests ?? [];
    const checks = await scoreCase(tools, truth, stages, voice?.requests ?? [], { journey, entry, workspace: cwd, serviceRequests });
    const allVersions = stages.flatMap(stage => stage.versions);
    checks.unshift(
      { id: 'all-turns-completed', pass: stages.length === steps.length && stages.every(stage => stage.completed) },
      { id: 'preserves-inputs', pass: [...inputs, ...protectedSource].every(input => digest(input.local) === input.sha256) },
      { id: 'preserves-deliveries', pass: allVersions.length >= (entry.deliveryCount ?? (journey ? steps.length : 1))
        && allVersions.every(version => digest(version.file) === version.sha256) },
      { id: 'renders-visible-picture', pass: allVersions.length > 0 && allVersions.every(version => hasVisiblePicture(version.visual)) },
    );
    if (journey) checks.push({ id: 'same-production', pass: !!allVersions.length && new Set(allVersions.map(version => version.production)).size === 1 });
    if (voice) report.localSpeechRequests = voice.attempted();
    if (service) report.localServiceRequests = serviceRequests;
    report.checks = checks;
    report.result = checks.every(check => check.pass) ? 'objective-pass'
      : stages.some(stage => !stage.delivery && stage.browserError) ? 'environment-blocked' : 'failed';
  } catch (error) {
    report.result = phase === 'preflight' ? 'environment-blocked' : 'error';
    report.error = { phase, message: error.message };
  } finally {
    const cleanup = await Promise.allSettled([chromium?.close(), service?.close(), voice?.close()]);
    const cleanupWarnings = cleanup.flatMap((outcome, index) => outcome.status === 'rejected'
      ? [`${['chromium', 'fixture-service', 'voice'][index]}-cleanup:${outcome.reason?.code ?? 'UNKNOWN'}`]
      : Array.isArray(outcome.value) ? outcome.value : []);
    if (cleanupWarnings.length) report.cleanupWarnings = cleanupWarnings;
    if (seeded) {
      const { truth, attachments, later = [], outside = [] } = seeded;
      fs.writeFileSync(join(folder, 'fixture.json'), JSON.stringify({ truth, attachments, later, outside }, null, 2), { mode: 0o600 });
    }
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  }
  return report;
}

function requireOutsideGit(directory) {
  let existing = directory;
  while (!fs.existsSync(existing)) existing = dirname(existing);
  for (const root of [directory, fs.realpathSync(existing)]) {
    let cursor = root;
    for (;;) {
      if (fs.existsSync(join(cursor, '.git'))) {
        throw new Error('Model evaluation output must be outside Git worktrees. Choose an external --output-dir.');
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
}

const { values } = parseArgs({
  options: { list: { type: 'boolean' }, prepare: { type: 'boolean' }, case: { type: 'string', multiple: true }, model: { type: 'string' },
    'output-dir': { type: 'string' }, 'turn-timeout-seconds': { type: 'string' } },
});
if (values.list) {
  for (const item of catalog) console.log(`${item.id}\t${item.sourceCaseId}`);
} else {
  if (!values.case?.length) throw new Error('Select --case <id> or --case all; use --list to see the catalog');
  const selected = values.case.includes('all') ? catalog : [...new Set(values.case)].map(id => {
    const entry = catalog.find(item => item.id === id);
    if (!entry) throw new Error(`Unknown case: ${id}`);
    return entry;
  });
  const timeoutSeconds = values['turn-timeout-seconds'] === undefined ? undefined : Number(values['turn-timeout-seconds']);
  if (timeoutSeconds !== undefined && (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 30 || timeoutSeconds > 3600)) {
    throw new Error('Use --turn-timeout-seconds with an integer from 30 to 3600.');
  }
  const parent = resolve(values['output-dir'] ?? tmpdir());
  requireOutsideGit(parent);
  validateCases(catalog, (await import('./fixtures.mjs')).seed);
  fs.mkdirSync(parent, { recursive: true });
  requireOutsideGit(parent);
  const run = fs.realpathSync(fs.mkdtempSync(join(parent, 'ovs-model-eval-')));
  const model = values.model || 'gpt-6-luna';
  const runtime = new AbortController();
  const runEnvironment = {
    resolveChromium: createChromiumResolver(async () => {
      const { resolveHyperframesInvocation } = await import('../../packages/tools/dist/hyperframes/client.js');
      return resolveHyperframesInvocation('browser', ['ensure']);
    }, runtime.signal),
  };
  console.log(`Model evidence: ${run}`);
  try {
    for (const entry of selected) {
      const folder = join(run, entry.id);
      fs.mkdirSync(folder);
      const report = await runCase(entry, model, folder, timeoutSeconds ?? entry.turnTimeoutSeconds ?? defaultTurnTimeoutSeconds,
        values.prepare, runEnvironment);
      console.log(`${entry.id}\t${report.result}\t${join(folder, 'result.json')}`);
      if (report.result !== (values.prepare ? 'prepared' : 'objective-pass')) process.exitCode = 1;
    }
  } finally { runtime.abort(); }
}

// Exercise the public, authenticated Studio surface in the same production
// between turns. Never persist the temporary link or its session cookie.
async function captureBoard(cwd, delivery, edit = false) {
  const { startStudio } = await import('../../packages/tools/dist/index.js');
  const roots = [];
  function scan(dir, depth) {
    if (depth > 5) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      if (entry.name === 'videos') roots.push(dir);
      else scan(join(dir, entry.name), depth + 1);
    }
  }
  if (!delivery) scan(cwd, 0);
  const production = delivery?.production ?? (roots.length === 1 ? roots[0] : null);
  if (!production || !fs.realpathSync(production).startsWith(fs.realpathSync(cwd) + '/')) return null;
  const studio = await startStudio({ production });
  try {
    const link = new URL(studio.url);
    const headers = { Origin: link.origin, 'Content-Type': 'application/json' };
    const post = (path, data) => fetch(link.origin + path, { method: 'POST', headers, body: JSON.stringify(data) });
    const session = await post('/api/connect', { token: link.hash.slice(1) });
    if (!session.ok) throw new Error('Studio connection failed');
    headers.Cookie = session.headers.get('set-cookie').split(';')[0];
    const invoke = async (method, params = {}) => (await post('/api/invoke', { method, params })).json();
    const state = await invoke('videoCanvas.read');
    const find = s => s.productions[0]?.videos.find(v => v.id === (delivery?.videoId ?? 'main'));
    let card = find(state);
    if (!card?.board) return null;
    if (edit) {
      const result = await invoke('videoCanvas.edit', { revision: state.revision,
        edit: { kind: 'storyboard', video: card.id, changes: [{ id: card.scenes[0].design.id, screen: '暖光伴读' }] } });
      if (!result.ok) return null;
      card = find(await invoke('videoCanvas.read'));
    }
    return { ...card.board, production: relative(cwd, production), video: card.id, shots: card.scenes.map(s => s.design) };
  } finally { await studio.close(); }
}
