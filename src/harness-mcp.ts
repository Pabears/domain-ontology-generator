import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod/v4';
import type { Database } from 'bun:sqlite';
import plugin from '../plugins/dog/plugin.json';
import { recoverOntologyApplyRequest } from './backend-contract';
import { assertNativeOntologyRevision, boundedReview, boundedStatus, mcpBoundedQuerySchema, queryOrders } from './bounded-query';
import { acknowledge, attachSubscription, store, subscribe, subscription, type Notice } from './mcp-store';
import {
  decideNativeOntology, decideNativeOntologyInputSchema, nativeOntologyScopeSchema,
  prepareNativeOntology, prepareNativeOntologyInputSchema, readNativeOntologyReview,
  recordNativeOntologyReview, recordNativeOntologyReviewInputSchema,
  submitNativeOntologyCandidate, submitNativeOntologyCandidateInputSchema,
} from './native-ontology';
import { NotificationFeed, notificationUri, registerNotificationResource } from './notification-feed';
import { applyOntologyPatch, recoverOntologyApply } from './ontology-apply';
import { registerOntologyImportTools } from './ontology-mcp';
import { registerOntologyQualityTool } from './ontology-quality-mcp';
import { canonicalRoot, scopedJob } from './project-artifacts';
import { projectJsonReferenceSchema, readVerifiedProjectJson } from './project-json';
import { projectRoot } from './work-orders';
import {
  commitOntologyChange, commitOntologyChangeSchema, diffOntology, diffOntologySchema,
  ontologyChangeStatus, ontologyChangeStatusSchema,
  restartOntologyProposal, restartOntologyProposalSchema,
  startOntologyChange, startOntologyChangeSchema,
  withdrawOntologyProposal, withdrawOntologyProposalSchema,
} from './ontology-changes';

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const idempotent = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const ontologyOnly = { ontologyOnly: true };
const subscriptionId = z.uuid();
const subscriptionInput = z.strictObject({ subscriptionId });
const attachInput = nativeOntologyScopeSchema.extend({
  mode: z.enum(['reuse', 'resubscribe']), idempotencyKey: z.string().trim().min(1).max(1000).optional(),
});
const candidateInput = submitNativeOntologyCandidateInputSchema.omit({ proposal: true, acceptance: true })
  .extend({ subscriptionId, proposal: projectJsonReferenceSchema });
const noticeScope = nativeOntologyScopeSchema.extend({ sourceSeq: z.number().int().positive().safe() });
const candidateNotice = noticeScope.extend({
  subscriptionId, notificationId: z.uuid(), kind: z.literal('candidate_ready'),
  committedAt: z.iso.datetime({ offset: true }), lookup: noticeScope,
});

function response(run: () => unknown) {
  try {
    const value = run();
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid DOG tool result');
    const structuredContent = { ...value };
    return { content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }], structuredContent };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { isError: true, content: [{ type: 'text' as const, text: Array.from(message).slice(0, 500).join('') }] };
  }
}

function workOrderScope(db: Database, id: string) {
  const { project, job, revision } = subscription(db, id);
  const scope = { project, job, revision };
  assertNativeOntologyRevision(scope);
  return scope;
}

function deliveredCandidate(db: Database, id: string, notificationId: string) {
  const scope = workOrderScope(db, id);
  const row = db.query<Notice, [string, string]>('SELECT * FROM notifications WHERE id=? AND subscription=?')
    .get(notificationId, id);
  if (!row) throw new Error('DOG_NOTIFICATION_NOT_DELIVERED');
  const value = candidateNotice.safeParse(JSON.parse(row.body));
  if (!value.success) throw new Error('DOG_NOTIFICATION_NOT_CANDIDATE');
  const event = value.data;
  const { project, job, revision } = scope;
  if (event.notificationId !== notificationId || event.subscriptionId !== id ||
      event.project !== project || event.job !== job || event.revision !== revision || event.sourceSeq !== row.source_seq ||
      event.lookup.project !== project || event.lookup.job !== job || event.lookup.revision !== revision ||
      event.lookup.sourceSeq !== row.source_seq) throw new Error('DOG_NOTIFICATION_SCOPE_MISMATCH');
  return boundedReview({ project, job, revision }, { notificationId, sourceSeq: event.sourceSeq, committedAt: event.committedAt });
}

