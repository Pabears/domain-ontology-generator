import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { canonicalRoot, jobName } from './project-artifacts';
import { digest } from './work-orders';
import { readOntology } from './ontology-drafts';
import { importOntology, modelRelationships, readOntologyImport } from './ontology-imports';
import { contextLevels, type ContextConcept, type DomainModel } from './tier0/v3';

const word = z.string().trim().min(1);
const contextReference = z.string().regex(/\S/);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const summaryBytes = 16 * 1024;

function ontologyView(ontology: ReturnType<typeof readOntology>, machineId: string | undefined, offset: number, limit: number) {
  const { source, contractSha, status, model } = ontology;
  const binding = { source, contractSha, status, modelVersion: model.version };
  const machine = machineId === undefined ? undefined : model.machines.find(item => item.id === machineId);
  if (machineId !== undefined && !machine) throw Error('Unknown machine ID');
  const rows = machine ? machine.rules : [
    ...model.concepts.map(item => ({
      id: item.id, kind: item.kind, term: item.term,
      ...('context' in item ? { context: item.context } : {}),
    })),
    ...model.machines.map(({ id, aggregate, status, states, rules }) => ({
      id, kind: 'machine', aggregate, status: status ?? 'legacyUnclassified',
      stateCount: states.length, ruleCount: rules.length,
    })),
  ];
  const scope = machine ? { machine: machine.id, aggregate: machine.aggregate,
    status: machine.status ?? 'legacyUnclassified', states: machine.states, fields: machine.fields } : {
    conceptCount: model.concepts.length, machineCount: model.machines.length,
  };
  return boundedPage({ ...binding, ...scope }, rows, offset, limit);
}

function boundedPage(binding: object, rows: readonly unknown[], offset: number, limit: number) {
  const items = rows.slice(offset, offset + limit);
  const page = () => ({
    ...binding, offset, total: rows.length, items,
    nextOffset: offset + items.length < rows.length ? offset + items.length : null,
  });
  while (Buffer.byteLength(JSON.stringify(page())) > summaryBytes && items.length > 1) items.pop();
  const value = page();
  if (Buffer.byteLength(JSON.stringify(value)) > summaryBytes) throw Error('Ontology entry exceeds summary budget; request the complete model explicitly');
  return value;
}

function reviewPage(model: DomainModel, binding: object, contextId: string | undefined,
  level: number | undefined, offset: number, limit: number) {
  const levels = contextLevels(model.concepts);
  const contexts = model.concepts.filter((item): item is ContextConcept => item.kind === 'context');
  const people = new Map(model.concepts.filter(item => item.kind === 'people').map(item => [item.id, item.term]));
  const summary = (context: ContextConcept) => ({
    kind: context.kind, id: context.id, term: context.term, parent: context.parent ?? null,
    level: levels.get(context.id)!, definition: context.attributes?.definition,
    owner: context.owner ?? null, ownerTerm: context.owner ? people.get(context.owner) : null,
  });
  if (contextId === undefined) {
    const selectedLevel = level ?? 0;
    const rows = contexts.filter(item => levels.get(item.id) === selectedLevel).map(summary);
    return boundedPage({ ...binding, view: 'review', level: selectedLevel }, rows, offset, limit);
  }
  const context = contexts.find(item => item.id === contextId);
  if (!context) throw new Error('Unknown context ID: ' + contextId);
  const contextSummary = summary(context);
  const children = contexts.filter(item => item.parent === contextId).map(summary);
  const members = model.concepts.filter(item => item.kind !== 'context' && item.kind !== 'people' &&
    item.context === contextId).map(item => ({
    kind: item.kind, id: item.id, term: item.term, context: contextId, level: contextSummary.level,
    definition: item.attributes?.definition,
  }));
  return boundedPage({
    ...binding, view: 'review', context: contextSummary, childCount: children.length, memberCount: members.length,
  }, [...children, ...members], offset, limit);
}

