import { describe, expect, test } from 'bun:test';
import { checkDispatch } from '../src/dispatch-typecheck';
import { dispatchStatus } from '../src/dispatch-binding';
import type { WorkOrder } from '../src/work-orders';

const files = {
  'contract.ts': 'export type Input = string;',
  'machine.ts': 'export {};',
  'meta.ts': 'export {};',
  'subject.ts': "import type {Input} from './contract'; export function dispatch(value: Input): void {}",
};
const importDispatch = "import {dispatch} from './subject';\n";

describe('dispatch type checking', () => {
  test('accepts a valid call', () => {
    expect(() => checkDispatch(files, importDispatch + "dispatch('valid');")).not.toThrow();
  });

  test.each([
    ['unsuppressed', 'dispatch(123);'],
    ['ts-ignore', '// @ts-ignore\ndispatch(123);'],
    ['ts-nocheck', '// @ts-nocheck\n' + importDispatch + 'dispatch(123);'],
  ])('rejects a wrong argument type: %s', (name, source) => {
    const testSource = name === 'ts-nocheck' ? source : importDispatch + source;
    expect(() => checkDispatch(files, testSource)).toThrow();
  });
});

test('late pair failure does not block a newer authorization', () => {
  const order: WorkOrder = {
    id: 'x', revision: 1, raw: '', sha256: 'x', ontology: 'x',
    events: [
      { seq: 1, kind: 'queued', actor: 'host', at: '', data: { dispatch: 'contract-pair' } },
      { seq: 2, kind: 'node-completed', actor: 'host', at: '', data: { stage: 'S4' } },
      { seq: 3, kind: 'pair-started', actor: 'host', at: '', data: { authorizationSeq: 2 } },
      { seq: 4, kind: 'node-completed', actor: 'host', at: '', data: { stage: 'S4' } },
    ],
  };
  const before = dispatchStatus(order);
  expect(before?.authorizationSeq).toBe(4);
  order.events.push({ seq: 5, kind: 'pair-failed', actor: 'host', at: '', data: { authorizationSeq: 2 } });
  const after = dispatchStatus(order);
  expect(after?.authorizationSeq).toBe(4);
  expect(after?.status).toBe(before?.status);
  order.events.push({ seq: 6, kind: 'pair-failed', actor: 'host', at: '', data: { authorizationSeq: 4 } });
  expect(dispatchStatus(order)?.authorizationSeq).toBe(4);
  expect(dispatchStatus(order)?.status).toBe('pair-failed');
});