function readProposal(project: string, ref: z.infer<typeof projectJsonReferenceSchema>) {
  const root = projectRoot(project);
  if (!root || canonicalRoot(root) !== root) throw new Error('Project root changed since preparation');
  const parsed = readVerifiedProjectJson(root, ref, 2 * 1024 * 1024, 'Proposal');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Proposal JSON must be an object');
  const { acceptance, ...proposal } = parsed as Record<string, unknown>;
  return { value: { proposal, ...(acceptance !== undefined && { acceptance }) }, verifiedSha256: ref.sha256 };
}

export function createHarnessMcp(): McpServer {
  const db = store();
  const server = new McpServer({ name: 'dog', version: plugin.version });
  const feed = new NotificationFeed(db);
  registerNotificationResource(server, db, feed, assertNativeOntologyRevision);
  const close = server.close.bind(server);
  let closed = false;
  const dispose = () => {
    if (closed) return;
    closed = true;
    feed.close();
    db.close();
  };
  server.server.onclose = dispose;
  server.close = async () => { try { await close(); } finally { dispose(); } };

  registerOntologyImportTools(server);
  registerOntologyQualityTool(server);
  server.registerTool('dog_health', {
    description: 'Check the loaded DOG version and execution mode.',
    inputSchema: z.strictObject({}), annotations: readOnly,
  }, () => response(() => ({
    pluginVersion: plugin.version, ontologyOnly: true, modelExecution: 'external',
  })));
  for (const name of ['dog_open_ontology_proposal', 'dog_start_ontology_change']) server.registerTool(name, {
    description: 'Open the ontology for editing from its published architecture parent. All work orders must bind to this proposal.',
    inputSchema: startOntologyChangeSchema, annotations: idempotent,
  }, input => response(() => startOntologyChange(input)));
  server.registerTool('dog_restart_ontology_proposal', {
    description: 'Withdraw an unpublished proposal at its observed working import and member sequence. Atomically open a new proposal from the published baseline and preserve the old history.',
    inputSchema: restartOntologyProposalSchema, annotations: { ...idempotent, destructiveHint: true },
  }, input => response(() => restartOntologyProposal(input)));
  server.registerTool('dog_withdraw_ontology_proposal', {
    description: 'Archive an unpublished proposal at its observed working import and member sequence. Return to the last published baseline and preserve all work-order history.',
    inputSchema: withdrawOntologyProposalSchema, annotations: { ...idempotent, destructiveHint: true },
  }, input => response(() => withdrawOntologyProposal(input)));
  for (const name of ['dog_get_ontology_proposal', 'dog_get_ontology_change']) server.registerTool(name, {
    description: 'Read the project editing state and the specified ontology proposal with its work orders and architecture snapshot.',
    inputSchema: ontologyChangeStatusSchema, annotations: readOnly,
  }, input => response(() => ontologyChangeStatus(input)));
  for (const name of ['dog_commit_ontology_proposal', 'dog_commit_ontology_change']) server.registerTool(name, {
    description: 'Verify all work orders and publish exactly one architecture snapshot with its parent and diff. Retry with the same changeId to recover the receipt.',
    inputSchema: commitOntologyChangeSchema, annotations: idempotent,
  }, input => response(() => commitOntologyChange(input)));
  server.registerTool('dog_diff_ontology', {
    description: 'Deterministically compare two imported snapshots in the same project by stable concept, relationship, and machine IDs. Returns counts and paged changes.',
    inputSchema: diffOntologySchema, annotations: readOnly,
  }, input => response(() => diffOntology(input)));
  server.registerTool('dog_submit_ontology_patch', {
    title: '冻结本体工单',
    description: 'Freeze the original PRD, architecture, base import and an entity or context hierarchy scope. Returns the input digest and sequence for a host-authored proposal.',
    inputSchema: prepareNativeOntologyInputSchema.extend({ root: z.string().min(1) }), annotations: idempotent,
  }, ({ root, ...input }) => response(() => {
    const receipt = prepareNativeOntology(root, input);
    const id = subscribe(db, receipt.project, receipt.job, receipt.revision, receipt.preparedSeq);
    return { ...receipt, subscriptionId: id, notificationUri: notificationUri(id) };
  }));
  server.registerTool('dog_submit_ontology_candidate', {
    description: 'Validate and record a host-authored proposal from a digest-bound JSON file under the frozen project. Uses the current sequence and frozen input digest.',
    inputSchema: candidateInput, annotations: idempotent,
  }, ({ subscriptionId: id, proposal, ...input }) => response(() => {
    const scope = workOrderScope(db, id);
    const verified = readProposal(scope.project, proposal);
    const receipt = submitNativeOntologyCandidate(scope, { ...input, ...verified.value }, verified.verifiedSha256);
    feed.refresh(id);
    return receipt;
  }));
  server.registerTool('dog_record_ontology_review', {
    description: 'Record an independent review of the exact candidate and frozen input, with its evidence. Does not record an approval.',
    inputSchema: recordNativeOntologyReviewInputSchema.extend({ subscriptionId }), annotations: idempotent,
  }, ({ subscriptionId: id, ...input }) => response(() => recordNativeOntologyReview(workOrderScope(db, id), input)));
  server.registerTool('dog_review', {
    description: 'Read the current candidate and review bindings for the subscribed revision. A delivered candidate notification ID selects its historical snapshot.',
    inputSchema: subscriptionInput.extend({ notificationId: z.uuid().optional() }), annotations: readOnly,
  }, ({ subscriptionId: id, notificationId }) => response(() => notificationId === undefined
    ? readNativeOntologyReview(workOrderScope(db, id)) : deliveredCandidate(db, id, notificationId)));
  server.registerTool('dog_decide', {
    description: 'Record an authorized approval or rework decision bound to the current candidate and independent review.',
    inputSchema: decideNativeOntologyInputSchema.extend({ subscriptionId }), annotations: idempotent,
  }, ({ subscriptionId: id, ...input }) => response(() => decideNativeOntology(workOrderScope(db, id), input)));
  server.registerTool('dog_apply_ontology_patch', {
    description: 'Apply the approved candidate against the expected project head at its frozen publication version. Retain the full request to recover the receipt.',
    inputSchema: recoverOntologyApplyRequest.extend({ subscriptionId }), annotations: idempotent,
  }, ({ subscriptionId: id, ...input }) => response(() => {
    const { project, job, revision } = workOrderScope(db, id);
    return applyOntologyPatch(scopedJob(project, job), revision, input);
  }));
  server.registerTool('dog_recover_ontology_apply', {
    description: 'Look up the committed receipt or staleness proof for the original apply request.',
    inputSchema: recoverOntologyApplyRequest.extend({ subscriptionId }), annotations: readOnly,
  }, ({ subscriptionId: id, ...input }) => response(() => {
    const { project, job, revision } = workOrderScope(db, id);
    return recoverOntologyApply(scopedJob(project, job), revision, input);
  }));
  server.registerTool('dog_query', {
    description: 'Read ontology work-order revisions for one project. Artifact bodies are paged using the returned references.',
    inputSchema: mcpBoundedQuerySchema, annotations: readOnly,
  }, input => response(() => queryOrders(input, ontologyOnly)));
  server.registerTool('dog_status', {
    description: 'Read the status and artifact references for the fixed subscribed revision.',
    inputSchema: subscriptionInput, annotations: readOnly,
  }, ({ subscriptionId: id }) => response(() => {
    const { project, job, revision, cancelled } = subscription(db, id);
    return { subscriptionId: id, ...boundedStatus({ project, job, revision }, ontologyOnly), cancelled: Boolean(cancelled) };
  }));
  server.registerTool('dog_attach_revision', {
    description: 'Attach to a fixed existing revision. Explicit resubscribe uses an idempotency key and preserves past notifications.',
    inputSchema: attachInput, annotations: idempotent,
  }, input => response(() => {
    const { project, job, revision } = input;
    assertNativeOntologyRevision({ project, job, revision });
    const attached = attachSubscription(db, input, () => boundedStatus({ project, job, revision }, ontologyOnly));
    return { ...attached, notificationUri: notificationUri(attached.subscriptionId) };
  }));
  server.registerTool('dog_ack', {
    description: 'Acknowledge the notification delivered for this subscription.',
    inputSchema: subscriptionInput.extend({ notificationId: z.uuid() }), annotations: idempotent,
  }, ({ subscriptionId: id, notificationId }) => response(() => {
    workOrderScope(db, id);
    const receipt = acknowledge(db, id, notificationId);
    feed.refresh(id);
    return receipt;
  }));
  server.registerTool('dog_cancel', {
    description: 'Cancel delivery for this subscription. The work-order revision is retained.',
    inputSchema: subscriptionInput, annotations: idempotent,
  }, ({ subscriptionId: id }) => response(() => {
    workOrderScope(db, id);
    db.query('UPDATE subscriptions SET cancelled=1 WHERE id=?').run(id);
    feed.refresh(id);
    return { status: 'cancelled', subscriptionId: id };
  }));
  return server;
}

export async function startHarnessMcp(): Promise<McpServer> {
  const server = createHarnessMcp();
  try { await server.connect(new StdioServerTransport()); }
  catch (error) { await server.close(); throw error; }
  return server;
}
