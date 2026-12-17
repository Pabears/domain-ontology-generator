import { z } from "zod/v4";
import { CandidateError } from "./candidate-error";

export const identifier = z.string().regex(/^[a-z][a-z0-9_]*$/);
export const text = z.string().min(1);
const symbol = z.strictObject({ id: identifier, term: text });
export const ontologySchema = z.strictObject({
  context: text, aggregate: symbol, command: symbol, fields: z.array(symbol).min(1),
});
export const prdProposal = z.strictObject({
  title: text, goal: text,
  requirements: z.array(z.strictObject({
    promise: text, quote: text, acceptance: text,
  })),
  businessQuestions: z.array(text),
});
export const prdSchema = z.strictObject({
  format: z.literal("ddd.prd/v1"), title: text, goal: text, domain: ontologySchema,
  requirements: z.array(z.strictObject({
    id: text, promise: text, quote: text, acceptance: text,
  })).min(1),
});
export type Prd = z.infer<typeof prdSchema>;

export function unique(values: string[], label: string) {
  if (new Set(values).size !== values.length) throw new CandidateError(label + " 包含重复值");
}
