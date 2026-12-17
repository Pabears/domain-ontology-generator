import type { DomainModel } from "../../src/tier0/v1";

// Project vocabulary. Concept IDs identify meanings shared by PRDs and designs.
export const library = {
  sdk: "dog.tier0/v1",
  version: "library/1",
  concepts: [
    { id: "library", kind: "context", term: "借阅" },
    { id: "loan-record", kind: "entity", term: "借阅记录", context: "library" },
    { id: "loan", kind: "aggregate", term: "借阅聚合", context: "library", root: "loan-record" },
    { id: "borrow", kind: "command", term: "登记借阅", context: "library", aggregate: "loan" },
  ],
} as const satisfies DomainModel;
