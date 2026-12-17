import { Database } from 'bun:sqlite';
import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertProjectDataPath } from './project-data-path';
import { scopedJob } from './project-artifacts';
import { ledgerPath, readOrders, digest } from './work-orders';
import { configuredMcpStorePath, defaultMcpStorePath } from './runtime-paths';
import { state } from './workflow';
import { reviewOutcomeKinds } from './ontology-review-outcome';

const statuses = new Set(['candidate_ready', 'succeeded', 'needs_decision', 'failed', 'interrupted', 'superseded', 'delivered', 'pair-authored', 'pair-failed', 'role-completed', 'role-failed', 'role-interrupted', 'role-obsolete', ...reviewOutcomeKinds]);
export type Row = { id: string; project: string; job: string; revision: number; cursor: number; cancelled: number };
export type Notice = { id: string; subscription: string; source_seq: number; body: string; acked: number };
export type EventRow = { seq: number; kind: string; at: string; data: string };
export type Review = { subscription: string; seq: number; input_sha: string; candidate_sha: string; binding: string };

export function sourceDb(): Database { const db = new Database(ledgerPath(), { readonly: true }); db.run('PRAGMA busy_timeout=10000'); return db; }
export function sourceCursor(): number {
  const db = sourceDb();
  try { return db.query<{ n: number }, []>('SELECT COALESCE(MAX(seq),0) AS n FROM order_events').get()?.n ?? 0; } finally { db.close(); }
}
const storePath = () => configuredMcpStorePath() ?? defaultMcpStorePath();

export function readExistingMcpStore(): Database | undefined {
  const path = storePath();
  if (!statSync(path, {throwIfNoEntry: false})) return;
  const db = new Database(path, {readonly: true});
  try {
    db.run('PRAGMA busy_timeout=10000');
    if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='notifications'").get()) return db;
    db.close();
  } catch (error) { db.close(); throw error; }
}

