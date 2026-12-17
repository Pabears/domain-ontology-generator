import { lstatSync, mkdirSync, realpathSync, readFileSync, statSync, writeFileSync, linkSync, unlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { assertProjectDataPath } from "./project-data-path";
import { digest, projectRoot } from "./work-orders";

export class InvalidProject extends Error {}
export function canonicalRoot(path: string) {
  if (!isAbsolute(path)) throw new InvalidProject("项目需要已存在的绝对目录");
  try {
    const root = realpathSync(path);
    if (statSync(root).isDirectory()) return root;
  } catch {}
  throw new InvalidProject("项目目录不存在或不可访问");
}

export const jobName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
export function scopedJob(project: string, job: string) {
  if (!jobName.test(job)) throw new InvalidProject("工单号无效");
  return project + ":" + job;
}
export function scopeOf(id: string) {
  const [project, job] = id.split(":");
  if (!job || !project || !/^[a-f0-9]{64}$/.test(project) || scopedJob(project,job)!==id) return;
  return { project, job };
}

export function revisionDir(id: string, revision: number, registeredRoot?: string) {
  const scope = scopeOf(id);
  if (!scope || !Number.isSafeInteger(revision) || revision < 1) throw new Error("无效项目修订");
  const root = registeredRoot ?? projectRoot(scope.project);
  if (!root || digest(root) !== scope.project || realpathSync(root) !== root) throw new Error("项目根目录已变更");
  return revisionDirectory(root, scope.job, revision, true);
}

export function existingRevisionDir(root: string, id: string, revision: number) {
  const scope = scopeOf(id);
  if (!scope || !Number.isSafeInteger(revision) || revision < 1) throw new Error("无效项目修订");
  if (digest(root) !== scope.project || realpathSync(root) !== root) throw new Error("项目根目录已变更");
  return revisionDirectory(root, scope.job, revision, false);
}

function revisionDirectory(root: string, job: string, revision: number, create: boolean) {
  // Include the digest because macOS project directories can be case-insensitive.
  return artifactDir(root, [".ddd_codegen", "jobs", job + "-" + digest(job).slice(0,16), String(revision)], create);
}

export function ontologyImportDir(root: string, create: boolean) {
  return artifactDir(canonicalRoot(root), [".ddd_codegen", "ontology", "imports"], create);
}

export function ontologyChangeArtifactDir(root: string, create = true) {
  return artifactDir(canonicalRoot(root), [".ddd_codegen", "ontology", "changes"], create);
}

function artifactDir(root: string, names: readonly string[], create = true) {
  if (create) assertProjectDataPath(join(root, ...names));
  let dir = root;
  for (const name of names) {
    dir = join(dir, name);
    if (create) mkdirSync(dir, { recursive:true });
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) {
      throw new Error("项目产物目录包含符号链接或不是目录");
    }
  }
  return dir;
}

type Kind = "input" | "design" | "candidate" | "candidate-review" | "git-patch" | "evaluation" | "plan-review" | "dispatch" | "model-draft" | "ontology-import" | "ontology-model" | "ontology-conflict" | "native-acceptance" | "ontology-change-diff" | "ontology-source-set" | "ontology-source-evidence";
export interface FileRef { file: string; sha256: string }
export function jsonReference(kind: Kind, content: string): FileRef {
  const sha256 = digest(content);
  return { file: kind + "-" + sha256 + ".json", sha256 };
}
export function saveJson(dir: string, kind: Kind, content: string): FileRef {
  assertProjectDataPath(dir);
  const {file, sha256} = jsonReference(kind, content);
  const path = join(dir,file);
  const tmp = join(dir,".pending-" + crypto.randomUUID());
  writeFileSync(tmp, content, {flag:"wx", mode:0o600});
  try {
    try { linkSync(tmp,path); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      loadJson(dir,kind,{file,sha256});
    }
  } finally { unlinkSync(tmp); }
  return {file,sha256};
}

export function loadJson(dir: string, kind: Kind, ref: FileRef) {
  if (!/^[a-f0-9]{64}$/.test(ref.sha256) || ref.file !== kind + "-" + ref.sha256 + ".json") throw new Error("无效产物引用");
  const path = join(dir,ref.file);
  if (!lstatSync(path).isFile()) throw new Error("项目产物必须为普通文件");
  const bytes = readFileSync(path);
  if (digest(bytes) !== ref.sha256) throw new Error("项目产物摘要不匹配：" + ref.file);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
}
