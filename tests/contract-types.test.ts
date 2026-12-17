import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { emitContract } from "../src/tier0/v3";
import { planApprovalModel } from "../src/plan-approval-model";

const require = createRequire(import.meta.url);

describe("generated public contract types", () => {
  test("compile standalone consumers and an empty model", () => {
    const dir = mkdtempSync(join(tmpdir(), "contract-types-"));
    try {
      writeFileSync(join(dir, "approval.ts"), emitContract(planApprovalModel));
      writeFileSync(
        join(dir, "empty.ts"),
        emitContract({ ...planApprovalModel, concepts: [], machines: [] }),
      );
      writeFileSync(join(dir, "consumer.ts"), `
import type { EntitySnapshot, CommandInput } from "./approval";

type Snapshot = EntitySnapshot<"approval">;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
type StateIsExact = Assert<Equal<Snapshot["state"],
  "awaiting_review" | "needs_decision" | "reviewed">>;
type FieldsAreExact = Assert<Equal<Snapshot["fields"], { revision: number }>>;
type InputIsExact = Assert<Equal<CommandInput<"submitReview">,
  { requestedRevision: number }>>;

const state: Snapshot["state"] = "awaiting_review";
const fields: Snapshot["fields"] = { revision: 1 };
const input: CommandInput<"submitReview"> = { requestedRevision: 1 };
// @ts-expect-error An unknown state is rejected.
const badState: Snapshot["state"] = "unknown";
// @ts-expect-error The revision field is required.
const missingField: Snapshot["fields"] = {};
// @ts-expect-error The revision must be numeric.
const wrongNumber: CommandInput<"submitReview"> = { requestedRevision: "1" };
// @ts-expect-error Unknown commands are rejected.
type UnknownCommand = CommandInput<"unknown">;
`);
      writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
          types: [],
          strict: true,
          target: "esnext",
          module: "preserve",
          skipLibCheck: true,
          noEmit: true,
        },
        files: ["approval.ts", "empty.ts", "consumer.ts"],
      }));
      const tsc = require.resolve("typescript/bin/tsc");
      expect(() => execFileSync(process.execPath, [tsc, "-p", join(dir, "tsconfig.json")], {
        encoding: "utf8",
        timeout: 30_000,
        stdio: "pipe",
      })).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);
});
