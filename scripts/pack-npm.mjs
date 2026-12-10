import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const npm = process.env.npm_execpath;
const destination = process.argv[2] && resolve(process.argv[2]);
if (!destination || process.argv.length !== 3 || !npm || basename(npm) !== 'npm-cli.js') {
  throw new Error('Usage: npm run pack:npm -- <output-directory> (after pnpm build)');
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const { version, engines } = readJson(join(root, 'package.json'));
const repository = 'git+https://github.com/Orkas-AI/Orkas-VideoStudio.git';
const packages = ['core', 'skills', 'tools', 'cli', 'mcp'].map((directory) => {
  const dir = `packages/${directory}`;
  const manifest = readJson(join(root, dir, 'package.json'));
  if (manifest.private || manifest.version !== version || !manifest.name.startsWith('@orkas/video-studio')) {
    throw new Error(`Invalid release identity for ${dir}`);
  }
  return { directory, dir, sourceName: manifest.name, releaseName: manifest.name.replace('@orkas/', '@orkas-ai/') };
});
const releaseNames = new Map(packages.map(({ sourceName, releaseName }) => [sourceName, releaseName]));

function pack(cwd, output) {
  const result = execFileSync(process.execPath, [npm, 'pack', '--json', '--ignore-scripts', '--pack-destination', output], {
    cwd, encoding: 'utf8', timeout: 60_000,
  });
  return JSON.parse(result)[0];
}

function includePatchedHyperFrames(packageDir, manifest) {
  const dependencyRoot = createRequire(join(root, 'packages/tools/package.json')).resolve('hyperframes/package.json');
  const runtime = readJson(dependencyRoot);
  if (runtime.version !== manifest.dependencies.hyperframes) throw new Error('Installed HyperFrames version differs from the pinned version');
  const patched = join(packageDir, 'node_modules/hyperframes');
  const patch = readFileSync(join(root, 'patches', `hyperframes@${runtime.version}.patch`), 'utf8').replace(/\r\n/g, '\n');
  const bin = join(patched, runtime.bin.hyperframes);
  const cli = readFileSync(join(dirname(dependencyRoot), runtime.bin.hyperframes), 'utf8').replace(/\r\n/g, '\n');
  // Verify the patched Git blob independently of the checkout's line endings and file mode.
  const expected = /^index [a-f0-9]{40}\.\.([a-f0-9]{40}) 100755$/m.exec(patch)?.[1];
  const actual = createHash('sha1').update(`blob ${Buffer.byteLength(cli)}\0`).update(cli).digest('hex');
  if (actual !== expected) throw new Error(`HyperFrames CLI does not match the patched blob (expected ${expected}, got ${actual})`);
  mkdirSync(dirname(patched), { recursive: true });
  cpSync(dirname(dependencyRoot), patched, { recursive: true });
  copyFileSync(join(root, 'packages/core/LICENSE-hyperframes.txt'), join(patched, 'LICENSE'));
  writeFileSync(join(patched, 'ORKAS-PATCH.patch'), patch);
  runtime.files.push('ORKAS-PATCH.patch');
  writeFileSync(join(patched, 'package.json'), `${JSON.stringify(runtime, null, 2)}\n`);
  const shebangEnd = cli.indexOf('\n');
  if (!cli.startsWith('#!') || shebangEnd < 0) throw new Error('Missing HyperFrames CLI shebang');
  writeFileSync(bin, `${cli.slice(0, shebangEnd + 1)}// Modified by Orkas. See ORKAS-PATCH.patch and LICENSE.\n${cli.slice(shebangEnd + 1)}`);

  // npm does not fetch missing dependencies of a bundled package. Declare them
  // here so the consumer's npm selects the native packages for its own OS.
  manifest.dependencies = { ...runtime.dependencies, ...manifest.dependencies };
  manifest.optionalDependencies = { ...runtime.optionalDependencies, ...manifest.optionalDependencies };
  manifest.bundleDependencies = ['hyperframes'];
}

const temp = mkdtempSync(join(tmpdir(), 'ovs-npm-pack-'));
try {
  const output = join(temp, 'output');
  mkdirSync(output);
  for (const { directory, dir, releaseName } of packages) {
    const sourceDir = join(root, dir);
    const { filename } = pack(sourceDir, temp);
    const stage = join(temp, directory);
    mkdirSync(stage);
    execFileSync('tar', ['-xf', join(temp, filename), '-C', stage], { timeout: 60_000 });
    const packageDir = join(stage, 'package');
    const manifestPath = join(packageDir, 'package.json');
    const manifest = readJson(manifestPath);
    if (directory !== 'skills' && !existsSync(join(packageDir, 'dist/index.js'))) {
      throw new Error(`Missing build output for ${dir}. Run pnpm build before packing.`);
    }
    manifest.name = releaseName;
    manifest.license = 'MIT';
    manifest.engines = engines;
    manifest.repository = { type: 'git', url: repository, directory: dir };
    manifest.publishConfig = { access: 'public', registry: 'https://registry.npmjs.org' };
    for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
      if (releaseNames.has(name) && spec === 'workspace:*') {
        // The compiled imports still use the source workspace names.
        manifest.dependencies[name] = `npm:${releaseNames.get(name)}@${version}`;
      } else if (releaseNames.has(name) || spec.startsWith('workspace:')) {
        throw new Error(`Unexpected workspace dependency ${name}: ${spec}`);
      }
    }
    copyFileSync(join(root, 'LICENSE'), join(packageDir, 'LICENSE'));
    if (directory === 'tools') includePatchedHyperFrames(packageDir, manifest);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const packed = pack(packageDir, output);
    if (directory === 'tools' && !packed.bundled.includes('hyperframes')) {
      throw new Error('Missing patched HyperFrames in tools archive');
    }
    console.log(`${packed.filename} (${packed.size} bytes)`);
  }
  mkdirSync(destination, { recursive: true });
  cpSync(output, destination, { recursive: true });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
