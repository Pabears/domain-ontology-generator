import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertOntologyMachineEvidence, assertOntologySourceSetExtends, freezeOntologySourceSet,
  frozenOntologyEvidenceCatalog } from '../src/ontology-source-set';
import { decide } from '../src/tier0/machine';
import type { DomainModel } from '../src/tier0/v3';
import { digest } from '../src/work-orders';

test('active rules require fixed code, source IDs cannot change meaning, and research rules cannot execute', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dog-machine-evidence-')));
  try {
    const commit = 'a'.repeat(40), path = 'src/registry.swift';
    const source = { kind: 'fixedRepositoryFile', commit, path, claim: 'Registry transition' };
    async function freeze(name: string, sources: Record<string, unknown>, code: unknown[]) {
      const evidence = JSON.stringify({ sources });
      await Bun.write(join(root, `${name}-evidence.json`), evidence);
      const set = JSON.stringify({ schema: 'dog.ontology-source-set/v1',
        evidence: { path: `${name}-evidence.json`, sha256: digest(evidence) }, code });
      await Bun.write(join(root, `${name}-set.json`), set);
      return freezeOntologySourceSet(root, { path: `${name}-set.json`, sha256: digest(set) });
    }
    const code = [{ repository: 'https://example.com/product.git', commit, files: [{
      path, evidenceIds: ['C1'], blobOid: 'b'.repeat(40), sha256: 'c'.repeat(64),
    }] }];
    const fixed = await freeze('fixed', { C1: source }, code);
    const unbound = await freeze('unbound', { C1: source }, []);
    const changed = await freeze('changed', { C1: { ...source, claim: 'Different claim' } }, code);
    const extended = await freeze('extended', { C1: source, U1: { kind: 'userRequest', claim: 'Research request' } }, code);
    const machine = { id: 'registryLife', aggregate: 'registryOps', status: 'active' as const,
      states: ['absent', 'ready'], fields: {}, rules: [{ id: 'register', from: 'absent',
        command: 'register', guard: { op: 'always' as const }, to: 'ready', outcome: 'created', sourceRefs: ['C1'] }] };
    const model = { sdk: 'dog.tier0/v3', version: 'test/1', concepts: [], machines: [machine] } satisfies DomainModel;
    expect(() => assertOntologyMachineEvidence(model, frozenOntologyEvidenceCatalog(root, unbound)))
      .toThrow('ONTOLOGY_ACTIVE_MACHINE_FIXED_CODE_REQUIRED');
    expect(() => assertOntologyMachineEvidence(model, frozenOntologyEvidenceCatalog(root, fixed))).not.toThrow();
    expect(() => assertOntologySourceSetExtends(root, fixed, changed)).toThrow('ONTOLOGY_SOURCE_ID_REDEFINED: C1');
    expect(() => assertOntologySourceSetExtends(root, fixed, unbound)).toThrow('ONTOLOGY_SOURCE_ID_REDEFINED: C1');
    expect(() => assertOntologySourceSetExtends(root, fixed, extended)).not.toThrow();
    expect(() => decide({ ...machine, status: 'proposed' }, { state: 'absent', fields: {} }, 'register', {}))
      .toThrow('Non-active machine cannot decide');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
