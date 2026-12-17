import { createHash } from 'node:crypto';
import { isFieldType, type FieldType as PrimitiveFieldType } from './meta';
import { cloneJson, validateModel as validateV2Model } from './v2';
import type { Concept as V2Concept } from './v2';
import { editMachine, validateMachine } from './machine';
import type { Machine, RuleEdit } from './machine';

type ReferenceField = { readonly type: 'ref'; readonly concept: string };
type StringEnumeration = { readonly type: 'enum'; readonly values: readonly [string, ...string[]] };
export type FieldType = PrimitiveFieldType | ReferenceField | StringEnumeration;
// Keep native proposals and imported model declarations within the same per-field bound.
export const maxStringEnumerationValues = 64;
type FieldMap = Readonly<Record<string, FieldType>>;

type V2Command = Extract<V2Concept, { readonly kind: 'command' }>;
type V2Event = Extract<V2Concept, { readonly kind: 'event' }>;
type V2Context = Extract<V2Concept, { readonly kind: 'context' }>;
export type ContextConcept = V2Context & { readonly parent?: string | null; readonly owner?: string };
export type PeopleConcept = { readonly id: string; readonly kind: 'people'; readonly term: string;
  readonly attributes?: Readonly<Record<string, string>> };
type Command = Omit<V2Command, 'input' | 'output'> & { readonly input: FieldMap; readonly output: FieldMap; readonly writes?: readonly string[] };
type Event = Omit<V2Event, 'payload'> & { readonly payload: FieldMap };
type FunctionConcept = { readonly id: string; readonly term: string; readonly kind: 'function'; readonly context: string;
  readonly input: FieldMap; readonly output: FieldMap; readonly source: string; readonly attributes?: Readonly<Record<string, string>> };
type Concept = Exclude<V2Concept, V2Command | V2Event | V2Context> | ContextConcept | PeopleConcept | Command | Event | FunctionConcept;

export interface DomainModel {
  readonly sdk: 'dog.tier0/v3';
  readonly version: string;
  readonly concepts: readonly Concept[];
  readonly machines: readonly Machine[];
  readonly [key: string]: unknown;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function own(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Derive review levels without normalizing the archived bytes of legacy flat models. */
export function contextLevels(concepts: readonly Concept[]): ReadonlyMap<string, number> {
  const contexts = concepts.filter((concept): concept is ContextConcept => concept.kind === 'context');
  if (!contexts.some(context => own(context, 'parent'))) {
    return new Map(contexts.map(context => [context.id, 0]));
  }
  const ids = new Set(contexts.map(context => context.id));
  for (const concept of concepts) {
    if (concept.kind === 'context' || concept.kind === 'people') continue;
    if (own(concept, 'parent')) throw new Error('Only a context can declare a parent: ' + concept.id);
    if (!ids.has(concept.context)) throw new Error('Invalid context reference: ' + concept.id);
  }
  const levels = new Map<string, number>();
  const children = new Map<string, string[]>();
  const queue: string[] = [];
  for (const context of contexts) {
    if (!own(context, 'parent')) throw new Error('Missing context parent: ' + context.id);
    if (own(context, 'level')) throw new Error('Context level is derived from its parent: ' + context.id);
    if (context.parent === null) {
      levels.set(context.id, 0);
      queue.push(context.id);
    } else {
      if (!text(context.parent) || !ids.has(context.parent)) throw new Error('Invalid context parent: ' + context.id);
      const siblings = children.get(context.parent);
      if (siblings) siblings.push(context.id);
      else children.set(context.parent, [context.id]);
    }
  }
  for (let index = 0; index < queue.length; index++) {
    const parent = queue[index]!;
    for (const child of children.get(parent) ?? []) {
      levels.set(child, levels.get(parent)! + 1);
      queue.push(child);
    }
  }
  if (levels.size !== contexts.length) {
    throw new Error('Context parent cycle blocks ' + contexts.find(context => !levels.has(context.id))!.id);
  }
  return levels;
}

function keys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(value).length === expected.length && expected.every(key => own(value, key));
}

function isRef(value: unknown): value is ReferenceField {
  return record(value) && keys(value, ['type', 'concept']) && value.type === 'ref' && text(value.concept);
}

function isStringEnumeration(value: unknown): value is StringEnumeration {
  if (!record(value) || !keys(value, ['type', 'values']) || value.type !== 'enum' ||
      !Array.isArray(value.values)) return false;
  return value.values.length > 0 && value.values.length <= maxStringEnumerationValues &&
    value.values.every(item => typeof item === 'string') &&
    new Set(value.values).size === value.values.length;
}

function projectFields(value: unknown): unknown {
  if (!record(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, isRef(item) || isStringEnumeration(item) ? 'string' : item]));
}

