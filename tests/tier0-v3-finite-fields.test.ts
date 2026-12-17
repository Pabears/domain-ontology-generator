import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { z } from 'zod/v4';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildOntologyPatch, ontologyDeltaSchema, ontologyEnumDeltaSchema, validateOntologyPatchScope } from '../src/ontology-patch';
import { mergeOntologyPatch } from '../src/ontology-merge';
import { planApprovalModel } from '../src/plan-approval-model';
import { verifyContract } from '../src/tier0/contract-ast';
import { decide } from '../src/tier0/machine';
import { bindCommand, emitContract, execute, maxStringEnumerationValues, validateModel, type CommandOutput, type DomainModel } from '../src/tier0/v3';

const state = { type: 'enum', values: ['accepted', 'definiteFailure', 'pendingVerification'] } as const;
const payload = { type: 'enum', values: ['body', 'reference'] } as const;
const command = {
  id: 'dispatch', kind: 'command', term: 'Dispatch', context: 'alerts', aggregate: 'operations',
  input: { payloadKind: payload }, output: { outcome: state }, writes: [],
} as const;
const legacy = {
  sdk: 'dog.tier0/v3', version: 'fixture/v1', machines: [], concepts: [
    { id: 'alerts', kind: 'context', term: 'Alerts' },
    { id: 'entity', kind: 'entity', term: 'Alert dispatcher', context: 'alerts' },
    { id: 'operations', kind: 'aggregate', term: 'Dispatch operations', context: 'alerts', root: 'entity' },
  ],
} as const satisfies DomainModel;
const model = { ...legacy, concepts: [...legacy.concepts, command] } as const satisfies DomainModel;
const config = { baseImportSha: 'a'.repeat(64), entityId: 'entity', nextVersion: 'fixture/v2', allowStringEnums: true } as const;
const deltaCommand = { ...command, attributes: [], input: [{ name: 'payloadKind', ...payload }], output: [{ name: 'outcome', ...state }] };

test('Boolean literal guards require affirmative evidence and complementary rules', () => {
  const verify = { ...command, id: 'verify', input: { verified: 'boolean' }, output: { result: 'string' } };
  const rules = [
    { id: 'confirmed', from: 'waiting', to: 'done', command: 'verify', outcome: 'complete',
      guard: { op: 'eq', inputField: 'verified', inputValue: true } },
    { id: 'unconfirmed', from: 'waiting', to: 'waiting', command: 'verify', outcome: 'hold',
      guard: { op: 'ne', inputField: 'verified', inputValue: true } },
  ];
  const machine = { id: 'confirmation', aggregate: 'operations', states: ['waiting', 'done'], fields: {}, rules };
  const fixture = { ...legacy, concepts: [...legacy.concepts, verify], machines: [machine] };
  const validated = validateModel(fixture);
  const entity = { state: 'waiting', fields: {} };
  expect(decide(validated.machines[0]!, entity, 'verify', { verified: false }).outcome).toBe('hold');
  expect(decide(validated.machines[0]!, entity, 'verify', { verified: true }).outcome).toBe('complete');
  expect(() => decide(validated.machines[0]!, entity, 'verify', {})).toThrow('Invalid command field');
  const mismatched = [{ ...rules[1]!, guard: { ...rules[1]!.guard, inputValue: false } }, rules[0]!];
  expect(() => validateModel({ ...fixture, machines: [{ ...machine, rules: mismatched }] }))
    .toThrow('Incomplete or conflicting rule group');
  expect(() => validateModel({ ...fixture, concepts: [...legacy.concepts, { ...verify, input: { verified: 'string' } }] }))
    .toThrow('Invalid guard field types');
});

test('delta schema records explicit relationship metadata replacement while unrelated contracts keep their digests', () => {
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  expect(digest(JSON.stringify(z.toJSONSchema(ontologyDeltaSchema))))
    .toBe('da5e5225dd6599f62065ef0355a0cac0d70c8669f48ffc0c94ee55f7612d4b99');
  expect(digest(emitContract(planApprovalModel))).toBe('0eb90946f79002dbc161ddcd49a1c1817587706401acf093a1d5b977cbe02f2b');
  expect(digest(emitContract({ ...planApprovalModel, concepts: [], machines: [] })))
    .toBe('25118a01a0e062323d015d9a6832e686574a0813ffde7ef033c5f4bcd0b9287a');
});