function result(value: object) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: { ...value } };
}
function failure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true, content: [{ type: 'text' as const, text: message }] };
}
export function registerOntologyImportTools(server: McpServer) {
  server.registerTool('dog_import_ontology', {
    title: '导入项目本体',
    description: '读取项目根目录内的 DOG Tier 0 v3 JSON，校验并保存可按摘要读取的本体快照。指定 baseImportSha 可关联上一版快照。',
    inputSchema: z.strictObject({ root: word, modelPath: word, expectedSha: sha.optional(), baseImportSha: sha.optional() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ root, modelPath, expectedSha, baseImportSha }) => {
    try { return result(importOntology(root, modelPath, expectedSha, baseImportSha)); }
    catch (error) { return failure(error); }
  });
  server.registerTool('dog_open_imported_ontology', {
    title: '读取已导入的项目本体',
    description: '按导入摘要读取固定快照。view=review 按域展开；entity 分页显示直接关系、动作与自有机器；machine 分页显示状态机规则。view=model 返回完整模型和契约。',
    inputSchema: z.strictObject({
      root: word, importSha: sha, view: z.enum(['summary', 'model', 'review']).optional(),
      kind: z.enum(['entity', 'people']).optional(), entity: word.optional(), machine: word.optional(),
      context: contextReference.optional(), level: z.number().int().nonnegative().optional(),
      offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(50).optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ root, importSha, view, kind, entity, machine, context, level, offset, limit }) => {
    try {
      const { model, contractSource, format, ...snapshot } = readOntologyImport(root, importSha);
      const binding = { ...snapshot, modelVersion: model.version };
      if (view === 'review') {
        if (kind || entity || machine || (context !== undefined && level !== undefined)) {
          throw new Error('Review accepts either a context or a level and no entity filters');
        }
        return result(reviewPage(model, binding, context, level, offset ?? 0, limit ?? 20));
      }
      if (context !== undefined || level !== undefined) throw new Error('Context and level filters require view=review');
      if (view === 'model') {
        if (kind || entity || machine || offset !== undefined || limit !== undefined) {
          throw new Error('Full model view does not accept summary filters or pagination');
        }
        return result({ ...binding, model, contractSource });
      }
      const relationships = modelRelationships(model);
      if (machine) {
        if (kind || entity) throw new Error('Machine view does not accept entity or kind filters');
        const selected = model.machines.find(item => item.id === machine);
        if (!selected) throw new Error('Unknown machine ID');
        return result(boundedPage({ ...binding, machine: selected.id, aggregate: selected.aggregate,
          status: selected.status ?? 'legacyUnclassified', states: selected.states, fields: selected.fields },
        selected.rules, offset ?? 0, limit ?? 20));
      }
      if (entity) {
        const concept = model.concepts.find(item => item.kind === 'entity' && item.id === entity);
        if (!concept) throw new Error('Unknown entity ID');
        const links = relationships.filter(link => link.from === entity || link.to === entity);
        const related = new Set(links.map(link => link.from === entity ? link.to : link.from));
        const aggregates = new Set(model.concepts.filter(item => item.kind === 'aggregate' && item.root === entity).map(item => item.id));
        const actions = model.concepts.filter(item =>
          item.kind === 'command' && (aggregates.has(item.aggregate) || related.has(item.id)));
        const ownedMachines = model.machines.filter(item => aggregates.has(item.aggregate));
        const rows = [...links.map(link => ({ ...link, kind: 'relationship' })), ...actions,
          ...ownedMachines.map(item => ({ id: item.id, kind: 'machine', aggregate: item.aggregate,
            status: item.status ?? 'legacyUnclassified', stateCount: item.states.length, ruleCount: item.rules.length }))];
        return result(boundedPage({ ...binding, entity: concept, linkCount: links.length, actionCount: actions.length,
          machineCount: ownedMachines.length },
          rows, offset ?? 0, limit ?? 20));
      }
      const concepts = kind ? model.concepts.filter(item => item.kind === kind) : model.concepts;
      const rows = concepts.map(item => ({
        id: item.id, kind: item.kind, term: item.term,
        ...('context' in item ? { context: item.context } : {}),
      }));
      return result(boundedPage({ ...binding, conceptCount: model.concepts.length, relationshipCount: relationships.length,
        machineCount: model.machines.length }, rows, offset ?? 0, limit ?? 20));
    } catch (error) { return failure(error); }
  });
  server.registerTool('dog_open_ontology', {
    title: '读取历史工单本体',
    description: '从指定项目、工单及修订的归档中读取经过验证的本体。默认分页概览，指定 machine 读取状态机规则，view=model 返回完整本体及其契约。',
    inputSchema: z.strictObject({
      root: word, job: word, revision: z.number().int().positive(),
      view: z.enum(['summary', 'model']).optional(),
      machine: word.optional(), offset: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ root, job, revision, view, machine, offset, limit }) => {
    try {
      if (view === 'model' && (machine !== undefined || offset !== undefined || limit !== undefined)) {
        throw Error('Full model view does not accept summary filters or pagination');
      }
      const ontology = readOntology({ project: digest(canonicalRoot(root)), job, revision });
      return result(view === 'model' ? { ...ontology, root } : ontologyView(ontology, machine, offset ?? 0, limit ?? 20));
    } catch (error) { return failure(error); }
  });
}
