/** In-process DOG runtime shared by the DSH Host entry and its smoke verification. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import plugin from '../../plugins/dog/plugin.json';
import { createHarnessMcp } from '../harness-mcp';
import { configureRuntimePaths } from '../runtime-paths';

export type McpTool = Awaited<ReturnType<Client['listTools']>>['tools'][number];

export interface DogRuntimeOptions {
  /** Project ledger selected by the DSH plugin. */
  ledger?: string;
  /** MCP receipt store selected by the DSH plugin. */
  mcp?: string;
}

export interface DogRuntime {
  readonly client: Client;
  readonly tools: readonly McpTool[];
  readonly version: string;
  dispose(): Promise<void>;
}

/**
 * Start DOG's stdio MCP server behind an in-memory transport and expose its
 * tool list. No child process is spawned: the DSH target runs the same domain
 * code as the Codex target on the Host's Node runtime.
 */
export async function startDogRuntime(options: DogRuntimeOptions = {}): Promise<DogRuntime> {
  configureRuntimePaths({ ledger: options.ledger, mcp: options.mcp });
  const server = createHarnessMcp();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'dog-dsh', version: plugin.version }, { capabilities: {} });
  let disposal: Promise<void> | undefined;
  const dispose = (): Promise<void> => disposal ??= (async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  })();

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    return { client, tools, version: plugin.version, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
