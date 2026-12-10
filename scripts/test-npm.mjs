import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const npm = process.env.npm_execpath;
const artifacts = process.argv[2] && resolve(process.argv[2]);
if (!artifacts || process.argv.length !== 3 || !npm || basename(npm) !== 'npm-cli.js') {
  throw new Error('Usage: npm run test:npm -- <packed-artifacts-directory>');
}

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const names = ['video-studio', 'video-studio-core', 'video-studio-tools', 'video-studio-skills', 'video-studio-mcp'];
const packages = new Map();
for (const shortName of names) {
  const name = `@orkas-ai/${shortName}`;
  const filename = `orkas-ai-${shortName}-${version}.tgz`;
  const archive = join(artifacts, filename);
  const manifest = JSON.parse(execFileSync('tar', ['-xOf', archive, 'package/package.json'], { encoding: 'utf8', timeout: 20_000 }));
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, version);
  assert.equal(manifest.publishConfig.access, 'public');
  for (const [dependency, spec] of Object.entries(manifest.dependencies ?? {})) {
    assert.ok(!spec.startsWith('workspace:'), `${name} exposes ${dependency} as a workspace dependency`);
    if (dependency.startsWith('@orkas/')) assert.equal(spec, `npm:${dependency.replace('@orkas/', '@orkas-ai/')}@${version}`);
  }
  const body = readFileSync(archive);
  const integrity = `sha512-${createHash('sha512').update(body).digest('base64')}`;
  packages.set(name, { manifest, body, integrity, filename });
}

const metadataRequests = new Set();
const server = createServer((request, response) => {
  const path = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
  const metadata = packages.get(path.slice(1));
  if (request.method === 'GET' && metadata) {
    const { manifest, integrity, filename } = metadata;
    metadataRequests.add(manifest.name);
    const dist = { integrity, tarball: `${origin}/tarballs/${filename}` };
    const packument = { name: manifest.name, 'dist-tags': { next: version }, versions: { [version]: { ...manifest, dist } } };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(packument));
    return;
  }
  const archive = [...packages.values()].find(({ filename }) => path === `/tarballs/${filename}`);
  if (request.method === 'GET' && archive) {
    response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(archive.body);
    return;
  }
  response.writeHead(404).end();
});

const temp = mkdtempSync(join(tmpdir(), 'ovs-npm-install-'));
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const origin = `http://127.0.0.1:${server.address().port}`;
const config = join(temp, 'test.npmrc');
writeFileSync(config, `@orkas-ai:registry=${origin}\n`);
const env = { ...process.env, HYPERFRAMES_NO_TELEMETRY: '1', HYPERFRAMES_NO_UPDATE_CHECK: '1' };
const command = (args, cwd = temp) => execFileSync(process.execPath, args, { cwd, encoding: 'utf8', env, timeout: 20_000 });

function install(name, prefix) {
  const args = [npm, 'install', '--global', '--prefix', prefix, `${name}@next`, '--userconfig', config,
    '--registry=https://registry.npmjs.org', '--no-audit', '--no-fund', '--fetch-retries=1', '--fetch-timeout=30000'];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: temp, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timeout = setTimeout(() => child.kill(), 180_000);
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      if (code !== 0) { reject(new Error(`${name} npm install exited ${code ?? signal}\n${stdout}\n${stderr}`)); return; }
      const warnings = stderr.split(/\r?\n/).filter(Boolean);
      if (warnings.some((line) => !/^npm warn deprecated /.test(line))) { reject(new Error(stderr)); return; }
      console.log(`${name}: ${stdout.trim()}`);
      for (const warning of warnings) console.log(warning);
      resolve();
    });
  });
}

function installedPackage(prefix, name, bin) {
  const windows = process.platform === 'win32';
  const packages = windows ? join(prefix, 'node_modules') : join(prefix, 'lib', 'node_modules');
  assert.ok(existsSync(windows ? join(prefix, `${bin}.cmd`) : join(prefix, 'bin', bin)), `npm did not link ${bin}`);
  return join(packages, name);
}

try {
  const cliName = '@orkas-ai/video-studio';
  const cliPrefix = join(temp, 'cli');
  await install(cliName, cliPrefix);
  const cli = installedPackage(cliPrefix, cliName, 'ovs');
  assert.match(command([join(cli, 'dist/index.js'), 'skill', 'video-studio']), /name: video-studio/);
  assert.deepEqual([...metadataRequests].sort(), names.slice(0, 4).map((name) => `@orkas-ai/${name}`).sort());

  const toolsUrl = command(['--input-type=module', '-e', `console.log(import.meta.resolve('@orkas/video-studio-tools'))`], cli);
  const toolsRequire = createRequire(new URL(toolsUrl.trim()));
  const runtimePath = toolsRequire.resolve('hyperframes/package.json');
  const runtime = JSON.parse(readFileSync(runtimePath, 'utf8'));
  const runtimeBin = join(dirname(runtimePath), runtime.bin.hyperframes);
  assert.match(readFileSync(runtimeBin, 'utf8'), /out_color_matrix=bt709/);
  assert.ok(existsSync(join(dirname(runtimePath), 'ORKAS-PATCH.patch')));
  const tokens = join(temp, 'tokens.json');
  writeFileSync(tokens, JSON.stringify({ transcription: [{ tokens: [
    { text: '你', offsets: { from: 100, to: 200 } },
    { text: '好', offsets: { from: 200, to: 300 } },
  ] }] }));
  const receipt = JSON.parse(command([runtimeBin, 'transcribe', tokens, '--json']));
  assert.equal(receipt.ok, true);
  const words = JSON.parse(readFileSync(receipt.transcriptPath, 'utf8'));
  assert.deepEqual(words.map(({ text, start, end }) => [text, start, end]), [['你', 0.1, 0.2], ['好', 0.2, 0.3]]);

  const mcpName = '@orkas-ai/video-studio-mcp';
  const mcpPrefix = join(temp, 'mcp');
  await install(mcpName, mcpPrefix);
  const mcp = installedPackage(mcpPrefix, mcpName, 'ovs-mcp');
  const require = createRequire(join(mcp, 'package.json'));
  const { Client } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/index.js')).href);
  const { StdioClientTransport } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/stdio.js')).href);
  const client = new Client({ name: 'ovs-package-smoke', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(mcp, 'dist/index.js')], cwd: temp, stderr: 'pipe' });
  let mcpStderr = '';
  transport.stderr?.on('data', (chunk) => { mcpStderr += chunk; });
  try {
    await client.connect(transport, { timeout: 20_000 });
    assert.equal(client.getServerVersion()?.version, version);
    const { tools } = await client.listTools(undefined, { timeout: 20_000 });
    assert.ok(tools.some(({ name }) => name === 'get_skill'));
  } finally {
    await client.close();
  }
  assert.equal(mcpStderr, '');
  assert.equal(metadataRequests.size, names.length);
  console.log('Global CLI and MCP installs, skill assets and the bundled HyperFrames patch verified.');
} finally {
  await new Promise((resolve) => server.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
