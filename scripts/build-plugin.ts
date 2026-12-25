import { bundleNotices } from './bundle-notices';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';

const root = join(import.meta.dir, '..');
const codexPlugin = join(root, 'plugins/dog');
const dshPlugin = join(root, 'plugins/dog-dsh');
const requested = new Set(process.argv.slice(2));
const buildCodex = requested.size === 0 || requested.has('codex') || requested.has('all');
const buildDsh = requested.size === 0 || requested.has('dsh') || requested.has('all');
const skillFiles = ['skills/dog/SKILL.md', 'skills/dog/agents/openai.yaml'];

// Bun otherwise inlines the build machine's CJS paths. Only the bundled
// TypeScript parser needs this shim. Leave the project's compiler untouched.
const portableTypeScript: Bun.BunPlugin = {
  name: 'dog-portable-typescript',
  setup(build) {
    build.onLoad({ filter: /[\\/]typescript[\\/]lib[\\/]typescript\.js$/ }, async ({ path }) => ({
      contents: 'const __dirname = import.meta.dirname, __filename = import.meta.filename;\n' +
        await readFile(path, 'utf8'),
      loader: 'js',
    }));
  },
};

const localPrefixes = new Set([root, homedir(), tmpdir()].flatMap(path => {
  if (dirname(path) === path) return [];
  const prefix = path + sep;
  return [prefix, prefix.replaceAll('\\', '/'), prefix.replaceAll('\\', '\\\\')];
}));

function checkPortable(text: string, file: string): void {
  for (const prefix of localPrefixes) {
    if (text.includes(prefix)) throw new Error(`Local build path in ${file}`);
  }
}

/** Resolve the Bun-only SQLite module to the Node shim for the DSH target. */
const nodeSqlite: Bun.BunPlugin = {
  name: 'dog-node-sqlite',
  setup(build) {
    build.onResolve({ filter: /^bun:sqlite$/ }, () => ({ path: join(root, 'src/platform/sqlite-node.ts') }));
  },
};

async function buildTarget(target: 'bun' | 'node'): Promise<void> {
  const isDsh = target === 'node';
  const plugin = isDsh ? dshPlugin : codexPlugin;
  const entry = isDsh ? 'src/dsh/index.ts' : 'src/mcp-entry.ts';
  const output = isDsh ? 'index.js' : 'dist/src/mcp.js';
  const staging = await mkdtemp(join(tmpdir(), 'dog-package-'));
  try {
    const server = await Bun.build({
      entrypoints: [join(root, entry)], target, format: 'esm', metafile: true, minify: isDsh,
      plugins: isDsh ? [portableTypeScript, nodeSqlite] : [portableTypeScript],
    });
    if (!server.success) throw new AggregateError(server.logs, `${entry} 构建失败`);
    const [bundle] = server.outputs;
    if (!bundle || server.outputs.length !== 1) throw new Error(`Expected one bundle for ${entry}`);
    const files = new Map([[output, await bundle.text()],
      ['THIRD_PARTY_NOTICES.txt', await bundleNotices(root, server.metafile!)]]);
    for (const path of [...skillFiles, 'LICENSE']) {
      files.set(path, await readFile(join(root, path), 'utf8'));
    }
    for (const [file, contents] of files) {
      checkPortable(contents, file);
      const destination = join(staging, file);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, contents);
    }
    for (const item of [isDsh ? 'index.js' : 'dist', 'skills', 'LICENSE', 'THIRD_PARTY_NOTICES.txt']) {
      const destination = join(plugin, item);
      await rm(destination, { recursive: true, force: true });
      await cp(join(staging, item), destination, { recursive: true });
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log(relative(root, plugin));
}

if (buildCodex) await buildTarget('bun');
if (buildDsh) {
  const codexVersion = JSON.parse(await readFile(join(codexPlugin, 'plugin.json'), 'utf8')).version as string;
  const manifest = JSON.parse(await readFile(join(dshPlugin, 'package.json'), 'utf8')) as { version?: string };
  const rootManifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (rootManifest.version !== codexVersion) throw new Error('Root plugin version differs from Codex');
  if (manifest.version !== codexVersion) {
    throw new Error(`DSH bundle version ${manifest.version} does not match Codex plugin version ${codexVersion}`);
  }
  await buildTarget('node');
}
