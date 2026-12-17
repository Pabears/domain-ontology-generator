import { readFileSync } from 'node:fs';
import { emitContract } from './tier0/v3';
import { verifyContract } from './tier0/contract-ast';
import type { DomainModel } from './tier0/v3';

const subject = `import { domainModel } from './contract';
import type { MachineId, CommandId, EntitySnapshot, CommandInput } from './contract';
import { decide as decideKernel } from './machine';
import type { Fields, Machine } from './machine';

type FieldMap = Readonly<Record<string, 'string' | 'number' | 'boolean'>>;
type Command = { readonly id: string; readonly kind: string; readonly input?: FieldMap };
const model = domainModel as unknown as {
  readonly machines: readonly Machine[];
  readonly concepts: readonly Command[];
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fields(value: unknown, schema: FieldMap): value is Fields {
  if (!record(value)) return false;
  const keys = Reflect.ownKeys(value);
  const expected = Object.keys(schema);
  if (keys.length !== expected.length || keys.some(key => typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(schema, key))) return false;
  return expected.every(key => {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return false;
    const item = value[key];
    return typeof item === schema[key] && (typeof item !== 'number' || Number.isFinite(item));
  });
}

export function decide<M extends MachineId, C extends CommandId>(
  machineId: M,
  entity: EntitySnapshot<M>,
  command: C,
  input: CommandInput<C>,
): { ruleId: string; state: string; outcome: string } {
  const machine = model.machines.find(item => item.id === machineId);
  if (!machine) throw new Error('Unknown machine');
  const definition = model.concepts.find(item => item.kind === 'command' && item.id === command);
  if (!definition || !definition.input || !machine.rules.some(rule => rule.command === command)) throw new Error('Unknown command');
  if (!record(entity) || !Object.prototype.hasOwnProperty.call(entity, 'state') ||
      !Object.prototype.hasOwnProperty.call(entity, 'fields') ||
      Reflect.ownKeys(entity).some(key => key !== 'state' && key !== 'fields') ||
      typeof entity.state !== 'string' || !fields(entity.fields, machine.fields)) {
    throw new Error('Invalid entity');
  }
  if (!fields(input, definition.input)) throw new Error('Invalid command input');
  return decideKernel(machine, { state: entity.state, fields: entity.fields }, command, input);
}
`;

export function buildImplementation(source: string, expected: DomainModel): {
  'contract.ts': string;
  'subject.ts': string;
  'machine.ts': string;
  'meta.ts': string;
} {
  verifyContract(source, expected);
  if (source !== emitContract(expected)) throw new Error('Frozen contract or type declaration changed');
  if (expected.machines.length === 0) throw new Error('Empty machines');
  return {
    'contract.ts': source,
    'subject.ts': subject,
    'machine.ts': readFileSync(new URL('./tier0/machine.ts', import.meta.url), 'utf8'),
    'meta.ts': readFileSync(new URL('./tier0/meta.ts', import.meta.url), 'utf8'),
  };
}
