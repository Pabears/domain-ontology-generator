import type { Database } from "bun:sqlite";
import { loadJson, revisionDir } from "./project-artifacts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (isRecord(value)) {
    return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  }
  throw new Error("Invalid JSON value");
}

/** Called inside the order creation transaction, before inserting the first revision. */
export function guardDraftAdmission(db: Database, id: string, raw: string, ontology: string): void {
  if (ontology !== "ddd.prd-service/v1") return;
  const scope = /^([a-f0-9]{64}):MODEL-([a-f0-9]{24})$/.exec(id);
  if (!scope) return;

  const lifecycleExists = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ontology_draft_lifecycle'").get();
  if (!lifecycleExists) return;

  const rows = db.query<{ draft_key: string }, [string, string]>(
    `SELECT draft_key FROM ontology_draft_lifecycle
     WHERE status='voided' AND CASE WHEN json_valid(draft_key) THEN
       json_type(draft_key)='array' AND json_extract(draft_key, '$[0]')=?
       AND substr(json_extract(draft_key, '$[3]'), 1, 24)=?
     ELSE 0 END`
  ).all(scope[1]!, scope[2]!);
  if (!rows.length) return;

  try {
    const submissionsExist = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ontology_draft_submissions'").get();
    if (!submissionsExist) throw new Error("Missing submission evidence");

    const ref: unknown = JSON.parse(raw);
    if (!isRecord(ref) || Object.keys(ref).length !== 2 ||
        typeof ref.file !== "string" || typeof ref.sha256 !== "string") {
      throw new Error("Invalid input reference");
    }
    const input: unknown = loadJson(revisionDir(id, 1), "input", { file: ref.file, sha256: ref.sha256 });
    if (!isRecord(input) || Object.prototype.hasOwnProperty.call(input, "id")) {
      throw new Error("Invalid order input");
    }
    const inputCanonical = canonical(input);
    const findIntents = db.query<{ input_json: string }, [string]>(
      `SELECT input_json FROM ontology_draft_submissions
       WHERE draft_key=? AND state IN ('accepted','processing','outcome_unknown','completed')`
    );
    for (const row of rows) {
      const key: unknown = JSON.parse(row.draft_key);
      if (!Array.isArray(key) || key.length !== 4 || key[0] !== scope[1] ||
          typeof key[1] !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(key[1]) ||
          typeof key[2] !== "number" || !Number.isSafeInteger(key[2]) || key[2] < 1 ||
          typeof key[3] !== "string" || !/^[a-f0-9]{64}$/.test(key[3]) ||
          key[3].slice(0, 24) !== scope[2] || JSON.stringify(key) !== row.draft_key) continue;
      for (const intent of findIntents.all(row.draft_key)) {
        try {
          const saved: unknown = JSON.parse(intent.input_json);
          if (!isRecord(saved) || saved.id !== "MODEL-" + scope[2]) continue;
          const { id: _id, ...payload } = saved;
          if (canonical(payload) === inputCanonical) return;
        } catch {
          // Malformed evidence cannot authorize creation.
        }
      }
    }
  } catch {
    // Missing or invalid evidence cannot authorize creation.
  }
  throw new Error("DRAFT_VOIDED: draft is voided and no matching admitted submission exists");
}
