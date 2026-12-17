import { describe, expect, test } from "bun:test";
import { validateArchitecture } from "../src/architecture";

const moduleSpec = {
  name: "Order processing",
  phase: "111",
  driver: "code",
  reason: "The rules are deterministic.",
  judge: "Verify the order total.",
  writeBoundary: "Only the order aggregate may be changed.",
};
const architectureInput = {
  method: "dog.architecture/v1",
  modules: [moduleSpec],
};

const validate = validateArchitecture as unknown as (input: unknown) => unknown;
describe("DOG architecture contract", () => {
  test("accepts each specified phase and driver pairing", () => {
    for (const [phase, driver] of [["111", "code"], ["101", "llm"], ["100", "agent"], ["000", "explore"]] as const) {
      const result = validate({ method: "dog.architecture/v1", modules: [{ ...moduleSpec, phase, driver }] });
      expect(result).toMatchObject({ method: "dog.architecture/v1", modules: [{ ...moduleSpec, phase, driver }] });
    }
  });

  test("requires an explicit legacy method and preserves its original identifier", () => {
    const previous = process.env.DOG_LEGACY_ARCHITECTURE_METHOD;
    try {
      delete process.env.DOG_LEGACY_ARCHITECTURE_METHOD;
      const input = { ...architectureInput, method: "example-design/v1" };
      expect(() => validate(input)).toThrow();
      process.env.DOG_LEGACY_ARCHITECTURE_METHOD = input.method;
      expect(validate(input)).toEqual(input);
      expect(validate(architectureInput)).toEqual(architectureInput);
      expect(() => validate({ ...input, method: "another/v1" })).toThrow();
      process.env.DOG_LEGACY_ARCHITECTURE_METHOD = "example-design/v2";
      expect(() => validate({ ...input, method: "example-design/v2" })).toThrow();
    } finally {
      if (previous === undefined) delete process.env.DOG_LEGACY_ARCHITECTURE_METHOD;
      else process.env.DOG_LEGACY_ARCHITECTURE_METHOD = previous;
    }
  });

  test("rejects invalid names, text, fields and pairings", () => {
    const invalid: unknown[] = [
      { ...architectureInput, method: "other" },
      { ...architectureInput, extra: true },
      { ...architectureInput, modules: [{ ...moduleSpec, extra: true }] },
      { ...architectureInput, modules: [{ ...moduleSpec, name: "" }] },
      { ...architectureInput, modules: [{ ...moduleSpec, name: "   " }] },
      { ...architectureInput, modules: [moduleSpec, { ...moduleSpec }] },
      ...(["reason", "judge", "writeBoundary"] as const).map((key) => ({ ...architectureInput, modules: [{ ...moduleSpec, [key]: "  " }] })),
      { ...architectureInput, modules: [{ ...moduleSpec, phase: "111", driver: "llm" }] },
      { ...architectureInput, modules: [{ ...moduleSpec, phase: "999", driver: "code" }] },
      { ...architectureInput, modules: [{ ...moduleSpec, driver: "unknown" }] },
    ];
    for (const input of invalid) expect(() => validate(input)).toThrow();
  });
});
