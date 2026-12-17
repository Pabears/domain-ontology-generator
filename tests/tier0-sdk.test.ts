import { describe, expect, test } from 'bun:test';
import { validateMachine } from '../src/tier0/machine';
import { currentSdk, metaOntology, validateModel } from '../src/tier0';

const context = { id: 'sales', kind: 'context', term: '销售' };
const entity = { id: 'order', kind: 'entity', term: '订单', context: 'sales' };
const aggregate = { id: 'orders', kind: 'aggregate', term: '订单聚合', context: 'sales', root: 'order' };

describe('tier0 meta SDK', () => {
  test('names v3 as the current SDK and keeps v1 and v2 readable', () => {
    expect(metaOntology.currentSdk).toBe(currentSdk);
    expect(currentSdk).toBe('dog.tier0/v3');
    expect(metaOntology.readableSdks).toEqual(['dog.tier0/v1', 'dog.tier0/v2', 'dog.tier0/v3']);
    expect(metaOntology.conceptKinds).toEqual([
      'context', 'people', 'entity', 'valueObject', 'aggregate', 'command', 'event', 'invariant',
    ]);
    expect(metaOntology.fieldTypes).toEqual(['string', 'number', 'boolean']);
    expect(metaOntology.guardOps).toEqual(['always', 'eq', 'ne']);
  });

  test('rejects an unknown SDK and a link kind', () => {
    expect(() => validateModel({ sdk: 'dog.tier0/v4', version: '1', concepts: [] })).toThrow('Unknown model SDK');
    for (const sdk of metaOntology.readableSdks) {
      expect(() => validateModel({
        sdk, version: '1', machines: [], concepts: [{ id: 'link', kind: 'link', term: '关联', context: 'sales' }],
      })).toThrow();
    }
  });

  test('accepts one invariant with no predicate and more than one context', () => {
    const model = validateModel({
      sdk: 'dog.tier0/v1', version: '1', concepts: [
        context,
        { id: 'billing', kind: 'context', term: '账单' },
        entity,
        aggregate,
        { id: 'priced', kind: 'invariant', term: '已标价', context: 'sales', aggregate: 'orders' },
      ],
    });
    expect(model.concepts.map(concept => concept.id)).toEqual(['sales', 'billing', 'order', 'orders', 'priced']);
  });

  test('keeps entity attributes as strings and rejects an unknown guard', () => {
    expect(validateModel({
      sdk: 'dog.tier0/v1', version: '1', concepts: [
        context, { ...entity, attributes: { quantity: 'number' } }, aggregate,
      ],
    }).concepts[1]).toMatchObject({ attributes: { quantity: 'number' } });
    const invalid = {
      id: 'flow', aggregate: 'orders', states: ['open'], fields: { quantity: 'number' },
      rules: [{ id: 'go', from: 'open', command: 'place', guard: { op: 'gt', entityField: 'quantity', inputField: 'quantity' }, to: 'open', outcome: 'placed' }],
    };
    expect(() => validateMachine(invalid as never)).toThrow('Invalid guard');
  });
});
