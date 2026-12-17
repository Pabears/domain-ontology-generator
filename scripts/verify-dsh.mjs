/**
 * Node 24 smoke test for the built DSH bundle.
 *
 * Loads plugins/dog-dsh/index.js directly, supplies the minimal Host context
 * the entry uses, and exercises tool registration, dog_health, and the bundled
 * skill. This is the runtime proof that the DSH target does not need Bun.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = pathToFileURL(join(root, 'plugins/dog-dsh/index.js')).href;
const { apply } = await import(entry);

const tools = new Map();
const cleanups = [];
let provider;
const ctx = {
  tools: {
    register(definition) {
      assert.equal(tools.has(definition.name), false, `duplicate tool ${definition.name}`);
      tools.set(definition.name, definition);
      return () => tools.delete(definition.name);
    },
  },
  skills: {
    registerProvider(factory) {
      provider = factory({ invalidate() {} });
      return () => {};
    },
  },
  effect(execute, label) {
    const cleanup = execute();
    cleanups.push({ cleanup, label });
    return () => {};
  },
  logger: { warn: message => console.warn(message) },
};

const directory = await mkdtemp(join(tmpdir(), 'dog-dsh-smoke-'));
try {
  await apply(ctx, {
    orderDb: join(directory, 'orders.sqlite'),
    mcpDb: join(directory, 'mcp.sqlite'),
  });

  assert.equal(tools.size, 26, 'expected 26 DOG tools');
  for (const name of tools.keys()) assert.match(name, /^dog_[a-z0-9_]+$/u);
  assert.equal(tools.has('dog_health'), true);

  const health = await tools.get('dog_health').execute({}, { signal: new AbortController().signal });
  const manifest = JSON.parse(await readFile(join(root, 'plugins/dog-dsh/package.json'), 'utf8'));
  assert.equal(health.pluginVersion, manifest.version);
  assert.equal(health.ontologyOnly, true);

  assert.ok(provider, 'skill provider was not registered');
  const listed = await provider.list({});
  assert.equal(listed.complete, true);
  assert.equal(listed.candidates.length, 1);
  assert.equal(listed.candidates[0].name, 'dog');
  assert.match(listed.candidates[0].description, /领域本体/u);
  const loaded = await provider.get(listed.candidates[0], {});
  assert.match(loaded.content, /DOG/);

  for (const { cleanup } of cleanups.reverse()) await cleanup();
  assert.equal(tools.size, 26, 'the smoke harness owns tool disposal, not the plugin');
  console.log(`DSH smoke OK: ${tools.size} tools, dog ${health.pluginVersion}, skill ${listed.candidates[0].name}`);
} finally {
  await rm(directory, { recursive: true, force: true });
}
