import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { readDraft, prepareDraftSubmission } from "./ontology-drafts";
import { loadJson, revisionDir, scopedJob } from "./project-artifacts";
import { digest, ledgerPath } from "./work-orders";
import type { DraftLifecycleService, DraftRef, DraftSnapshot, ErrorCode, RecoverSubmissionRequest, Result, SubmissionReceipt } from "./draft-lifecycle-contract";

type StoredReceipt = SubmissionReceipt & { receipt?: Record<string, unknown> };
type StoredState = "accepted" | "processing" | "outcome_unknown" | "completed" | "failed";

interface IntentRow {
  submission_id: string;
  draft_key: string;
  ref_json: string;
  idempotency_key: string;
  payload_digest: string;
  payload_json: string;
  root: string;
  input_json: string;
  state: StoredState;
  job_id: string | null;
  receipt_json: string | null;
  detail: string | null;
}

interface LifecycleRow {
  status: "active" | "voided";
  actor: string | null;
  at: string | null;
  reason: string | null;
}

class LifecycleError extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
  }
}

function fail(code: ErrorCode, message: string): never {
  throw new LifecycleError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length &&
    keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function checkedRef(value: unknown): DraftRef {
  if (!isRecord(value) || !exactKeys(value, ["project", "job", "revision", "sha256"]) ||
      typeof value.project !== "string" || !/^[a-f0-9]{64}$/.test(value.project) ||
      typeof value.job !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(value.job) ||
      typeof value.revision !== "number" || !Number.isSafeInteger(value.revision) || value.revision < 1 ||
      typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sha256)) {
    return fail("INVALID_REQUEST", "Invalid draft reference");
  }
  return { project: value.project, job: value.job, revision: value.revision, sha256: value.sha256 };
}

function checkedText(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 4000) {
    return fail("INVALID_REQUEST", `Invalid ${name}`);
  }
  return value.trim();
}

function draftKey(ref: DraftRef): string {
  return JSON.stringify([ref.project, ref.job, ref.revision, ref.sha256]);
}

function submissionId(ref: DraftRef, key: string): string {
  return "SUB-" + digest(JSON.stringify([draftKey(ref), key]));
}

function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (isRecord(value)) {
    return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  }
  return fail("INVALID_REQUEST", "Payload must contain JSON values");
}