export function store(): Database {
  const path = storePath();
  assertProjectDataPath(path);
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.run('PRAGMA busy_timeout=10000');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS subscriptions(id TEXT PRIMARY KEY, project TEXT NOT NULL, job TEXT NOT NULL, revision INTEGER NOT NULL, cursor INTEGER NOT NULL, cancelled INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS notifications(id TEXT PRIMARY KEY, subscription TEXT NOT NULL REFERENCES subscriptions(id), source_seq INTEGER NOT NULL, body TEXT NOT NULL, acked INTEGER NOT NULL DEFAULT 0, UNIQUE(subscription,source_seq));
    CREATE TABLE IF NOT EXISTS reviews(subscription TEXT NOT NULL REFERENCES subscriptions(id), seq INTEGER NOT NULL, input_sha TEXT NOT NULL, candidate_sha TEXT NOT NULL, binding TEXT NOT NULL, PRIMARY KEY(subscription,seq));
    CREATE TABLE IF NOT EXISTS subscription_admissions(key TEXT PRIMARY KEY,binding TEXT NOT NULL,response TEXT NOT NULL);`);
  return db;
}
export function subscription(db: Database, id: string): Row {
  const s = db.query<Row, [string]>('SELECT * FROM subscriptions WHERE id=?').get(id);
  if (!s) throw new Error(`unknown subscription: ${id}`);
  return s;
}
export function subscribe(db: Database, project: string, job: string, revision: number, cursor: number): string {
  return db.transaction(() => {
    const existing = db.query<{ id: string;cancelled:number }, [string, string, number]>('SELECT id,cancelled FROM subscriptions WHERE project=? AND job=? AND revision=? ORDER BY cancelled,rowid LIMIT 1').get(project, job, revision);
    if(existing?.cancelled)throw Error('SUBSCRIPTION_CANCELLED: use dog_attach_revision mode=resubscribe with idempotencyKey');
    if (existing) return existing.id;
    const id = randomUUID();
    db.query('INSERT INTO subscriptions(id,project,job,revision,cursor) VALUES(?,?,?,?,?)').run(id, project, job, revision, cursor);
    return id;
  }).immediate();
}
export function attachSubscription(db:Database,input:{project:string;job:string;revision:number;mode:'reuse'|'resubscribe';idempotencyKey?:string},snapshot:()=>{snapshot:number;[key:string]:unknown}) {
  if(input.mode==='resubscribe'&&!input.idempotencyKey)throw Error('IDEMPOTENCY_KEY_REQUIRED');
  if(input.mode==='reuse'&&input.idempotencyKey!==undefined)throw Error('INVALID_QUERY');
  const binding=digest(JSON.stringify([input.project,input.job,input.revision,input.mode]));
  return db.transaction(()=>{
    if(input.mode==='resubscribe'){
      const prior=db.query<{binding:string;response:string},[string]>('SELECT binding,response FROM subscription_admissions WHERE key=?').get(input.idempotencyKey!);
      if(prior){if(prior.binding!==binding)throw Error('IDEMPOTENCY_CONFLICT');return JSON.parse(prior.response);}
    }
    const summary=snapshot();
    let id:string;
    if(input.mode==='reuse')id=subscribe(db,input.project,input.job,input.revision,summary.snapshot);
    else {
      id=randomUUID();db.query('INSERT INTO subscriptions(id,project,job,revision,cursor) VALUES(?,?,?,?,?)').run(id,input.project,input.job,input.revision,summary.snapshot);
    }
    const result={subscriptionId:id,project:input.project,job:input.job,revision:input.revision,sourceSeq:summary.snapshot,summary};
    if(input.mode==='resubscribe')db.query('INSERT INTO subscription_admissions VALUES(?,?,?)').run(input.idempotencyKey!,binding,JSON.stringify(result));
    return result;
  }).immediate();
}
function relevant(e: EventRow, s: Row): boolean {
  if (statuses.has(e.kind)) return true;
  if (e.kind !== 'node-completed' && e.kind !== 'node-rejected' && e.kind !== 'workflow-opened') return false;
  const order = readOrders(scopedJob(s.project, s.job)).find(o => o.revision === s.revision);
  if (!order) throw new Error('source order revision missing');
  const prefix = { ...order, events: order.events.filter(event => event.seq <= e.seq) };
  const after = state(prefix);
  if (after.next?.stage !== 'S4' || after.next.role !== 'human') return false;
  if (e.kind === 'workflow-opened') return true;
  const previousEvents = order.events.filter(event => event.seq < e.seq);
  if (!previousEvents.some(event => event.kind === 'workflow-opened')) return true;
  const before = state({ ...order, events: previousEvents });
  return before.next?.stage !== 'S4' || before.next.role !== 'human';
}
interface Notification {
  notificationId: string; subscriptionId: string; project: string; job: string; revision: number;
  sourceSeq: number; kind: string; committedAt: string;
  lookup: { project: string; job: string; revision: number; sourceSeq: number };
}
export type Delivery = {status:'event'; notification:Notification} | {status:'cancelled'};

export function poll(db: Database, id: string): Delivery | null {
  return db.transaction((): Delivery | null => {
    const s = subscription(db, id);
    if (s.cancelled) return { status: 'cancelled' };
    const pending = db.query<Notice, [string]>('SELECT * FROM notifications WHERE subscription=? AND acked=0 ORDER BY source_seq LIMIT 1').get(id);
    if (pending) return { status: 'event', notification: JSON.parse(pending.body) };
    const src = sourceDb();
    try {
      src.run('BEGIN'); // Scan one committed snapshot even while other processes append events.
      let cursor = s.cursor;
      for (;;) {
        const rows = src.query<EventRow, [number, string, number]>('SELECT seq,kind,at,data FROM order_events WHERE seq>? AND id=? AND revision=? ORDER BY seq LIMIT 256').all(cursor, scopedJob(s.project, s.job), s.revision);
        for (const e of rows) {
          if (relevant(e, s)) {
            const notificationId = randomUUID();
            const notification = { notificationId, subscriptionId: id, project: s.project, job: s.job, revision: s.revision, sourceSeq: e.seq, kind: e.kind, committedAt: e.at, lookup: { project: s.project, job: s.job, revision: s.revision, sourceSeq: e.seq } };
            db.query('INSERT INTO notifications VALUES(?,?,?,?,0)').run(notificationId, id, e.seq, JSON.stringify(notification));
            if (cursor !== s.cursor) db.query('UPDATE subscriptions SET cursor=? WHERE id=?').run(cursor, id);
            return { status: 'event', notification };
          }
          cursor = e.seq;
        }
        if (rows.length < 256) break;
      }
      if (cursor !== s.cursor) db.query('UPDATE subscriptions SET cursor=? WHERE id=?').run(cursor, id);
      return null;
    } finally { src.close(); }
  }).immediate();
}
export function acknowledge(db: Database, id: string, notificationId: string): unknown {
  return db.transaction(() => {
    subscription(db, id);
    const n = db.query<Notice, [string, string]>('SELECT * FROM notifications WHERE id=? AND subscription=?').get(notificationId, id);
    if (!n) throw new Error('notification was not delivered to this subscription');
    if (!n.acked) {
      const src = sourceDb();
      try {
        const s = subscription(db, id);
        const event = src.query<{ seq: number }, [number, string, number]>('SELECT seq FROM order_events WHERE seq=? AND id=? AND revision=?').get(n.source_seq, scopedJob(s.project, s.job), s.revision);
        if (!event) throw new Error('notification source event is missing');
      } finally { src.close(); }
      db.query('UPDATE notifications SET acked=1 WHERE id=?').run(notificationId);
      db.query('UPDATE subscriptions SET cursor=MAX(cursor,?) WHERE id=?').run(n.source_seq, id);
    }
    return { acknowledged: true, subscriptionId: id, notificationId };
  }).immediate();
}
