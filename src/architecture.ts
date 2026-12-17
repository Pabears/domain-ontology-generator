// DOG architecture prescription contract.
export type Phase = "111" | "101" | "100" | "000";
export type Driver = "code" | "llm" | "agent" | "explore";

export interface ArchitectureModule {
  name: string;
  phase: Phase;
  driver: Driver;
  reason: string;
  judge: string;
  writeBoundary: string;
}

export interface Architecture {
  method: string;
  modules: ArchitectureModule[];
}

function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected an object");
  }
  const result = value as Record<string, unknown>;
  const actual = Object.keys(result);
  if (actual.length !== keys.length || keys.some(key => !Object.prototype.hasOwnProperty.call(result, key))) {
    throw new Error("Invalid fields");
  }
  return result;
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("Expected non-empty text");
  }
  return value;
}

export function isArchitectureMethod(value: unknown): value is string {
  return value === "dog.architecture/v1" ||
    (typeof value === "string" && /^[a-z][a-z0-9.-]*\/v1$/.test(value) &&
      value === process.env.DOG_LEGACY_ARCHITECTURE_METHOD);
}

export function validateArchitecture(raw: unknown): Architecture {
  const input = record(raw, ["method", "modules"]);
  if (!isArchitectureMethod(input.method) || !Array.isArray(input.modules) || input.modules.length === 0) {
    throw new Error("Invalid architecture");
  }
  const names = new Set<string>();
  const modules = input.modules.map((value: unknown): ArchitectureModule => {
    const item = record(value, ["name", "phase", "driver", "reason", "judge", "writeBoundary"]);
    const name = text(item.name);
    if (names.has(name.trim())) throw new Error("Duplicate module name");
    names.add(name.trim());
    const phase = text(item.phase);
    const driver = text(item.driver);
    if (!((phase === "111" && driver === "code") ||
          (phase === "101" && driver === "llm") ||
          (phase === "100" && driver === "agent") ||
          (phase === "000" && driver === "explore"))) {
      throw new Error("Invalid phase and driver combination");
    }
    return {
      name,
      phase: phase as Phase,
      driver: driver as Driver,
      reason: text(item.reason),
      judge: text(item.judge),
      writeBoundary: text(item.writeBoundary),
    };
  });
  return { method: input.method, modules };
}
