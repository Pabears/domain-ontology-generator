import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { assertProjectDataPath } from "./project-data-path";
import { configuredLedgerPath, defaultLedgerPath } from "./runtime-paths";
import { assertChangePreparation, bindChangeRevision } from "./ontology-change-state";
import { isDeepStrictEqual } from "node:util";
import { guardDraftAdmission } from "./draft-admission-guard";
import { reviewOutcome, reviewOutcomeKinds, reviewOutcomeSql, type ReviewOutcome } from "./ontology-review-outcome";

export const digest = (content: string | Uint8Array) => createHash("sha256").update(content).digest("hex");
export const ledgerPath = () => configuredLedgerPath() ?? defaultLedgerPath();

export interface Entry { seq: number; kind: string; actor: string; at: string; data: unknown }
export interface WorkOrder { id: string; revision: number; raw: string; sha256: string; ontology: string; events: Entry[] }
export const generationKinds = ['queued', 'executing', 'awaiting_candidate', 'succeeded', 'candidate_ready', 'needs_decision', 'failed', 'interrupted', 'superseded'] as const;
const generationKindSet = new Set<string>(generationKinds);
export const isGenerationEvent = (event: Entry) => generationKindSet.has(event.kind);
export const generationState = (order: Pick<WorkOrder, 'events'>) => order.events.findLast(isGenerationEvent)!;

