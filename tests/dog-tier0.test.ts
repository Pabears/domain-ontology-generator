import { describe, expect, test } from 'bun:test';
import { diffModels, validateModel } from '../src/tier0/v1';
import type { DomainModel } from '../src/tier0/v1';

const library = {
  sdk: 'dog.tier0/v1',
  version: '1.0.0',
  concepts: [
    { id: 'library', kind: 'context', term: 'Library' },
    { id: 'book', kind: 'entity', term: 'Book', context: 'library', attributes: { isbn: 'string' } },
    { id: 'loan', kind: 'aggregate', term: 'Loan', context: 'library', root: 'book' },
    { id: 'borrow', kind: 'command', term: 'Borrow', context: 'library', aggregate: 'loan' },
    { id: 'borrowed', kind: 'event', term: 'Borrowed', context: 'library', aggregate: 'loan' },
    { id: 'loan-limit', kind: 'invariant', term: 'Loan limit', context: 'library', aggregate: 'loan' },
    { id: 'isbn', kind: 'valueObject', term: 'ISBN', context: 'library' },
  ],
} as const satisfies DomainModel;

const warehouse = {
  sdk: 'dog.tier0/v1',
  version: '2026.1',
  concepts: [
    { id: 'warehouse', kind: 'context', term: 'Warehouse' },
    { id: 'item', kind: 'entity', term: 'Stock item', context: 'warehouse', attributes: { sku: 'string', quantity: 'number' } },
    { id: 'stock', kind: 'aggregate', term: 'Stock', context: 'warehouse', root: 'item' },
    { id: 'receive', kind: 'command', term: 'Receive stock', context: 'warehouse', aggregate: 'stock' },
    { id: 'received', kind: 'event', term: 'Stock received', context: 'warehouse', aggregate: 'stock' },
    { id: 'nonnegative', kind: 'invariant', term: 'Nonnegative stock', context: 'warehouse', aggregate: 'stock' },
    { id: 'location', kind: 'valueObject', term: 'Location', context: 'warehouse' },
  ],
} as const satisfies DomainModel;

