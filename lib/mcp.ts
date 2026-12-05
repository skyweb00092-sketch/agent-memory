import type { McpAuthOptions } from '@clerk/mcp-tools/next';

function resolveMcpResourceUrl(): string {
  if (process.env.MCP_RESOURCE_URL) {
    return process.env.MCP_RESOURCE_URL;
  }
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}/mcp`;
  }
  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL}/mcp`;
  }
  return 'http://localhost:3000/mcp';
}

export const mcpAuthOptions = {
  resourceUrl: resolveMcpResourceUrl(),
  requiredScopes: ['profile'],
} satisfies McpAuthOptions;