function projectConcept(value: unknown): unknown {
  if (!record(value)) return value;
  const projected = { ...value };
  for (const key of ['input', 'output', 'payload']) {
    if (key in projected) projected[key] = projectFields(projected[key]);
  }
  return projected;
}

function sameType(left: unknown, right: unknown): boolean {
  if (isFieldType(left) && isFieldType(right)) return left === right;
  return isRef(left) && isRef(right) && left.concept === right.concept;
}

const referenceKinds = new Set(['entity', 'valueObject', 'aggregate']);

function checkSchema(fields: unknown, concepts: Map<string, Record<string, unknown>>): void {
  if (!record(fields)) throw new Error('Invalid field type');
  for (const value of Object.values(fields)) {
    if (isFieldType(value) || isStringEnumeration(value)) continue;
    if (!isRef(value)) throw new Error('Invalid field type');
    const target = concepts.get(value.concept);
    if (!target || !referenceKinds.has(String(target.kind))) throw new Error('Invalid reference');
  }
}

function checkDomain(concepts: Map<string, Record<string, unknown>>): void {
  for (const concept of concepts.values()) {
    if (concept.kind === 'command' || concept.kind === 'event') {
      checkSchema(concept.kind === 'event' ? concept.payload : concept.input, concepts);
      if (concept.kind === 'command') checkSchema(concept.output, concepts);
    }
    if ('writes' in concept) {
      const writes = concept.writes;
      if (concept.kind !== 'command' || !Array.isArray(writes) || writes.some(id => !text(id)) ||
          new Set(writes).size !== writes.length) throw new Error('Invalid write set');
      for (const id of writes) {
        const target = concepts.get(id);
        if (!target || target.kind !== 'aggregate' || target.context !== concept.context) throw new Error('Invalid write set');
      }
    }
    if (concept.kind === 'function') {
      if (!text(concept.term) || !text(concept.source)) throw new Error('Invalid function');
      const context = concepts.get(String(concept.context));
      if (!context || context.kind !== 'context') throw new Error('Invalid context reference');
      checkSchema(concept.input, concepts);
      checkSchema(concept.output, concepts);
    }
    if ('judge' in concept) {
      const judge = concepts.get(String(concept.judge));
      if (concept.kind !== 'invariant' || !text(concept.judge) || !judge || judge.kind !== 'function' ||
          judge.context !== concept.context) throw new Error('Invalid judge');
    }
  }
}

