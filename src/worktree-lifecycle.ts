export type TreeState = "absent" | "base" | "candidate" | "dirty" | "foreign";
export interface Snapshot { commit:string; patch:string }
export interface WorktreeHost {
  inspect(): Promise<TreeState>;
  add(base:string): Promise<void>;
  baseContent(): Promise<string>;
  commit(content:string): Promise<void>;
  snapshot(content:string): Promise<Snapshot>;
  archived(): Promise<boolean>;
  remove(): Promise<void>;
}
export async function prepare(host:WorktreeHost, base:string, original:string):Promise<void> {
  try {
    const state = await host.inspect();
    if (state === "absent") await host.add(base);
    else if (state !== "base" && state !== "candidate") throw new Error("Invalid worktree state");
    if (await host.baseContent() !== original) throw new Error("Base content mismatch");
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
}
export async function publish(host:WorktreeHost, content:string):Promise<Snapshot> {
  try {
    const state = await host.inspect();
    if (state === "base") await host.commit(content);
    else if (state !== "candidate") throw new Error("Invalid worktree state");
    return await host.snapshot(content);
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
}
export async function release(host:WorktreeHost):Promise<void> {
  try {
    const state = await host.inspect();
    if (state === "absent") return;
    if (state !== "base" && state !== "candidate") throw new Error("Invalid worktree state");
    if (state === "candidate" && !(await host.archived())) throw new Error("Candidate is not archived");
    await host.remove();
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
}
