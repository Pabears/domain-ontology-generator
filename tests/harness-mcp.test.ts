import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { digest } from '../src/work-orders';

const base = {
  sdk: 'dog.tier0/v3', version: 'fixture/1', machines: [], relationships: [],
  concepts: [
    { id: 'library', kind: 'context', term: 'Library' },
    { id: 'bookCatalog', kind: 'entity', term: 'Book catalog', context: 'library' },
  ],
};
const proposal = {
  concepts: [
    { id: 'bookCatalogOperations', kind: 'aggregate', term: 'Book catalog operations', context: 'library', root: 'bookCatalog', attributes: [] },
    { id: 'readShelf', kind: 'command', term: 'Read shelf', context: 'library', aggregate: 'bookCatalogOperations',
      attributes: [], input: [{ name: 'bookId', type: 'string' }], output: [{ name: 'shelf', type: 'string' }], writes: [] },
  ],
  relationships: [{ id: 'bookCatalogReads', from: 'bookCatalog', to: 'readShelf', verb: 'offers', evidenceClass: 'fixture' }],
  unknowns: [],
  acceptance: [{ id: 'R1', given: 'Book is stored on shelf A', when: 'Look up the book location', then: 'Returns shelf A' }],
};
const architecture = { method: 'dog.architecture/v1', modules: [{
  name: 'Ontology checks', phase: '111', driver: 'code', reason: 'Frozen scope and inputs',
  judge: 'Validate the ontology patch', writeBoundary: 'Candidate artifact',
}] };
const qualitySuite = {
  schema: 'dog.ontology-quality/v1', id: 'catalog-quality',
  cases: [{
    id: 'read-shelf', question: 'Does the book catalog expose a read-only book lookup?',
    sources: ['test fixture'], checks: [
      { kind: 'relationship', id: 'bookCatalogReads', from: 'bookCatalog', to: 'readShelf', evidenceClass: 'fixture' },
      { kind: 'command', id: 'readShelf', input: { bookId: 'string' }, output: { shelf: 'string' }, writes: [], match: 'exact' },
    ],
  }],
};

