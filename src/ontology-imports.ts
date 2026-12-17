import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { canonicalRoot, loadJson, ontologyImportDir, saveJson } from './project-artifacts';
import { assertProjectDataPath } from './project-data-path';
import { emitContract, validateModel, type DomainModel } from './tier0/v3';
import { digest } from './work-orders';
import { MAX_ONTOLOGY_MODEL_BYTES } from './ontology-model-capacity';

const shaPattern = /^[a-f0-9]{64}$/;

interface Relationship {
  id: string;
  from: string;
  to: string;
  verb: string;
}

export function modelRelationships(model: DomainModel): readonly Relationship[] {
  if (model.relationships === undefined) return [];
  if (!Array.isArray(model.relationships)) throw new Error('Invalid ontology relationships');
  const concepts = new Set(model.concepts.map(concept => concept.id));
  const ids = new Set<string>();
  for (const item of model.relationships) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim() ||
        ids.has(item.id) || !concepts.has(item.from) || !concepts.has(item.to) ||
        typeof item.verb !== 'string' || !item.verb.trim()) {
      throw new Error('Invalid ontology relationship');
    }
    ids.add(item.id);
  }
  return model.relationships;
}

interface ImportRecord {
  format: 'dog.ontology-import/v1';
  project: string;
  source: { path: string; sha256: string };
  baseImportSha?: string;
  contractSha: string;
  model: DomainModel;
}

// Numeric exponents can expand after parsing. Enforce the same compact size
// before issuing a receipt and when opening an existing import.
function checkCompactModelSize(model: DomainModel) {
  if (Buffer.byteLength(JSON.stringify(model)) > MAX_ONTOLOGY_MODEL_BYTES) {
    throw new Error(`Ontology model exceeds ${MAX_ONTOLOGY_MODEL_BYTES} bytes`);
  }
}

export function readOntologyImport(root: string, importSha: string) {
  const projectRoot = canonicalRoot(root);
  if (!shaPattern.test(importSha)) throw new Error('Invalid ontology import digest');
  const artifact = loadJson(ontologyImportDir(projectRoot, false), 'ontology-import', {
    file: 'ontology-import-' + importSha + '.json', sha256: importSha,
  }) as ImportRecord;
  if (artifact.format !== 'dog.ontology-import/v1' || artifact.project !== digest(projectRoot)) {
    throw new Error('Ontology import does not belong to this project');
  }
  checkCompactModelSize(artifact.model);
  const model = validateModel(artifact.model);
  modelRelationships(model);
  const contractSource = emitContract(model);
  if (digest(contractSource) !== artifact.contractSha) throw new Error('Imported contract digest mismatch');
  return { ...artifact, model, contractSource, importSha };
}

export function importOntology(root: string, modelPath: string, expectedSha?: string, baseImportSha?: string) {
  const projectRoot = canonicalRoot(root);
  assertProjectDataPath(projectRoot);
  const path = resolve(projectRoot, modelPath);
  const projectPath = relative(projectRoot, path);
  if (isAbsolute(modelPath) || !projectPath || projectPath === '..' || projectPath.startsWith('..' + sep) ||
      realpathSync(path) !== path) {
    throw new Error('Ontology input must be a regular file inside the project');
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > MAX_ONTOLOGY_MODEL_BYTES) {
    throw new Error(`Ontology input is not a regular file or exceeds ${MAX_ONTOLOGY_MODEL_BYTES} bytes`);
  }
  const bytes = readFileSync(path);
  if (bytes.length > MAX_ONTOLOGY_MODEL_BYTES) throw new Error(`Ontology input exceeds ${MAX_ONTOLOGY_MODEL_BYTES} bytes`);
  return storeImportedOntologyBytes(projectRoot, projectPath, bytes, expectedSha, baseImportSha);
}

// Archive preparation can validate and pin the exact bytes before making the project index visible.
export function storeImportedOntologyBytes(
  root: string, projectPath: string, bytes: Buffer, expectedSha?: string, baseImportSha?: string,
) {
  const projectRoot = canonicalRoot(root);
  assertProjectDataPath(projectRoot);
  if (!projectPath || isAbsolute(projectPath) || projectPath.split(sep).some(part => !part || part === "." || part === "..")) {
    throw new Error("Ontology input must be a regular file inside the project");
  }
  if (bytes.length > MAX_ONTOLOGY_MODEL_BYTES) throw new Error(`Ontology input exceeds ${MAX_ONTOLOGY_MODEL_BYTES} bytes`);
  const sourceSha = createHash('sha256').update(bytes).digest('hex');
  if (expectedSha !== undefined && sourceSha !== expectedSha) throw new Error('Ontology source digest mismatch');

  const model = validateModel(JSON.parse(bytes.toString('utf8')));
  checkCompactModelSize(model);
  const relationships = modelRelationships(model);
  if (baseImportSha !== undefined) {
    const base = readOntologyImport(projectRoot, baseImportSha);
    if (base.model.version === model.version) throw new Error('A successor import requires a new model version');
  }
  const artifact: ImportRecord = {
    format: 'dog.ontology-import/v1', project: digest(projectRoot),
    source: { path: projectPath, sha256: sourceSha }, baseImportSha,
    contractSha: digest(emitContract(model)), model,
  };
  const saved = saveJson(ontologyImportDir(projectRoot, true), 'ontology-import', JSON.stringify(artifact));
  return {
    project: artifact.project, importSha: saved.sha256, source: artifact.source,
    baseImportSha, contractSha: artifact.contractSha, modelVersion: model.version,
    entityCount: model.concepts.filter(concept => concept.kind === 'entity').length,
    relationshipCount: relationships.length, machineCount: model.machines.length,
  };
}
