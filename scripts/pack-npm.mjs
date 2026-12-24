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
const { version, engines, description, pnpm } = readJson(join(root, 'package.json'));
const repository = 'git+https://github.com/Orkas-AI/Orkas-VideoStudio.git';
// Visit core last so its exact zod pin also supplies the MCP's compatible range.
const packages = ['cli', 'mcp', 'skills', 'tools', 'core'].map((directory) => {
  const manifest = readJson(join(root, 'packages', directory, 'package.json'));
  if (manifest.private || manifest.version !== version || !manifest.name.startsWith('@orkas/video-studio')) {
    throw new Error(`Invalid release identity for packages/${directory}`);
  }
  return { directory, name: manifest.name, entry: manifest.bin };
});
const bundledWorkspace = packages.filter(({ entry }) => !entry).map(({ name }) => name);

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
  const { dependencies, optionalDependencies, ...bundledRuntime } = runtime;
  bundledRuntime.files.push('ORKAS-PATCH.patch');
  writeFileSync(join(patched, 'package.json'), `${JSON.stringify(bundledRuntime, null, 2)}\n`);
  const shebangEnd = cli.indexOf('\n');
  if (!cli.startsWith('#!') || shebangEnd < 0) throw new Error('Missing HyperFrames CLI shebang');
  writeFileSync(bin, `${cli.slice(0, shebangEnd + 1)}// Modified by Orkas. See ORKAS-PATCH.patch and LICENSE.\n${cli.slice(shebangEnd + 1)}`);

  // The public package owns external dependencies. Leaving these declarations
  // in the embedded manifests can make npm treat absent native files as bundled.
  const runtimeDependencies = Object.fromEntries(Object.entries(dependencies).map(
    ([name, range]) => [name, pnpm?.overrides?.[name] ?? range],
  ));
  manifest.dependencies = { ...runtimeDependencies, ...manifest.dependencies };
  manifest.optionalDependencies = optionalDependencies;
  manifest.bundleDependencies = ['hyperframes'];
}

const temp = mkdtempSync(join(tmpdir(), 'ovs-npm-pack-'));
try {
  const output = join(temp, 'output');
  mkdirSync(output);
  const packageDir = join(temp, 'distribution');
  const manifest = {
    name: '@orkas-ai/video-studio',
    version,
    description,
    license: 'MIT',
    type: 'module',
    engines,
    repository: { type: 'git', url: repository },
    publishConfig: { access: 'public', registry: 'https://registry.npmjs.org' },
    files: ['packages'],
    bin: {},
    dependencies: {},
  };
  for (const { directory, name, entry } of packages) {
    const sourceDir = join(root, 'packages', directory);
    const { filename } = pack(sourceDir, temp);
    const stage = join(temp, directory);
    mkdirSync(stage);
    execFileSync('tar', ['-xf', join(temp, filename), '-C', stage], { timeout: 60_000 });
    const extracted = join(stage, 'package');
    const packagePath = join(extracted, 'package.json');
    const workspace = readJson(packagePath);
    if (directory !== 'skills' && !existsSync(join(extracted, 'dist/index.js'))) {
      throw new Error(`Missing build output for packages/${directory}. Run pnpm build before packing.`);
    }
    const { dependencies, ...embedded } = workspace;
    for (const [dependency, spec] of Object.entries(dependencies ?? {})) {
      if (bundledWorkspace.includes(dependency) && spec === 'workspace:*') continue;
      if (bundledWorkspace.includes(dependency) || spec.startsWith('workspace:')) {
        throw new Error(`Unexpected workspace dependency ${dependency}: ${spec}`);
      }
      manifest.dependencies[dependency] = spec;
    }
    if (entry) {
      for (const [command, path] of Object.entries(entry)) {
        manifest.bin[command] = `packages/${directory}/${path.replace(/^\.\//, '')}`;
      }
    } else {
      manifest.dependencies[name] = version;
    }
    embedded.private = true;
    writeFileSync(packagePath, `${JSON.stringify(embedded, null, 2)}\n`);
    const destination = join(packageDir, entry ? `packages/${directory}` : `node_modules/${name}`);
    cpSync(extracted, destination, { recursive: true });
  }
  copyFileSync(join(root, 'LICENSE'), join(packageDir, 'LICENSE'));
  includePatchedHyperFrames(packageDir, manifest);
  manifest.bundleDependencies.push(...bundledWorkspace);
  writeFileSync(join(packageDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const packed = pack(packageDir, output);
  if (!manifest.bundleDependencies.every(name => packed.bundled.includes(name))) {
    throw new Error('Missing a bundled workspace package or patched HyperFrames');
  }
  console.log(`${packed.filename} (${packed.size} bytes)`);
  mkdirSync(destination, { recursive: true });
  cpSync(output, destination, { recursive: true });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
