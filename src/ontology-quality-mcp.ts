import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { checkImportedOntologyQuality } from './ontology-quality';
import { projectJsonReferenceSchema } from './project-json';

export function registerOntologyQualityTool(server: McpServer) {
  server.registerTool('dog_check_ontology_quality', {
    title: '验证本体质量',
    description: '在已导入的固定本体上验证指定摘要的项目验收清单，包括上下文父级、直属成员、关系方向、证据等级，以及命令和状态机合同。',
    inputSchema: z.strictObject({
      root: z.string().min(1).max(4000),
      importSha: z.string().regex(/^[a-f0-9]{64}$/),
      suite: projectJsonReferenceSchema,
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, ({ root, importSha, suite }) => {
    try {
      const data = checkImportedOntologyQuality(root, importSha, suite);
      return { structuredContent: data, content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { isError: true, content: [{ type: 'text' as const, text: Array.from(message).slice(0, 500).join('') }] };
    }
  });
}
