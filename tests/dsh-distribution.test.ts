import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import root from '../package.json';
import codex from '../plugins/dog/plugin.json';
import bundle from '../plugins/dog-dsh/package.json';

const repo = join(import.meta.dir, '..');
const plugin = join(repo, 'plugins/dog-dsh');
const read = (folder: string, file: string) => readFileSync(join(folder, file), 'utf8');

test('the Git root and npm bundle activate the same version and entry without a build', () => {
  for (const [directory, manifest] of [[repo, root], [plugin, bundle]] as const) {
    expect(manifest.name).toBe('dog-dsh');
    expect(manifest.version).toBe(codex.version);
    expect(manifest).not.toHaveProperty('private', true);
    expect(manifest).not.toHaveProperty('dependencies');
    const patch = read(directory, manifest.dsh.bundle.patch);
    expect(patch).toContain('id: dog');
    expect(patch).toContain("name: '" + manifest.exports['.'] + "'");
    expect(join(directory, manifest.exports['.'])).toBe(join(plugin, 'index.js'));
    expect(manifest.files).toContain(manifest.exports['.'].slice(2));
    expect(manifest.files).toContain(manifest.dsh.bundle.patch.slice(2));
    expect(manifest.files).toContain('README.zh-CN.md');
    expect(read(directory, manifest.exports['./icon'])).toContain('<svg');
  }
  expect(read(plugin, 'index.js')).toContain('dog_health');
  expect(read(plugin, 'skills/dog/SKILL.md')).toBe(read(repo, 'skills/dog/SKILL.md'));
  expect(read(plugin, 'skills/dog/agents/openai.yaml')).toBe(read(repo, 'skills/dog/agents/openai.yaml'));
  expect(read(plugin, 'LICENSE')).toBe(read(repo, 'LICENSE'));
  expect(read(plugin, 'THIRD_PARTY_NOTICES.txt')).toContain('typescript@');
});