function database(): Database {
  const path = ledgerPath();
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  try {
    db.run("PRAGMA busy_timeout=10000");
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS orders(id TEXT NOT NULL, revision INTEGER NOT NULL, raw TEXT NOT NULL, sha256 TEXT NOT NULL, ontology TEXT NOT NULL, PRIMARY KEY(id, revision));
      CREATE TABLE IF NOT EXISTS order_events(seq INTEGER PRIMARY KEY, id TEXT NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL, FOREIGN KEY(id, revision) REFERENCES orders(id, revision));
      CREATE INDEX IF NOT EXISTS events_by_order ON order_events(id, revision, seq);
      CREATE TABLE IF NOT EXISTS ontology_draft_lifecycle(draft_key TEXT PRIMARY KEY, status TEXT NOT NULL, actor TEXT, at TEXT, reason TEXT);
      CREATE TABLE IF NOT EXISTS ontology_draft_submissions(submission_id TEXT PRIMARY KEY, draft_key TEXT NOT NULL, ref_json TEXT NOT NULL, idempotency_key TEXT NOT NULL, payload_digest TEXT NOT NULL, payload_json TEXT NOT NULL, root TEXT NOT NULL, input_json TEXT NOT NULL, state TEXT NOT NULL, job_id TEXT, receipt_json TEXT, detail TEXT, UNIQUE(draft_key, idempotency_key));
      CREATE INDEX IF NOT EXISTS ontology_submissions_by_draft ON ontology_draft_submissions(draft_key);`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function transaction<T>(fn: (db: Database) => T): T {
  const db = database();
  try {
    return db.transaction(() => fn(db)).immediate();
  } finally {
    db.close();
  }
}

function event(db: Database, ref: DraftRef, kind: string, actor: string, data: unknown): void {
  db.query("INSERT INTO order_events(id, revision, kind, actor, at, data) VALUES (?, ?, ?, ?, ?, ?)")
    .run(scopedJob(ref.project, ref.job), ref.revision, kind, actor, new Date().toISOString(), JSON.stringify(data));
}

function verifyDraft(ref: DraftRef): ReturnType<typeof readDraft> {
  try {
    return readDraft(ref);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/not found|不存在|ENOENT/i.test(message)) return fail("NOT_FOUND", message);
    return fail("SOURCE_MISMATCH", message);
  }
}

function creation(db: Database, ref: DraftRef): { actor: string; at: string } {
  const rows = db.query<{ actor: string; at: string; data: string }, [string, number]>(
    "SELECT actor, at, data FROM order_events WHERE id=? AND revision=? AND kind='ontology-draft-created' ORDER BY seq"
  ).all(scopedJob(ref.project, ref.job), ref.revision);
  for (const row of rows) {
    try {
      const data: unknown = JSON.parse(row.data);
      if (isRecord(data) && isRecord(data.ref) && draftKey(checkedRef(data.ref)) === draftKey(ref)) {
        return { actor: row.actor, at: row.at };
      }
    } catch {
      continue;
    }
  }
  return fail("NOT_FOUND", "Draft creation event not found");
}

function lifecycle(db: Database, ref: DraftRef): LifecycleRow | undefined {
  return db.query<LifecycleRow, [string]>(
    "SELECT status, actor, at, reason FROM ontology_draft_lifecycle WHERE draft_key=?"
  ).get(draftKey(ref)) ?? undefined;
}

function snapshot(db: Database, ref: DraftRef, content: string): DraftSnapshot {
  const created = creation(db, ref);
  const state = lifecycle(db, ref);
  if (!state || state.status === "active") return { ref, content, creation: created, status: "active" };
  if (!state.actor || !state.at || !state.reason) {
    return fail("TEMPORARY_FAILURE", "Invalid persisted draft lifecycle state");
  }
  return { ref, content, creation: created, status: "voided", voidRecord: { actor: state.actor, at: state.at, reason: state.reason } };
}

function receipt(row: IntentRow): StoredReceipt {
  const ref = checkedRef(JSON.parse(row.ref_json));
  const base = {
    submissionId: row.submission_id,
    idempotencyKey: row.idempotency_key,
    draft: ref,
    ...(row.detail ? { detail: row.detail } : {}),
    ...(row.receipt_json ? { receipt: JSON.parse(row.receipt_json) as Record<string, unknown> } : {}),
  };
  if (row.state === "completed") {
    if (!row.job_id) return fail("TEMPORARY_FAILURE", "Completed submission has no job ID");
    return { ...base, state: "completed", jobId: row.job_id };
  }
  return { ...base, state: row.state, ...(row.job_id ? { jobId: row.job_id } : {}) };
}

function intent(db: Database, id: string): IntentRow | undefined {
  return db.query<IntentRow, [string]>(
    "SELECT * FROM ontology_draft_submissions WHERE submission_id=?"
  ).get(id) ?? undefined;
}

function currentSource(db: Database, ref: DraftRef): void {
  const id = scopedJob(ref.project, ref.job);
  const latest = db.query<{ revision: number }, [string]>(
    "SELECT revision FROM orders WHERE id=? ORDER BY revision DESC LIMIT 1"
  ).get(id);
  if (!latest || latest.revision !== ref.revision) return fail("SOURCE_MISMATCH", "Source revision is stale");
  const status = db.query<{ kind: string }, [string, number]>(
    `SELECT kind FROM order_events WHERE id=? AND revision=? AND kind IN ('queued','executing','succeeded','needs_decision','failed','interrupted','candidate_ready') ORDER BY seq DESC LIMIT 1`
  ).get(id, ref.revision);
  if (status?.kind !== "succeeded") return fail("SOURCE_MISMATCH", "Source generation has not succeeded");
}

function resultError(error: unknown): Result<never> {
  if (error instanceof LifecycleError) return { ok: false, error: { code: error.code, message: error.message } };
  const message = error instanceof Error ? error.message : String(error);
  return { ok: false, error: { code: "TEMPORARY_FAILURE", message } };
}

function validResponse(value: unknown, input: Record<string, unknown>, ref: DraftRef): value is Record<string, unknown> {
  return isRecord(value) && typeof input.id === "string" && value.id === input.id &&
    value.project === ref.project && typeof value.revision === "number" &&
    Number.isSafeInteger(value.revision) && value.revision > 0;
}

// Legacy orders have no lifecycle admission. Only expose an order when its immutable
// input and registration event both establish the complete draft provenance.
function legacyReceipts(db: Database, ref: DraftRef, draft: ReturnType<typeof readDraft>, existing: StoredReceipt[]): StoredReceipt[] {
  const job = "MODEL-" + ref.sha256.slice(0, 24);
  const orderId = scopedJob(ref.project, job);
  const rows = db.query<{ raw: string; sha256: string; revision: number }, [string]>(
    "SELECT raw, sha256, revision FROM orders WHERE id=? ORDER BY revision"
  ).all(orderId);
  const result: StoredReceipt[] = [];
  for (const row of rows) {
    if (digest(row.raw) !== row.sha256 || existing.some(item => item.jobId === job)) continue;
    const registered = db.query<{ kind: string }, [string, number]>(
      "SELECT kind FROM order_events WHERE id=? AND revision=? AND kind='registered' LIMIT 1"
    ).get(orderId, row.revision);
    if (!registered) continue;

    try {
      const artifact: unknown = JSON.parse(row.raw);
      if (!isRecord(artifact) || !exactKeys(artifact, ["file", "sha256"]) ||
          typeof artifact.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(artifact.sha256) ||
          artifact.file !== `input-${artifact.sha256}.json`) continue;
      const input: unknown = loadJson(revisionDir(orderId, row.revision), "input", {
        file: artifact.file,
        sha256: artifact.sha256,
      });
      if (!isRecord(input) || input.target !== "design" || typeof input.prd !== "string") continue;
      const prefix = "DOG ontology draft " + JSON.stringify(ref) + "\n\n";
      const suffix = "\n\nDOG ontology draft provenance " + JSON.stringify({ comment: draft.comment, selected: draft.selected });
      if (!input.prd.startsWith(prefix) || !input.prd.endsWith(suffix) ||
          canonical(input.domainModel) !== canonical(draft.nextModel)) continue;
      result.push({
        submissionId: job,
        idempotencyKey: job,
        draft: ref,
        state: "completed",
        jobId: job,
        receipt: { id: job, project: ref.project, revision: row.revision },
        detail: "Legacy linked submission; voiding the draft does not cancel its job",
      });
    } catch {
      // Missing, malformed, or tampered evidence cannot establish provenance.
      continue;
    }
  }
  return result;
}

export function createDraftLifecycleService(submit: (root: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>): DraftLifecycleService {
  async function process(id: string): Promise<StoredReceipt> {
    const saved = transaction(db => {
      const row = intent(db, id);
      if (!row) return fail("NOT_FOUND", "Submission not found");
      if (row.state !== "completed") {
        db.query("UPDATE ontology_draft_submissions SET state='processing', detail=NULL WHERE submission_id=? AND state!='completed'").run(id);
      }
      return row;
    });
    if (saved.state === "completed") return receipt(saved);
    const ref = checkedRef(JSON.parse(saved.ref_json));
    const input: unknown = JSON.parse(saved.input_json);
    if (!isRecord(input)) return fail("TEMPORARY_FAILURE", "Invalid persisted submission input");
    let response: unknown;
    let detail: string | undefined;
    try {
      response = await submit(saved.root, input);
      if (!validResponse(response, input, ref)) detail = "Submission response is invalid; outcome is unknown";
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    return transaction(db => {
      const current = intent(db, id);
      if (!current) return fail("NOT_FOUND", "Submission not found");
      if (current.state === "completed") {
        if (detail === undefined && validResponse(response, input, ref)) {
          const first: unknown = current.receipt_json === null ? null : JSON.parse(current.receipt_json);
          if (!validResponse(first, input, ref) || current.job_id !== response.id ||
              first.id !== response.id || first.project !== response.project || first.revision !== response.revision) {
            return fail("IDEMPOTENCY_CONFLICT", "Conflicting completed submission results");
          }
        }
        return receipt(current);
      }
      if (detail !== undefined || !validResponse(response, input, ref)) {
        db.query("UPDATE ontology_draft_submissions SET state='outcome_unknown', detail=? WHERE submission_id=? AND state!='completed'")
          .run(detail ?? "Submission outcome is unknown", id);
        event(db, ref, "ontology-draft-submission-outcome-unknown", "dog-ontology-editor", { submissionId: id });
      } else {
        db.query("UPDATE ontology_draft_submissions SET state='completed', job_id=?, receipt_json=?, detail=NULL WHERE submission_id=? AND state!='completed'")
          .run(response.id as string, JSON.stringify(response), id);
        event(db, ref, "ontology-draft-submission-completed", "dog-ontology-editor", { submissionId: id, jobId: response.id });
      }
      const updated = intent(db, id);
      if (!updated) return fail("TEMPORARY_FAILURE", "Submission disappeared");
      return receipt(updated);
    });
  }

  return {
    async readDraft(request) {
      try {
        if (!isRecord(request) || !exactKeys(request, ["ref"])) return fail("INVALID_REQUEST", "Invalid read request");
        const ref = checkedRef(request.ref);
        const content = JSON.stringify(verifyDraft(ref));
        return { ok: true, value: transaction(db => snapshot(db, ref, content)) };
      } catch (error) {
        return resultError(error);
      }
    },
    async voidDraft(request) {
      try {
        if (!isRecord(request) || !exactKeys(request, ["ref", "actor", "reason"])) return fail("INVALID_REQUEST", "Invalid void request");
        const ref = checkedRef(request.ref);
        const actor = checkedText(request.actor, "actor");
        const reason = checkedText(request.reason, "reason");
        const verified = verifyDraft(ref);
        const content = JSON.stringify(verified);
        const value = transaction(db => {
          creation(db, ref);
          const previous = lifecycle(db, ref);
          const alreadyVoided = previous?.status === "voided";
          if (!alreadyVoided) {
            const at = new Date().toISOString();
            db.query(`INSERT INTO ontology_draft_lifecycle(draft_key, status, actor, at, reason) VALUES (?, 'voided', ?, ?, ?) ON CONFLICT(draft_key) DO UPDATE SET status='voided', actor=excluded.actor, at=excluded.at, reason=excluded.reason`)
              .run(draftKey(ref), actor, at, reason);
            event(db, ref, "ontology-draft-voided", actor, { ref, reason, at });
          }
          const draft = snapshot(db, ref, content);
          if (draft.status !== "voided") return fail("TEMPORARY_FAILURE", "Draft void was not persisted");
          const acceptedSubmissions = db.query<IntentRow, [string]>(
            "SELECT * FROM ontology_draft_submissions WHERE draft_key=? ORDER BY rowid"
          ).all(draftKey(ref)).map(receipt);
          acceptedSubmissions.push(...legacyReceipts(db, ref, verified, acceptedSubmissions));
          return { draft, alreadyVoided, acceptedSubmissions };
        });
        return { ok: true, value };
      } catch (error) {
        return resultError(error);
      }
    },
    async submit(request) {
      try {
        if (!isRecord(request) || !exactKeys(request, ["ref", "idempotencyKey", "payload"])) return fail("INVALID_REQUEST", "Invalid submission request");
        const ref = checkedRef(request.ref);
        const key = checkedText(request.idempotencyKey, "idempotency key");
        if (typeof request.payload !== "string") return fail("INVALID_REQUEST", "Invalid submission payload");
        let payload: unknown;
        try {
          payload = JSON.parse(request.payload);
        } catch {
          return fail("INVALID_REQUEST", "Submission payload must be JSON");
        }
        if (!isRecord(payload) || !exactKeys(payload, ["prd", "architecture"]) || typeof payload.prd !== "string") {
          return fail("INVALID_REQUEST", "Submission payload must contain prd and architecture");
        }
        verifyDraft(ref);
        const payloadJson = canonical(payload);
        const payloadDigest = digest(payloadJson);
        const id = submissionId(ref, key);
        const existing = transaction(db => {
          creation(db, ref);
          if (lifecycle(db, ref)?.status === "voided") return fail("DRAFT_VOIDED", "Draft is voided");
          const row = intent(db, id);
          if (row && (row.payload_digest !== payloadDigest || row.payload_json !== payloadJson)) {
            return fail("IDEMPOTENCY_CONFLICT", "Idempotency key has a different payload");
          }
          return row;
        });
        if (existing) return { ok: true, value: await process(id) };
        let prepared: ReturnType<typeof prepareDraftSubmission>;
        try {
          prepared = prepareDraftSubmission(ref, payload.prd, payload.architecture);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/stale|changed|succeeded|revision/i.test(message)) return fail("SOURCE_MISMATCH", message);
          return fail("INVALID_REQUEST", message);
        }
        transaction(db => {
          creation(db, ref);
          if (lifecycle(db, ref)?.status === "voided") return fail("DRAFT_VOIDED", "Draft is voided");
          const sameKey = intent(db, id);
          if (sameKey) {
            if (sameKey.payload_digest !== payloadDigest || sameKey.payload_json !== payloadJson) {
              return fail("IDEMPOTENCY_CONFLICT", "Idempotency key has a different payload");
            }
            return;
          }
          currentSource(db, ref);
          const prior = db.query<IntentRow, [string]>(
            "SELECT * FROM ontology_draft_submissions WHERE draft_key=? ORDER BY rowid LIMIT 1"
          ).get(draftKey(ref));
          if (prior && (prior.payload_digest !== payloadDigest || prior.payload_json !== payloadJson ||
              prior.root !== prepared.root || canonical(JSON.parse(prior.input_json)) !== canonical(prepared.input))) {
            return fail("IDEMPOTENCY_CONFLICT", "Draft already has a different accepted payload");
          }
          db.query(`INSERT INTO ontology_draft_submissions (submission_id, draft_key, ref_json, idempotency_key, payload_digest, payload_json, root, input_json, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'accepted')`)
            .run(id, draftKey(ref), JSON.stringify(ref), key, payloadDigest, payloadJson, prior?.root ?? prepared.root, prior?.input_json ?? JSON.stringify(prepared.input));
          event(db, ref, "ontology-draft-submission-accepted", "dog-ontology-editor", { submissionId: id, idempotencyKey: key });
        });
        return { ok: true, value: await process(id) };
      } catch (error) {
        return resultError(error);
      }
    },
    async recoverSubmission(request: RecoverSubmissionRequest) {
      try {
        if (!isRecord(request)) return fail("INVALID_REQUEST", "Invalid recovery request");
        let id: string;
        if ("submissionId" in request && exactKeys(request, ["submissionId"])) {
          id = checkedText(request.submissionId, "submission ID");
        } else if ("ref" in request && "idempotencyKey" in request && exactKeys(request, ["ref", "idempotencyKey"])) {
          id = submissionId(checkedRef(request.ref), checkedText(request.idempotencyKey, "idempotency key"));
        } else {
          return fail("INVALID_REQUEST", "Invalid recovery request");
        }
        return { ok: true, value: await process(id) };
      } catch (error) {
        return resultError(error);
      }
    },
  };
}