function jsonCopy(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

describe('validateModel', () => {
  test('validates independent library and warehouse models from JSON', () => {
    expect<unknown>(validateModel(jsonCopy(library))).toEqual(library);
    expect<unknown>(validateModel(jsonCopy(warehouse))).toEqual(warehouse);
  });

  test('rejects malformed declarations and unknown kinds', () => {
    const invalid: unknown[] = [
      null,
      [],
      {},
      { ...library, sdk: 'dog.tier0/v2' },
      { ...library, version: 1 },
      { ...library, concepts: {} },
      { ...library, concepts: [null] },
      { ...library, concepts: [{ id: '', kind: 'context', term: 'Library' }] },
      { ...library, concepts: [{ id: 'x', kind: 'unknown', term: 'X' }] },
      { ...library, concepts: [{ id: 'x', kind: 'context', term: 3 }] },
      { ...library, concepts: [{ id: 'x', kind: 'context', term: 'X', attributes: { field: 3 } }] },
      { ...library, concepts: [{ id: 'x', kind: 'entity', term: 'X', context: 3 }] },
    ];
    for (const value of invalid) {
      expect(() => validateModel(value)).toThrow();
    }
  });

  test('rejects duplicate IDs', () => {
    expect(() => validateModel({
      ...library,
      concepts: [...library.concepts, { id: 'book', kind: 'context', term: 'Another' }],
    })).toThrow();
  });

  test('rejects missing, unknown, or incorrectly typed context references', () => {
    for (const context of [undefined, 'missing', 'book']) {
      expect(() => validateModel({
        ...library,
        concepts: [...library.concepts, { id: 'extra', kind: 'entity', term: 'Extra', context }],
      })).toThrow();
    }
  });

  test('rejects aggregate roots that are missing, not entities, or in another context', () => {
    const base = [
      { id: 'a', kind: 'context', term: 'A' },
      { id: 'b', kind: 'context', term: 'B' },
      { id: 'entity-b', kind: 'entity', term: 'Entity B', context: 'b' },
      { id: 'value-a', kind: 'valueObject', term: 'Value A', context: 'a' },
    ];
    for (const root of [undefined, 'missing', 'value-a', 'entity-b']) {
      expect(() => validateModel({
        sdk: 'dog.tier0/v1', version: '1',
        concepts: [...base, { id: 'agg', kind: 'aggregate', term: 'Aggregate', context: 'a', root }],
      })).toThrow();
    }
  });

  test('rejects command, event and invariant aggregate references with invalid ownership', () => {
    const base = [
      { id: 'a', kind: 'context', term: 'A' },
      { id: 'b', kind: 'context', term: 'B' },
      { id: 'entity-a', kind: 'entity', term: 'Entity A', context: 'a' },
      { id: 'entity-b', kind: 'entity', term: 'Entity B', context: 'b' },
      { id: 'agg-b', kind: 'aggregate', term: 'Aggregate B', context: 'b', root: 'entity-b' },
    ];
    for (const kind of ['command', 'event', 'invariant']) {
      for (const aggregate of [undefined, 'missing', 'entity-a', 'agg-b']) {
        expect(() => validateModel({
          sdk: 'dog.tier0/v1', version: '1',
          concepts: [...base, { id: 'operation', kind, term: 'Operation', context: 'a', aggregate }],
        })).toThrow();
      }
    }
  });
});

describe('diffModels', () => {
  test('reports added, changed and removed IDs in sorted order across versions', () => {
    const next = {
      sdk: 'dog.tier0/v1', version: '1.1.0',
      concepts: [
        { id: 'library', kind: 'context', term: 'Library' },
        { id: 'book', kind: 'entity', term: 'Catalog book', context: 'library', attributes: { isbn: 'string' } },
        { id: 'loan', kind: 'aggregate', term: 'Loan', context: 'library', root: 'book' },
        { id: 'borrow', kind: 'command', term: 'Borrow', context: 'library', aggregate: 'loan' },
        { id: 'borrowed', kind: 'event', term: 'Borrowed', context: 'library', aggregate: 'loan' },
        { id: 'loan-limit', kind: 'invariant', term: 'Revised loan limit', context: 'library', aggregate: 'loan' },
        { id: 'z-reserve', kind: 'command', term: 'Reserve', context: 'library', aggregate: 'loan' },
        { id: 'a-return', kind: 'command', term: 'Return', context: 'library', aggregate: 'loan' },
      ],
    } as const satisfies DomainModel;
    expect(diffModels(validateModel(jsonCopy(library)), validateModel(jsonCopy(next)))).toEqual({
      added: ['a-return', 'z-reserve'], changed: ['book', 'loan-limit'], removed: ['isbn'],
    });
    expect<unknown>(validateModel(jsonCopy(library))).toEqual(library);
  });

  test('ignores concept order and object key order, including attribute keys', () => {
    const previous = validateModel({
      sdk: 'dog.tier0/v1', version: '1', concepts: [
        { id: 'ctx', kind: 'context', term: 'Context' },
        { id: 'item', kind: 'entity', term: 'Item', context: 'ctx', attributes: { a: 'A', b: 'B' } },
      ],
    });
    const next = validateModel({
      concepts: [
        { attributes: { b: 'B', a: 'A' }, context: 'ctx', term: 'Item', kind: 'entity', id: 'item' },
        { term: 'Context', kind: 'context', id: 'ctx' },
      ], version: '2', sdk: 'dog.tier0/v1',
    });
    expect(diffModels(previous, next)).toEqual({ added: [], changed: [], removed: [] });
  });

  test('allows identical models at the same version but rejects changed content', () => {
    expect(diffModels(validateModel(jsonCopy(warehouse)), validateModel(jsonCopy(warehouse)))).toEqual({
      added: [], changed: [], removed: [],
    });
    const changed = validateModel({
      ...warehouse,
      concepts: warehouse.concepts.map((concept) => concept.id === 'item' ? { ...concept, term: 'Inventory item' } : concept),
    });
    expect(() => diffModels(validateModel(jsonCopy(warehouse)), changed)).toThrow();
  });

  test('sorts multiple removed IDs and detects attribute changes', () => {
    const previous = validateModel({
      sdk: 'dog.tier0/v1', version: '1', concepts: [
        { id: 'ctx', kind: 'context', term: 'Context' },
        { id: 'item', kind: 'entity', term: 'Item', context: 'ctx', attributes: { count: 'number' } },
        { id: 'z', kind: 'valueObject', term: 'Z', context: 'ctx' },
        { id: 'a', kind: 'valueObject', term: 'A', context: 'ctx' },
      ],
    });
    const next = validateModel({
      sdk: 'dog.tier0/v1', version: '2', concepts: [
        { id: 'ctx', kind: 'context', term: 'Context' },
        { id: 'item', kind: 'entity', term: 'Item', context: 'ctx', attributes: { count: 'integer' } },
      ],
    });
    expect(diffModels(previous, next)).toEqual({ added: [], changed: ['item'], removed: ['a', 'z'] });
  });
});