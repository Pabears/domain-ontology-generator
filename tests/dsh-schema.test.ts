import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createHarnessMcp } from '../src/harness-mcp';
import { assertDshSchema, toDshSchema } from '../src/dsh/schema';
import { toLosslessJson } from '../src/dsh/value';

let directory: string;
let previousStore: string | undefined;
const close: Array<() => Promise<void>> = [];

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dog-dsh-schema-'));
  previousStore = process.env.DOG_MCP_DB;
  process.env.DOG_MCP_DB = join(directory, 'mcp.sqlite');
});

afterAll(async () => {
  for (const dispose of close.reverse()) await dispose();
  if (previousStore === undefined) delete process.env.DOG_MCP_DB;
  else process.env.DOG_MCP_DB = previousStore;
  await rm(directory, { recursive: true, force: true });
});

describe('DSH tool schema projection', () => {
  test('drops keywords outside the DSH subset and keeps structure', () => {
    const schema = toDshSchema({
      type: 'object',
      $schema: 'http://json-schema.org/draft-07/schema#',
      properties: {
        root: { type: 'string', minLength: 1, maxLength: 4000, pattern: '^/' },
        count: { type: 'integer', minimum: 0, maximum: 50, exclusiveMinimum: -1 },
        view: { type: 'string', enum: ['summary', 'model'] },
        suite: {
          type: 'object',
          properties: { path: { type: 'string', format: 'uri' }, sha256: { type: 'string' } },
          required: ['path', 'sha256'],
          additionalProperties: false,
          propertyNames: { pattern: '^[a-z]+$' },
        },
      },
      required: ['root', 'suite'],
      additionalProperties: false,
    });

    assertDshSchema(schema);
    expect(schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['root', 'suite'],
      properties: {
        root: { type: 'string' },
        count: { type: 'integer' },
        view: { type: 'string', enum: ['summary', 'model'] },
        suite: { type: 'object', additionalProperties: false, required: ['path', 'sha256'] },
      },
    });
    expect(JSON.stringify(schema)).not.toMatch(/\$schema|pattern|minLength|maximum|format|propertyNames/u);
  });

  test('projects nullable unions and rejects an empty union', () => {
    const nullable = toDshSchema({
      anyOf: [{ type: 'string' }, { type: 'null' }],
    });
    assertDshSchema(nullable);
    expect(nullable).toEqual({ oneOf: [{ type: 'string' }, { type: 'null' }] });
    expect(toDshSchema({ anyOf: [] })).toEqual({ type: 'object', additionalProperties: true });
  });

  test('drops undefined fields and non-finite numbers from tool results', () => {
    expect(toLosslessJson({ importSha: 'abc', baseImportSha: undefined, count: 2 }))
      .toEqual({ importSha: 'abc', count: 2 });
    expect(toLosslessJson({ value: Number.NaN, nested: { missing: undefined } }))
      .toEqual({ value: null, nested: {} });
    expect(toLosslessJson(undefined)).toBeUndefined();
  });

  test('every DOG tool schema is accepted by the DSH subset', async () => {
    const server = createHarnessMcp();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'dog-dsh-schema', version: '0.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    close.push(async () => { await client.close().catch(() => {}); await server.close().catch(() => {}); });

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(26);
    for (const tool of tools) {
      const schema = toDshSchema(tool.inputSchema);
      assertDshSchema(schema);
      expect(schema.type).toBe('object');
      expect(Object.keys(schema).length).toBeGreaterThan(0);
    }
  });
});
