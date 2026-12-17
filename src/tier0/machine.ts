import { isFieldType, isGuardOp, type FieldType, type GuardOp } from './meta';

export type Primitive = string | number | boolean;
export type Fields = Readonly<Record<string, Primitive>>;
type ComparisonGuard = { readonly op: Exclude<GuardOp, "always">; readonly inputField: string } &
  ({ readonly entityField: string } | { readonly inputValue: boolean });
export type Guard = { readonly op: Extract<GuardOp, "always"> } | ComparisonGuard;
export interface Rule { readonly id: string; readonly from: string; readonly command: string; readonly guard: Guard; readonly to: string; readonly outcome: string; readonly sourceRefs?: readonly string[] }
export interface Machine { readonly id: string; readonly aggregate: string; readonly states: readonly string[]; readonly fields: Readonly<Record<string, FieldType>>; readonly rules: readonly Rule[]; readonly status?: 'active' | 'experimental' | 'proposed' | 'historical' }
export type RuleEdit = { readonly op: "append" | "override"; readonly rule: Rule };
const hasOwn = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);
const nonempty = (value: string): boolean => typeof value === "string" && value.length > 0;
const validValue = (value: Primitive, type: FieldType): boolean =>
  typeof value === type && (typeof value !== "number" || Number.isFinite(value));

function sameComparison(left: ComparisonGuard, right: ComparisonGuard): boolean {
  if (left.inputField !== right.inputField) return false;
  if ("entityField" in left) return "entityField" in right && left.entityField === right.entityField;
  return "inputValue" in right && left.inputValue === right.inputValue;
}

export function validateMachine(machine: Machine): void {
  if (!nonempty(machine.id) || !nonempty(machine.aggregate)) throw new Error("Invalid machine identifier");
  if (machine.status !== undefined && !['active', 'experimental', 'proposed', 'historical'].includes(machine.status)) {
    throw new Error('Invalid machine status');
  }
  const states = new Set<string>();
  for (const state of machine.states) {
    if (!nonempty(state) || states.has(state)) throw new Error("Invalid or duplicate state");
    states.add(state);
  }
  for (const field of Object.keys(machine.fields)) {
    const type = machine.fields[field];
    if (!nonempty(field) || !isFieldType(type)) throw new Error("Invalid field declaration");
  }
  if (machine.rules.length === 0) throw new Error("Empty rule table");
  const ids = new Set<string>();
  const groups = new Map<string, Map<string, Rule[]>>();
  for (const rule of machine.rules) {
    if (!nonempty(rule.id) || ids.has(rule.id)) throw new Error("Invalid or duplicate rule ID");
    if (rule.sourceRefs !== undefined && (!Array.isArray(rule.sourceRefs) || !rule.sourceRefs.length ||
        rule.sourceRefs.some(ref => !nonempty(ref)) || new Set(rule.sourceRefs).size !== rule.sourceRefs.length)) {
      throw new Error("Invalid rule source references");
    }
    ids.add(rule.id);
    if (!states.has(rule.from) || !states.has(rule.to) || !nonempty(rule.command) || !nonempty(rule.outcome)) throw new Error("Invalid rule");
    const guard = rule.guard;
    if (!isGuardOp(guard.op)) throw new Error("Invalid guard");
    if (guard.op !== "always") {
      if (!nonempty(guard.inputField) || ("entityField" in guard
        ? !nonempty(guard.entityField) || !hasOwn(machine.fields, guard.entityField) || hasOwn(guard, "inputValue")
        : typeof guard.inputValue !== "boolean")) throw new Error("Invalid guard");
    }
    let commands = groups.get(rule.from);
    if (!commands) {
      commands = new Map<string, Rule[]>();
      groups.set(rule.from, commands);
    }
    let group = commands.get(rule.command);
    if (!group) {
      group = [];
      commands.set(rule.command, group);
    }
    group.push(rule);
  }
  for (const commands of groups.values()) {
    for (const group of commands.values()) {
      const first = group[0];
      if (!first) throw new Error("Empty rule group");
      if (group.length === 1 && first.guard.op === "always") continue;
      const second = group[1];
      if (group.length !== 2 || !second || first.guard.op === "always" || second.guard.op === "always" ||
          first.guard.op === second.guard.op || !sameComparison(first.guard, second.guard)) throw new Error("Incomplete or conflicting rule group");
    }
  }
}

export function decide(machine: Machine, entity: { readonly state: string; readonly fields: Fields }, command: string, input: Fields): { ruleId: string; state: string; outcome: string } {
  validateMachine(machine);
  if (machine.status !== undefined && machine.status !== 'active') throw new Error('Non-active machine cannot decide');
  if (!machine.states.includes(entity.state)) throw new Error("Invalid entity state");
  for (const field of Object.keys(entity.fields)) {
    if (!hasOwn(machine.fields, field)) throw new Error("Undeclared entity field");
  }
  for (const field of Object.keys(machine.fields)) {
    const type = machine.fields[field];
    const value = entity.fields[field];
    if (!hasOwn(entity.fields, field) || type === undefined || value === undefined || !validValue(value, type)) throw new Error("Invalid entity field");
  }
  const group = machine.rules.filter(rule => rule.from === entity.state && rule.command === command);
  const first = group[0];
  if (!first) throw new Error("No rule group");
  if (first.guard.op === "always") return { ruleId: first.id, state: first.to, outcome: first.outcome };
  const guard = first.guard;
  const expectedValue = "entityField" in guard ? entity.fields[guard.entityField] : guard.inputValue;
  const inputValue = input[guard.inputField];
  const type = "entityField" in guard ? machine.fields[guard.entityField] : "boolean";
  if (!hasOwn(input, guard.inputField) || inputValue === undefined || expectedValue === undefined || type === undefined || !validValue(inputValue, type)) throw new Error("Invalid command field");
  const matches = guard.op === "eq" ? expectedValue === inputValue : expectedValue !== inputValue;
  const selected = matches ? first : group[1];
  if (!selected) throw new Error("Incomplete rule group");
  return { ruleId: selected.id, state: selected.to, outcome: selected.outcome };
}

export function editMachine(machine: Machine, edits: readonly RuleEdit[]): Machine {
  const rules = machine.rules.slice();
  const positions = new Map<string, number>();
  rules.forEach((rule, index) => positions.set(rule.id, index));
  const edited = new Set<string>();
  for (const edit of edits) {
    const id = edit.rule.id;
    if (edited.has(id)) throw new Error("Duplicate edit ID");
    edited.add(id);
    const position = positions.get(id);
    if (edit.op === "append") {
      if (position !== undefined) throw new Error("Rule already exists");
      positions.set(id, rules.length);
      rules.push(edit.rule);
    } else if (edit.op === "override") {
      if (position === undefined) throw new Error("Rule does not exist");
      rules[position] = edit.rule;
    } else {
      throw new Error("Invalid edit operation");
    }
  }
  const result: Machine = { ...machine, rules };
  validateMachine(result);
  return result;
}
