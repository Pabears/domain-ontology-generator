export type DraftStatus = 'active' | 'voided';
export interface DraftRef { project: string; job: string; revision: number; sha256: string; }
export interface CreationRecord { actor: string; at: string; }
export interface VoidRecord { actor: string; at: string; reason: string; }
export type DraftSnapshot =
  | { ref: DraftRef; content: string; creation: CreationRecord; status: 'active'; voidRecord?: never }
  | { ref: DraftRef; content: string; creation: CreationRecord; status: 'voided'; voidRecord: VoidRecord };
export type SubmissionState = 'accepted' | 'processing' | 'outcome_unknown' | 'completed' | 'failed';
export type SubmissionReceipt = {
  submissionId: string; idempotencyKey: string; draft: DraftRef; detail?: string;
} & (
  | { state: 'accepted' | 'processing' | 'outcome_unknown' | 'failed'; jobId?: string }
  | { state: 'completed'; jobId: string }
);
export interface ReadDraftRequest { ref: DraftRef; }
export interface VoidDraftRequest { ref: DraftRef; actor: string; reason: string; }
export interface VoidDraftReceipt { draft: Extract<DraftSnapshot, { status: 'voided' }>; alreadyVoided: boolean; acceptedSubmissions: SubmissionReceipt[]; }
export interface SubmitRequest { ref: DraftRef; idempotencyKey: string; payload: string; }
export type RecoverSubmissionRequest =
  | { submissionId: string }
  | { ref: DraftRef; idempotencyKey: string };
export type ErrorCode = 'NOT_FOUND' | 'SOURCE_MISMATCH' | 'DRAFT_VOIDED' | 'INVALID_REQUEST' | 'IDEMPOTENCY_CONFLICT' | 'UNSUPPORTED' | 'TEMPORARY_FAILURE';
export interface ContractError { code: ErrorCode; message: string; }
export type Result<T> = { ok: true; value: T } | { ok: false; error: ContractError };
export interface DraftLifecycleService {
  readDraft(request: ReadDraftRequest): Promise<Result<DraftSnapshot>>;
  voidDraft(request: VoidDraftRequest): Promise<Result<VoidDraftReceipt>>;
  submit(request: SubmitRequest): Promise<Result<SubmissionReceipt>>;
  recoverSubmission(request: RecoverSubmissionRequest): Promise<Result<SubmissionReceipt>>;
}
