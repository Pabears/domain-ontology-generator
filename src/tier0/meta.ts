// Meta ontology SDK. A layer-2 model is written against currentSdk.
// v1 and v2 remain readable. This module does not describe a business.

export const readableSdks = ['dog.tier0/v1', 'dog.tier0/v2', 'dog.tier0/v3'] as const;
export type SdkId = (typeof readableSdks)[number];
export const currentSdk = 'dog.tier0/v3' satisfies SdkId;

export const conceptKinds = [
  'context', 'people', 'entity', 'valueObject', 'aggregate', 'command', 'event', 'invariant',
] as const;
export type ConceptKind = (typeof conceptKinds)[number];

export const fieldTypes = ['string', 'number', 'boolean'] as const;
export type FieldType = (typeof fieldTypes)[number];

export const guardOps = ['always', 'eq', 'ne'] as const;
export type GuardOp = (typeof guardOps)[number];

const listed = (values: readonly string[], value: unknown): boolean =>
  typeof value === 'string' && values.includes(value);

export const isSdkId = (value: unknown): value is SdkId => listed(readableSdks, value);
export const isConceptKind = (value: unknown): value is ConceptKind => listed(conceptKinds, value);
export const isFieldType = (value: unknown): value is FieldType => listed(fieldTypes, value);
export const isGuardOp = (value: unknown): value is GuardOp => listed(guardOps, value);

export const metaOntology = {
  currentSdk,
  readableSdks,
  conceptKinds,
  fieldTypes,
  guardOps,
} as const;
