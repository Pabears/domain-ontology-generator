// DOG public query contract v1.1.
export type GenerationStatus = 'queued' | 'executing' | 'succeeded' | 'candidate_ready' | 'needs_decision' | 'failed' | 'interrupted' | 'unknown';
export type Scope = { project: string; job: string; revision: number };
export type TimeFilter = { from?: string; to?: string };
export type EventFilter = TimeFilter & { kind?: string; stage?: string; role?: string; status?: string };
export type PageInput = { limit?: number; cursor?: string };
export type QueryInput =
  | ({ project: string; view: 'jobs'; job?: string; filter?: TimeFilter & { status?: GenerationStatus } } & PageInput)
  | (Scope & { view: 'status' })
  | (Scope & { view: 'events' | 'telemetry'; filter?: EventFilter } & PageInput)
  | (Scope & { view: 'artifact'; ref: string; cursor?: string });
export interface Page { hasMore: boolean; nextCursor: string | null; complete: boolean; total: 'unknown' }
export interface BodyRef { ref: string; sha256: string; bytes: number }
export interface JobSummary { id: string; project: string; revision: number; status: GenerationStatus; sha256: string; seq: number; updatedAt: string }
export interface WorkflowSummary { seq: number; paused: boolean; finished: boolean; lease: number | null; next: {stage: string; role: string; task: string} | null; candidate: string; candidateTruncated?: true; version: string; ontologySha: string }
export interface Blockers { questions: number; rejections: number; receiptRefused: number; failed: boolean; paused: boolean; leased: boolean }
export type Refs = Partial<Record<'input' | 'design' | 'candidate' | 'detail' | 'workflow', BodyRef>>;
export interface StatusItem { job: JobSummary; workflow: WorkflowSummary | null; stale: boolean; blockers: Blockers; refs: Refs }
export type EventItem = {seq: number; kind: string; actor: string; at: string} & ({data: unknown; dataSummary?: never} | {dataSummary: BodyRef & {truncated: true}; data?: never});
export type TelemetryItem = EventItem & {metrics: {durationMs: number | null; inputTokens: number | null; outputTokens: number | null; decodeMs: number | null}};
export interface ArtifactItem extends BodyRef { offset: number; text: string; nextOffset: number | null }
export interface QueryResult { project: string; view: QueryInput['view']; job?: string; revision?: number; snapshot: number; items: Array<JobSummary | StatusItem | EventItem | TelemetryItem | ArtifactItem>; page: Page }
export interface StatusResult extends StatusItem { subscriptionId: string; cancelled: boolean; snapshot: number }
export interface ReviewBinding extends Scope { inputSha: string; candidateSha: string; seq: number }
export interface ReviewResult extends StatusItem { binding: ReviewBinding; expectedSeq: number; candidateSha: string; snapshot: number }
export type QueryErrorCode = 'INVALID_QUERY' | 'UNKNOWN_PROJECT' | 'NOT_FOUND' | 'INVALID_CURSOR' | 'INVALID_REF' | 'ARTIFACT_UNAVAILABLE';
// Implementation exports queryOrders(input: unknown): QueryResult from src/bounded-query.ts.