function checkMachine(value: unknown): asserts value is Machine {
  if (!record(value) || !(keys(value, ['id', 'aggregate', 'states', 'fields', 'rules']) ||
      keys(value, ['id', 'aggregate', 'states', 'fields', 'rules', 'status'])) ||
      !text(value.id) || !text(value.aggregate) ||
      !Array.isArray(value.states) || !value.states.every(text) ||
      !record(value.fields) ||
      !Object.values(value.fields).every(isFieldType) ||
      !Array.isArray(value.rules)) {
    throw new Error('Invalid machine structure');
  }
  if (own(value, 'status') && !['active', 'experimental', 'proposed', 'historical'].includes(String(value.status))) {
    throw new Error('Invalid machine status');
  }

  for (const rule of value.rules) {
    if (!record(rule) || !(keys(rule, ['id', 'from', 'command', 'guard', 'to', 'outcome']) ||
        keys(rule, ['id', 'from', 'command', 'guard', 'to', 'outcome', 'sourceRefs'])) ||
        !text(rule.id) || !text(rule.from) || !text(rule.command) ||
        !text(rule.to) || !text(rule.outcome) || !record(rule.guard)) {
      throw new Error('Invalid rule structure');
    }
    if (own(rule, 'sourceRefs') && (!Array.isArray(rule.sourceRefs) || !rule.sourceRefs.length ||
        rule.sourceRefs.some(ref => !text(ref)) || new Set(rule.sourceRefs).size !== rule.sourceRefs.length)) {
      throw new Error('Invalid rule source references');
    }
    const guard = rule.guard;
    if (guard.op === 'always') {
      if (!keys(guard, ['op'])) throw new Error('Invalid guard structure');
    } else if (guard.op === 'eq' || guard.op === 'ne') {
      const compareField = keys(guard, ['op', 'entityField', 'inputField']) && text(guard.entityField);
      const compareBoolean = keys(guard, ['op', 'inputValue', 'inputField']) && typeof guard.inputValue === 'boolean';
      if (!text(guard.inputField) || (!compareField && !compareBoolean)) {
        throw new Error('Invalid guard structure');
      }
    } else {
      throw new Error('Invalid guard operation');
    }
  }
  validateMachine(value as unknown as Machine);
}

export function validateModel(raw: unknown): DomainModel {
  const safe = cloneJson(raw);
  if (!record(safe) || !own(safe, 'sdk') || safe.sdk !== 'dog.tier0/v3' ||
      !own(safe, 'version') || !text(safe.version) ||
      !own(safe, 'concepts') || !Array.isArray(safe.concepts) ||
      !own(safe, 'machines') || !Array.isArray(safe.machines)) {
    throw new Error('Invalid model structure');
  }

  validateV2Model({
    ...safe, sdk: 'dog.tier0/v2',
    concepts: safe.concepts.filter(item => !record(item) || (item.kind !== 'function' && item.kind !== 'people'))
      .map(projectConcept),
  });
  const concepts = new Map<string, Record<string, unknown>>();
  for (const item of safe.concepts) {
    if (!record(item) || !text(item.id)) throw new Error('Invalid concept');
    if (concepts.has(item.id)) throw new Error('Duplicate concept ID');
    concepts.set(item.id, item);
  }
  for (const item of concepts.values()) {
    if (item.kind === 'people') {
      const allowed = new Set(['id', 'kind', 'term', 'attributes']);
      if (!text(item.term) || Object.keys(item).some(key => !allowed.has(key)) ||
          (own(item, 'attributes') && (!record(item.attributes) ||
            Object.values(item.attributes).some(value => typeof value !== 'string')))) {
        throw new Error('Invalid people concept: ' + item.id);
      }
    }
    if (own(item, 'owner')) {
      const owner = typeof item.owner === 'string' ? concepts.get(item.owner) : undefined;
      if (item.kind !== 'context' || !text(item.owner) || owner?.kind !== 'people') {
        throw new Error('Invalid owner reference: ' + item.id);
      }
    }
  }
  checkDomain(concepts);
  contextLevels(safe.concepts as Concept[]);
  const machineIds = new Set<string>();
  for (const value of safe.machines) {
    checkMachine(value);
    if (machineIds.has(value.id)) throw new Error('Duplicate machine ID');
    machineIds.add(value.id);
    const aggregate = concepts.get(value.aggregate);
    if (!aggregate || aggregate.kind !== 'aggregate') throw new Error('Invalid machine aggregate');
    for (const rule of value.rules) {
      const command = concepts.get(rule.command);
      if (!command || command.kind !== 'command' || command.aggregate !== value.aggregate) {
        throw new Error('Invalid machine command');
      }
      if (rule.guard.op === 'eq' || rule.guard.op === 'ne') {
        const guard = rule.guard;
        const { inputField } = guard;
        const input = command.input;
        const expectedType = 'entityField' in guard ? value.fields[guard.entityField] : 'boolean';
        if (!record(input) || !own(input, inputField) || !sameType(expectedType, input[inputField])) {
          throw new Error('Invalid guard field types');
        }
      }
    }
  }
  return safe as unknown as DomainModel;
}

