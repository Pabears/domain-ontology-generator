import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { store } from "../src/mcp-store";
import { importOntology } from "../src/ontology-imports";
import { loadJson, revisionDir, saveJson, scopedJob } from "../src/project-artifacts";
import { assertProjectDataPath } from "../src/project-data-path";
import { digest, registerOrder, registerProject } from "../src/work-orders";

const refusal = /DOG_TOOL_CHECKOUT_DATA_PATH/;
const model = { sdk: "dog.tier0/v3", version: "fixture/1", concepts: [
  { id: "library", term: "Library", kind: "context" },
  { id: "book", term: "Book", kind: "entity", context: "library" },
], machines: [] };

test("blocks project data in a tool checkout and its empty linked worktree", () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "dog-project-data-")));
  try {
    const checkout = join(workspace, "tool");
    const plugin = join(checkout, "plugins", "dog");
    const gitDir = join(checkout, ".git", "worktrees", "empty");
    mkdirSync(plugin, { recursive: true });
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "domain-ontology-generator" }));
    writeFileSync(join(plugin, "plugin.json"), "{}");
    writeFileSync(join(checkout, "model.json"), JSON.stringify(model));
    const linked = join(workspace, "empty");
    mkdirSync(linked);
    writeFileSync(join(linked, ".git"), `gitdir: ${gitDir}\n`);
    writeFileSync(join(gitDir, "commondir"), "../..\n");
    const alias = join(workspace, "alias");
    symlinkSync(checkout, alias, "dir");

    expect(() => assertProjectDataPath(join(checkout, "uncreated", "nested", "sqlite.db"))).toThrow(refusal);
    expect(() => assertProjectDataPath(join(linked, "project", "sqlite.db"))).toThrow(refusal);
    expect(() => assertProjectDataPath(join(alias, "project", "sqlite.db"))).toThrow(refusal);
    expect(() => registerProject(checkout)).toThrow(refusal);
    expect(() => importOntology(checkout, "model.json")).toThrow(refusal);
    expect(() => saveJson(checkout, "input", "{}")).toThrow(refusal);
    expect(existsSync(join(checkout, ".ddd_codegen"))).toBe(false);
    expect(existsSync(join(checkout, "uncreated"))).toBe(false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("guards explicit ledger paths and existing registrations while keeping external projects usable", () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "dog-external-data-")));
  const original = { orders: process.env.DDD_ORDER_DB, mcp: process.env.DOG_MCP_DB };
  try {
    const checkout = realpathSync(join(import.meta.dir, ".."));
    const refused = join(checkout, "unused-dog-storage-fixture.sqlite");
    expect(() => registerOrder("MISDIRECTED", "fixture", "fixture", "test", refused)).toThrow(refusal);
    process.env.DOG_MCP_DB = relative(process.cwd(), refused);
    expect(() => store()).toThrow(refusal);
    expect(existsSync(refused)).toBe(false);

    process.env.DDD_ORDER_DB = join(workspace, "orders.sqlite");
    const { id } = registerProject(workspace);
    const db = new Database(process.env.DDD_ORDER_DB);
    try {
      db.query("INSERT INTO projects VALUES (?,?)").run(digest(checkout), checkout);
    } finally {
      db.close();
    }
    expect(() => revisionDir(scopedJob(digest(checkout), "HISTORICAL"), 1)).toThrow(refusal);

    const reference = saveJson(revisionDir(scopedJob(id, "FIXTURE"), 1), "input", "{}");
    expect(loadJson(revisionDir(scopedJob(id, "FIXTURE"), 1), "input", reference)).toEqual({});
    process.env.DOG_MCP_DB = join(workspace, "mcp.sqlite");
    store().close();
    expect(existsSync(process.env.DOG_MCP_DB)).toBe(true);
  } finally {
    if (original.orders === undefined) delete process.env.DDD_ORDER_DB;
    else process.env.DDD_ORDER_DB = original.orders;
    if (original.mcp === undefined) delete process.env.DOG_MCP_DB;
    else process.env.DOG_MCP_DB = original.mcp;
    rmSync(workspace, { recursive: true, force: true });
  }
});