test('packaged DOG validates, reviews, and applies a native proposal without a model or HTTP backend', async () => {
  const repository = join(import.meta.dir, '..');
  const build = Bun.spawnSync([process.execPath, 'scripts/build-plugin.ts'], { cwd: repository, stderr: 'pipe' });
  if (build.exitCode) throw new Error(build.stderr.toString());
  const plugin = join(repository, 'plugins/dog');
  for (const path of [plugin, join(repository, 'plugins/dog-dsh')]) {
    expect(await Bun.file(join(path, 'LICENSE')).text()).toBe(await Bun.file(join(repository, 'LICENSE')).text());
    const notices = await Bun.file(join(path, 'THIRD_PARTY_NOTICES.txt')).text();
    for (const name of ['@modelcontextprotocol/sdk', 'typescript', 'zod']) {
      expect(notices).toContain(name + '@');
    }
    const files = Array.from(new Bun.Glob('**/*').scanSync({ cwd: join(path, 'skills'), onlyFiles: true }));
    expect(files.sort()).toEqual(['dog/SKILL.md', 'dog/agents/openai.yaml']);
  }
  const manifest = await Bun.file(join(plugin, 'mcp.json')).json();
  const { command, args } = manifest.mcpServers.dog as { command: string; args: string[] };
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'dog-harness-mcp-')));
  const projectRoot = join(directory, 'project');
  const executableDirectory = join(directory, 'bin');
  const modelMarker = join(directory, 'model-called');
  let backendRequests = 0;
  const backend = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    backendRequests++;
    return new Response('Harness must not use HTTP', { status: 503 });
  } });
  let client = new Client({ name: 'harness-test', version: '1.0.0' });
  const connect = () => client.connect(new StdioClientTransport({
    command, args: args.map(arg => arg.replace('${PLUGIN_ROOT}', plugin)), cwd: plugin,
    env: { ...getDefaultEnvironment(),
      PATH: [executableDirectory, dirname(process.execPath), process.env.PATH ?? ''].join(':'),
      DDD_ORDER_DB: join(projectRoot, 'orders.sqlite'), DOG_MCP_DB: join(directory, 'mcp.sqlite'),
      DOG_MCP_ORIGIN: `http://127.0.0.1:${backend.port}`, DOG_MODEL_MARKER: modelMarker,
    },
  }));
  try {
    await mkdir(projectRoot);
    await mkdir(executableDirectory);
    await writeFile(join(executableDirectory, 'codex'), '#!/bin/sh\nprintf invoked >> "$DOG_MODEL_MARKER"\nexit 93\n', { mode: 0o700 });
    await writeFile(join(projectRoot, 'model.json'), JSON.stringify(base));
    const proposalText = JSON.stringify(proposal);
    const suiteText = JSON.stringify(qualitySuite);
    const suite = { path: 'quality.json', sha256: digest(suiteText) };
    await writeFile(join(projectRoot, 'proposal.json'), proposalText);
    await writeFile(join(projectRoot, suite.path), suiteText);
    await writeFile(join(directory, 'outside.json'), proposalText);
    await symlink(join(projectRoot, 'proposal.json'), join(projectRoot, 'symlink.json'));
    await connect();
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
    const tool = async (name: string, args?: Record<string, unknown>) => {
      const result = await call(name, args);
      if (result.isError || !result.structuredContent) throw new Error(`${name}: ${JSON.stringify(result.content)}`);
      return result.structuredContent as Record<string, unknown>;
    };
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual([
      'dog_ack', 'dog_apply_ontology_patch', 'dog_attach_revision', 'dog_cancel', 'dog_check_ontology_quality',
      'dog_commit_ontology_change', 'dog_commit_ontology_proposal', 'dog_decide', 'dog_diff_ontology',
      'dog_get_ontology_change', 'dog_get_ontology_proposal', 'dog_health',
      'dog_import_ontology', 'dog_open_imported_ontology', 'dog_open_ontology', 'dog_open_ontology_proposal', 'dog_query', 'dog_record_ontology_review',
      'dog_recover_ontology_apply', 'dog_restart_ontology_proposal', 'dog_review', 'dog_start_ontology_change',
      'dog_status', 'dog_submit_ontology_candidate', 'dog_submit_ontology_patch', 'dog_withdraw_ontology_proposal',
    ]);
    const restart = tools.find(tool => tool.name === 'dog_restart_ontology_proposal')!;
    expect(restart.inputSchema.required?.sort()).toEqual([
      'changeId', 'expectedSeq', 'expectedWorkingImportSha', 'newChangeId', 'reason', 'requirements', 'root',
    ]);
    expect(restart.inputSchema.properties?.sourceSet).toBeDefined();
    const withdrawal = tools.find(tool => tool.name === 'dog_withdraw_ontology_proposal')!;
    expect(withdrawal.inputSchema.required?.sort()).toEqual([
      'changeId', 'expectedSeq', 'expectedWorkingImportSha', 'reason', 'root',
    ]);
    expect(client.getServerCapabilities()?.resources?.subscribe).toBe(true);
    expect((await client.listResources()).resources.some(resource => resource.uri.startsWith('ui://'))).toBe(false);
    expect(await Bun.file(join(plugin, 'dist/build/ontology-app.html')).exists()).toBe(false);
    expect(await Bun.file(join(plugin, 'dist/ontology/development/active.json')).exists()).toBe(false);
    expect(await Bun.file(join(plugin, 'skills/dog/scripts/dog.ts')).exists()).toBe(false);
    expect(await tool('dog_health')).toEqual({
      pluginVersion: (await Bun.file(join(plugin, 'plugin.json')).json()).version,
      ontologyOnly: true, modelExecution: 'external',
    });

    const imported = await tool('dog_import_ontology', { root: projectRoot, modelPath: 'model.json' });
    const seedArchive = Bun.spawnSync([process.execPath, '-e', `
      import { registerProject, registerOrder } from './src/work-orders';
      import { store, subscribe } from './src/mcp-store';
      const project = registerProject(process.env.ARCHIVE_TEST_PROJECT).id;
      const job = 'APP-ARCHIVE';
      registerOrder(project + ':' + job, JSON.stringify({ target: 'app' }), 'ddd.prd-service/v1', 'fixture');
      const db = store();
      const subscriptionId = subscribe(db, project, job, 1, 0);
      db.close();
      console.log(JSON.stringify({ project, job, revision: 1, subscriptionId }));
    `], { cwd: repository, env: {
      ...process.env, ARCHIVE_TEST_PROJECT: projectRoot,
      DDD_ORDER_DB: join(projectRoot, 'orders.sqlite'), DOG_MCP_DB: join(directory, 'mcp.sqlite'),
    } });
    if (seedArchive.exitCode) throw new Error(seedArchive.stderr.toString());
    const { project: archiveProject, job: archiveJob, revision: archiveRevision, subscriptionId: archiveSubscriptionId } =
      JSON.parse(seedArchive.stdout.toString());
    expect(await tool('dog_query', { project: archiveProject, view: 'jobs', limit: 1 })).toMatchObject({ items: [] });
    expect(await call('dog_query', { project: archiveProject, job: archiveJob, revision: archiveRevision, view: 'status' }))
      .toMatchObject({ isError: true, content: [{ text: expect.stringContaining('DOG_ONTOLOGY_REVISION_REQUIRED') }] });
    expect(await call('dog_status', { subscriptionId: archiveSubscriptionId })).toMatchObject({ isError: true });
    await expect(client.subscribeResource({ uri: `dog://subscriptions/${archiveSubscriptionId}/notifications` })).rejects.toThrow();
    const qualityInput = { root: projectRoot, importSha: imported.importSha, suite };
    expect(await tool('dog_check_ontology_quality', qualityInput)).toMatchObject({
      outcome: 'failed', importSha: imported.importSha, scope: 'staticOntologyContract',
      cases: [{ id: 'read-shelf', failedChecks: 2 }],
    });
    expect(await call('dog_check_ontology_quality', { ...qualityInput, suite: { ...suite, path: '../outside.json' } }))
      .toMatchObject({ isError: true });
    expect(await call('dog_check_ontology_quality', { ...qualityInput, suite: { ...suite, sha256: '0'.repeat(64) } }))
      .toMatchObject({ isError: true });
    const prd = 'Add a shelf lookup to the book catalog';
    const patch = { root: projectRoot, id: 'DIRECTORY-NATIVE', prd, architecture, qualitySuite: suite, acceptanceChecklist: [{ id: 'R1', quote: prd }],
      ontologyPatch: { baseImportSha: imported.importSha, entityId: 'bookCatalog', nextVersion: 'fixture/2', requiredDirectActionIds: ['readShelf'] } };
    const round = { root: projectRoot, changeId: 'DIRECTORY-CHANGE' };
    const freeze = { ...patch, changeId: round.changeId };
    expect(await call('dog_submit_ontology_patch', patch)).toMatchObject({ isError: true });
    expect(await call('dog_submit_ontology_patch', freeze)).toMatchObject({ isError: true });
    expect(await tool('dog_open_ontology_proposal', {
      ...round, requirements: prd, baseImportSha: imported.importSha,
    })).toMatchObject({ head: { version: 0 }, change: { state: 'open' } });
    expect(await call('dog_submit_ontology_patch', { ...freeze, changeId: 'OTHER-CHANGE' })).toMatchObject({ isError: true });
    const frozen = await tool('dog_submit_ontology_patch', freeze);
    const { subscriptionId, project, job, revision, inputSha, seq } = frozen;
    expect(frozen).toMatchObject({ job: 'DIRECTORY-NATIVE', revision: 1, qualitySuiteSha256: suite.sha256 });
    expect(await tool('dog_submit_ontology_patch', freeze)).toMatchObject({ subscriptionId, inputSha });
    expect(await tool('dog_status', { subscriptionId })).toMatchObject({ job: { status: 'awaiting_candidate', seq } });
    expect(await tool('dog_attach_revision', { project, job, revision, mode: 'reuse' })).toMatchObject({ subscriptionId });

    if (typeof frozen.notificationUri !== 'string') throw new Error('Missing notification resource URI');
    const uri = frozen.notificationUri;
    const event = Promise.withResolvers<string>();
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, ({ params }) => { event.resolve(params.uri); });
    await client.subscribeResource({ uri });
    const submission = { subscriptionId, expectedSeq: seq, idempotencyKey: 'proposal-1', inputSha, author: 'native-author',
      proposal: { path: 'proposal.json', sha256: digest(proposalText) } };
    expect(await call('dog_submit_ontology_candidate', { ...submission, proposal: { ...submission.proposal, sha256: '0'.repeat(64) } }))
      .toMatchObject({ isError: true });
    expect(await call('dog_submit_ontology_candidate', { ...submission, proposal: { ...submission.proposal, path: 'symlink.json' } }))
      .toMatchObject({ isError: true });
    expect(await call('dog_submit_ontology_candidate', { ...submission, proposal: { ...submission.proposal, path: '../outside.json' } }))
      .toMatchObject({ isError: true });
    const weakProposal = JSON.stringify({ ...proposal, relationships: [{ ...proposal.relationships[0], evidenceClass: 'unsupported' }] });
    await writeFile(join(projectRoot, 'weak.json'), weakProposal);
    expect(await call('dog_submit_ontology_candidate', {
      ...submission, proposal: { path: 'weak.json', sha256: digest(weakProposal) },
    })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('wrongEvidenceClass') }] });
    // A work order keeps the suite captured when it was frozen.
    await writeFile(join(projectRoot, suite.path), '{}');
    const candidate = await tool('dog_submit_ontology_candidate', submission);
    expect(candidate).toMatchObject({ proposalSha256: submission.proposal.sha256,
      quality: { suiteSha256: suite.sha256, cases: 1, checks: 2 },
      acceptance: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect(await Promise.race([event.promise, Bun.sleep(3000).then(() => 'notification timed out')])).toBe(uri);
    const first = (await client.readResource({ uri })).contents[0];
    if (!first || !('text' in first)) throw new Error('Missing candidate notification');
    const { notification } = JSON.parse(first.text);
    expect(notification).toMatchObject({ subscriptionId, kind: 'candidate_ready' });
    expect(await tool('dog_review', { subscriptionId, notificationId: notification.notificationId })).toMatchObject({
      candidateSha: candidate.candidateSha, proposalSha256: submission.proposal.sha256, readOnly: true,
    });
    expect(await tool('dog_ack', { subscriptionId, notificationId: notification.notificationId })).toMatchObject({ acknowledged: true });
    expect(await tool('dog_submit_ontology_candidate', submission)).toMatchObject({ candidateSha: candidate.candidateSha,
      proposalSha256: submission.proposal.sha256, seq: candidate.seq, replayed: true });
    const formatted = JSON.stringify(proposal, null, 2);
    await writeFile(join(projectRoot, 'formatted.json'), formatted);
    expect(await call('dog_submit_ontology_candidate', { ...submission, proposal: { path: 'formatted.json', sha256: digest(formatted) } }))
      .toMatchObject({ isError: true, content: [{ type: 'text', text: 'IDEMPOTENCY_CONFLICT' }] });
    expect(await call('dog_submit_ontology_candidate', { ...submission, idempotencyKey: 'stale-candidate' })).toMatchObject({ isError: true });
    expect(await tool('dog_query', { project, job, revision, view: 'events', filter: { kind: 'candidate_ready' } })).toMatchObject({
      items: [{ kind: 'candidate_ready' }],
    });

    const binding = { subscriptionId, candidateSha: candidate.candidateSha, candidateArtifactSha: candidate.candidateArtifactSha };
    const reviewInput = { ...binding, expectedSeq: candidate.seq, idempotencyKey: 'review-1', reviewer: 'native-reviewer',
      verdict: 'ready_for_human_review', evidence: 'fixture: independent action and relationship checks' };
    expect(await call('dog_record_ontology_review', { ...reviewInput, reviewer: submission.author })).toMatchObject({ isError: true });
    const review = await tool('dog_record_ontology_review', reviewInput);
    expect(await tool('dog_review', { subscriptionId })).toMatchObject({
      seq: review.seq, candidate: { seq: candidate.seq, candidateSha: candidate.candidateSha,
        proposalSha256: submission.proposal.sha256 },
      review: { seq: review.seq, reviewer: reviewInput.reviewer, verdict: reviewInput.verdict },
    });
    const decisionInput = { ...binding, expectedSeq: review.seq, reviewSeq: review.seq, idempotencyKey: 'approve-1',
      decision: 'approve', reviewer: 'fixture-release-owner', evidence: 'fixture: release authorization' };
    expect(await call('dog_decide', { ...decisionInput, reviewSeq: candidate.seq })).toMatchObject({ isError: true });
    const decision = await tool('dog_decide', decisionInput);
    expect(decision).toMatchObject({ outcome: 'passed' });
    const applyInput = { subscriptionId, candidateSha: candidate.candidateSha, expectedSeq: decision.receiptSeq,
      idempotencyKey: 'apply-1', expectedHeadImportSha: imported.importSha, nextVersion: 'fixture/2' };
    expect(await tool('dog_recover_ontology_apply', applyInput)).toMatchObject({ outcome: 'blocked', reason: 'STILL_APPLICABLE' });
    const applied = await tool('dog_apply_ontology_patch', applyInput);
    expect(applied).toMatchObject({ snapshot: { baseImportSha: imported.importSha, modelVersion: 'fixture/2' },
      quality: { suiteSha256: suite.sha256, cases: 1, checks: 2 } });
    await writeFile(join(projectRoot, suite.path), suiteText);
    const appliedSha = (applied.snapshot as { importSha: string }).importSha;
    expect(await tool('dog_check_ontology_quality', { ...qualityInput, importSha: appliedSha })).toMatchObject({
      outcome: 'passed', counts: { cases: 1, checks: 2, failedCases: 0 },
    });
    expect(await tool('dog_recover_ontology_apply', applyInput)).toMatchObject({ outcome: 'applied', receipt: { seq: applied.seq } });
    expect(await tool('dog_apply_ontology_patch', applyInput)).toMatchObject({ seq: applied.seq, replayed: true });
    expect(await tool('dog_get_ontology_proposal', round)).toMatchObject({
      architectureSnapshot: null, head: { version: 0, importSha: imported.importSha }, workOrders: [{ job, revision, state: 'applied' }],
    });
    const indexPath = join(projectRoot, 'snapshots', 'index.json');
    expect(await Bun.file(indexPath).exists()).toBe(false);
    const committed = await tool('dog_commit_ontology_proposal', round);
    expect(committed).toMatchObject({
      architectureSnapshot: { number: 1, parent: 0 }, head: { version: 1, importSha: appliedSha }, change: { state: 'committed' },
    });
    const indexText = await readFile(indexPath, 'utf8');
    const index = JSON.parse(indexText);
    expect(index.versions.map((entry: { number: number }) => entry.number)).toEqual([0, 1]);
    const [originalSnapshot, published] = index.versions;
    expect(published).toMatchObject({ parent: 0 });
    const archivedModel = async (entry: { model: string; modelSha256: string }) => {
      const bytes = await Bun.file(join(projectRoot, 'snapshots', entry.model)).text();
      expect(digest(bytes)).toBe(entry.modelSha256);
      return JSON.parse(bytes);
    };
    expect(await archivedModel(originalSnapshot)).toEqual(base);
    expect(await archivedModel(published)).toMatchObject({ version: 'fixture/2', relationships: proposal.relationships });
    expect(index.diffs).toMatchObject([{ from: 0, to: 1 }]);
    expect(digest(await Bun.file(join(projectRoot, 'snapshots', index.diffs[0].path)).text())).toBe(index.diffs[0].sha256);
    await client.close();
    client = new Client({ name: 'harness-restart-test', version: '1.0.0' });
    await connect();
    expect(await tool('dog_commit_ontology_change', round)).toEqual(committed);
    expect(await readFile(indexPath, 'utf8')).toBe(indexText);
    expect(await tool('dog_review', { subscriptionId })).toMatchObject({ candidate: { seq: candidate.seq,
      proposalSha256: submission.proposal.sha256 }, application: { seq: applied.seq } });
    expect(await tool('dog_submit_ontology_candidate', submission)).toMatchObject({ seq: candidate.seq, replayed: true,
      proposalSha256: submission.proposal.sha256 });
    expect(await tool('dog_cancel', { subscriptionId })).toMatchObject({ status: 'cancelled' });

    const abandoned = { root: projectRoot, changeId: 'ABANDONED' };
    await tool('dog_open_ontology_proposal', { ...abandoned, requirements: 'Inspect an archived shelf location source.' });
    const draft = await tool('dog_submit_ontology_patch', {
      ...abandoned, id: 'ABANDONED-ORDER', prd: 'Inspect an archived shelf location source.',
      ontologyPatch: { baseImportSha: appliedSha, entityId: 'bookCatalog', nextVersion: 'fixture/3' },
    });
    const observation = await tool('dog_get_ontology_proposal', abandoned);
    expect(observation).toMatchObject({ workingImportSha: appliedSha, latestSeq: draft.seq });
    const restartInput = { ...abandoned, newChangeId: 'REPLACEMENT', reason: 'The source requires a different contract.',
      requirements: 'Verify the current shelf location source.', expectedWorkingImportSha: appliedSha, expectedSeq: draft.seq };
    expect(await call('dog_restart_ontology_proposal', { ...restartInput, baseImportSha: appliedSha })).toMatchObject({ isError: true });
    const restarted = await tool('dog_restart_ontology_proposal', restartInput);
    expect(restarted).toMatchObject({ changeId: abandoned.changeId, newChangeId: 'REPLACEMENT',
      publishedBaseline: { importSha: appliedSha, architectureParent: 1 } });
    expect(await tool('dog_restart_ontology_proposal', restartInput)).toEqual(restarted);
    expect(await tool('dog_get_ontology_proposal', abandoned)).toMatchObject({
      editState: 'open', change: { state: 'withdrawn', withdrawal: restarted },
      workOrders: [{ job: draft.job, revision: draft.revision, state: 'awaiting_candidate' }],
    });
    expect(await call('dog_submit_ontology_candidate', {
      ...submission, subscriptionId: draft.subscriptionId, inputSha: draft.inputSha, expectedSeq: draft.seq,
      idempotencyKey: 'withdrawn-candidate',
    })).toMatchObject({ isError: true, content: [{ text: 'ONTOLOGY_CHANGE_BINDING_REQUIRED' }] });
    const withdrawInput = { root: projectRoot, changeId: 'REPLACEMENT', reason: 'Close the empty proposal.',
      expectedWorkingImportSha: appliedSha, expectedSeq: 0 };
    const withdrawn = await tool('dog_withdraw_ontology_proposal', withdrawInput);
    expect(withdrawn).toMatchObject({ changeId: 'REPLACEMENT', publishedBaseline: { importSha: appliedSha } });
    expect(withdrawn).not.toHaveProperty('newChangeId');
    expect(await tool('dog_withdraw_ontology_proposal', withdrawInput)).toEqual(withdrawn);
    expect(await tool('dog_get_ontology_proposal', { root: projectRoot })).toMatchObject({
      editState: 'committed', change: { state: 'committed', changeId: round.changeId }, head: { importSha: appliedSha },
    });
    expect(await tool('dog_get_ontology_proposal', { root: projectRoot, changeId: 'REPLACEMENT' })).toMatchObject({
      editState: 'committed', change: { state: 'withdrawn', withdrawal: withdrawn },
    });
    expect(await readFile(indexPath, 'utf8')).toBe(indexText);
    expect(backendRequests).toBe(0);
    expect(await Bun.file(modelMarker).exists()).toBe(false);
  } finally {
    await client.close();
    backend.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);