export function snapshot<const M extends DomainModel>(model: M): M {
  return validateModel(model) as M;
}

type Value = string | number | boolean;
type ValueOf<T> = T extends 'string' | ReferenceField ? string : T extends 'number' ? number : T extends 'boolean' ? boolean :
  T extends StringEnumeration ? T['values'][number] : never;
type FieldValues<T extends FieldMap> = { -readonly [K in keyof T]: ValueOf<T[K]> };
type Commands<M extends DomainModel> = Extract<M['concepts'][number], Command>;
export type CommandId<M extends DomainModel> = Commands<M>['id'];
// Parsed models cannot supply literal field types. Binding still checks their exact schema at runtime.
type CommandById<M extends DomainModel, I extends CommandId<M>> =
  string extends CommandId<M> ? Command : Extract<Commands<M>, { readonly id: I }>;
export type CommandInput<M extends DomainModel, I extends CommandId<M>> = FieldValues<CommandById<M, I>['input']>;
export type CommandOutput<M extends DomainModel, I extends CommandId<M>> = FieldValues<CommandById<M, I>['output']>;

function acceptValue(value: unknown, schema: unknown): value is Value {
  if (schema === 'string') return typeof value === 'string';
  if (schema === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (schema === 'boolean') return typeof value === 'boolean';
  if (isStringEnumeration(schema)) return typeof value === 'string' && schema.values.includes(value);
  return isRef(schema) && text(value);
}

function readFields(value: unknown, fields: unknown, label: string): Record<string, Value> {
  if (!record(value) || !record(fields)) throw new Error(label);
  const expected = Object.keys(fields);
  if (Object.keys(value).length !== expected.length || expected.some(key => !own(value, key))) throw new Error(label);
  for (const [key, schema] of Object.entries(fields)) {
    if (!acceptValue(value[key], schema)) throw new Error(label);
  }
  return value as Record<string, Value>;
}

export function bindCommand<const M extends DomainModel, I extends CommandId<M>>(
  model: M,
  id: I,
  handler: (input: CommandInput<NoInfer<M>, NoInfer<I>>) => CommandOutput<NoInfer<M>, NoInfer<I>> |
    Promise<CommandOutput<NoInfer<M>, NoInfer<I>>>,
): (input: CommandInput<M, I>) => Promise<CommandOutput<M, I>> {
  const command = validateModel(model).concepts.find(item => item.id === id);
  if (command?.kind !== 'command') throw new Error('Unknown command ID');
  return async value => {
    const input = readFields(cloneJson(value), command.input, 'Invalid command input') as CommandInput<M, I>;
    const result = await handler(input);
    return readFields(cloneJson(result), command.output, 'Invalid command output') as CommandOutput<M, I>;
  };
}

export function judgeHash(source: string): string {
  return createHash('sha256').update(source).digest('hex');
}

export function execute(model: DomainModel, id: string, input: Readonly<Record<string, Value>>): Record<string, Value> {
  const concept = model.concepts.find(item => item.id === id) as Record<string, unknown> | undefined;
  if (!concept || concept.kind !== 'function' || typeof concept.source !== 'string') throw new Error('Unknown function');
  const checked = readFields(input, concept.input, 'Invalid function input');
  let output: unknown;
  try {
    output = new Function('input', `'use strict';\n${concept.source}`)(checked);
  } catch (error) {
    throw error instanceof Error ? error : new Error('Function rejected');
  }
  return readFields(output, concept.output, 'Invalid function output');
}

export function runJudges(model: DomainModel, aggregateId: string, input: Readonly<Record<string, Value>>): void {
  for (const concept of model.concepts) {
    if (concept.kind !== 'invariant' || concept.aggregate !== aggregateId || !('judge' in concept)) continue;
    execute(model, String(concept.judge), input);
  }
}

export function reviseMachine(
  model: DomainModel,
  nextVersion: string,
  machineId: string,
  edits: readonly RuleEdit[],
): DomainModel {
  const current = snapshot(model);
  if (!text(nextVersion) || nextVersion === current.version) throw new Error('Invalid next version');
  const index = current.machines.findIndex(machine => machine.id === machineId);
  const machine = current.machines[index];
  if (!machine) throw new Error('Unknown machine ID');
  const machines = current.machines.slice();
  machines[index] = editMachine(machine, edits);
  return validateModel({ ...current, version: nextVersion, machines });
}

function quoted(value: string): string {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function literal(value: unknown, depth = 0): string {
  if (typeof value === 'string') return quoted(value);
  if (Object.is(value, -0)) return '-0';
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  const indent = '  '.repeat(depth);
  const childIndent = '  '.repeat(depth + 1);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return `[\n${value.map(item => `${childIndent}${literal(item, depth + 1)},`).join('\n')}\n${indent}]`;
  }
  if (!record(value)) throw new Error('Invalid JSON value');
  const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (entries.length === 0) return '{}';
  const properties = entries.map(([key, item]) => {
    const name = quoted(key);
    return `${childIndent}${key === '__proto__' ? `[${name}]` : name}: ${literal(item, depth + 1)},`;
  });
  return `{\n${properties.join('\n')}\n${indent}}`;
}

export function hasStringEnumerations(model: DomainModel): boolean {
  return model.concepts.some(item => {
    const fields = item.kind === 'command' || item.kind === 'function' ? [item.input, item.output] :
      item.kind === 'event' ? [item.payload] : [];
    return fields.some(map => Object.values(map).some(isStringEnumeration));
  });
}

export function emitContract(model: DomainModel): string {
  const checked = validateModel(model);
  const data = literal(checked);
  // Retain previously emitted bytes and hashes until a model opts into finite values.
  const hasEnumeration = hasStringEnumerations(checked);
  const enumValue = hasEnumeration ? "T extends { readonly type: 'enum'; readonly values: readonly (infer V extends string)[] } ? V : " : '';
  const commandOutput = hasEnumeration
    ? 'export type CommandOutput<I extends CommandId> = FieldValues<Extract<Commands<Concept>, { readonly id: I }>[\'output\']>;\n'
    : '';
  return `export const domainModel = ${data} as const;

type Machine = (typeof domainModel.machines)[number];
type Concept = (typeof domainModel.concepts)[number];
type IdOf<T> = T extends { readonly id: infer I extends string } ? I : never;
type ValueOf<T> = T extends 'string' ? string : T extends 'number' ? number : T extends 'boolean' ? boolean : T extends { readonly type: 'ref' } ? string : ${enumValue}never;
type FieldValues<T> = { -readonly [K in keyof T]: ValueOf<T[K]> };
type Commands<T> = T extends { readonly kind: 'command' } ? T : never;
type SnapshotOf<T> = T extends { readonly states: readonly (infer S)[]; readonly fields: infer F }
  ? { state: S; fields: FieldValues<F> }
  : never;
type InputOf<T> = T extends { readonly input: infer F } ? FieldValues<F> : never;

export type MachineId = IdOf<Machine>;
export type CommandId = IdOf<Commands<Concept>>;
export type EntitySnapshot<I extends MachineId> = SnapshotOf<Extract<Machine, { readonly id: I }>>;
export type CommandInput<I extends CommandId> = InputOf<Extract<Commands<Concept>, { readonly id: I }>>;
${commandOutput}`;
}
