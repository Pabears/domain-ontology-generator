/**
 * Project an MCP tool result onto lossless JSON.
 *
 * DSH rejects canonical values carrying `undefined` properties. MCP servers
 * routinely build objects with optional fields set to `undefined` (for example
 * `baseImportSha` when no previous import was supplied); JSON.stringify drops
 * those keys while preserving the rest of the wire shape.
 */
export function toLosslessJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : JSON.parse(serialized) as unknown;
  } catch {
    return undefined;
  }
}