/**
# DOG bounded query contract — frozen v1.1

Public runtime: Bun + TypeScript. `src/harness-mcp.ts` exposes `dog_query`. Import `queryOrders(input: unknown)` from `src/bounded-query.ts` for deterministic isolated-ledger checks. Both use the same validation and query engine, `DDD_ORDER_DB` and registered projects. No new model calls or workflow mutations. Existing internal HTTP/maintenance routes retain their interface.

## Input (strict objects, no coercion)

`{project, view, job?, revision?, filter?, limit?, cursor?, ref?}`. `project` is a registered lowercase 64-hex project ID, never a root/path. `job` matches existing jobName. `revision` is a positive safe integer. `limit` defaults to 20, range 1–50. `cursor`/`ref` are opaque nonempty strings, maximum 8192 characters. All unknown keys, inapplicable filters, unsupported views, invalid values and wrong types fail rather than being ignored. Filters are ANDed, scalar exact matches; no arrays, substring, wildcard or regex interpretation.

| view | scope | accepted filter keys |
|---|---|---|
| jobs | project; optional exact job; revision forbidden | status, from, to |
| status | project + job + explicit revision required | none |
| events | project + job + explicit revision required | kind, stage, role, status, from, to |
| telemetry | project + job + explicit revision required | kind, stage, role, status, from, to |
| artifact | project + job + explicit revision + ref required | none |

`status` and `artifact` reject filter (including `{}`). `status` rejects cursor and limit. `ref` is forbidden outside artifact. jobs/events/telemetry accept empty filter. `from` and `to` are valid UTC ISO datetime strings (`YYYY-MM-DDTHH:mm:ss[.sss]Z`), inclusive; from > to fails. Normalize bounds to UTC milliseconds before comparison/binding, so .000 and absent milliseconds are equivalent. Reject invalid calendar dates instead of allowing Date rollover. `kind`, `role` and event/telemetry `status` are nonempty strings of at most 100 characters: future/unknown values simply match zero records. `stage` is either S0–S12 or a nonempty telemetry execution stage of at most 100 characters (exact stored value); arbitrary valid strings match zero. jobs status is enum queued/executing/succeeded/candidate_ready/needs_decision/failed/interrupted/unknown. jobs time means latest generation-status event time, falling back to registration time. events status means `data.status`, falling back to `data.outcome`; stage and role mean data.stage/data.role. Missing fields never match. telemetry has identical filters over the event projection described below.

## Output and bounds

All successful views return `{project,view,job?,revision?,snapshot,items,page}`. `snapshot` is the frozen ledger global max event seq at first query. `page` is `{hasMore,nextCursor,complete,total}`: nextCursor string iff hasMore, otherwise null; complete is !hasMore; total is literal `"unknown"` (no fabricated total). Empty terminal pages are valid. Nonterminal pages must contain at least one item and advance. Queries order jobs by scoped ID ascending (one latest revision per job **as of snapshot**); events/telemetry by seq ascending. Revision existence, status and latest revision selection all honor snapshot. Appended events and new revisions cannot change the remaining pages. Cursor binds normalized project/job/revision/view/filter/limit/ref and snapshot; changed binding, altered/invalid cursor fail. Opaque cursors and refs are session-local; restart invalidates them explicitly, not silently. No duration-based expiration during one process lifetime. Cursors/refs use stateless HMAC authenticated tokens with a process-random secret; bodies are not retained in an unbounded per-request map. References reconstruct exact scope/snapshot/source event data.

`Buffer.byteLength(JSON.stringify(success)) <= 16384` for every summary success (including dog_status/dog_review), <= 65536 for artifact success. Budget includes the whole returned structured JSON, including metadata and cursor, not the duplicated MCP transport wrapper. JSON remains valid Unicode, no broken surrogate pairs. Per-page count is <= limit; byte pressure may reduce it. Each large event is replaced by metadata + `dataSummary:{truncated:true,bytes,sha256,ref}`; untruncated `data` is returned for small events. Oversized metadata strings get a short prefix and dataSummary.ref then returns the full event envelope `{seq,kind,actor,at,data}` with untruncated metadata. For ordinary large data with untruncated metadata, dataSummary.ref continues to return only data. Each descriptor bytes/sha256 describes its actual body exactly. Hashes are SHA-256 of the exact UTF-8 body offered by that ref. No LLM summarization.

jobs items: `{id,project,revision,status,sha256,seq,updatedAt}`. `sha256` is input file reference digest when present, else orders.sha256; `seq` is max event seq for this revision as of snapshot. status items: exactly one `{job,workflow,stale,blockers,refs}`. `job` is the same small metadata as jobs; `workflow` has `{seq,paused,finished,lease,next,candidate,version,ontologySha}` or null for no workflow, with `next` `{stage,role,task}` or null. No nodes/machine/PRD/design bodies. `stale` compares selected revision to latest at snapshot. `blockers` is `{questions,rejections,receiptRefused,failed,paused,leased}`: questions = current generation event questions array length; rejections/receiptRefused = cumulative matching event counts on the fixed revision; failed = current generation status failed/interrupted; paused/leased reflect workflow. Counts are exact even if text is omitted. `refs` contains available `input`, `design`, `candidate`, `detail`, `workflow` body descriptors `{ref,sha256,bytes}`. Missing artifact categories are omitted. Required metadata/bindings/counts cannot be dropped to meet byte limits; long next.task is a bounded display prefix with workflow ref preserving originals; a shortened candidate must carry `candidateTruncated:true` as an explicit display truncation marker. Binding inputSha/candidateSha/seq never truncate.

Events items: `{seq,kind,actor,at,data}` or metadata + dataSummary. telemetry is an **event** view, not synthesized spans or project aggregate: only turn-started/turn-ended/step-started/step-ended; items share the event format and add `metrics:{durationMs,inputTokens,outputTokens,decodeMs}` from stored data.durationMs / data.usage.*, each number or null when unmeasured. Start/end pairing and aggregate percentiles remain existing HTTP functionality, not invented by this interface.

artifact: ref must have been issued for this exact project/job/revision. It identifies only a known input/design/candidate file, specific event data, or captured workflow/detail JSON. No arbitrary path API. Artifact item is `{ref,sha256,bytes,offset,text,nextOffset}`. `offset` and nextOffset measure UTF-8 bytes of the exact full body. Text chunks concatenate to that body; bytes/hash describe the full body; nextOffset is null on final page. Artifact limit is rejected (chunking is byte-budgeted). Cursor binds ref and scope. File content digest and permitted file identity are verified before reading; changed/missing contents produce ARTIFACT_UNAVAILABLE. Canonical file bytes are retained for file-backed refs; event/detail/workflow bodies use JSON.stringify. UTF-8 chunks and their JSON-escaped envelope fit the response budget.

## Summary compatibility and review authority

`dog_status({subscriptionId})` retains top-level `{subscriptionId,job,workflow,stale,cancelled}` and adds `{blockers,refs,snapshot}`. It omits old events and full job fields. `dog_review({subscriptionId})` retains `{job,workflow,binding,expectedSeq,candidateSha}` and adds `{stale,blockers,refs,snapshot}`; candidate body/events are omitted. Input schemas become strict. Unknown subscription/nonreviewable generation fails as previously. No opt-in legacy full-body mode; use dog_query artifact refs.

Review binding remains `{project,job,revision,inputSha,candidateSha,seq}` and writes the existing reviews row. Review verifies the complete authoritative candidate. For candidate_ready patches candidateSha = digest(candidate.content), with recorded candidate.sha256 checked. For succeeded non-plan designs candidateSha = digest(JSON.stringify(parsed design)), **not** the pretty file digest. Existing plan result behavior must remain compatible with artifact(job.result) too. expectedSeq/seq is ALL fixed-revision events max seq, never filtered seq. Existing dog_decide retains hash verification, latest revision check, idempotency, authoritative workflow CAS, human S4 delegation/scope and external-review-vs-SOP distinction. New bounded read projection does not become approval authority.

## Errors and source boundary

queryOrders throws an Error with prefix `INVALID_QUERY`, `UNKNOWN_PROJECT`, `NOT_FOUND`, `INVALID_CURSOR`, `INVALID_REF`, or `ARTIFACT_UNAVAILABLE`. MCP returns isError true and text containing the same code; SDK validation errors may instead be protocol InvalidParams (-32602). Error text is bounded to 2048 UTF-8 bytes and does not echo arbitrary body text. Wrong scope/filter with cursor => INVALID_CURSOR; wrong-scope or altered ref => INVALID_REF. A missing fixed revision fails NOT_FOUND; existing revision with no matching events returns empty terminal page. Errors never fall back to global/project-wide reads.

Query and status/review read paths must not call readOrders() or fetch complete HTTP job/events/workflow responses. SQL WHERE scope/revision/kind/stage/role/status/time and LIMIT perform source filtering; pagination must not load unrelated event data, revisions, PRDs or candidates into JS. Jobs use SQL correlated metadata queries bounded by LIMIT, with snapshot-aware latest revision. Fixed-revision workflow may replay relevant FSM metadata via iterator/compact SQL projection; do not retain all history or large receipt/stdout/body fields. Input/artifact loading is limited to exact authorized files; review may read the complete fixed candidate to verify its hash. Artifact body access and necessary hashing are explicitly outside the summary-body materialization restriction. Existing mutation-side readOrders/CAS behavior is unchanged.

*/
