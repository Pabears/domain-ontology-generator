import { describe, expect, test } from "bun:test";

type Request = "A" | "B";
type State = Readonly<{ A: boolean; B: boolean }>;
type Node = Readonly<{ state: State; trace: readonly Request[] }>;

const requests: readonly Request[] = ["A", "B"];
const initial: State = { A: false, B: false };

// One transition represents an atomic commit attempt. A holder's retry is
// idempotent; an unsuccessful request remains eligible to retry later.
function attempt(state: State, request: Request, guarded: boolean): State {
  if (state[request]) return state;
  if (guarded && (state.A || state.B)) return state;
  return { ...state, [request]: true };
}

function key(state: State): string {
  return `${Number(state.A)}${Number(state.B)}`;
}

function explore(guarded: boolean): { nodes: readonly Node[]; edges: number } {
  const queue: Node[] = [{ state: initial, trace: [] }];
  const seen = new Set<string>([key(initial)]);
  let edges = 0;

  for (let index = 0; index < queue.length; index++) {
    const node = queue[index];
    if (node === undefined) throw new Error("BFS queue invariant violated");

    for (const request of requests) {
      const state = attempt(node.state, request, guarded);
      edges++;
      const stateKey = key(state);
      if (!seen.has(stateKey)) {
        seen.add(stateKey);
        queue.push({ state, trace: [...node.trace, request] });
      }
    }
  }
  return { nodes: queue, edges };
}

function replay(trace: readonly Request[], guarded: boolean): State {
  return trace.reduce<State>((state, request) => attempt(state, request, guarded), initial);
}

describe("finite atomic exclusive-resource model", () => {
  test("exhausts reachable states and retry transitions with the guard", () => {
    const result = explore(true);
    expect(result.nodes.map(({ state }) => key(state)).sort()).toEqual(["00", "01", "10"]);
    expect(result.edges).toBe(result.nodes.length * requests.length);
    expect(result.nodes.every(({ state }) => !(state.A && state.B))).toBe(true);
    expect(attempt({ A: true, B: false }, "A", true)).toEqual({ A: true, B: false });
    expect(attempt({ A: true, B: false }, "B", true)).toEqual({ A: true, B: false });
  });

  test("removing the guard yields a replayable shortest counterexample", () => {
    const result = explore(false);
    const counterexample = result.nodes.find(({ state }) => state.A && state.B);
    expect(counterexample).toBeDefined();
    if (counterexample === undefined) throw new Error("Expected a counterexample");
    expect(counterexample.trace).toEqual(["A", "B"]);
    expect(replay(counterexample.trace, false)).toEqual({ A: true, B: true });
    expect(replay(counterexample.trace, true)).toEqual({ A: true, B: false });
    expect(result.nodes.filter(({ trace }) => trace.length < counterexample.trace.length)
      .every(({ state }) => !(state.A && state.B))).toBe(true);
  });
});

// Scope: one resource, two distinct requests, atomic attempts and unbounded
// retries represented by finite-state self-loops. There is no release or
// database implementation here; this does not prove arbitrary transactions.
