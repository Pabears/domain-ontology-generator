import { expect, test } from 'bun:test';
import { validateModel as validateV1 } from '../src/tier0/v1';
import { validateModel as validateV2 } from '../src/tier0/v2';

test('people remains exclusive to Tier 0 v3', () => {
  const concepts = [
    { id: 'root', kind: 'context', term: 'Root' },
    { id: 'person', kind: 'people', context: 'root', term: 'Person' },
  ];
  expect(() => validateV1({ sdk: 'dog.tier0/v1', version: '1', concepts }))
    .toThrow('Invalid concept');
  expect(() => validateV2({ sdk: 'dog.tier0/v2', version: '1', concepts }))
    .toThrow('Invalid concept kind');
});
