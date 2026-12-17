import { z } from 'zod/v4';

export const reviewOutcomeKinds = ['ontology-candidate-review-completed', 'ontology-candidate-review-failed'] as const;
export const reviewOutcomeSql = reviewOutcomeKinds.map(kind => `'${kind}'`).join(',');

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const identity = { candidateSourceSeq: z.number().int().positive().safe(), reviewId: z.uuid() };
export const reviewFailureReason = z.enum(['input_unavailable', 'provider_failed', 'invalid_result', 'report_unavailable']);
export const reviewOutcome = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal(reviewOutcomeKinds[0]),
    data: z.strictObject({
      ...identity, inputSha: sha, candidateSha: sha, candidateArtifactSha: sha,
      verdict: z.enum(['merge_conflict', 'requires_rework', 'needs_evidence', 'ready_for_human_review']),
      report: z.strictObject({file: z.string(), sha256: sha}).refine(ref => ref.file === `candidate-review-${ref.sha256}.json`),
    }),
  }),
  z.strictObject({kind: z.literal(reviewOutcomeKinds[1]), data: z.strictObject({...identity, reason: reviewFailureReason})}),
]);
export type ReviewOutcome = z.infer<typeof reviewOutcome>;
