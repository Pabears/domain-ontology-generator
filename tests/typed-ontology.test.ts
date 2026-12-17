import { describe, expect, test } from 'bun:test';
import * as ts from 'typescript';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { bindCommand, commandSchemas, snapshot, validateModel } from '../src/tier0/v2';
import type { DomainModel } from '../src/tier0/v2';
import { validateModel as validateUnified } from '../src/tier0';

const model = {
  sdk: 'dog.tier0/v2',
  version: '1.0.0',
  concepts: [
    { id: 'sales', kind: 'context', term: 'Sales' },
    { id: 'order', kind: 'entity', term: 'Order', context: 'sales' },
    { id: 'orderAggregate', kind: 'aggregate', term: 'Orders', context: 'sales', root: 'order' },
    { id: 'claim', kind: 'command', term: 'Claim', context: 'sales', aggregate: 'orderAggregate', input: { orderId: 'string', revision: 'number' }, output: { claimed: 'boolean' } },
    { id: 'claimed', kind: 'event', term: 'Claimed', context: 'sales', aggregate: 'orderAggregate', payload: { orderId: 'string' } },
    { id: 'validOrder', kind: 'invariant', term: 'Valid order', context: 'sales', aggregate: 'orderAggregate' },
  ],
} as const satisfies DomainModel;

function fresh(): any {
  return JSON.parse(JSON.stringify(model));
}

describe('typed ontology runtime contract', () => {
  test('accepts a valid v2 model through both entry points', () => {
    expect(() => validateModel(model)).not.toThrow();
    expect(() => validateUnified(model)).not.toThrow();
  });

  test('rejects invalid structures and references', () => {
    const cases: Array<(m: any) => void> = [
      m => m.concepts.push({ ...m.concepts[0] }),
      m => { m.concepts[1].context = 'missing'; },
      m => { m.concepts[2].root = 'missing'; },
      m => { m.concepts[2].root = 'sales'; },
      m => { delete m.concepts[2].root; },
      m => { delete m.concepts[3].aggregate; },
      m => { delete m.concepts[3].input; },
      m => { delete m.concepts[3].output; },
      m => { m.concepts[3].input.revision = 'integer'; },
      m => {
        m.concepts.push({ id: 'other', kind: 'context', term: 'Other' });
        m.concepts[1].context = 'other';
      },
      m => {
        m.concepts.push({ id: 'other', kind: 'context', term: 'Other' });
        m.concepts[3].context = 'other';
      },
    ];
    for (const mutate of cases) {
      const candidate = fresh();
      mutate(candidate);
      expect(() => validateModel(candidate)).toThrow();
    }
  });

  test('generates closed schemas with all mapped fields required', () => {
    const schemas = commandSchemas(model, 'claim');
    expect(schemas.input).toMatchObject({
      type: 'object',
      properties: { orderId: { type: 'string' }, revision: { type: 'number' } },
      additionalProperties: false,
    });
    expect([...schemas.input.required].sort()).toEqual(['orderId', 'revision']);
    expect(schemas.output).toMatchObject({
      type: 'object', properties: { claimed: { type: 'boolean' } }, additionalProperties: false,
    });
    expect([...schemas.output.required]).toEqual(['claimed']);
  });

  test('snapshot is detached JSON data', () => {
    const source = fresh();
    const copy = snapshot(source);
    const before = JSON.parse(JSON.stringify(copy));
    source.concepts[3].input.orderId = 'boolean';
    source.concepts.push({ id: 'new', kind: 'context', term: 'New' });
    expect(copy).toEqual(before);
    expect(JSON.parse(JSON.stringify(copy))).toEqual(copy);
  });

  test('validates input before calling the handler and validates its output', async () => {
    let calls = 0;
    const run = bindCommand(model, 'claim', async input => {
      calls++;
      return { claimed: input.orderId === 'o1' && input.revision === 2 };
    });
    expect(await run({ orderId: 'o1', revision: 2 })).toEqual({ claimed: true });
    const externalRun = run as (value: unknown) => Promise<unknown>;
    for (const input of [
      { orderId: 'o1' },
      { orderId: 'o1', revision: '2' },
      { orderId: 'o1', revision: NaN },
      { orderId: 'o1', revision: Infinity },
      { orderId: 'o1', revision: 2, extra: true },
      null,
    ]) {
      await expect(externalRun(input)).rejects.toThrow();
    }
    expect(calls).toBe(1);

    for (const result of [{}, { claimed: 'yes' }, { claimed: true, extra: 1 }, null]) {
      const externalHandler = (async () => result) as unknown as (input: { readonly orderId: string; readonly revision: number }) => Promise<{ readonly claimed: boolean }>;
      const invalidOutput = bindCommand(model, 'claim', externalHandler);
      await expect(invalidOutput({ orderId: 'o1', revision: 2 })).rejects.toThrow();
    }
  });

  test('binding freezes runtime validation rules', async () => {
    const source = fresh();
    const run = bindCommand(source, 'claim', async () => ({ claimed: true }));
    source.concepts[3].input.orderId = 'boolean';
    source.concepts[3].input.newField = 'string';
    source.concepts[3].output.claimed = 'string';
    await expect(run({ orderId: 'o1', revision: 1 })).resolves.toEqual({ claimed: true });
    await expect(run({ orderId: true, revision: 1, newField: 'x' })).rejects.toThrow();
  });
});

