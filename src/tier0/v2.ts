// DOG Tier 0 version two. Schemas describe data shape, not business semantics.
import { isConceptKind, isFieldType, type FieldType } from './meta';
export type { FieldType };
export type FieldMap = Readonly<Record<string, FieldType>>;

type Base = { readonly id: string; readonly term: string; readonly attributes?: Readonly<Record<string, string>> };
export type Concept = Base & (
  | { readonly kind: 'context'; readonly context?: never }
  | { readonly kind: 'entity' | 'valueObject'; readonly context: string }
  | { readonly kind: 'aggregate'; readonly context: string; readonly root: string }
  | { readonly kind: 'command'; readonly context: string; readonly aggregate: string; readonly input: FieldMap; readonly output: FieldMap }
  | { readonly kind: 'event'; readonly context: string; readonly aggregate: string; readonly payload: FieldMap }
  | { readonly kind: 'invariant'; readonly context: string; readonly aggregate: string }
);
export interface DomainModel {
  readonly sdk: 'dog.tier0/v2';
  readonly version: string;
  readonly concepts: readonly Concept[];
  readonly [key: string]: unknown;
}

type Commands<M extends DomainModel> = Extract<M['concepts'][number], { readonly kind: 'command' }>;
export type CommandId<M extends DomainModel> = Commands<M>['id'];
type Command<M extends DomainModel, K extends CommandId<M>> = Extract<Commands<M>, { readonly id: K }>;
type Value<T> = T extends 'string' ? string : T extends 'number' ? number : T extends 'boolean' ? boolean : never;
type Fields<F extends FieldMap> = { -readonly [P in keyof F]: Value<F[P]> };
export type CommandInput<M extends DomainModel, K extends CommandId<M>> = Fields<Command<M, K>['input']>;
export type CommandOutput<M extends DomainModel, K extends CommandId<M>> = Fields<Command<M, K>['output']>;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export function cloneJson(value: unknown, ancestors = new Set<object>()): Json {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object') throw new Error('Invalid JSON value');
  if (ancestors.has(value)) throw new Error('Cyclic JSON value');
  const proto = Object.getPrototypeOf(value);
  if (Array.isArray(value) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
    throw new Error('Invalid JSON object');
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const result: Json[] = [];
      for (let i = 0; i < value.length; i++) {
        if (!Object.prototype.hasOwnProperty.call(value, i)) throw new Error('Sparse JSON array');
        result.push(cloneJson(value[i], ancestors));
      }
      if (Reflect.ownKeys(value).some(k => k !== 'length' && (typeof k !== 'string' || !/^(0|[1-9]\d*)$/.test(k) || Number(k) >= value.length))) throw new Error('Invalid JSON array');
      return result;
    }
    const entries: [string, Json][] = [];
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') throw new Error('Invalid JSON key');
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new Error('Invalid JSON property');
      entries.push([key, cloneJson(descriptor.value, ancestors)]);
    }
    return Object.fromEntries(entries);
  } finally { ancestors.delete(value); }
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function text(value: unknown): value is string { return typeof value === 'string' && value.length > 0; }
function fieldMap(value: unknown): value is FieldMap {
  return record(value) && Object.values(value).every(isFieldType);
}
export function validateModel(raw: unknown): DomainModel {
  const model = cloneJson(raw);
  if (!record(model) || model.sdk !== 'dog.tier0/v2' || !text(model.version) || !Array.isArray(model.concepts)) throw new Error('Invalid model structure');
  const concepts = new Map<string, Record<string, unknown>>();
  for (const item of model.concepts) {
    if (!record(item) || !text(item.id) || !text(item.term) || typeof item.kind !== 'string') throw new Error('Invalid concept');
    if (!isConceptKind(item.kind)) throw new Error('Invalid concept kind');
    if (concepts.has(item.id)) throw new Error('Duplicate concept ID');
    if ('attributes' in item && (!record(item.attributes) || Object.values(item.attributes).some(v => typeof v !== 'string'))) throw new Error('Invalid attributes');
    switch (item.kind) {
      case 'context': if ('context' in item) throw new Error('Context cannot have a context'); break;
      case 'entity': case 'valueObject': if (!text(item.context)) throw new Error('Invalid context reference'); break;
      case 'aggregate': if (!text(item.context) || !text(item.root)) throw new Error('Invalid aggregate'); break;
      case 'command': if (!text(item.context) || !text(item.aggregate) || !fieldMap(item.input) || !fieldMap(item.output)) throw new Error('Invalid command'); break;
      case 'event': if (!text(item.context) || !text(item.aggregate) || !fieldMap(item.payload)) throw new Error('Invalid event'); break;
      case 'invariant': if (!text(item.context) || !text(item.aggregate)) throw new Error('Invalid invariant'); break;
      default: throw new Error('Invalid concept kind');
    }
    concepts.set(item.id, item);
  }
  for (const item of concepts.values()) {
    if (item.kind !== 'context') {
      const context = typeof item.context === 'string' ? concepts.get(item.context) : undefined;
      if (!context || context.kind !== 'context') throw new Error('Invalid context reference');
    }
    if (item.kind === 'aggregate') {
      const root = typeof item.root === 'string' ? concepts.get(item.root) : undefined;
      if (!root || root.kind !== 'entity' || root.context !== item.context) throw new Error('Invalid root reference');
    }
    if (item.kind === 'command' || item.kind === 'event' || item.kind === 'invariant') {
      const aggregate = typeof item.aggregate === 'string' ? concepts.get(item.aggregate) : undefined;
      if (!aggregate || aggregate.kind !== 'aggregate' || aggregate.context !== item.context) throw new Error('Invalid aggregate reference');
    }
  }
  return model as unknown as DomainModel;
}
export function snapshot<M extends DomainModel>(model: M): M {
  return validateModel(model) as M;
}
function findCommand(model: DomainModel, id: string): Extract<Concept, { kind: 'command' }> {
  const command = model.concepts.find(c => c.kind === 'command' && c.id === id);
  if (!command || command.kind !== 'command') throw new Error('Unknown command ID');
  return command;
}
type Schema = { type: 'object'; properties: Record<string, { type: FieldType }>; required: string[]; additionalProperties: false };
function schema(fields: FieldMap): Schema {
  return { type: 'object', properties: Object.fromEntries(Object.entries(fields).map(([key, type]) => [key, { type }])), required: Object.keys(fields), additionalProperties: false };
}
export function commandSchemas<const M extends DomainModel, K extends CommandId<M>>(model: M, id: K): { input: Schema; output: Schema } {
  const command = findCommand(validateModel(model), id);
  return { input: schema(command.input), output: schema(command.output) };
}
function checkData(value: unknown, fields: FieldMap): void {
  const data = cloneJson(value);
  if (!record(data)) throw new Error('Expected object');
  const keys = Object.keys(data);
  if (keys.length !== Object.keys(fields).length || keys.some(key => !Object.prototype.hasOwnProperty.call(fields, key))) throw new Error('Invalid fields');
  for (const [key, type] of Object.entries(fields)) {
    if (!Object.prototype.hasOwnProperty.call(data, key) || typeof data[key] !== type || (type === 'number' && !Number.isFinite(data[key]))) throw new Error('Invalid field: ' + key);
  }
}
export function bindCommand<const M extends DomainModel, K extends CommandId<M>>(
  model: M,
  id: K,
  handler: (input: CommandInput<NoInfer<M>, NoInfer<K>>) => CommandOutput<NoInfer<M>, NoInfer<K>> | Promise<CommandOutput<NoInfer<M>, NoInfer<K>>>,
): (input: CommandInput<M, K>) => Promise<CommandOutput<M, K>> {
  const command = findCommand(validateModel(model), id);
  const input = Object.freeze({ ...command.input });
  const output = Object.freeze({ ...command.output });
  return async (value: CommandInput<M, K>) => {
    const copied = cloneJson(value);
    checkData(copied, input);
    const result = await handler(copied as CommandInput<M, K>);
    const copiedResult = cloneJson(result);
    checkData(copiedResult, output);
    return copiedResult as CommandOutput<M, K>;
  };
}