test('native patches validate and preserve finite fields and reject malformed declarations', () => {
  const delta = { concepts: [deltaCommand], relationships: [] };
  const built = buildOntologyPatch(legacy, config, delta);
  expect(built.model.concepts.find(item => item.id === command.id)).toMatchObject({ input: command.input, output: command.output });
  expect(() => verifyContract(built.source, built.model)).not.toThrow();
  for (const malformed of [
    { type: 'enum', values: [] },
    { type: 'enum', values: ['accepted', 'accepted'] },
    { type: 'enum', values: [true] },
    { type: 'enum', values: ['accepted'], fallback: 'unknown' },
    { type: 'enum', values: 'accepted' },
  ]) {
    expect(() => validateModel({ ...model, concepts: [...legacy.concepts, { ...command, output: { outcome: malformed } }] })).toThrow();
    expect(ontologyEnumDeltaSchema.safeParse({
      ...delta, concepts: [{ ...deltaCommand, output: [{ name: 'outcome', ...malformed }] }],
    }).success).toBe(false);
  }
});

test('native enum proposals and enum-bearing frozen imports require an explicit opt-in', () => {
  const { allowStringEnums: _enabled, ...legacyConfig } = config;
  const delta = { concepts: [deltaCommand], relationships: [] };
  expect(ontologyDeltaSchema.safeParse(delta).success).toBe(false);
  expect(ontologyEnumDeltaSchema.safeParse(delta).success).toBe(true);
  expect(() => buildOntologyPatch(legacy, legacyConfig, delta)).toThrow();
  expect(() => validateOntologyPatchScope(model, legacyConfig)).toThrow('ONTOLOGY_ENUM_BASE_REQUIRES_OPT_IN');
  expect(() => validateOntologyPatchScope(model, config)).not.toThrow();
});

test('an approved legacy delta can rebase over an enum-bearing newer head', () => {
  const { allowStringEnums: _enabled, ...legacyConfig } = config;
  const legacyDelta = {
    concepts: [{ ...deltaCommand, id: 'legacyProbe', input: [], output: [{ name: 'result', type: 'string' }] }],
    relationships: [],
  };
  const merged = mergeOntologyPatch(legacy, legacyConfig, legacyDelta, { ...model, version: 'fixture/v2' }, 'fixture/v3');
  expect(merged.ok).toBe(true);
  if (!merged.ok) throw new Error(JSON.stringify(merged.conflicts));
  expect(merged.model.concepts.find(item => item.id === 'dispatch')).toMatchObject({ output: command.output });
  expect(merged.model.concepts.find(item => item.id === 'legacyProbe')).toMatchObject({ output: { result: 'string' } });
});

test('native proposals and imported DSL enforce the same finite-value limit', () => {
  const values = Array.from({ length: maxStringEnumerationValues }, (_, index) => `status-${index}`);
  const change = (values: string[]) => ({
    concepts: [{ ...deltaCommand, output: [{ name: 'outcome', type: 'enum', values }] }], relationships: [],
  });
  const allowed = buildOntologyPatch(legacy, config, change(values));
  expect(allowed.model.concepts.find(item => item.id === command.id)).toMatchObject({ output: { outcome: { type: 'enum', values } } });
  const oversized = [...values, 'outside-bound'];
  expect(ontologyEnumDeltaSchema.safeParse(change(oversized)).success).toBe(false);
  expect(() => validateModel({ ...model, concepts: [...legacy.concepts,
    { ...command, output: { outcome: { type: 'enum', values: oversized } } },
  ] })).toThrow();
});