describe('literal model TypeScript inference', () => {
  test('compiles valid usage and diagnoses each invalid fixture', () => {
    const dir = mkdtempSync(join(tmpdir(), 'typed-ontology-'));
    const modulePath = resolve(import.meta.dir, '../src/tier0/v2').replace(/\\/g, '/');
    const prelude = `
      import { bindCommand } from ${JSON.stringify(modulePath)};
      import type { DomainModel, CommandId, CommandInput, CommandOutput } from ${JSON.stringify(modulePath)};
      const model = {
        sdk: 'dog.tier0/v2', version: '1.0.0', concepts: [
          { id: 'sales', kind: 'context', term: 'Sales' },
          { id: 'order', kind: 'entity', term: 'Order', context: 'sales' },
          { id: 'orders', kind: 'aggregate', term: 'Orders', context: 'sales', root: 'order' },
          { id: 'claim', kind: 'command', term: 'Claim', context: 'sales', aggregate: 'orders', input: { orderId: 'string', revision: 'number' }, output: { claimed: 'boolean' } }
        ]
      } as const satisfies DomainModel;
    `;
    function diagnostics(body: string): readonly ts.Diagnostic[] {
      const file = join(dir, 'fixture.ts');
      writeFileSync(file, prelude + '\n' + body);
      const program = ts.createProgram([file], {
        strict: true,
        noUncheckedIndexedAccess: true,
        noEmit: true,
        skipLibCheck: true,
        module: ts.ModuleKind.Preserve,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        target: ts.ScriptTarget.ESNext,
        types: [],
      });
      return ts.getPreEmitDiagnostics(program);
    }
    function messages(ds: readonly ts.Diagnostic[]): string {
      return ds.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n');
    }
    try {
      const valid = diagnostics(`
        const id: CommandId<typeof model> = 'claim';
        const input: CommandInput<typeof model, 'claim'> = { orderId: 'o1', revision: 1 };
        const output: CommandOutput<typeof model, 'claim'> = { claimed: true };
        const run = bindCommand(model, id, async value => ({ claimed: value.revision > 0 && value.orderId.length > 0 }));
        const result: Promise<{ readonly claimed: boolean }> = run(input);
        void output; void result;
      `);
      expect(messages(valid)).toBe('');
      const invalid: Array<[string, RegExp]> = [
        [`const bad = { sdk: 'dog.tier0/v2', version: '1', concepts: [{ id: 'c', kind: 'command', term: 'C', context: 'sales', input: {}, output: {} }] } as const satisfies DomainModel;`, /aggregate/i],
        [`const bad = { sdk: 'dog.tier0/v2', version: '1', concepts: [{ id: 'a', kind: 'aggregate', term: 'A', context: 'sales' }] } as const satisfies DomainModel;`, /root/i],
        [`const bad = { sdk: 'dog.tier0/v2', version: '1', concepts: [{ id: 'c', kind: 'command', term: 'C', context: 'sales', aggregate: 'orders' }] } as const satisfies DomainModel;`, /input|output/i],
        [`const run = bindCommand(model, 'claim', async () => ({ claimed: true })); run({ orderId: 'x', revision: 'wrong' });`, /string.*number|number.*string/i],
        [`const id: CommandId<typeof model> = 'missing';`, /missing|assignable/i],
        [`bindCommand(model, 'claim', async () => ({ claimed: 'yes' }));`, /claimed|string.*boolean|boolean.*string/i],
      ];
      for (const [body, expected] of invalid) {
        const ds = diagnostics(body);
        expect(ds.length).toBeGreaterThan(0);
        expect(messages(ds)).toMatch(expected);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});