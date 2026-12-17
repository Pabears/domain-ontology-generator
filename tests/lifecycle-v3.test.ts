import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decide, editMachine, validateMachine, type Machine, type Rule } from '../src/tier0/machine';
import { snapshot, reviseMachine, emitContract, type DomainModel } from '../src/tier0/v3';
import { validateModel, diffModels } from '../src/tier0';

const stale: Rule = {
  id: 'reject-stale', from: 'awaiting_review', command: 'approve',
  guard: { op: 'ne', entityField: 'revision', inputField: 'revision' },
  to: 'awaiting_review', outcome: 'stale_revision',
};
const current: Rule = {
  id: 'approve-current', from: 'awaiting_review', command: 'approve',
  guard: { op: 'eq', entityField: 'revision', inputField: 'revision' },
  to: 'reviewed', outcome: 'accepted',
};
const machine: Machine = {
  id: 'approval', aggregate: 'request',
  states: ['awaiting_review', 'reviewed'], fields: { revision: 'number' },
  rules: [stale, current],
};
const model: DomainModel = {
  sdk: 'dog.tier0/v3', version: '1',
  concepts: [
    { kind: 'context', id: 'review', term: 'Review' },
    { kind: 'entity', id: 'request-root', term: 'Request', context: 'review' },
    { kind: 'aggregate', id: 'request', term: 'Request aggregate', context: 'review', root: 'request-root' },
    { kind: 'command', id: 'approve', term: 'Approve', context: 'review', aggregate: 'request', input: { revision: 'number' }, output: {} },
    { kind: 'command', id: 'reopen', term: 'Reopen', context: 'review', aggregate: 'request', input: {}, output: {} },
  ],
  machines: [machine],
};
const entity = { state: 'awaiting_review', fields: { revision: 2 } } as const;
const replay = { revision: 1 };
const now = { revision: 2 };
const staleResult = { ruleId: 'reject-stale', state: 'awaiting_review', outcome: 'stale_revision' };
const currentResult = { ruleId: 'approve-current', state: 'reviewed', outcome: 'accepted' };
const replacement: Rule = { ...stale, outcome: 'obsolete' };
const override = [{ op: 'override', rule: replacement }] as const;
const reopen: Rule = {
  id: 'reopen-rule', from: 'reviewed', command: 'reopen',
  guard: { op: 'always' }, to: 'awaiting_review', outcome: 'reopened',
};

describe('state machine and v3 revisions', () => {
  test('decides revisions and preserves both models across a stable-ID override', () => {
    const before = snapshot(model);
    validateMachine(machine);
    validateModel(before);
    expect(decide(machine, entity, 'approve', replay)).toEqual(staleResult);
    expect(decide(machine, entity, 'approve', now)).toEqual(currentResult);

    const after = reviseMachine(before, '2', 'approval', override);
    const oldMachine = before.machines[0]!;
    const newMachine = after.machines[0]!;
    expect(decide(oldMachine, entity, 'approve', replay)).toEqual(staleResult);
    expect(decide(newMachine, entity, 'approve', replay)).toEqual({ ...staleResult, outcome: 'obsolete' });
    expect(decide(newMachine, entity, 'approve', now)).toEqual(currentResult);
    expect(entity).toEqual({ state: 'awaiting_review', fields: { revision: 2 } });
    expect(replay).toEqual({ revision: 1 });
    expect(diffModels(before, after)).toMatchObject({
      rules: [{ machine: 'approval', added: [], removed: [], changed: ['reject-stale'] }],
    });
    expect(() => reviseMachine(before, '1', 'approval', override)).toThrow();
    expect(() => diffModels(before, { ...after, version: before.version })).toThrow();
  });

  test('appends a separate command group without mutating its source', () => {
    const edited = editMachine(machine, [{ op: 'append', rule: reopen }]);
    expect(decide(edited, { state: 'reviewed', fields: { revision: 2 } }, 'reopen', {}))
      .toEqual({ ruleId: 'reopen-rule', state: 'awaiting_review', outcome: 'reopened' });
    expect(machine.rules).toEqual([stale, current]);
    const updated = reviseMachine(snapshot(model), '2', 'approval', [{ op: 'append', rule: reopen }]);
    expect(decide(updated.machines[0]!, { state: 'reviewed', fields: { revision: 2 } }, 'reopen', {}))
      .toEqual({ ruleId: 'reopen-rule', state: 'awaiting_review', outcome: 'reopened' });
  });

  test('rejects invalid edits and incomplete or conflicting guard groups', () => {
    expect(() => editMachine(machine, [{ op: 'append', rule: stale }])).toThrow();
    expect(() => editMachine(machine, [{ op: 'override', rule: { ...stale, id: 'unknown' } }])).toThrow();
    expect(() => editMachine(machine, [override[0], override[0]])).toThrow();
    expect(() => editMachine(machine, [{ op: 'append', rule: { ...reopen, from: 'awaiting_review', command: 'approve' } }])).toThrow();
    expect(() => validateMachine({ ...machine, rules: [stale] })).toThrow();
    expect(() => validateMachine({ ...machine, rules: [stale, { ...current, guard: stale.guard }] })).toThrow();
    expect(() => reviseMachine(snapshot(model), '2', 'missing', override)).toThrow();
    expect(() => reviseMachine(snapshot(model), '2', 'approval', [{ op: 'append', rule: { ...reopen, command: 'foreign' } }])).toThrow();
  });

  test('validates fields and input values before deciding', () => {
    expect(() => decide(machine, { state: 'missing', fields: { revision: 2 } }, 'approve', now)).toThrow();
    expect(() => decide(machine, { state: 'awaiting_review', fields: {} }, 'approve', now)).toThrow();
    expect(() => decide(machine, { state: 'awaiting_review', fields: { revision: '2' } }, 'approve', now)).toThrow();
    expect(() => decide(machine, { state: 'awaiting_review', fields: { revision: 2, extra: true } }, 'approve', now)).toThrow();
    expect(() => decide(machine, entity, 'approve', { revision: Infinity })).toThrow();
    expect(() => decide(machine, entity, 'approve', { revision: '2' })).toThrow();
    expect(() => decide(machine, entity, 'approve', Object.create({ revision: 2 }))).toThrow();
    expect(() => decide(machine, entity, 'unknown', {})).toThrow();
    expect(() => snapshot({ ...model, machines: [{ ...machine, fields: { revision: 'string' } }] })).toThrow();
  });

  test('snapshot rejects extra guard properties', () => {
    const malformed = { ...stale, guard: { ...stale.guard, extra: true } };
    const input = { ...model, machines: [{ ...machine, rules: [malformed, current] }] };
    expect(() => snapshot(input as DomainModel)).toThrow();
  });

  test('emits a standalone TypeScript module equal to the snapshot', async () => {
    const expected = snapshot(model);
    const directory = await mkdtemp(join(tmpdir(), 'tier0-contract-'));
    try {
      const path = join(directory, 'contract.ts');
      await writeFile(path, emitContract(expected), 'utf8');
      const loaded = await import(pathToFileURL(path).href);
      expect(loaded.domainModel).toEqual(expected);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});