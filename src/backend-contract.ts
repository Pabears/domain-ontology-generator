import { z } from 'zod/v4';

const word = z.string().trim().min(1).max(1000);
export const positive = z.number().int().positive().safe();
export const operation = { expectedSeq: positive, idempotencyKey: word };
export const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const applyOntologyPatchRequest = z.strictObject({
  ...operation,
  candidateSha: sha,
  expectedHeadImportSha: sha.optional(),
  nextVersion: word.optional(),
});
export const recoverOntologyApplyRequest = applyOntologyPatchRequest.required({expectedHeadImportSha:true,nextVersion:true});
export const rejectedOntologyApply = z.strictObject({
  outcome: z.literal('permanently_stale'), project: sha, job: word, revision: positive,
  request: recoverOntologyApplyRequest,
  ledgerHead: z.strictObject({seq:positive,importSha:sha}).nullable(),
  proof: z.discriminatedUnion('reason', [
    z.strictObject({reason:z.literal('STALE_REVISION'),currentRevision:positive}),
    z.strictObject({reason:z.literal('STALE_SEQUENCE'),currentSeq:positive}),
  ]),
});
