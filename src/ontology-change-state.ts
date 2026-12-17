import type { Database } from "bun:sqlite";
import { z } from "zod/v4";
import { assertProposalEditable } from "./ontology-proposal-binding";

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const seq = z.number().int().positive().safe();
const artifactRefSchema = z.object({ file: z.string().min(1), sha256: sha });
type ArtifactRef = z.infer<typeof artifactRefSchema>;
const snapshotSchema = z.object({
  importSha: sha,
  modelVersion: z.string().min(1),
  contractSha: sha,
  source: z.object({ sha256: sha, path: z.string().min(1) }),
  sourceSet: artifactRefSchema.optional(),
});
export type ChangeSnapshot = z.infer<typeof snapshotSchema>;

export interface ChangeDiffInput {
  baseline: ChangeSnapshot;
  head: ChangeSnapshot;
  requirements: string;
  applications: {
    job: string;
    revision: number;
    seq: number;
    approvalSeq: number;
    candidateSha: string;
    importSha: string;
    previousHeadImportSha: string;
  }[];
}

interface VersionRow {
  version: number;
  changeId: string | null;
  applySeq: number | null;
  snapshot: string;
}

interface ChangeRow {
  changeId: string;
  requirements: string;
  baseVersion: number;
  openedAt: string;
  committedAt: string | null;
  withdrawnAt: string | null;
  diff: string | null;
}

export interface ProposalWithdrawalReceipt {
  schema: "dog.ontology-proposal-withdrawal/v1";
  project: string;
  changeId: string;
  newChangeId?: string;
  reason: string;
  withdrawnAt: string;
  expectedWorkingImportSha: string;
  expectedSeq: number;
  publishedBaseline: {
    version: number;
    importSha: string;
    architectureParent: number;
    architectureParentDigest: string | null;
  };
  requirementsSha256?: string;
  sourceSet?: ArtifactRef;
  requestSha256: string;
}

interface Member {
  job: string;
  revision: number;
  preparedSeq: number;
}

interface EventRow {
  job: string;
  revision: number;
  seq: number;
  kind: string;
  data: string;
}

const versionColumns = "version, change_id AS changeId, apply_seq AS applySeq, snapshot";
const changeColumns = "change_id AS changeId, requirements, base_version AS baseVersion, opened_at AS openedAt, committed_at AS committedAt, diff";

function schemaExists(db: Database) {
  return !!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ontology_change_rounds'").get();
}

function hasWithdrawalSchema(db: Database) {
  return !!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ontology_proposal_withdrawals'").get();
}

function ensureWithdrawalSchema(db: Database) {
  if (hasWithdrawalSchema(db)) return;
  db.exec(`
    ALTER TABLE ontology_change_rounds ADD COLUMN withdrawn_at TEXT CHECK (committed_at IS NULL OR withdrawn_at IS NULL);
    DROP INDEX ontology_change_open;
    CREATE UNIQUE INDEX ontology_change_open ON ontology_change_rounds(project)
      WHERE committed_at IS NULL AND withdrawn_at IS NULL;
    CREATE TABLE ontology_proposal_withdrawals (
      project TEXT NOT NULL, change_id TEXT NOT NULL, new_change_id TEXT, receipt TEXT NOT NULL,
      PRIMARY KEY (project, change_id), UNIQUE (project, new_change_id),
      FOREIGN KEY (project, change_id) REFERENCES ontology_change_rounds(project, change_id),
      FOREIGN KEY (project, new_change_id) REFERENCES ontology_change_rounds(project, change_id) DEFERRABLE INITIALLY DEFERRED
    );
  `);
}

