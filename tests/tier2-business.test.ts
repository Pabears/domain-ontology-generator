import { describe, expect, test } from 'bun:test';
import {
  cancelSubscription, claimNode, covered, gaps, pauseWork, projectId, registerProject,
  resumeWork, submitReceipt, submitReview, voidDraft,
} from '../src/tier2';

const idle = { seq: 1, paused: false, finished: false, lease: 0, self: false };
const receipt = {
  stage: 'S8', role: 'blackbox-tester', candidate: 'abc', fixer: 'author', currentLease: 4, receiptLease: 4,
  currentStage: 'S8', currentRole: 'blackbox-tester', currentCandidate: 'abc', actor: 'tester',
  sourceProject: 'p', sourceJob: 'j', sourceRevision: 1,
  expectedProject: 'p', expectedJob: 'j', expectedRevision: 1,
  reason: 'retry', authorized: false, accepted: true, destination: 'production',
  required: 'candidateEvidence', present: 'candidateEvidence', paused: false, finished: false,
};
const digest = 'a'.repeat(64);
const review = {
  state: 'awaiting_review' as const, revision: 2, requestedRevision: 2, currentSeq: 9, expectedSeq: 9,
  authorized: true, idempotencyKey: 'k1', storedKey: '', proposalSha: digest, storedSha: digest,
};

describe('tier2 calls the DOG Tier 1 model', () => {
  test('registers only an existing path whose id is the digest', () => {
    const root = '/work';
    expect(registerProject({ root, exists: true, projectId: projectId(root) }).writes).toEqual(['project']);
    expect(registerProject({ root, exists: true, projectId: projectId(root), registered: true }).outcome).toBe('registered');
    expect(() => registerProject({ root, exists: false, projectId: projectId(root) })).toThrow('missing_path');
    expect(() => registerProject({ root: 'work', exists: true, projectId: projectId('work') })).toThrow('not canonical');
    expect(() => registerProject({ root, exists: true, projectId: digest })).toThrow('bad project id');
  });

  test('claims, pauses and resumes from the work-order states', () => {
    expect(claimNode(idle).writes).toEqual(['workOrder']);
    expect(() => claimNode({ ...idle, paused: true })).toThrow('paused');
    expect(() => claimNode({ ...idle, finished: true })).toThrow('finished');
    expect(() => claimNode({ ...idle, lease: 4 })).toThrow('leased');
    expect(() => claimNode({ ...idle, self: true })).toThrow('self');
    expect(pauseWork(idle).outcome).toBe('paused');
    expect(() => pauseWork({ ...idle, paused: true })).toThrow('already_paused');
    expect(() => pauseWork({ ...idle, finished: true })).toThrow('finished');
    expect(resumeWork({ ...idle, paused: true }).outcome).toBe('resumed');
    expect(() => resumeWork(idle)).toThrow('not_paused');
  });

  test('checks a receipt with lease, provenance, evidence names and S4', () => {
    expect(submitReceipt(receipt).writes).toEqual(['workOrder']);
    expect(() => submitReceipt({ ...receipt, receiptLease: 5 })).toThrow('lease_mismatch');
    expect(() => submitReceipt({ ...receipt, actor: 'author', fixer: 'author' })).toThrow('self');
    expect(() => submitReceipt({ ...receipt, present: 'review' })).toThrow('missing evidence');
    expect(() => submitReceipt({ ...receipt, destination: ' ' })).toThrow('missing destination');
    expect(() => submitReceipt({ ...receipt, accepted: false, reason: ' ' })).toThrow('missing reason');
    expect(() => submitReceipt({ ...receipt, stage: 'S4', currentStage: 'S4', authorized: false })).toThrow('unauthorized');
    expect(() => submitReceipt({ ...receipt, sourceJob: 'other' })).toThrow('job_mismatch');
  });

  test('checks review fields and keeps the revision comparison', () => {
    expect(submitReview(review).outcome).toBe('record_review');
  });

  test('review rejection paths', () => {
    expect(() => submitReview({ ...review, requestedRevision: 1 })).toThrow('stale_revision');
    expect(() => submitReview({ ...review, expectedSeq: 8 })).toThrow('stale_seq');
    expect(() => submitReview({ ...review, authorized: false })).toThrow('unauthorized');
    expect(() => submitReview({ ...review, proposalSha: 'b'.repeat(64) })).toThrow('sha_mismatch');
    expect(() => submitReview({ ...review, idempotencyKey: ' ' })).toThrow('missing key');
    expect(submitReview({ ...review, state: 'reviewed', storedKey: 'k1' }).outcome).toBe('check_replay');
    expect(() => submitReview({ ...review, state: 'reviewed', storedKey: 'k1', idempotencyKey: 'k2' })).toThrow('key_conflict');
  });

  test('voids twice and still requires the draft digest', () => {
    expect(cancelSubscription('order-1').writes).toEqual(['subscription']);
    expect(voidDraft({ state: 'active', digest, storedDigest: digest, workOrder: 'order-1' }).outcome).toBe('voided');
    expect(voidDraft({ state: 'voided', digest, storedDigest: digest, workOrder: 'order-1' }).outcome).toBe('already_voided');
    expect(() => voidDraft({ state: 'active', digest: 'zz', storedDigest: digest, workOrder: 'order-1' })).toThrow('digest_mismatch');
    expect(() => voidDraft({ state: 'active', digest: 'zz', storedDigest: 'zz', workOrder: 'order-1' })).toThrow('bad digest');
    expect(covered).toHaveLength(7);
    expect(gaps.map(gap => gap.command)).toEqual([
      'registerProject', 'openWorkflow', 'lease', 'submitReceipt', 'evidence', 'ref', 'ledger',
    ]);
  });
});