function database(file: string) {
  assertProjectDataPath(file);
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file, { create: true });
  try {
    db.run("PRAGMA busy_timeout=10000");
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS orders(id TEXT NOT NULL,revision INTEGER NOT NULL,raw TEXT NOT NULL,
        sha256 TEXT NOT NULL,ontology TEXT NOT NULL,PRIMARY KEY(id,revision));
      CREATE TABLE IF NOT EXISTS order_events(seq INTEGER PRIMARY KEY,id TEXT NOT NULL,revision INTEGER NOT NULL,
        kind TEXT NOT NULL,actor TEXT NOT NULL,at TEXT NOT NULL,data TEXT NOT NULL,
        FOREIGN KEY(id,revision) REFERENCES orders(id,revision));
      CREATE INDEX IF NOT EXISTS events_by_order ON order_events(id,revision,seq);`);
    return db;
  } catch (e) { db.close(); throw e; }
}
function ontologyChangeLedger(root: string, file = ledgerPath()) {
  const path = assertProjectDataPath(file);
  const position = relative(root, path);
  if (!position || position === ".." || position.startsWith(".." + sep) || isAbsolute(position)) {
    throw new Error("ONTOLOGY_CHANGE_REQUIRES_PROJECT_LEDGER: Set DDD_ORDER_DB to a ledger inside the project.");
  }
  return path;
}

export function ontologyChangeTransaction<T>(root: string, action: (db: Database) => T): T {
  const db = database(ontologyChangeLedger(root));
  try { return db.transaction(() => action(db)).immediate(); }
  finally { db.close(); }
}

export function readOntologyChangeLedger<T>(root: string, action: (db: Database) => T, ledger?: string): T | undefined {
  const file = ontologyChangeLedger(root, ledger);
  if (!existsSync(file)) return;
  const db = new Database(file, { readonly: true });
  try { return db.transaction(() => action(db))(); }
  finally { db.close(); }
}

function append(db: Database, id: string, revision: number, kind: string, actor: string, data: unknown) {
  return Number(db.query("INSERT INTO order_events(id,revision,kind,actor,at,data) VALUES (?,?,?,?,?,?)")
    .run(id, revision, kind, actor, new Date().toISOString(), JSON.stringify(data)).lastInsertRowid);
}
function latest(db: Database, id: string) {
  return db.query<{revision: number}, [string]>("SELECT revision FROM orders WHERE id=? ORDER BY revision DESC LIMIT 1").get(id)?.revision ?? 0;
}
export function registerOrder(id: string, raw: string, ontology: string, actor = "host", file = ledgerPath(),
  initial?: { kind: string; data: unknown }, idempotent = false, expectedBase?: number,
  opened?: { kind: string; data: unknown }, supersedeQueued?: { expectedSeq: number }) {
  if (!id.trim() || !raw.trim()) throw new Error("工单编号和原文必填");
  if (supersedeQueued && (expectedBase === undefined || initial?.kind !== 'queued')) throw new Error('INVALID_SUPERSESSION');
  const db = database(file);
  try {
    return db.transaction(() => {
      const previous = latest(db,id);
      if (idempotent && previous && (expectedBase===undefined || previous===expectedBase+1)) {
        const existing=db.query<{raw:string;ontology:string},[string,number]>(
          "SELECT raw,ontology FROM orders WHERE id=? AND revision=?").get(id,previous)!;
        if (existing.raw!==raw || existing.ontology!==ontology) throw new Error("idempotency_conflict");
        if (expectedBase !== undefined) {
          const replaced = history(db, id, expectedBase).findLast(event => event.kind === 'superseded');
          const originalSeq = (replaced?.data as { expectedSeq?: number } | undefined)?.expectedSeq;
          if (originalSeq !== supersedeQueued?.expectedSeq) throw new Error('idempotency_conflict');
        }
        return previous;
      }
      if (expectedBase!==undefined && previous!==expectedBase) throw new Error("idempotency_conflict");
      if (previous && isNativeOntologyOrder({events:history(db,id,previous)})) {
        throw new Error("NATIVE_ONTOLOGY_USE_NATIVE_ADMISSION");
      }
      const revision = previous + 1;
      if (supersedeQueued) {
        const events = history(db, id, previous);
        if (events.at(-1)?.seq !== supersedeQueued.expectedSeq || generationState({ events })?.kind !== 'queued') {
          throw new Error('QUEUED_REVISION_CHANGED');
        }
        append(db, id, previous, 'superseded', actor, { expectedSeq: supersedeQueued.expectedSeq, replacementRevision: revision });
      }
      if (previous === 0) guardDraftAdmission(db, id, raw, ontology);
      db.query("INSERT INTO orders VALUES (?,?,?,?,?)").run(id, revision, raw, digest(raw), ontology);
      append(db, id, revision, "registered", actor, {});
      if (opened) append(db, id, revision, opened.kind, actor, opened.data);
      if (initial) append(db, id, revision, initial.kind, actor, initial.data);
      return revision;
    }).immediate();
  } finally { db.close(); }
}
export function isNativeOntologyOrder(order: Pick<WorkOrder, 'events'>): boolean {
  return order.events.some(event => event.kind === 'awaiting_candidate');
}

/** Freeze work for native Codex without making it eligible for the generation scheduler. */
export function registerNativeOntologyOrder(id: string, raw: string, baseRevision: number, expectedSeq: number | undefined,
  assertReplacement: (revision: number, previousRaw: string, active: boolean) => void,
  change: { root: string; changeId?: string; baseImportSha: string }, saveInput: (revision: number) => void) {
  const ontology = 'ddd.prd-service/v1';
  const db = database(ledgerPath());
  try {
    return db.transaction(() => {
      const previous = latest(db, id);
      const revision = baseRevision + 1;
      const predecessor = {baseRevision, ...(expectedSeq !== undefined && {expectedSeq})};
      if (previous >= revision) {
        const row = db.query<{raw:string;ontology:string},[string,number]>(
          'SELECT raw,ontology FROM orders WHERE id=? AND revision=?').get(id,revision);
        const events = history(db,id,revision);
        const prepared = events.find(event => event.kind === 'awaiting_candidate');
        const stored = prepared?.data as { baseImportSha?: string } | undefined;
        const expected = stored?.baseImportSha === undefined ? predecessor : { ...predecessor, baseImportSha: change.baseImportSha };
        if (!prepared || row?.raw !== raw || row.ontology !== ontology || !isDeepStrictEqual(stored, expected)) {
          throw new Error('IDEMPOTENCY_CONFLICT');
        }
        return {revision, seq: events.at(-1)!.seq, preparedSeq: prepared.seq, replayed: true};
      }
      if (previous !== baseRevision) throw new Error('STALE_REVISION');
      const project = id.slice(0, 64);
      const changeId = assertChangePreparation(db, project, change.changeId, change.baseImportSha, id, baseRevision);
      if (previous) {
        const events = history(db,id,previous);
        const status = generationState({events})?.kind;
        if (events.at(-1)?.seq !== expectedSeq) throw new Error('STALE_SEQUENCE');
        if (!status || status === 'executing') throw new Error('NATIVE_ONTOLOGY_PREDECESSOR_ACTIVE');
        const active = status === 'queued' || status === 'awaiting_candidate';
        if (active || isNativeOntologyOrder({ events })) {
          const previousOrder = db.query<{raw:string},[string,number]>('SELECT raw FROM orders WHERE id=? AND revision=?')
            .get(id,previous)!;
          assertReplacement(previous, previousOrder.raw, active);
        }
        if (active) {
          append(db,id,previous,'superseded','native-codex-harness',{expectedSeq,replacementRevision:revision});
        }
      } else {
        guardDraftAdmission(db,id,raw,ontology);
      }
      registerProjectIn(db, change.root);
      db.query('INSERT INTO orders VALUES (?,?,?,?,?)').run(id,revision,raw,digest(raw),ontology);
      append(db,id,revision,'registered','native-codex-harness',{});
      const seq = append(db,id,revision,'awaiting_candidate','native-codex-harness',{ ...predecessor, baseImportSha: change.baseImportSha });
      bindChangeRevision(db, project, changeId, id, revision, seq);
      saveInput(revision);
      return {revision, seq, preparedSeq: seq, replayed: false};
    }).immediate();
  } finally { db.close(); }
}

export function record(id: string, revision: number, kind: string, actor: string, data: unknown, file = ledgerPath()) {
  const db = database(file);
  try { append(db, id, revision, kind, actor, data); } finally { db.close(); }
}
function history(db: Database, id: string, revision: number): Entry[] {
  return db.query<Omit<Entry,"data"> & { data: string }, [string,number]>(
    `SELECT seq,kind,actor,at,data FROM order_events WHERE id=? AND revision=? AND kind NOT IN (${reviewOutcomeSql}) ORDER BY seq`
  ).all(id,revision).map(row => ({ ...row, data: JSON.parse(row.data) }));
}

// A review outcome is visible to subscribers but never changes an approval or dispatch lease.
export function recordCandidateReviewOutcome(id: string, revision: number, value: ReviewOutcome, file = ledgerPath()) {
  const outcome = reviewOutcome.parse(value);
  const {candidateSourceSeq} = outcome.data;
  const db = database(file);
  try {
    return db.transaction(() => {
      const candidate = db.query<{raw:string; artifactSha:string}, [string,number,number]>(`
        SELECT o.raw, json_extract(e.data,'$.candidate.sha256') AS artifactSha
        FROM order_events e JOIN orders o ON o.id=e.id AND o.revision=e.revision
        WHERE e.id=? AND e.revision=? AND e.seq=? AND e.kind='candidate_ready' AND o.ontology='ddd.prd-service/v1'
          AND json_extract(e.data,'$.gate') IN ('ontology-v3-and-entity-scope', 'ontology-v3-and-context-scope')
      `).get(id,revision,candidateSourceSeq);
      if (!candidate || !/^[a-f0-9]{64}$/.test(candidate.artifactSha)) throw new Error('DOG_REVIEW_OUTCOME_CANDIDATE_MISMATCH');
      if (outcome.kind === reviewOutcomeKinds[0] &&
          (candidate.artifactSha !== outcome.data.candidateArtifactSha || JSON.parse(candidate.raw).sha256 !== outcome.data.inputSha)) {
        throw new Error('DOG_REVIEW_OUTCOME_CANDIDATE_MISMATCH');
      }
      const prior = db.query<{seq:number;kind:string;data:string}, [string,number,number]>(`
        SELECT seq,kind,data FROM order_events WHERE id=? AND revision=? AND kind IN (${reviewOutcomeSql})
          AND json_extract(data,'$.candidateSourceSeq')=? LIMIT 1
      `).get(id,revision,candidateSourceSeq);
      if (prior) {
        if (prior.kind !== outcome.kind || !isDeepStrictEqual(JSON.parse(prior.data),outcome.data)) throw new Error('DOG_REVIEW_OUTCOME_CONFLICT');
        return prior.seq;
      }
      return append(db,id,revision,outcome.kind,'dog-review-host',outcome.data);
    }).immediate();
  } finally { db.close(); }
}
export function readOrders(id?: string, file = ledgerPath()): WorkOrder[] {
  const db = database(file);
  try {
    return db.transaction(() => {
      const rows = db.query<Omit<WorkOrder,"events">, [string|null,string|null]>(
        "SELECT * FROM orders WHERE (? IS NULL OR id=?) ORDER BY id,revision").all(id ?? null, id ?? null);
      return rows.map(row => ({ ...row, events: history(db,row.id,row.revision) }));
    })();
  } finally { db.close(); }
}

// Claims and role receipts use optimistic concurrency on the exact order revision.
export function transition(id: string, revision: number, after: number, actor: string,
  decide: (order: WorkOrder, db: Database) => {kind: string; data: unknown}, file = ledgerPath()) {
  const db = database(file);
  try {
    return db.transaction(() => {
      if (latest(db,id) !== revision) throw new Error("工单版本已变更");
      const row = db.query<Omit<WorkOrder,"events">,[string,number]>(
        "SELECT * FROM orders WHERE id=? AND revision=?").get(id,revision);
      if (!row) throw new Error("工单不存在");
      const events = history(db,id,revision);
      if (events.at(-1)?.seq !== after) throw new Error("工单状态已变更");
      const {kind,data} = decide({...row,events},db);
      return append(db,id,revision,kind,actor,data);
    }).immediate();
  } finally { db.close(); }
}

function operationBinding(id: string, revision: number, after: number, input: unknown) {
  const canonical=(v:any):any=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?
    Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,canonical(x)])):v;
  return digest(JSON.stringify(canonical({id,revision,after,input})));
}

function operationReceipt(db: Database, key: string, binding: string) {
  const prior=db.query<{binding:string;seq:number},[string]>('SELECT binding,seq FROM operation_receipts WHERE key=?').get(key);
  if (prior && prior.binding !== binding) throw Error('IDEMPOTENCY_CONFLICT');
  return prior?.seq;
}

// The read and the apply use the same receipt identity. The callback observes one ledger snapshot.
export function inspectTransitionOnce<T>(id: string, revision: number, after: number, key: string, input: unknown,
  inspect: (order: WorkOrder, currentRevision: number, replaySeq: number | undefined, db: Database) => T, file=ledgerPath()) {
  const db=new Database(file,{readonly:true});
  try {
    db.run('PRAGMA busy_timeout=10000');
    return db.transaction(() => {
      const hasReceipts=db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='operation_receipts'").get();
      const replaySeq=hasReceipts ? operationReceipt(db,key,operationBinding(id,revision,after,input)) : undefined;
      const row=db.query<Omit<WorkOrder,'events'>,[string,number]>('SELECT * FROM orders WHERE id=? AND revision=?').get(id,revision);
      if (!row) throw Error('NOT_FOUND');
      return inspect({...row,events:history(db,id,revision)},latest(db,id),replaySeq,db);
    })();
  } finally {db.close();}
}

// The idempotency receipt and event share one SQLite transaction. Replay precedes CAS:
// an acknowledged request never executes again when later events or revisions arrive.
export function transitionOnce(id: string, revision: number, after: number, actor: string,
  key:string, input:unknown, decide:(order:WorkOrder,db:Database)=>{kind:string;data:unknown}, file=ledgerPath()) {
  const db=database(file);
  const binding=operationBinding(id,revision,after,input);
  try {
    db.run('CREATE TABLE IF NOT EXISTS operation_receipts(key TEXT PRIMARY KEY,binding TEXT NOT NULL,seq INTEGER NOT NULL)');
    return db.transaction(()=>{
      const prior=operationReceipt(db,key,binding);
      if(prior!==undefined)return {seq:prior,replayed:true};
      if(latest(db,id)!==revision)throw Error('STALE_REVISION');
      const row=db.query<Omit<WorkOrder,'events'>,[string,number]>('SELECT * FROM orders WHERE id=? AND revision=?').get(id,revision);
      if(!row)throw Error('NOT_FOUND');
      const events=history(db,id,revision);
      if(events.at(-1)?.seq!==after)throw Error('STALE_SEQUENCE');
      const event=decide({...row,events},db);
      const seq=append(db,id,revision,event.kind,actor,event.data);
      db.query('INSERT INTO operation_receipts VALUES(?,?,?)').run(key,binding,seq);
      return {seq,replayed:false};
    }).immediate();
  } finally {db.close();}
}

// Internal worker writes use an immutable attempt lease, not a stale outer snapshot seq.
// The caller's lease predicate is evaluated in the same transaction as the append.
export function transitionOwned(id:string,revision:number,actor:string,
  decide:(order:WorkOrder,latestRevision:number)=>{kind:string;data:unknown}|null) {
  const db=database(ledgerPath());
  try{return db.transaction(()=>{
    const row=db.query<Omit<WorkOrder,'events'>,[string,number]>('SELECT * FROM orders WHERE id=? AND revision=?').get(id,revision);
    if(!row)throw Error('NOT_FOUND');
    const event=decide({...row,events:history(db,id,revision)},latest(db,id));
    return event?append(db,id,revision,event.kind,actor,event.data):null;
  }).immediate();}finally{db.close();}
}

function registerProjectIn(db: Database, root: string) {
  assertProjectDataPath(root);
  const id = digest(root);
  db.run("CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, root TEXT UNIQUE NOT NULL)");
  db.query("INSERT OR IGNORE INTO projects VALUES (?,?)").run(id, root);
  return { id, root };
}

export function registerProject(root: string) {
  const db = database(ledgerPath());
  try {
    return registerProjectIn(db, root);
  } finally { db.close(); }
}

export function projectRoot(id: string): string | undefined {
  const db = database(ledgerPath());
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects'").get()) return;
    return db.query<{root:string},[string]>("SELECT root FROM projects WHERE id=?").get(id)?.root;
  } finally { db.close(); }
}

// Use the order index for the project prefix and omit artifact bodies from the metrics query.
export function projectTelemetryEvents(project: string) {
  const db=database(ledgerPath());
  try {
    return db.transaction(()=>{
    const rows=db.query<{id:string;revision:number},[string]>(
      "SELECT id,revision FROM orders WHERE id GLOB ? AND ontology='ddd.prd-service/v1' ORDER BY id,revision"
    ).all(project+":*");
    const events=db.query<Omit<Entry,"data"> & {data:string},[string,number]>(
      `SELECT seq,kind,actor,at,
        CASE WHEN kind IN ('turn-started','turn-ended','step-started','step-ended') THEN data
        ELSE json_object('stage',json_extract(data,'$.stage'),'role',json_extract(data,'$.role')) END AS data
       FROM order_events WHERE id=? AND revision=? ORDER BY seq`);
    return rows.map(row=>({...row,events:events.all(row.id,row.revision).map(e=>({...e,data:JSON.parse(e.data)}))}));
    })();
  } finally {db.close();}
}