function ensureSchema(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ontology_change_versions (
      project TEXT NOT NULL, version INTEGER NOT NULL, change_id TEXT, apply_seq INTEGER, snapshot TEXT NOT NULL,
      PRIMARY KEY (project, version), UNIQUE (project, change_id)
    );
    CREATE TABLE IF NOT EXISTS ontology_change_rounds (
      project TEXT NOT NULL, change_id TEXT NOT NULL, requirements TEXT NOT NULL, base_version INTEGER NOT NULL,
      opened_at TEXT NOT NULL, committed_at TEXT, diff TEXT, PRIMARY KEY (project, change_id),
      FOREIGN KEY (project, base_version) REFERENCES ontology_change_versions(project, version)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ontology_change_open
      ON ontology_change_rounds(project) WHERE committed_at IS NULL;
    CREATE TABLE IF NOT EXISTS ontology_change_source_sets (
      project TEXT NOT NULL, change_id TEXT NOT NULL, source_set TEXT NOT NULL,
      PRIMARY KEY (project, change_id),
      FOREIGN KEY (project, change_id) REFERENCES ontology_change_rounds(project, change_id)
    );
    CREATE TABLE IF NOT EXISTS ontology_change_members (
      project TEXT NOT NULL, change_id TEXT NOT NULL, job TEXT NOT NULL, revision INTEGER NOT NULL,
      prepared_seq INTEGER NOT NULL UNIQUE, PRIMARY KEY (job, revision),
      FOREIGN KEY (project, change_id) REFERENCES ontology_change_rounds(project, change_id),
      FOREIGN KEY (job, revision) REFERENCES orders(id, revision),
      FOREIGN KEY (prepared_seq) REFERENCES order_events(seq)
    );
    CREATE INDEX IF NOT EXISTS ontology_change_members_by_round
      ON ontology_change_members(project, change_id, job, revision);
  `);
}

function roundSourceSet(db: Database, project: string, changeId: string) {
  const exists = db.query("SELECT 1 FROM sqlite_schema WHERE name='ontology_change_source_sets' AND type='table'").get();
  if (!exists) return undefined;
  const row = db.query<{ sourceSet: string }, [string, string]>(`
    SELECT source_set AS sourceSet FROM ontology_change_source_sets WHERE project=? AND change_id=?
  `).get(project, changeId);
  return row ? artifactRefSchema.parse(JSON.parse(row.sourceSet)) : undefined;
}

function currentVersion(db: Database, project: string) {
  return db.query<VersionRow, [string]>(`
    SELECT ${versionColumns} FROM ontology_change_versions WHERE project=? ORDER BY version DESC LIMIT 1
  `).get(project);
}

function versionAt(db: Database, project: string, version: number) {
  const row = db.query<VersionRow, [string, number]>(`
    SELECT ${versionColumns} FROM ontology_change_versions WHERE project=? AND version=?
  `).get(project, version);
  if (!row) throw new Error("ONTOLOGY_CHANGE_VERSION_MISSING");
  return row;
}

function changeById(db: Database, project: string, changeId: string) {
  const withdrawnAt = hasWithdrawalSchema(db) ? "withdrawn_at" : "NULL";
  return db.query<ChangeRow, [string, string]>(`
    SELECT ${changeColumns}, ${withdrawnAt} AS withdrawnAt FROM ontology_change_rounds WHERE project=? AND change_id=?
  `).get(project, changeId);
}

function activeChange(db: Database, project: string) {
  const withdrawnAt = hasWithdrawalSchema(db) ? "withdrawn_at" : "NULL";
  return db.query<ChangeRow, [string]>(`
    SELECT ${changeColumns}, ${withdrawnAt} AS withdrawnAt FROM ontology_change_rounds
    WHERE project=? AND committed_at IS NULL AND ${withdrawnAt} IS NULL
  `).get(project);
}

function activeApplicationFilter(db: Database) {
  const withdrawn = hasWithdrawalSchema(db) ? `
    AND NOT EXISTS (
      SELECT 1 FROM ontology_change_members AS member
      JOIN ontology_proposal_withdrawals AS withdrawal
        ON withdrawal.project=member.project AND withdrawal.change_id=member.change_id
      WHERE member.job=event.id AND member.revision=event.revision
        AND event.seq<=json_extract(withdrawal.receipt, '$.expectedSeq')
        AND json_extract(event.data, '$.changeId')=member.change_id
    )
  ` : "";
  return `FROM order_events AS event WHERE id GLOB ? AND kind='ontology-patch-applied' ${withdrawn}`;
}

const applicationColumns = "id AS job, revision, seq, kind, data";

function latestApplications(db: Database, project: string, afterSeq: number) {
  return db.query<EventRow, [string, number]>(`SELECT ${applicationColumns}
    ${activeApplicationFilter(db)} AND seq>? ORDER BY seq`)
    .all(project + ":*", afterSeq);
}

function lastApplication(db: Database, project: string) {
  return db.query<EventRow, [string]>(`SELECT ${applicationColumns}
    ${activeApplicationFilter(db)} ORDER BY seq DESC LIMIT 1`).get(project + ":*");
}

export function lastProjectApplication(db: Database, project: string) {
  return db.query<{ seq: number; importSha: string }, [string]>(`
    SELECT seq, json_extract(data, '$.snapshot.importSha') AS importSha
    ${activeApplicationFilter(db)} ORDER BY seq DESC LIMIT 1
  `).get(project + ":*");
}

function memberOf(db: Database, project: string, job: string, revision: number) {
  return db.query<{ changeId: string; preparedSeq: number }, [string, string, number]>(`
    SELECT change_id AS changeId, prepared_seq AS preparedSeq FROM ontology_change_members
    WHERE project=? AND job=? AND revision=?
  `).get(project, job, revision);
}

export function isWithdrawnChangeOrder(db: Database, project: string, job: string, revision: number) {
  if (!hasWithdrawalSchema(db)) return false;
  return !!db.query(`
    SELECT 1 FROM ontology_change_members AS member
    JOIN ontology_proposal_withdrawals AS withdrawal
      ON withdrawal.project=member.project AND withdrawal.change_id=member.change_id
    WHERE member.project=? AND member.job=? AND member.revision=?
  `).get(project, job, revision);
}

function roundMembers(db: Database, project: string, changeId: string) {
  return db.query<Member, [string, string]>(`
    SELECT member.job, member.revision, member.prepared_seq AS preparedSeq FROM ontology_change_members AS member
    WHERE member.project=? AND member.change_id=? AND NOT EXISTS (
      SELECT 1 FROM ontology_change_members AS newer
      WHERE newer.project=member.project AND newer.change_id=member.change_id
        AND newer.job=member.job AND newer.revision>member.revision
    )
    ORDER BY member.job
  `).all(project, changeId);
}

function orderEvents(db: Database, job: string, revision: number) {
  return db.query<EventRow, [string, number]>(`
    SELECT id AS job, revision, seq, kind, data FROM order_events
    WHERE id=? AND revision=? AND kind IN
      ('awaiting_candidate','candidate_ready','native-ontology-review','external-acceptance','ontology-patch-applied','superseded')
    ORDER BY seq
  `).all(job, revision);
}

const ledgerApplicationSchema = z.object({
  changeId: z.string().optional(),
  approvalSeq: seq,
  candidateSha: sha,
  snapshot: snapshotSchema.extend({ project: sha, baseImportSha: sha }),
  merge: z.object({ approvedBaseImportSha: sha, previousHeadImportSha: sha }),
});

function applicationEvidence(event: EventRow) {
  return ledgerApplicationSchema.parse(JSON.parse(event.data));
}

function snapshotOf(row: VersionRow) {
  return snapshotSchema.parse(JSON.parse(row.snapshot));
}

function sameSnapshot(a: ChangeSnapshot, b: ChangeSnapshot) {
  return a.importSha === b.importSha && a.modelVersion === b.modelVersion && a.contractSha === b.contractSha &&
    a.source.sha256 === b.source.sha256 && a.source.path === b.source.path;
}

function sameSourceSet(a: ArtifactRef | undefined, b: ArtifactRef | undefined) {
  return a?.file === b?.file && a?.sha256 === b?.sha256;
}

function versionView(project: string, row: VersionRow) {
  return { project, version: row.version, changeId: row.changeId, applySeq: row.applySeq, ...snapshotOf(row) };
}

function orderView(db: Database, project: string, member: Member) {
  const { job, revision, preparedSeq } = member;
  const events = orderEvents(db, job, revision);
  const candidate = events.findLast(event => event.kind === "candidate_ready");
  const review = events.findLast(event => event.kind === "native-ontology-review");
  const approval = events.findLast(event => event.kind === "external-acceptance");
  const application = events.findLast(event => event.kind === "ontology-patch-applied");
  const latest = events.at(-1)?.kind;
  const state = latest === "superseded" ? "superseded"
    : application ? "applied"
    : approval ? JSON.parse(approval.data).outcome === "passed" ? "approved" : "requires_rework"
    : review ? JSON.parse(review.data).verdict as string
    : candidate ? "candidate_ready" : "awaiting_candidate";
  return {
    job: job.slice(project.length + 1), revision, state, preparedSeq,
    candidateSeq: candidate?.seq ?? null, reviewSeq: review?.seq ?? null,
    approvalSeq: approval?.seq ?? null, applySeq: application?.seq ?? null,
  };
}

function statusFor(db: Database, project: string, current: VersionRow | null, row: ChangeRow | null) {
  const head = current && versionView(project, current);
  if (!row) return { head, change: null, workOrders: [] };
  const baseline = snapshotOf(versionAt(db, project, row.baseVersion));
  const snapshot = row.committedAt ? versionView(project, versionAt(db, project, row.baseVersion + 1)) : null;
  const sourceSet = snapshot ? snapshot.sourceSet : roundSourceSet(db, project, row.changeId);
  const withdrawal = row.withdrawnAt && proposalWithdrawalReceipt(db, project, row.changeId);
  return {
    head,
    change: {
      project, changeId: row.changeId, requirements: row.requirements,
      state: row.committedAt ? "committed" as const : row.withdrawnAt ? "withdrawn" as const : "open" as const,
      baseVersion: row.baseVersion, baseImportSha: baseline.importSha, baseline,
      ...(sourceSet && { sourceSet }),
      openedAt: row.openedAt, committedAt: row.committedAt, snapshot,
      diff: row.diff ? artifactRefSchema.parse(JSON.parse(row.diff)) : null,
      ...(withdrawal && { withdrawal }),
    },
    workOrders: roundMembers(db, project, row.changeId).map(member => orderView(db, project, member)),
  };
}

export function proposalWithdrawalReceipt(db: Database, project: string, changeId: string): ProposalWithdrawalReceipt | null {
  if (!hasWithdrawalSchema(db)) return null;
  const row = db.query<{ receipt: string }, [string, string]>(
    "SELECT receipt FROM ontology_proposal_withdrawals WHERE project=? AND change_id=?",
  ).get(project, changeId);
  return row && JSON.parse(row.receipt);
}

export function getChangeStatus(db: Database, project: string, changeId?: string) {
  if (!schemaExists(db)) return { head: null, change: null, workOrders: [] };
  const current = currentVersion(db, project);
  const row = changeId ? changeById(db, project, changeId) : activeChange(db, project) ??
    (current?.changeId ? changeById(db, project, current.changeId) : null);
  return statusFor(db, project, current, row);
}

function assertLedgerAtVersion(db: Database, project: string, row: VersionRow) {
  const last = lastApplication(db, project);
  if ((last?.seq ?? null) !== row.applySeq ||
      (last && !sameSnapshot(applicationEvidence(last).snapshot, snapshotOf(row)))) {
    throw new Error("ONTOLOGY_CHANGE_PROJECT_HEAD_CHANGED");
  }
}

export function startChange(
  db: Database, project: string, changeId: string, requirements: string, baseline: ChangeSnapshot,
  sourceSet = baseline.sourceSet,
) {
  ensureSchema(db);
  const frozenBaseline = snapshotSchema.parse(baseline);
  const existing = changeById(db, project, changeId);
  if (existing) {
    const baseRow = versionAt(db, project, existing.baseVersion);
    const current = currentVersion(db, project);
    const status = statusFor(db, project, current, existing);
    if (existing.requirements !== requirements || !sameSnapshot(snapshotOf(baseRow), frozenBaseline) ||
        !sameSourceSet(status.change?.baseline.sourceSet, frozenBaseline.sourceSet) ||
        !sameSourceSet(status.change?.sourceSet, sourceSet)) {
      throw new Error("ONTOLOGY_CHANGE_IDEMPOTENCY_CONFLICT");
    }
    return status;
  }
  if (!requirements.trim()) throw new Error("ONTOLOGY_CHANGE_REQUIREMENTS_MISSING");
  if (activeChange(db, project)) throw new Error("ONTOLOGY_CHANGE_ALREADY_OPEN");

  const current = currentVersion(db, project);
  if (current) {
    const previous = snapshotOf(current);
    if (!sameSnapshot(previous, frozenBaseline) || !sameSourceSet(previous.sourceSet, frozenBaseline.sourceSet)) {
      throw new Error("ONTOLOGY_CHANGE_BASE_CHANGED");
    }
    assertLedgerAtVersion(db, project, current);
  } else {
    const last = lastApplication(db, project);
    if (last && !sameSnapshot(applicationEvidence(last).snapshot, frozenBaseline)) {
      throw new Error("ONTOLOGY_CHANGE_PROJECT_HEAD_CHANGED");
    }
    db.run("INSERT INTO ontology_change_versions VALUES (?, 0, NULL, ?, ?)",
      [project, last?.seq ?? null, JSON.stringify(frozenBaseline)]);
  }
  db.run(`INSERT INTO ontology_change_rounds(project, change_id, requirements, base_version, opened_at)
    VALUES (?, ?, ?, ?, ?)`, [project, changeId, requirements, current?.version ?? 0, new Date().toISOString()]);
  if (sourceSet) {
    db.run("INSERT INTO ontology_change_source_sets VALUES (?, ?, ?)", [project, changeId, JSON.stringify(sourceSet)]);
  }
  return getChangeStatus(db, project, changeId);
}

export function withdrawChange(db: Database, receipt: ProposalWithdrawalReceipt) {
  const { project, changeId, newChangeId, withdrawnAt } = receipt;
  ensureWithdrawalSchema(db);
  const result = db.run(`UPDATE ontology_change_rounds SET withdrawn_at=?
    WHERE project=? AND change_id=? AND committed_at IS NULL AND withdrawn_at IS NULL`,
    [withdrawnAt, project, changeId]);
  if (result.changes !== 1) throw new Error("ONTOLOGY_CHANGE_NOT_OPEN");
  db.run("INSERT INTO ontology_proposal_withdrawals VALUES (?, ?, ?, ?)",
    [project, changeId, newChangeId ?? null, JSON.stringify(receipt)]);
  const current = currentVersion(db, project);
  if (!current) throw new Error("ONTOLOGY_CHANGE_VERSION_MISSING");
  assertLedgerAtVersion(db, project, current);
}

function requireOpenChange(db: Database, project: string) {
  const open = schemaExists(db) && activeChange(db, project);
  if (!open) throw new Error("ONTOLOGY_CHANGE_NOT_OPEN");
  assertProposalEditable(db, project, open.changeId);
  return open;
}

export function assertChangePreparation(
  db: Database, project: string, changeId: string | undefined, baseImportSha: string, job: string, baseRevision: number,
) {
  const open = requireOpenChange(db, project);
  if (open.changeId !== changeId) throw new Error("ONTOLOGY_CHANGE_BINDING_REQUIRED");
  if (baseRevision && isWithdrawnChangeOrder(db, project, job, baseRevision)) {
    throw new Error("ONTOLOGY_CHANGE_ORDER_ALREADY_BOUND");
  }
  const baseline = versionAt(db, project, open.baseVersion);
  if (snapshotOf(baseline).importSha !== baseImportSha && workingHead(db, project, open, baseline) !== baseImportSha) {
    // A revision can keep the same input base even if another member applied while its candidate was under review.
    const prior = memberOf(db, project, job, baseRevision);
    const prepared = prior?.changeId === changeId && orderEvents(db, job, baseRevision)[0];
    if (!prepared || prepared.kind !== "awaiting_candidate" || JSON.parse(prepared.data).baseImportSha !== baseImportSha) {
      throw new Error("ONTOLOGY_CHANGE_BASE_CHANGED");
    }
  }
  return open.changeId;
}

export function assertChangeOrderWrite(db: Database, project: string, scopedJobId: string, revision: number) {
  const open = requireOpenChange(db, project);
  if (memberOf(db, project, scopedJobId, revision)?.changeId !== open.changeId) {
    throw new Error("ONTOLOGY_CHANGE_BINDING_REQUIRED");
  }
  return open;
}

export function bindChangeRevision(
  db: Database, project: string, changeId: string, scopedJobId: string, revision: number, preparedSeq: number,
) {
  const open = activeChange(db, project);
  if (open?.changeId !== changeId) throw new Error("ONTOLOGY_CHANGE_NOT_OPEN");
  if (!scopedJobId.startsWith(project + ":")) throw new Error("ONTOLOGY_CHANGE_ORDER_PROJECT_MISMATCH");
  const prior = memberOf(db, project, scopedJobId, revision);
  if (prior) {
    if (prior.changeId !== changeId || prior.preparedSeq !== preparedSeq) throw new Error("ONTOLOGY_CHANGE_ORDER_ALREADY_BOUND");
    return;
  }
  const proof = orderEvents(db, scopedJobId, revision).find(event => event.seq === preparedSeq);
  if (proof?.kind !== "awaiting_candidate") throw new Error("ONTOLOGY_CHANGE_PREPARATION_PROOF_MISSING");
  const appliedJob = db.query(`
    SELECT 1 FROM ontology_change_members AS member
    JOIN order_events AS event ON event.id=member.job AND event.revision=member.revision
    WHERE member.project=? AND member.change_id=? AND member.job=? AND event.kind='ontology-patch-applied'
  `).get(project, changeId, scopedJobId);
  if (appliedJob) throw new Error("ONTOLOGY_CHANGE_ORDER_ALREADY_APPLIED");
  db.run("INSERT INTO ontology_change_members VALUES (?, ?, ?, ?, ?)",
    [project, changeId, scopedJobId, revision, preparedSeq]);
}

function workingHead(db: Database, project: string, open: ChangeRow, baseline: VersionRow) {
  const last = lastApplication(db, project);
  let headImportSha = snapshotOf(baseline).importSha;
  if ((last?.seq ?? null) === baseline.applySeq) {
    assertLedgerAtVersion(db, project, baseline);
  } else {
    if (!last || last.seq <= (baseline.applySeq ?? 0) ||
        memberOf(db, project, last.job, last.revision)?.changeId !== open.changeId) {
      throw new Error("ONTOLOGY_CHANGE_PROJECT_HEAD_CHANGED");
    }
    const evidence = applicationEvidence(last);
    if (evidence.changeId !== open.changeId || evidence.snapshot.project !== project) {
      throw new Error("ONTOLOGY_CHANGE_PROJECT_HEAD_CHANGED");
    }
    headImportSha = evidence.snapshot.importSha;
  }
  return headImportSha;
}

export function openChangeObservation(db: Database, project: string, changeId: string) {
  const open = activeChange(db, project);
  if (open?.changeId !== changeId) throw new Error("ONTOLOGY_CHANGE_NOT_OPEN");
  const baseline = versionAt(db, project, open.baseVersion);
  if (currentVersion(db, project)?.version !== baseline.version) throw new Error("ONTOLOGY_CHANGE_BASE_CHANGED");
  const row = db.query<{ seq: number }, [string, string]>(`
    SELECT COALESCE(MAX(event.seq), 0) AS seq FROM ontology_change_members AS member
    JOIN order_events AS event ON event.id=member.job AND event.revision=member.revision
    WHERE member.project=? AND member.change_id=?
  `).get(project, changeId)!;
  return { workingImportSha: workingHead(db, project, open, baseline), latestSeq: row.seq };
}

export function assertChangeApplication(
  db: Database, project: string, scopedJobId: string, revision: number, expectedHeadImportSha?: string,
) {
  const open = assertChangeOrderWrite(db, project, scopedJobId, revision);
  const headImportSha = workingHead(db, project, open, versionAt(db, project, open.baseVersion));
  if (expectedHeadImportSha !== headImportSha) throw new Error("ONTOLOGY_CHANGE_HEAD_CHANGED");
  return { changeId: open.changeId, headImportSha };
}

const candidateSchema = z.object({
  origin: z.literal("native-codex"), inputSha: sha, candidateSha: sha,
  candidate: z.object({ sha256: sha }), author: z.string().min(1),
});
const reviewSchema = z.object({
  candidateSeq: seq, inputSha: sha, candidateSha: sha, candidateArtifactSha: sha,
  verdict: z.literal("ready_for_human_review"), reviewer: z.string().min(1),
});
const approvalSchema = z.object({
  outcome: z.literal("passed"), candidateSha: sha, sourceSeq: seq, nativeOntologyReviewSeq: seq,
  binding: z.object({ project: sha, job: z.string(), revision: seq, inputSha: sha, candidateSha: sha, seq }),
  unknowns: z.object({ candidateArtifactSha: sha }),
});

function verifyApplication(
  db: Database, project: string, round: ChangeRow, member: Member, event: EventRow,
  previousHeadImportSha: string, baselineImportSha: string, headSequences: ReadonlyMap<string, number>,
) {
  const history = orderEvents(db, member.job, member.revision);
  const applyIndex = history.findIndex(entry => entry.seq === event.seq);
  const approvalEvent = history[applyIndex - 1];
  const reviewEvent = history[applyIndex - 2];
  const candidateEvent = history.slice(0, applyIndex - 2).findLast(entry => entry.kind === "candidate_ready");
  if (history.at(-1)?.seq !== event.seq || history[0]?.seq !== member.preparedSeq ||
      history[0]?.kind !== "awaiting_candidate" || approvalEvent?.kind !== "external-acceptance" ||
      reviewEvent?.kind !== "native-ontology-review" || candidateEvent?.kind !== "candidate_ready") {
    throw new Error("ONTOLOGY_CHANGE_APPROVAL_PROOF_MISSING");
  }

  const apply = applicationEvidence(event);
  const approval = approvalSchema.parse(JSON.parse(approvalEvent.data));
  const review = reviewSchema.parse(JSON.parse(reviewEvent.data));
  const candidate = candidateSchema.parse(JSON.parse(candidateEvent.data));
  const order = db.query<{ raw: string }, [string, number]>("SELECT raw FROM orders WHERE id=? AND revision=?")
    .get(member.job, member.revision);
  const input = z.object({ sha256: sha }).parse(JSON.parse(order?.raw ?? "null"));
  const { binding } = approval;
  if (candidate.inputSha !== input.sha256 || review.inputSha !== input.sha256 ||
      review.reviewer.toLowerCase() === candidate.author.toLowerCase() ||
      review.candidateSeq !== candidateEvent.seq || review.candidateSha !== candidate.candidateSha ||
      review.candidateArtifactSha !== candidate.candidate.sha256 ||
      approval.nativeOntologyReviewSeq !== reviewEvent.seq || approval.sourceSeq !== candidateEvent.seq ||
      approval.unknowns.candidateArtifactSha !== candidate.candidate.sha256 ||
      binding.project !== project || binding.job !== member.job.slice(project.length + 1) ||
      binding.revision !== member.revision || binding.seq !== candidateEvent.seq || binding.inputSha !== input.sha256 ||
      binding.candidateSha !== candidate.candidateSha || approval.candidateSha !== candidate.candidateSha ||
      apply.approvalSeq !== approvalEvent.seq || apply.candidateSha !== candidate.candidateSha) {
    throw new Error("ONTOLOGY_CHANGE_APPROVAL_PROOF_MISMATCH");
  }
  // Older candidates could only use the proposal baseline. New candidates also bind the working snapshot they read.
  const approvedBase = JSON.parse(history[0].data).baseImportSha ?? baselineImportSha;
  const baseSeq = headSequences.get(approvedBase);
  if (apply.changeId !== round.changeId || apply.snapshot.project !== project ||
      apply.merge.approvedBaseImportSha !== approvedBase || baseSeq === undefined || baseSeq >= member.preparedSeq ||
      apply.merge.previousHeadImportSha !== previousHeadImportSha ||
      apply.snapshot.baseImportSha !== previousHeadImportSha || headSequences.has(apply.snapshot.importSha)) {
    throw new Error("ONTOLOGY_CHANGE_APPLICATION_CHAIN_BROKEN");
  }
  return { apply, snapshot: snapshotSchema.parse(apply.snapshot) };
}

export function commitChange(
  db: Database, project: string, changeId: string, createDiff: (input: ChangeDiffInput) => ArtifactRef,
) {
  const round = schemaExists(db) && changeById(db, project, changeId);
  if (!round) throw new Error("ONTOLOGY_CHANGE_NOT_FOUND");
  if (round.withdrawnAt) throw new Error("ONTOLOGY_CHANGE_WITHDRAWN");
  if (round.committedAt) return statusFor(db, project, versionAt(db, project, round.baseVersion + 1), round);

  const baseline = versionAt(db, project, round.baseVersion);
  if (currentVersion(db, project)?.version !== baseline.version) throw new Error("ONTOLOGY_CHANGE_BASE_CHANGED");
  const members = roundMembers(db, project, changeId);
  if (!members.length) throw new Error("ONTOLOGY_CHANGE_EMPTY");
  const byJob = new Map(members.map(member => [member.job, member]));
  const applications = latestApplications(db, project, baseline.applySeq ?? 0);
  if (applications.length !== members.length) throw new Error("ONTOLOGY_CHANGE_ORDERS_NOT_APPLIED");

  const baselineSnapshot = snapshotOf(baseline);
  const headSequences = new Map([[baselineSnapshot.importSha, baseline.applySeq ?? 0]]);
  let snapshot = baselineSnapshot;
  const steps: ChangeDiffInput["applications"] = [];
  for (const application of applications) {
    const member = byJob.get(application.job);
    const latest = db.query<{ revision: number }, [string]>("SELECT max(revision) AS revision FROM orders WHERE id=?")
      .get(application.job);
    if (!member || member.revision !== application.revision || latest?.revision !== member.revision) {
      throw new Error("ONTOLOGY_CHANGE_APPLICATION_NOT_BOUND");
    }
    const verified = verifyApplication(db, project, round, member, application, snapshot.importSha, baselineSnapshot.importSha, headSequences);
    snapshot = verified.snapshot;
    headSequences.set(snapshot.importSha, application.seq);
    steps.push({
      job: member.job.slice(project.length + 1), revision: member.revision, seq: application.seq,
      approvalSeq: verified.apply.approvalSeq, candidateSha: verified.apply.candidateSha,
      previousHeadImportSha: verified.apply.merge.previousHeadImportSha, importSha: snapshot.importSha,
    });
    byJob.delete(application.job);
  }

  const sourceSet = roundSourceSet(db, project, changeId);
  if (sourceSet) snapshot = { ...snapshot, sourceSet };
  const diff = artifactRefSchema.parse(createDiff({
    baseline: baselineSnapshot, head: snapshot, requirements: round.requirements, applications: steps,
  }));
  const committedAt = new Date().toISOString();
  db.run("INSERT INTO ontology_change_versions VALUES (?, ?, ?, ?, ?)",
    [project, baseline.version + 1, changeId, applications.at(-1)!.seq, JSON.stringify(snapshot)]);
  db.run("UPDATE ontology_change_rounds SET committed_at=?, diff=? WHERE project=? AND change_id=? AND committed_at IS NULL",
    [committedAt, JSON.stringify(diff), project, changeId]);
  return getChangeStatus(db, project, changeId);
}
