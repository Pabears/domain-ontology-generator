import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  chmodSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerOrder, registerProject } from '../src/work-orders';
import { revisionDir, saveJson } from '../src/project-artifacts';
import type {
  ArtifactItem, BodyRef, EventItem, QueryResult, Scope, StatusItem,
} from '../public-query-contract';

// Public query entry point and the supplied ledger/file setup conventions only.
let temporaryRoot: string | undefined;
let database: Database | undefined;
let project: string | undefined;
let engine: ((input: unknown) => QueryResult) | undefined;
const environmentKeys = ['DDD_ORDER_DB', 'DOG_MCP_DB'] as const;
const previousEnvironment = new Map<string, string | undefined>();

beforeAll(async () => {
  temporaryRoot = realpathSync(mkdtempSync(join(tmpdir(), 'bounded-query-rework-')));
  for (const key of environmentKeys) previousEnvironment.set(key, process.env[key]);
  process.env.DDD_ORDER_DB = join(temporaryRoot, 'orders.sqlite');
  process.env.DOG_MCP_DB = join(temporaryRoot, 'inbox.sqlite');
  const projectRoot = join(temporaryRoot, 'project');
  mkdirSync(projectRoot);
  project = registerProject(projectRoot).id;
  database = new Database(process.env.DDD_ORDER_DB);
  engine = (await import('../src/bounded-query')).queryOrders;
});

