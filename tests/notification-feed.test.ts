import { expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotificationFeed } from '../src/notification-feed';
import { store, subscribe, acknowledge, sourceCursor, type Delivery } from '../src/mcp-store';
import { registerOrder } from '../src/work-orders';
import { Database } from 'bun:sqlite';

test('idle waits do not query on a clock; backlog, ACK and cancellation wake the same feed', async () => {
  const dir = mkdtempSync(join(tmpdir(),'dog-notifications-'));
  const prior = [process.env.DDD_ORDER_DB,process.env.DOG_MCP_DB];
  process.env.DDD_ORDER_DB = join(dir,'orders.sqlite');
  process.env.DOG_MCP_DB = join(dir,'inbox.sqlite');
  const db = store();
  const feed = new NotificationFeed(db);
  try {
    const project = 'a'.repeat(64), job = 'IDLE', scoped = project+':'+job;
    const revision = registerOrder(scoped,'fixture','test');
    const id = subscribe(db,project,job,revision,sourceCursor());
    const reads = spyOn(db,'transaction');
    try {
      const idle = feed.wait(id,1100,new AbortController().signal);
      await Bun.sleep(250); // Allow filesystem notifications from fixture setup to settle.
      const baseline = reads.mock.calls.length;
      expect(await idle).toEqual({status:'timeout'});
      expect(reads.mock.calls.length).toBe(baseline);
    } finally { reads.mockRestore(); }

    const abort = new AbortController();
    const waiting = feed.wait(id,5000,abort.signal);
    abort.abort();
    expect(await waiting).toEqual({status:'cancelled'});

    // One external commit spans multiple query pages, with no later write to wake a reader.
    const src = new Database(process.env.DDD_ORDER_DB!);
    try {
      const insert = src.query('INSERT INTO order_events(id,revision,kind,actor,at,data) VALUES(?,?,?,?,?,?)');
      src.transaction(()=>{
        for(let i=0;i<520;i++) insert.run(scoped,revision,'trace','test','now','{}');
        for(const kind of ['succeeded','delivered']) insert.run(scoped,revision,kind,'test','now','{}');
      })();
    } finally { src.close(); }
    const first = await feed.wait(id,0,new AbortController().signal) as Delivery;
    if(first?.status!=='event') throw Error('missing backlog');
    expect(first.notification.kind).toBe('succeeded');
    const second = Promise.withResolvers<Delivery>();
    const cancelled = Promise.withResolvers<Delivery>();
    const off = feed.listen(id,{update(value){
      if(value.status==='cancelled') cancelled.resolve(value);
      if(value.status==='event' && value.notification.kind==='delivered') second.resolve(value);
    },fail(error){second.reject(error); cancelled.reject(error);}});
    try {
      feed.refresh(id);
      const other = store();
      try {
        acknowledge(other,id,first.notification.notificationId);
        expect((await second.promise).status).toBe('event');
        other.query('UPDATE subscriptions SET cancelled=1 WHERE id=?').run(id);
        expect(await cancelled.promise).toEqual({status:'cancelled'});
      } finally { other.close(); }
    } finally { off(); }
  } finally {
    feed.close(); db.close();
    for(const [i,key] of ['DDD_ORDER_DB','DOG_MCP_DB'].entries()){
      if(prior[i]===undefined) delete process.env[key]; else process.env[key]=prior[i];
    }
    rmSync(dir,{recursive:true,force:true});
  }
},8000);
