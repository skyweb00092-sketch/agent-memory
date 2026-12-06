import type { McpAuthOptions } from '@clerk/mcp-tools/next';

export function resolveMcpResourceUrl(): string {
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

/**
 * Derives RFC 9728 protected-resource metadata URL from an exact MCP resource URI.
 */
export function deriveProtectedResourceMetadataUrl(resourceUrl: string): string {
  const parsed = new URL(resourceUrl);
  const pathSuffix = parsed.pathname === '/' ? '' : parsed.pathname;
  return `${parsed.origin}/.well-known/oauth-protected-resource${pathSuffix}`;
}

/**
 * Derives Clerk issuer URI from CLERK_ISSUER or NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY.
 */
export function resolveClerkIssuerUrl(publishableKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY): string | undefined {
  if (process.env.CLERK_ISSUER) {
    return process.env.CLERK_ISSUER.replace(/\/$/, '');
  }
  if (!publishableKey) return undefined;
  const match = /^pk_(?:test|live)_([A-Za-z0-9+/_=-]+)$/.exec(publishableKey);
  if (!match) return undefined;
  const normalized = match[1].replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  try {
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    if (decoded.endsWith('$') && decoded.length > 1) {
      return `https://${decoded.slice(0, -1)}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function resolveMcpResourceUrls(): string | string[] {
  if (process.env.VERCEL_ENV === 'preview') {
    const prodHost = process.env.VERCEL_PROJECT_PRODUCTION_URL;
    const prodUrl = prodHost ? `https://${prodHost}/mcp` : undefined;
    const urls = new Set<string>();

    if (process.env.MCP_RESOURCE_URL && process.env.MCP_RESOURCE_URL !== prodUrl) {
      urls.add(process.env.MCP_RESOURCE_URL);
    }
    if (process.env.VERCEL_BRANCH_URL) {
      urls.add(`https://${process.env.VERCEL_BRANCH_URL}/mcp`);
    }
    if (process.env.VERCEL_URL) {
      urls.add(`https://${process.env.VERCEL_URL}/mcp`);
    }
    const list = Array.from(urls);
    if (list.length === 1) return list[0];
    if (list.length > 1) return list;
  }

  return resolveMcpResourceUrl();
}

export const mcpAuthOptions = {
  resourceUrl: resolveMcpResourceUrls(),
  requiredScopes: ['profile'],
  discoverable: false,
} satisfies McpAuthOptions;
