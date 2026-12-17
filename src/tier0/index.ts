import * as v1 from './v1';
import * as v2 from './v2';
import * as v3 from './v3';
import { isSdkId, type SdkId } from './meta';

export type { ConceptKind, FieldType, GuardOp, SdkId } from './meta';
export { currentSdk, isConceptKind, isFieldType, isGuardOp, isSdkId, metaOntology } from './meta';

export type DomainModel = v1.DomainModel | v2.DomainModel | v3.DomainModel;

const read: { [K in SdkId]: (raw: unknown) => DomainModel } = {
  'dog.tier0/v1': v1.validateModel,
  'dog.tier0/v2': v2.validateModel,
  'dog.tier0/v3': v3.validateModel,
};

export function validateModel(raw: unknown): DomainModel {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid model structure');
  const sdk = (raw as Record<string, unknown>).sdk;
  if (!isSdkId(sdk)) throw new Error('Unknown model SDK');
  return read[sdk](raw);
}
export function diffModels(previous: DomainModel, next: DomainModel) {
  const oldModel = validateModel(previous);
  const newModel = validateModel(next);
  if (oldModel.version === newModel.version && oldModel.sdk !== newModel.sdk) throw new Error('Changed model requires a new version');
  // Adapt only the SDK expected by v1; all remaining metadata and concepts are preserved.
  const adapt = (model: DomainModel): v1.DomainModel => ({ ...model, sdk: 'dog.tier0/v1', concepts: model.concepts as readonly v1.Concept[] });
  const concepts = v1.diffModels(adapt(oldModel), adapt(newModel));
  if (oldModel.sdk !== 'dog.tier0/v3' && newModel.sdk !== 'dog.tier0/v3') return concepts;
  const before = oldModel.sdk === 'dog.tier0/v3' ? oldModel.machines : [];
  const after = newModel.sdk === 'dog.tier0/v3' ? newModel.machines : [];
  const machines = v1.diffById(before, after);
  const rules = [...machines.added, ...machines.changed, ...machines.removed].map(machine => ({
    machine, ...v1.diffById(before.find(m => m.id === machine)?.rules ?? [], after.find(m => m.id === machine)?.rules ?? []),
  }));
  return { ...concepts, machines, rules };
}
