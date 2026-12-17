import type { Database } from 'bun:sqlite';
import { watch, type FSWatcher } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SubscribeRequestSchema, UnsubscribeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ledgerPath } from './work-orders';
import { poll, subscription, type Delivery } from './mcp-store';

type Receiver = { update: (value: Delivery) => void; fail: (error: Error) => void };

// SQLite is the durable queue. Filesystem events only wake readers, including across processes.
export class NotificationFeed {
  private readonly receivers = new Map<string, Set<Receiver>>();
  private watchers: FSWatcher[] = [];
  private wake?: ReturnType<typeof setImmediate>;

  constructor(private readonly db: Database) {}

  private start() {
    const directories = new Map<string, Set<string>>();
    for (const path of [ledgerPath(), this.db.filename]) {
      const dir = dirname(resolve(path));
      const names = directories.get(dir) ?? new Set<string>();
      const name = basename(path);
      for (const suffix of ['', '-journal', '-wal']) names.add(name + suffix);
      directories.set(dir, names);
    }
    for (const [dir, names] of directories) {
      const watcher = watch(dir, (_, name) => {
        if ((name === null || names.has(name)) && !this.wake) {
          this.wake = setImmediate(() => {
            this.wake = undefined;
            for (const id of this.receivers.keys()) this.refresh(id);
          });
        }
      });
      watcher.on('error', error => this.close(error));
      this.watchers.push(watcher);
    }
  }

  listen(id: string, receiver: Receiver): () => void {
    try {
      if (!this.receivers.size) this.start();
      const group = this.receivers.get(id) ?? new Set<Receiver>();
      group.add(receiver);
      this.receivers.set(id, group);
    } catch (error) {
      this.stopWatching();
      throw error;
    }
    return () => {
      const group = this.receivers.get(id);
      group?.delete(receiver);
      if (!group?.size) this.receivers.delete(id);
      if (!this.receivers.size) this.stopWatching();
    };
  }

  refresh(id: string) {
    const group = this.receivers.get(id);
    if (!group) return;
    try {
      const found = poll(this.db, id);
      if (found) for (const receiver of [...group]) receiver.update(found);
    } catch (error) {
      for (const receiver of [...group]) receiver.fail(error instanceof Error ? error : Error(String(error)));
    }
  }

  private stopWatching() {
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    if (this.wake) clearImmediate(this.wake);
    this.wake = undefined;
  }

  close(error = Error('Notification feed closed')) {
    const groups = [...this.receivers.values()];
    this.receivers.clear();
    this.stopWatching();
    for (const group of groups) for (const receiver of group) receiver.fail(error);
  }

  async wait(id: string, timeout: number, signal: AbortSignal) {
    if (signal.aborted) return {status:'cancelled'};
    if (!timeout) return poll(this.db,id) ?? {status:'timeout'};
    return new Promise((resolve, reject) => {
      const abort = () => finish({status:'cancelled'});
      const finish = (value: unknown, error?: Error) => {
        detach();
        clearTimeout(timer);
        signal.removeEventListener('abort',abort);
        if (error) reject(error); else resolve(value);
      };
      const detach = this.listen(id,{update:finish,fail:error=>finish(null,error)});
      const timer = setTimeout(()=>finish({status:'timeout'}),timeout);
      signal.addEventListener('abort',abort,{once:true});
      this.refresh(id); // Install the listener before reading the existing backlog.
    });
  }
}

const base = 'dog://subscriptions/';
export const notificationUri = (id: string) => base + id + '/notifications';

export function registerNotificationResource(
  server: McpServer, db: Database, feed: NotificationFeed,
  assertScope?: (scope: { project: string; job: string; revision: number }) => void,
) {
  const attached = new Map<string, () => void>();
  const idFor = (uri: string) => {
    const url = new URL(uri);
    const id = url.pathname.split('/')[1] ?? '';
    if (!id || uri !== notificationUri(id)) throw Error('Unknown DOG notification resource');
    const scope = subscription(db,id);
    assertScope?.(scope);
    return id;
  };
  server.registerResource('dog-notifications', new ResourceTemplate(base+'{id}/notifications',{list:undefined}),
    {mimeType:'application/json',description:'Durable events for one DOG work-order revision'},url=>{
      const value = poll(db,idFor(url.href)) ?? {status:'idle'};
      return {contents:[{uri:url.href,mimeType:'application/json',text:JSON.stringify(value)}]};
    });
  server.server.registerCapabilities({resources:{subscribe:true}});
  server.server.setRequestHandler(SubscribeRequestSchema,({params:{uri}})=>{
    const id = idFor(uri);
    if (attached.has(uri)) return {};
    let last = '';
    const detach = feed.listen(id,{
      update(value) {
        const key = value.status === 'event' ? value.notification.notificationId : value.status;
        if (last === key) return;
        last = key;
        // Standard clients may read the resource. DOG-aware clients already have the envelope.
        void server.server.sendResourceUpdated({uri,_meta:{'dog/delivery':value}}).catch(()=>{void server.close();});
        if (value.status === 'cancelled') { detach(); attached.delete(uri); }
      },
      fail() { detach(); attached.delete(uri); if (server.isConnected()) void server.close(); },
    });
    attached.set(uri,detach);
    feed.refresh(id);
    return {};
  });
  server.server.setRequestHandler(UnsubscribeRequestSchema,({params:{uri}})=>{
    idFor(uri);
    attached.get(uri)?.();
    attached.delete(uri);
    return {};
  });
}
