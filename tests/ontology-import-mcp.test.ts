import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerOntologyImportTools } from '../src/ontology-mcp';
import { planApprovalModel } from '../src/plan-approval-model';
import { emitContract } from '../src/tier0/v3';
import { dogOntology } from '../src/tier1';
import { digest } from '../src/work-orders';

async function connectOntologyTools(root: string) {
  const server = new McpServer({ name: 'dog', version: 'test' });
  registerOntologyImportTools(server);
  const client = new Client({ name: 'import-test', version: '1' });
  const [connection, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  await client.connect(connection);
  return {
    import: (args: Record<string, unknown> = {}) =>
      client.callTool({ name: 'dog_import_ontology', arguments: { root, modelPath: 'model.json', ...args } }),
    open: (importSha: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name: 'dog_open_imported_ontology', arguments: { root, importSha, ...args } }),
    async close() {
      await client.close();
      await server.close();
    },
  };
}

test('DOG imports and queries project-scoped ontology snapshots without a work order', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dog-import-')));
  const root = join(dir, 'project');
  const peer = join(dir, 'peer');
  mkdirSync(root);
  mkdirSync(peer);
  const tools = await connectOntologyTools(root);
  const entities = planApprovalModel.concepts.filter(concept => concept.kind === 'entity');
  const entity = entities[0]!;
  const command = planApprovalModel.concepts.find(concept => concept.kind === 'command')!;
  const relationship = { id: 'explicitCommand', from: entity.id, to: command.id, verb: '提供' };
  const model = { ...planApprovalModel, relationships: [relationship] };
  const input = JSON.stringify(model);
  const file = join(root, 'model.json');
  writeFileSync(file, input);
  writeFileSync(join(peer, 'model.json'), input);
  symlinkSync(join(peer, 'model.json'), join(root, 'linked.json'));

  try {
    expect((await tools.import({ modelPath: '../peer/model.json' })).isError).toBe(true);
    expect((await tools.import({ modelPath: 'linked.json' })).isError).toBe(true);
    expect((await tools.import({ expectedSha: '0'.repeat(64) })).isError).toBe(true);
    const response = await tools.import({ expectedSha: digest(input) });
    expect(response.isError).not.toBe(true);
    const receipt = response.structuredContent as { importSha: string; contractSha: string };
    expect(receipt.contractSha).toBe(digest(emitContract(model)));
    expect((await tools.import()).structuredContent).toEqual(receipt);
    expect((await tools.open(receipt.importSha, { root: peer })).isError).toBe(true);
    const overview = await tools.open(receipt.importSha, { kind: 'entity', limit: 1 });
    expect(overview.structuredContent).toMatchObject({ total: entities.length, items: [{ id: entity.id, kind: 'entity' }] });
    const details = await tools.open(receipt.importSha, { entity: entity.id });
    const machineDetails = details.structuredContent as {
      machineCount: number; items: Array<{ id: string; [key: string]: unknown }>
    };
    expect(machineDetails.machineCount).toBe(1);
    expect(machineDetails.items.find(item => item.id === 'approval')).toEqual({ id: 'approval', kind: 'machine',
      aggregate: 'planReview', status: 'legacyUnclassified', stateCount: 3, ruleCount: 6 });
    expect(details.structuredContent).toMatchObject({ linkCount: 1, items: expect.arrayContaining([
      { ...relationship, kind: 'relationship' }, expect.objectContaining({ id: command.id, kind: 'command' }),
    ]) });
    const rules = await tools.open(receipt.importSha, { machine: 'approval', limit: 2 });
    expect(rules.structuredContent).toMatchObject({ machine: 'approval', aggregate: 'planReview',
      status: 'legacyUnclassified', states: planApprovalModel.machines[0].states,
      fields: { revision: 'number' }, total: 6, nextOffset: 2 });
    expect((await tools.open(receipt.importSha, { machine: 'approval', entity: entity.id })).isError).toBe(true);

    writeFileSync(file, JSON.stringify({ ...model, relationships: [{ ...relationship, to: 'unknown' }] }));
    expect((await tools.import()).isError).toBe(true);
    writeFileSync(file, input);
    expect((await tools.import({ baseImportSha: receipt.importSha })).isError).toBe(true);
    const revised = { ...model, version: model.version + '-revised' };
    writeFileSync(file, JSON.stringify(revised));
    const successor = await tools.import({ baseImportSha: receipt.importSha });
    expect(successor.structuredContent).toMatchObject({ baseImportSha: receipt.importSha, modelVersion: revised.version });
    const review = await tools.open(receipt.importSha, { view: 'review' });
    expect(review.structuredContent).toMatchObject({ total: 1, items: [{ id: 'planning', kind: 'context', parent: null, level: 0 }] });
    const full = (await tools.open(receipt.importSha, { view: 'model' })).structuredContent;
    expect(full).toEqual(expect.objectContaining({ model, contractSource: emitContract(model) }));
    const artifactDir = join(root, '.ddd_codegen', 'ontology', 'imports');
    const artifact = 'ontology-import-' + receipt.importSha + '.json';
    expect(readdirSync(artifactDir)).toHaveLength(2);
    writeFileSync(join(artifactDir, artifact), '{}');
    expect((await tools.open(receipt.importSha)).isError).toBe(true);
  } finally {
    await tools.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DOG review navigates context levels and expands only directly owned concepts', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dog-context-review-')));
  const tools = await connectOntologyTools(root);
  const input = JSON.stringify(dogOntology);
  writeFileSync(join(root, 'model.json'), input);
  try {
    const imported = await tools.import({ expectedSha: digest(input) });
    expect(imported.isError).not.toBe(true);
    const { importSha } = imported.structuredContent as { importSha: string };
    const review = (args: Record<string, unknown> = {}) => tools.open(importSha, { view: 'review', ...args });

    expect((await review()).structuredContent).toMatchObject({ view: 'review', level: 0, total: 1,
      items: [{ id: 'dog', kind: 'context', parent: null, level: 0 }] });
    expect((await review({ level: 2 })).structuredContent).toMatchObject({ level: 2, total: 2,
      items: [{ id: 'planApproval', parent: 'workOrderLifecycle', level: 2 },
        { id: 'revisionSubscriptions', parent: 'workOrderLifecycle', level: 2 }] });
    expect((await review({ level: 3 })).structuredContent).toMatchObject({ level: 3, total: 0, items: [] });

    const dog = { id: 'dog', kind: 'context', parent: null, level: 0 };
    expect((await review({ context: 'dog', limit: 2 })).structuredContent).toMatchObject({
      context: dog, childCount: 3, memberCount: 2, total: 5, nextOffset: 2,
      items: [{ id: 'projectRegistration', kind: 'context', parent: 'dog' },
        { id: 'workOrderLifecycle', kind: 'context', parent: 'dog' }],
    });
    expect((await review({ context: 'dog', offset: 2 })).structuredContent).toMatchObject({
      context: dog, nextOffset: null,
      items: [{ id: 'draftLifecycle', kind: 'context', parent: 'dog' },
        { id: 'digest', kind: 'valueObject', context: 'dog' }, { id: 'evidenceRef', kind: 'valueObject', context: 'dog' }],
    });
    expect((await review({ context: 'planApproval' })).structuredContent).toMatchObject({
      context: { id: 'planApproval', level: 2 }, childCount: 0, memberCount: 5, items: [
        { id: 'requireKey', kind: 'function' }, { id: 'planDocument', kind: 'entity' },
        { id: 'planReview', kind: 'aggregate' }, { id: 'submitReview', kind: 'command' },
        { id: 'reviewKeyPresent', kind: 'invariant' },
      ],
    });
    for (const args of [{ context: 'dog', level: 0 }, { context: 'planDocument' }, { entity: 'planDocument' }]) {
      expect((await review(args)).isError).toBe(true);
    }
    expect((await tools.open(importSha, { context: 'dog' })).isError).toBe(true);
  } finally {
    await tools.close();
    rmSync(root, { recursive: true, force: true });
  }
});