test('the explicit command binding rejects undeclared inputs and outputs at runtime', async () => {
  let calls = 0;
  const handler = bindCommand(model, 'dispatch', input => {
    calls++;
    return { outcome: input.payloadKind === 'body' ? 'accepted' : 'pendingVerification' };
  });
  type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
  type Assert<T extends true> = T;
  type InputIsExact = Assert<Same<Parameters<typeof handler>[0], { payloadKind: 'body' | 'reference' }>>;
  const bodyResult: Promise<{ outcome: 'accepted' | 'definiteFailure' | 'pendingVerification' }> = handler({ payloadKind: 'body' });
  expect(await bodyResult).toEqual({ outcome: 'accepted' });
  expect(await handler({ payloadKind: 'reference' })).toEqual({ outcome: 'pendingVerification' });
  for (const wrong of [{}, { payloadKind: 'BODY' }, { payloadKind: 'body', extra: true }, { payloadKind: '' }]) {
    await expect(handler(wrong as Parameters<typeof handler>[0])).rejects.toThrow('Invalid command input');
  }
  expect(calls).toBe(2);
  const bindWrongResult = (outcome: string) =>
    bindCommand(model, 'dispatch', () => ({ outcome } as CommandOutput<typeof model, 'dispatch'>));
  for (const value of ['invented', 'Accepted', '']) {
    await expect(bindWrongResult(value)({ payloadKind: 'body' })).rejects.toThrow('Invalid command output');
  }
});

test('a dynamically parsed model can bind a literal command ID and still enforces finite fields', async () => {
  const parsed: DomainModel = validateModel(JSON.parse(JSON.stringify(model)));
  const dispatch = bindCommand(parsed, 'dispatch', input => ({
    outcome: input.payloadKind === 'body' ? 'accepted' : 'pendingVerification',
  }));
  expect(await dispatch({ payloadKind: 'reference' })).toEqual({ outcome: 'pendingVerification' });
  await expect(dispatch({ payloadKind: 'absent' })).rejects.toThrow('Invalid command input');
  const outputInvalid = bindCommand(parsed, 'dispatch', () => ({ outcome: 'invented' }));
  await expect(outputInvalid({ payloadKind: 'body' })).rejects.toThrow('Invalid command output');
  expect(() => bindCommand(parsed, 'missing', () => ({}))).toThrow('Unknown command ID');
});

test('existing function execution validates enumerated input and output', () => {
  const fixture = {
    id: 'restore', kind: 'function', term: 'Restore', context: 'alerts',
    input: { outcome: state }, output: { outcome: state },
  } as const;
  const validated = validateModel({ ...model, concepts: [...model.concepts,
    { ...fixture, source: 'return input;' },
    { ...fixture, id: 'badRestore', source: 'return { outcome: "invented" };' },
  ] });
  expect(execute(validated, 'restore', { outcome: 'definiteFailure' })).toEqual({ outcome: 'definiteFailure' });
  expect(() => execute(validated, 'restore', { outcome: 'invented' })).toThrow('Invalid function input');
  expect(() => execute(validated, 'badRestore', { outcome: 'accepted' })).toThrow('Invalid function output');
});

test('emitted TypeScript accepts exactly the declared command input and output literals', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dog-finite-contract-'));
  try {
    writeFileSync(join(directory, 'contract.ts'), emitContract(model));
    writeFileSync(join(directory, 'consumer.ts'), `
import type { CommandInput, CommandOutput } from './contract';
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
type Input = CommandInput<'dispatch'>;
type Output = CommandOutput<'dispatch'>;
type InputIsExact = Assert<Equal<Input, { payloadKind: 'body' | 'reference' }>>;
type OutputIsExact = Assert<Equal<Output, { outcome: 'accepted' | 'definiteFailure' | 'pendingVerification' }>>;
const input: Input = { payloadKind: 'reference' };
const output: Output = { outcome: 'pendingVerification' };
// @ts-expect-error Unsupported command input literal.
const badInput: Input = { payloadKind: 'serialized' };
// @ts-expect-error Unsupported command output literal.
const badOutput: Output = { outcome: 'invented' };
// @ts-expect-error Required output absent.
const missingOutput: Output = {};
`);
    writeFileSync(join(directory, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { types: [], strict: true, target: 'esnext', module: 'preserve', skipLibCheck: true, noEmit: true },
      files: ['contract.ts', 'consumer.ts'],
    }));
    const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    expect(() => execFileSync(process.execPath, [tsc, '-p', join(directory, 'tsconfig.json')], {
      encoding: 'utf8', timeout: 15_000, stdio: 'pipe',
    })).not.toThrow();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 25_000);
