import { homedir } from 'node:os';
import { join } from 'node:path';

/** Runtime paths a host may configure without mutating the process environment. */
export interface RuntimePathOverrides {
  /** Ledger selected by this host instance; wins over `DDD_ORDER_DB`. */
  ledger?: string;
  /** MCP receipt store selected by this host instance; wins over `DOG_MCP_DB`. */
  mcp?: string;
}

let overrides: RuntimePathOverrides = {};

/** Select the runtime databases for this host instance. */
export function configureRuntimePaths(next: RuntimePathOverrides): void {
  overrides = { ...next };
}

/** Read the configured ledger path, if a host selected one. */
export function configuredLedgerPath(): string | undefined {
  return overrides.ledger;
}

/** Read the configured MCP store path, if a host selected one. */
export function configuredMcpStorePath(): string | undefined {
  return overrides.mcp;
}

/** Environment-compatible ledger default shared by both hosts. */
export function defaultLedgerPath(): string {
  return process.env.DDD_ORDER_DB
    || (process.env.DDD_EVAL_DB ? process.env.DDD_EVAL_DB + '.orders' : join(homedir(), '.ddd_codegen', 'orders.sqlite'));
}

/** Environment-compatible MCP store default shared by both hosts. */
export function defaultMcpStorePath(): string {
  return process.env.DOG_MCP_DB || join(homedir(), '.ddd_codegen', 'mcp.sqlite');
}