afterAll(() => {
  try {
    database?.close();
  } finally {
    try {
      if (temporaryRoot !== undefined) rmSync(temporaryRoot, { recursive: true, force: true });
    } finally {
      for (const [key, value] of previousEnvironment) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
});

function query(input: unknown): QueryResult {
  if (engine === undefined) throw new Error('Query fixture has not initialized');
  return engine(input);
}

function seed(job: string) {
  if (project === undefined) throw new Error('Project fixture has not initialized');
  const scope: Scope = { project, job, revision: 1 };
  const id = `${project}:${job}`;
  const directory = revisionDir(id, 1);
  const inputBody = JSON.stringify({
    prd: 'Independent bounded query regression 🧪',
    architecture: {
      method: 'dog.architecture/v1',
      modules: [{
        name: '查询', phase: '111', driver: 'code', reason: '规则确定',
        judge: '精确查询', writeBoundary: '只读',
      }],
    },
    target: 'design',
  });
  const input = saveJson(directory, 'input', inputBody);
  const revision = registerOrder(
    id, JSON.stringify(input), 'ddd.prd-service/v1', 'independent-rework-fixture',
    process.env.DDD_ORDER_DB, { kind: 'queued', data: {} }, false, 0,
  );
  expect(revision).toBe(1);
  append(scope, 'succeeded', { artifact: null });
  return { scope, inputBody, file: join(directory, input.file) };
}

function append(scope: Scope, kind: string, data: unknown): number {
  if (database === undefined) throw new Error('Ledger fixture has not initialized');
  const result = database.query(
    'INSERT INTO order_events(id,revision,kind,actor,at,data) VALUES (?,?,?,?,?,?)',
  ).run(
    `${scope.project}:${scope.job}`, scope.revision, kind,
    'independent-rework-fixture', '2026-01-02T03:04:05.000Z', JSON.stringify(data),
  );
  return Number(result.lastInsertRowid);
}

function expectCode(input: unknown, code: 'INVALID_QUERY' | 'ARTIFACT_UNAVAILABLE'): void {
  let caught: unknown;
  try {
    query(input);
  } catch (error: unknown) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  if (!(caught instanceof Error)) throw new Error(`Expected ${code} Error`);
  expect(caught.message).toMatch(new RegExp(`^${code}(?:\\b|:)`));
  expect(Buffer.byteLength(caught.message, 'utf8')).toBeLessThanOrEqual(2048);
}

function emptyTerminal(input: unknown): void {
  const result = query(input);
  expect(result.items).toEqual([]);
  expect(result.page).toEqual({
    hasMore: false, nextCursor: null, complete: true, total: 'unknown',
  });
}

function eventSequences(input: unknown): number[] {
  const result = query(input);
  expect(result.page.hasMore).toBe(false);
  return result.items.map((item): number => {
    if (!('kind' in item)) throw new Error('Expected an event item');
    const event: EventItem = item;
    return event.seq;
  });
}

function inputReference(scope: Scope): BodyRef {
  const result = query({ ...scope, view: 'status' });
  expect(result.items).toHaveLength(1);
  const item = result.items[0];
  if (item === undefined || !('refs' in item)) throw new Error('Expected a status item');
  const status: StatusItem = item;
  const ref = status.refs.input;
  if (ref === undefined) throw new Error('Expected an input artifact reference');
  return ref;
}

function readArtifact(scope: Scope, ref: BodyRef): string {
  const result = query({ ...scope, view: 'artifact', ref: ref.ref });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(65536);
  expect(result.items).toHaveLength(1);
  expect(result.page).toEqual({
    hasMore: false, nextCursor: null, complete: true, total: 'unknown',
  });
  const item = result.items[0];
  if (item === undefined || !('text' in item)) throw new Error('Expected an artifact item');
  const artifact: ArtifactItem = item;
  expect(artifact.ref).toBe(ref.ref);
  expect(artifact.offset).toBe(0);
  expect(artifact.nextOffset).toBeNull();
  expect(artifact.bytes).toBe(ref.bytes);
  expect(artifact.sha256).toBe(ref.sha256);
  expect(Buffer.byteLength(artifact.text)).toBe(ref.bytes);
  expect(createHash('sha256').update(artifact.text).digest('hex')).toBe(ref.sha256);
  return artifact.text;
}

const views = ['events', 'telemetry'] as const;
const filterKeys = ['kind', 'role', 'status', 'stage'] as const;

// Copy the readonly tuple for Bun's mutable-array overload; literal types remain intact.
test.each([...views])('%s accepts single-space filters and rejects empty string filters', (view) => {
  const { scope } = seed(`space-validation-${view}`);
  for (const key of filterKeys) {
    emptyTerminal({ ...scope, view, filter: { [key]: ' ' } });
    emptyTerminal({ ...scope, view, filter: { [key]: 'future-unknown-value' } });
    expectCode({ ...scope, view, filter: { [key]: '' } }, 'INVALID_QUERY');
  }
});

test('events match stored single spaces exactly, including kind and AND filters', () => {
  const { scope } = seed('space-event-matches');
  const expected = append(scope, ' ', { role: ' ', status: ' ', stage: ' ' });
  append(scope, '  ', { role: '  ', status: '  ', stage: '  ' });
  append(scope, 'ordinary', { role: 'tester', status: 'passed', stage: 'S1' });

  for (const key of filterKeys) {
    expect(eventSequences({ ...scope, view: 'events', filter: { [key]: ' ' } }))
      .toEqual([expected]);
  }
  expect(eventSequences({
    ...scope, view: 'events', filter: { kind: ' ', role: ' ', status: ' ', stage: ' ' },
  })).toEqual([expected]);
  emptyTerminal({ ...scope, view: 'events', filter: { kind: ' ', role: 'tester' } });
});

test('telemetry matches space-valued data exactly and retains its kind restriction', () => {
  const { scope } = seed('space-telemetry-matches');
  const expected = append(scope, 'step-ended', {
    role: ' ', status: ' ', stage: ' ', outcome: 'passed', durationMs: 1,
  });
  append(scope, 'step-ended', { role: '  ', status: '  ', stage: '  ' });
  append(scope, 'step-ended', { role: 'tester', status: 'passed', stage: 'S1' });
  const excluded = append(scope, ' ', { role: ' ', status: ' ', stage: ' ' });

  for (const key of ['role', 'status', 'stage'] as const) {
    expect(eventSequences({ ...scope, view: 'telemetry', filter: { [key]: ' ' } }))
      .toEqual([expected]);
  }
  expect(eventSequences({
    ...scope, view: 'telemetry',
    filter: { kind: 'step-ended', role: ' ', status: ' ', stage: ' ' },
  })).toEqual([expected]);
  emptyTerminal({ ...scope, view: 'telemetry', filter: { kind: ' ' } });
  expect(eventSequences({ ...scope, view: 'events', filter: { kind: ' ' } }))
    .toEqual([excluded]);

  const fallback = append(scope, 'step-started', { role: ' ', stage: ' ', outcome: ' ' });
  for (const view of views) {
    expect(eventSequences({
      ...scope, view, filter: { kind: 'step-started', role: ' ', status: ' ', stage: ' ' },
    })).toEqual([fallback]);
  }
});

test('issued file ref fails while unreadable and works again after permission restoration', () => {
  const fixture = seed('unreadable-file-artifact');
  const ref = inputReference(fixture.scope);
  expect(readArtifact(fixture.scope, ref)).toBe(fixture.inputBody);
  const originalMode = statSync(fixture.file).mode & 0o7777;

  try {
    chmodSync(fixture.file, 0o000);
    expect(statSync(fixture.file).mode & 0o777).toBe(0);
    // Keep the real permission assertion, including on hosts that bypass permissions.
    expect(() => readFileSync(fixture.file)).toThrow(/EACCES|EPERM/);
    expectCode({
      ...fixture.scope, view: 'artifact', ref: ref.ref,
    }, 'ARTIFACT_UNAVAILABLE');
  } finally {
    chmodSync(fixture.file, originalMode);
  }

  expect(statSync(fixture.file).mode & 0o7777).toBe(originalMode);
  expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.inputBody);
  expect(readArtifact(fixture.scope, ref)).toBe(fixture.inputBody);
});

const readFaultCodes = ['EACCES', 'ENOENT'] as const;

test.each([...readFaultCodes])(
  'artifact maps an exact-file readFileSync %s fault with valid metadata to ARTIFACT_UNAVAILABLE',
  (code) => {
    if (temporaryRoot === undefined) throw new Error('Temporary fixture has not initialized');
    const fixture = seed(`read-fault-${code.toLowerCase()}`);
    const canonicalFile = realpathSync(fixture.file);
    const originalMode = statSync(canonicalFile).mode;
    const childFile = join(temporaryRoot, `read-fault-${code}.ts`);
    const engineUrl = new URL('../src/bounded-query.ts', import.meta.url).href;
    const contractUrl = new URL('../public-query-contract.ts', import.meta.url).href;

    // Only the child installs module mocks. The engine is imported after installation,
    // and the one-shot fault is armed only after the child issues its own session ref.
    const source = `
import { strict as assert } from 'node:assert';
import { mock } from 'bun:test';
import * as fs from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { QueryResult, Scope } from ${JSON.stringify(contractUrl)};

const scope: Scope = ${JSON.stringify(fixture.scope)};
const fixtureFile: string = ${JSON.stringify(canonicalFile)};
const expectedBody: string = ${JSON.stringify(fixture.inputBody)};
const faultCode: string = ${JSON.stringify(code)};
const actualFs = { ...fs };
const actualRead = actualFs.readFileSync;
let armed = false;
let intercepted = 0;

function matchesFixture(file: Parameters<typeof actualRead>[0]): boolean {
  if (typeof file === 'string') return resolve(file) === fixtureFile;
  if (file instanceof URL) return resolve(fileURLToPath(file)) === fixtureFile;
  if (Buffer.isBuffer(file)) return resolve(file.toString('utf8')) === fixtureFile;
  return false;
}

function injectedRead(
  file: Parameters<typeof actualRead>[0],
  ...options: unknown[]
): unknown {
  if (armed && matchesFixture(file)) {
    armed = false;
    intercepted++;
    throw Object.assign(new Error('Deterministic exact-fixture read failure'), {
      code: faultCode,
      syscall: 'open',
      path: fixtureFile,
    });
  }
  return Reflect.apply(actualRead, actualFs, [file, ...options]);
}

assert.equal(actualFs.realpathSync(fixtureFile), fixtureFile);
assert.equal(actualFs.statSync(fixtureFile).isFile(), true);
actualFs.accessSync(fixtureFile, actualFs.constants.R_OK);
assert.equal(actualRead(fixtureFile, 'utf8'), expectedBody);

const mockedFs = {
  ...actualFs,
  readFileSync: injectedRead,
  default: { ...actualFs, readFileSync: injectedRead },
};
mock.module('node:fs', () => mockedFs);
mock.module('fs', () => mockedFs);

const publicModule: { queryOrders(input: unknown): QueryResult } =
  await import(${JSON.stringify(engineUrl)});
const { queryOrders } = publicModule;
const status = queryOrders({ ...scope, view: 'status' });
assert.equal(status.items.length, 1);
const statusItem = status.items[0];
if (statusItem === undefined || !('refs' in statusItem)) {
  throw new Error('Expected public status item');
}
const ref = statusItem.refs.input;
if (ref === undefined) throw new Error('Expected public input reference');
assert.equal(intercepted, 0);

armed = true;
// These real public metadata/path checks stay available while the read fault is armed.
assert.equal(actualFs.realpathSync(fixtureFile), fixtureFile);
assert.equal(actualFs.statSync(fixtureFile).isFile(), true);
actualFs.accessSync(fixtureFile, actualFs.constants.R_OK);
assert.equal(intercepted, 0);

let caught: unknown;
try {
  queryOrders({ ...scope, view: 'artifact', ref: ref.ref });
} catch (error: unknown) {
  caught = error;
}
assert.equal(intercepted, 1, 'The artifact call must reach the exact-file read boundary');
assert.equal(armed, false, 'Only one read may be intercepted');
if (!(caught instanceof Error)) {
  throw new Error('Expected ARTIFACT_UNAVAILABLE Error after injected read failure');
}
assert.match(caught.message, /^ARTIFACT_UNAVAILABLE(?:\\b|:)/);
assert.ok(Buffer.byteLength(caught.message, 'utf8') <= 2048);

// The file itself never changed; the original child-issued token must recover.
assert.equal(actualFs.realpathSync(fixtureFile), fixtureFile);
assert.equal(actualRead(fixtureFile, 'utf8'), expectedBody);
const recovered = queryOrders({ ...scope, view: 'artifact', ref: ref.ref });
assert.ok(Buffer.byteLength(JSON.stringify(recovered)) <= 65536);
assert.equal(recovered.items.length, 1);
assert.deepEqual(recovered.page, {
  hasMore: false, nextCursor: null, complete: true, total: 'unknown',
});
const item = recovered.items[0];
if (item === undefined || !('text' in item)) throw new Error('Expected artifact item');
assert.equal(item.ref, ref.ref);
assert.equal(item.sha256, ref.sha256);
assert.equal(item.bytes, ref.bytes);
assert.equal(item.offset, 0);
assert.equal(item.nextOffset, null);
assert.equal(item.text, expectedBody);
assert.equal(Buffer.byteLength(item.text), ref.bytes);
assert.equal(intercepted, 1);
console.log(JSON.stringify({ code: faultCode, intercepted, recovered: true }));
`;

    try {
      writeFileSync(childFile, source, 'utf8');
      const child = Bun.spawnSync({
        cmd: [process.execPath, childFile],
        env: { ...process.env },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 10000,
      });
      const stdout = child.stdout.toString('utf8');
      const stderr = child.stderr.toString('utf8');
      expect(child.exitCode, `Child fault probe ${code}\n${stdout}\n${stderr}`).toBe(0);
      expect(stdout).toContain(JSON.stringify({ code, intercepted: 1, recovered: true }));
    } finally {
      rmSync(childFile, { force: true });
    }

    expect(statSync(canonicalFile).mode).toBe(originalMode);
    expect(readFileSync(canonicalFile, 'utf8')).toBe(fixture.inputBody);
    // A public query in the parent also verifies that the child mock did not leak.
    const parentRef = inputReference(fixture.scope);
    expect(readArtifact(fixture.scope, parentRef)).toBe(fixture.inputBody);
  },
  20000,
);
