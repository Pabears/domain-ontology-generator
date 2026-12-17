import { describe, expect, test } from 'bun:test';
import { validateModel as validateV2 } from '../src/tier0/v2';
import { contextLevels, execute, runJudges, validateModel } from '../src/tier0/v3';

const source = "if (!input.root.startsWith('/')) throw new Error('root changed');\nreturn { ok: true };\n";

const model = {
  sdk: 'dog.tier0/v3', version: '1',
  concepts: [
    { id: 'dog', kind: 'context', term: 'DOG' },
    { id: 'root', kind: 'entity', context: 'dog', term: '项目根' },
    { id: 'project', kind: 'aggregate', context: 'dog', root: 'root', term: '项目' },
    { id: 'canonical', kind: 'function', context: 'dog', term: '路径是否规范',
      input: { root: 'string' }, output: { ok: 'boolean' }, source },
    { id: 'register', kind: 'command', context: 'dog', aggregate: 'project', term: '登记',
      input: { root: 'string' }, output: { projectId: { type: 'ref', concept: 'project' } }, writes: ['project'] },
    { id: 'sameRoot', kind: 'invariant', context: 'dog', aggregate: 'project', term: '路径决定身份',
      judge: 'canonical' },
  ],
  machines: [],
};

describe('v3 domain extensions', () => {
  test('accepts a reference, a write set, and a function', () => {
    const checked = validateModel(model);
    expect(checked.concepts.find(concept => concept.id === 'register')).toMatchObject({ writes: ['project'] });
    expect(checked.concepts.find(concept => concept.id === 'canonical')).toMatchObject({ kind: 'function', source });
  });

  test('rejects a broken reference, write set, judge, or function', () => {
    expect(() => validateModel({ ...model, concepts: model.concepts.map(concept => concept.id === 'register'
      ? { ...concept, output: { projectId: { type: 'ref', concept: 'missing' } } } : concept) })).toThrow('Invalid reference');
    expect(() => validateModel({ ...model, concepts: model.concepts.map(concept => concept.id === 'register'
      ? { ...concept, writes: ['root'] } : concept) })).toThrow('Invalid write set');
    expect(() => validateModel({ ...model, concepts: model.concepts.map(concept => concept.id === 'sameRoot'
      ? { ...concept, judge: 'register' } : concept) })).toThrow('Invalid judge');
    expect(() => validateModel({ ...model, concepts: model.concepts.map(concept => concept.id === 'canonical'
      ? { ...concept, source: '' } : concept) })).toThrow('Invalid function');
    const { machines: _machines, ...withoutMachines } = model;
    expect(() => validateV2({ ...withoutMachines, sdk: 'dog.tier0/v2',
      concepts: model.concepts.filter(concept => concept.kind !== 'function')
        .map(({ writes: _writes, judge: _judge, ...concept }) => concept) })).toThrow('Invalid command');
  });

  test('executes the function stored in the model', () => {
    const checked = validateModel(model);
    expect(execute(checked, 'canonical', { root: '/work' })).toEqual({ ok: true });
    expect(() => execute(checked, 'canonical', { root: 'work' })).toThrow('root changed');
    expect(() => runJudges(checked, 'project', { root: '/work' })).not.toThrow();
    expect(() => runJudges(checked, 'project', { root: 'work' })).toThrow('root changed');
  });
});

describe('v3 context hierarchy', () => {
  const [dog, ...members] = model.concepts;
  const operations = { id: 'operations', kind: 'context', term: '运维', parent: 'dog' };
  const monitoring = { id: 'monitoring', kind: 'context', term: '监控', parent: 'operations' };

  test('derives levels through parent IDs and keeps parentless snapshots byte-for-byte equivalent', () => {
    const flat = { ...model, concepts: model.concepts.map(concept => concept.id === 'root'
      ? { ...concept, parent: 'a legacy metadata value' } : concept) };
    const legacy = validateModel(flat);
    expect(JSON.stringify(legacy)).toBe(JSON.stringify(flat));
    expect(Object.fromEntries(contextLevels(legacy.concepts))).toEqual({ dog: 0 });

    const revised = { ...model, concepts: [monitoring, { ...dog, parent: null }, ...members, operations,
      { id: 'sales', kind: 'context', term: '销售', parent: null }] };
    const checked = validateModel(revised);
    expect(JSON.stringify(checked)).toBe(JSON.stringify(revised));
    expect(Object.fromEntries(contextLevels(checked.concepts))).toEqual({
      dog: 0, sales: 0, operations: 1, monitoring: 2,
    });
  });

  test('requires each declared parent to be a context ID or null and forbids parent cycles', () => {
    const revise = (...contexts: unknown[]) => validateModel({ ...model, concepts: [...contexts, ...members] });
    expect(() => revise(dog, operations)).toThrow('Missing context parent: dog');
    expect(() => revise({ ...dog, parent: null, level: 0 })).toThrow('Context level is derived');
    for (const parent of ['absent', 'root', 0, '']) {
      expect(() => revise({ ...dog, parent: null }, { ...operations, parent })).toThrow('Invalid context parent: operations');
    }
    expect(() => revise({ ...dog, parent: 'dog' })).toThrow('Context parent cycle');
    expect(() => revise({ ...dog, parent: null }, { ...operations, parent: 'monitoring' }, monitoring))
      .toThrow('Context parent cycle');
    expect(() => revise({ ...dog, parent: null }, { ...operations, context: 'dog' })).toThrow('Context cannot have a context');
    expect(() => revise({ ...dog, parent: null }, { id: 'other', kind: 'entity', term: '其它', context: 'dog', parent: 'dog' }))
      .toThrow('Only a context can declare a parent: other');
    expect(() => revise({ ...dog, parent: null }, { id: 'other', kind: 'function', term: '其它', context: ['dog'],
      input: {}, output: {}, source })).toThrow('Invalid context reference');
  });
});
