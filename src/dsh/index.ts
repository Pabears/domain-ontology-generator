/**
 * DSH Host entry for DOG.
 *
 * The same domain code that backs the Codex stdio MCP target runs here behind
 * an in-memory MCP transport. Its 26 tools register on `ctx.tools` under their
 * native `dog_*` names, and the bundled `dog` skill registers on `ctx.skills`.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { startDogRuntime, type McpTool } from './runtime';
import { toDshSchema } from './schema';
import { registerDogSkill, type DshSkillsService } from './skill';
import { toLosslessJson } from './value';

export interface Config {
  /** Project root used to derive the default ledger and receipt store. */
  projectRoot?: string;
  /** Explicit DOG ledger path; wins over `projectRoot`. */
  orderDb?: string;
  /** Explicit MCP receipt store path; wins over `projectRoot`. */
  mcpDb?: string;
}

interface DshContentBlock {
  type: 'text';
  text: string;
}

interface DshToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: {
    schema: Record<string, unknown>;
    render(args: unknown, value: unknown): DshContentBlock[];
  };
  execute(args: unknown, exec: { signal: AbortSignal }): Promise<unknown>;
}

interface DshContext {
  tools: { register(definition: DshToolDefinition): () => void };
  skills: DshSkillsService;
  effect(execute: () => () => void | Promise<void>, label?: string): unknown;
  logger?: { warn(message: string): void };
}

const SKILL_DIRECTORY = fileURLToPath(new URL('./skills/dog/', import.meta.url));

function clean(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function resolvePaths(config: Config = {}): { ledger?: string; mcp?: string } {
  const projectRoot = clean(config.projectRoot) ?? clean(process.env.DOG_PROJECT_ROOT);
  const ledger = clean(config.orderDb) ?? clean(process.env.DDD_ORDER_DB)
    ?? (projectRoot ? join(projectRoot, '.ddd_codegen', 'runtime', 'orders.sqlite') : undefined);
  const mcp = clean(config.mcpDb) ?? clean(process.env.DOG_MCP_DB)
    ?? (ledger ? join(dirname(ledger), 'mcp.sqlite') : undefined);
  return { ledger, mcp };
}

function renderValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function textOf(result: CallToolResult): string {
  return result.content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map(part => part.text)
    .join('\n');
}

function definitionFor(client: Client, tool: McpTool): DshToolDefinition {
  return {
    name: tool.name,
    description: tool.description ?? `DOG ${tool.name}`,
    parameters: toDshSchema(tool.inputSchema),
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: renderValue(value) }],
    },
    async execute(args, exec) {
      const result = await client.callTool(
        { name: tool.name, arguments: args as Record<string, unknown> },
        undefined,
        { signal: exec.signal },
      ) as CallToolResult;
      if (result.isError === true) throw new Error(textOf(result) || `${tool.name} failed`);
      const structured = toLosslessJson(result.structuredContent);
      if (structured !== undefined) return structured;
      const text = textOf(result);
      if (text !== '') {
        try {
          const parsed = JSON.parse(text) as unknown;
          return toLosslessJson(parsed) ?? parsed;
        } catch {
          // Fall through to the canonical value shaped like the MCP result.
        }
      }
      return toLosslessJson({ content: result.content }) ?? { content: [] };
    },
  };
}

/** Activate the DOG runtime and register its tools and skill on the DSH Host. */
export const inject = ['tools', 'skills'];

export async function apply(ctx: DshContext, config: Config = {}): Promise<void> {
  const runtime = await startDogRuntime(resolvePaths(config));
  try {
    for (const tool of runtime.tools) ctx.tools.register(definitionFor(runtime.client, tool));
    registerDogSkill(ctx.skills, SKILL_DIRECTORY, message => ctx.logger?.warn(message));
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
  ctx.effect(() => runtime.dispose, 'dog.runtime');
}
