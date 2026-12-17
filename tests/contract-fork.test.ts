import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildImplementation } from "../src/contract-fork";
import { planApprovalModel } from "../src/plan-approval-model";
import { emitContract } from "../src/tier0/v3";

const source = emitContract(planApprovalModel);
let directory: string | undefined;
let subject: typeof import("../src/contract-fork") extends never ? never : {
  decide: (machineId: string, entity: unknown, command: string, input: unknown) => {
    ruleId: string;
    state: string;
    outcome: string;
  };
};

beforeAll(async () => {
  const bundle = buildImplementation(source, planApprovalModel);
  directory = await mkdtemp(join(tmpdir(), "contract-fork-test-"));
  await Promise.all(
    Object.entries(bundle).map(([name, contents]) =>
      writeFile(join(directory!, name), contents, "utf8"),
    ),
  );
  subject = await import(pathToFileURL(join(directory, "subject.ts")).href);
});

afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe("buildImplementation", () => {
  test("returns deterministic bundle bytes and preserves the trusted modules", async () => {
    const first = buildImplementation(source, planApprovalModel);
    const second = buildImplementation(source, planApprovalModel);
    expect(Object.keys(first).sort()).toEqual(["contract.ts", "machine.ts", "meta.ts", "subject.ts"]);
    expect(first).toEqual(second);
    expect(first["contract.ts"]).toBe(source);
    const trustedMachine = await readFile(new URL("../src/tier0/machine.ts", import.meta.url), "utf8");
    expect(first["machine.ts"]).toBe(trustedMachine);
  });

  test("rejects altered contract bytes and a changed exported type alias", () => {
    expect(() => buildImplementation(`${source}\n`, planApprovalModel)).toThrow();
    const changedAlias = source.replace("export type CommandId =", "export type CommandIdChanged =");
    expect(changedAlias).not.toBe(source);
    expect(() => buildImplementation(changedAlias, planApprovalModel)).toThrow();
    expect(() => buildImplementation("export const domainModel = {} as const;", planApprovalModel)).toThrow();
  });

  test("decides both approval branches through the generated subject", () => {
    const entity = { state: "awaiting_review", fields: { revision: 2 } };
    expect(subject.decide("approval", entity, "submitReview", { requestedRevision: 1 })).toEqual({
      ruleId: "awaiting_review.stale",
      state: "awaiting_review",
      outcome: "stale_revision",
    });
    expect(subject.decide("approval", entity, "submitReview", { requestedRevision: 2 })).toEqual({
      ruleId: "awaiting_review.current",
      state: "reviewed",
      outcome: "record_review",
    });
  });

  test("rejects invalid input, unknown identifiers, and invalid entities", () => {
    const entity = { state: "awaiting_review", fields: { revision: 2 } };
    expect(() => subject.decide("approval", entity, "submitReview", { requestedRevision: "2" })).toThrow();
    expect(() => subject.decide("approval", entity, "submitReview", {})).toThrow();
    expect(() => subject.decide("approval", entity, "submitReview", { requestedRevision: 2, extra: true })).toThrow();
    expect(() => subject.decide("unknown", entity, "submitReview", { requestedRevision: 2 })).toThrow();
    expect(() => subject.decide("approval", entity, "unknown", { requestedRevision: 2 })).toThrow();
    expect(() => subject.decide("approval", { state: "awaiting_review", fields: { revision: "2" } }, "submitReview", { requestedRevision: 2 })).toThrow();
  });
});
