import { expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarnessMcp } from '../src/harness-mcp';
import { contextLevels, validateModel } from '../src/tier0/v3';

const model = {
  sdk: 'dog.tier0/v3', version: 'owner/1', machines: [], concepts: [
    { id: 'person-1', kind: 'people', term: 'Person A', attributes: { directoryId: 'user-123' } },
    { id: 'platform', kind: 'context', parent: null, owner: 'person-1', term: 'Platform' },
    { id: 'directory', kind: 'context', parent: 'platform', term: 'Directory' },
    { id: 'registry', kind: 'entity', context: 'directory', term: 'Registry' },
  ],
} as const;

test('v3 accepts global people and resolves a Context delivery owner by person ID', () => {
  const checked = validateModel(model);
  expect(checked).toEqual(model);
  expect(Object.fromEntries(contextLevels(checked.concepts))).toEqual({ platform: 0, directory: 1 });
  const legacy = { ...model, concepts: model.concepts.filter(item => item.kind !== 'people')
    .map(item => item.kind === 'context' && item.id === 'platform'
      ? { id: item.id, kind: item.kind, parent: item.parent, term: item.term } : item) };
  expect(JSON.stringify(validateModel(legacy))).toBe(JSON.stringify(legacy));
});

test('v3 rejects malformed people and unresolved or non-person owners', () => {
  const replace = (id: string, value: unknown) => ({ ...model, concepts: model.concepts.map(item => item.id === id ? value : item) });
  for (const extra of [{ context: 'platform' }, { parent: null }, { owner: 'person-1' }, { attributes: { directoryId: 12 } }]) {
    expect(() => validateModel(replace('person-1', { ...model.concepts[0], ...extra })))
      .toThrow('Invalid people concept');
  }
  for (const owner of ['missing', 'registry', '', 12]) {
    expect(() => validateModel(replace('platform', { ...model.concepts[1], owner })))
      .toThrow('Invalid owner reference');
  }
  expect(() => validateModel(replace('registry', { ...model.concepts[3], owner: 'person-1' })))
    .toThrow('Invalid owner reference');
});

test('DOG review shows the delivery owner ID and resolved person term', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dog-people-owner-')));
  const originalOrderDb = process.env.DDD_ORDER_DB;
  const originalMcpDb = process.env.DOG_MCP_DB;
  process.env.DDD_ORDER_DB = join(root, 'orders.sqlite');
  process.env.DOG_MCP_DB = join(root, 'mcp.sqlite');
  writeFileSync(join(root, 'model.json'), JSON.stringify(model));
  const server = createHarnessMcp();
  const client = new Client({ name: 'owner-test', version: '1' });
  try {
    const [connection, transport] = InMemoryTransport.createLinkedPair();
    await server.connect(transport);
    await client.connect(connection);
    const imported = await client.callTool({ name: 'dog_import_ontology', arguments: { root, modelPath: 'model.json' } });
    expect(imported.isError).not.toBe(true);
    const importSha = (imported.structuredContent as { importSha: string }).importSha;
    const people = await client.callTool({ name: 'dog_open_imported_ontology', arguments: {
      root, importSha, kind: 'people',
    } });
    expect(people.isError).not.toBe(true);
    expect(people.structuredContent).toMatchObject({
      items: [{ id: 'person-1', kind: 'people', term: 'Person A' }],
    });
    const review = await client.callTool({ name: 'dog_open_imported_ontology', arguments: {
      root, importSha, view: 'review', context: 'platform',
    } });
    expect(review.isError).not.toBe(true);
    expect(review.structuredContent).toMatchObject({
      context: { id: 'platform', owner: 'person-1', ownerTerm: 'Person A' },
      items: [{ id: 'directory', owner: null, ownerTerm: null }],
    });
    const childReview = await client.callTool({ name: 'dog_open_imported_ontology', arguments: {
      root, importSha, view: 'review', context: 'directory',
    } });
    expect(childReview.structuredContent).toMatchObject({
      context: { id: 'directory', owner: null, ownerTerm: null },
    });
  } finally {
    await client.close();
    await server.close();
    if (originalOrderDb === undefined) delete process.env.DDD_ORDER_DB;
    else process.env.DDD_ORDER_DB = originalOrderDb;
    if (originalMcpDb === undefined) delete process.env.DOG_MCP_DB;
    else process.env.DOG_MCP_DB = originalMcpDb;
    rmSync(root, { recursive: true, force: true });
  }
});
