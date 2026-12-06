import { randomUUID } from 'node:crypto';
import {
  authorizationServerMetadataHandler,
  protectedResourceMetadataHandler,
} from '@clerk/mcp-tools/next';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { db, getPool } from '@/db';
import { agentConnections, diagnosticLogs, projects } from '@/db/schema';
import {
  deriveProtectedResourceMetadataUrl,
  resolveClerkIssuerUrl,
} from '@/lib/mcp';
import { createAgentMemoryMcpRouteHandlers } from '@/lib/mcpServerHandler';
import { revokeAgentConnection } from '@/lib/workspace';

const RESOURCE_URL = 'https://agent-memory-jade.vercel.app/mcp';
const CLERK_ISSUER = 'https://adequate-adder-6344.clerk.accounts.dev';
// Synthetic publishable key encoding adequate-adder-6344.clerk.accounts.dev$ (public FAPI host only)
const ADEQUATE_ADDER_PK = `pk_test_${Buffer.from('adequate-adder-6344.clerk.accounts.dev$').toString('base64url')}`;

interface TokenClaims {
  kind: 'oauth_token' | 'session_token' | 'invalid';
  userId: string;
  clientId: string;
  scopes: string[];
  audience: string;
  issuer: string;
  expiresAt: number;
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.unverified-signature`;
}

function createTestClerkClient(tokenRegistry: Map<string, TokenClaims>) {
  return {
    authenticateRequest: async (
      req: Request,
      opts?: { acceptsToken?: string; audience?: string }
    ) => {
      const authHeader = req.headers.get('authorization') ?? '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const claims = tokenRegistry.get(token);

      if (!claims || claims.kind === 'invalid') {
        return {
          isAuthenticated: false,
          reason: 'token-invalid',
          message: 'Signature verification failed',
          token: undefined,
          toAuth: () => null,
        };
      }

      if (opts?.acceptsToken === 'oauth_token' && claims.kind !== 'oauth_token') {
        return {
          isAuthenticated: false,
          reason: 'token-type-not-accepted',
          message: 'Session tokens cannot be used where OAuth access tokens are required',
          token: undefined,
          toAuth: () => null,
        };
      }

      if (claims.issuer !== CLERK_ISSUER) {
        return {
          isAuthenticated: false,
          reason: 'token-verification-failed',
          message: 'Issuer mismatch',
          token: undefined,
          toAuth: () => null,
        };
      }

      if (opts?.audience && claims.audience !== opts.audience) {
        return {
          isAuthenticated: false,
          reason: 'token-verification-failed',
          message: 'OAuth audience mismatch.',
          token: undefined,
          toAuth: () => null,
        };
      }

      if (claims.expiresAt <= Math.floor(Date.now() / 1000)) {
        return {
          isAuthenticated: false,
          reason: 'token-expired',
          message: 'Token expired',
          token: undefined,
          toAuth: () => null,
        };
      }

      const authObject = {
        isAuthenticated: true as const,
        id: `oat_${claims.clientId}`,
        subject: claims.userId,
        userId: claims.userId,
        clientId: claims.clientId,
        scopes: claims.scopes,
        tokenType: 'oauth_token' as const,
        getToken: async () => token,
        exp: claims.expiresAt,
        aud: claims.audience,
      };

      return {
        isAuthenticated: true,
        token,
        toAuth: () => authObject,
      };
    },
  };
}

function makeMcpCallRequest(
  toolName: string,
  args: Record<string, unknown>,
  bearerToken?: string
): Request {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (bearerToken) {
    headers['Authorization'] = `Bearer ${bearerToken}`;
  }
  return new Request(RESOURCE_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: randomUUID(),
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });
}

async function parseMcpToolJson(res: Response) {
  const text = await res.text();
  const payload = res.headers.get('content-type')?.includes('text/event-stream')
    ? JSON.parse(
        text
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .join('\n')
      )
    : JSON.parse(text);
  const contentText = payload?.result?.content?.[0]?.text ?? '{}';
  return {
    isError: Boolean(payload?.result?.isError),
    data: JSON.parse(contentText),
  };
}

describe('Clerk OAuth 2.1 MCP Server & Metadata Discovery', () => {
  const testUserId = `oauth-user-${randomUUID().slice(0, 8)}`;
  const testClientId = `client-${randomUUID().slice(0, 8)}`;
  const createdConnectionIds: string[] = [];

  afterAll(async () => {
    for (const connId of createdConnectionIds) {
      await db.delete(diagnosticLogs).where(eq(diagnosticLogs.connectionId, connId)).catch(() => undefined);
    }
    await db.delete(agentConnections).where(eq(agentConnections.userId, testUserId)).catch(() => undefined);
    await db.delete(projects).where(eq(projects.userId, testUserId)).catch(() => undefined);
    await getPool().end().catch(() => undefined);
  });

  it('derives protected-resource metadata URL and serves RFC 9728 + RFC 8414 discovery metadata', async () => {
    expect(deriveProtectedResourceMetadataUrl(RESOURCE_URL)).toBe(
      'https://agent-memory-jade.vercel.app/.well-known/oauth-protected-resource/mcp'
    );
    expect(resolveClerkIssuerUrl(ADEQUATE_ADDER_PK)).toBe(CLERK_ISSUER);

    const prevPk = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = ADEQUATE_ADDER_PK;
    try {
      const prmHandler = protectedResourceMetadataHandler({
        resourceUrl: [RESOURCE_URL],
        requiredScopes: ['profile'],
      });

      const prmRes = prmHandler(
        new Request('https://agent-memory-jade.vercel.app/.well-known/oauth-protected-resource/mcp')
      );
      expect(prmRes.status).toBe(200);
      const prmJson = (await prmRes.json()) as {
        resource: string;
        authorization_servers: string[];
        scopes_supported: string[];
      };
      expect(prmJson.resource).toBe(RESOURCE_URL);
      expect(prmJson.authorization_servers).toEqual([CLERK_ISSUER]);
      expect(prmJson.scopes_supported).toEqual(['profile']);

      // Wrong origin must be rejected with 421 Misdirected Request
      const misdirected = prmHandler(
        new Request('https://wrong-origin.example.com/.well-known/oauth-protected-resource/mcp')
      );
      expect(misdirected.status).toBe(421);

      const asmHandler = authorizationServerMetadataHandler();
      const asmRes = await asmHandler();
      expect(asmRes.status).toBe(200);
      const asmJson = (await asmRes.json()) as { issuer: string; authorization_endpoint: string };
      expect(asmJson.issuer).toBe(CLERK_ISSUER);
      expect(asmJson.authorization_endpoint).toBe(`${CLERK_ISSUER}/oauth/authorize`);
    } finally {
      if (prevPk === undefined) delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
      else process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = prevPk;
    }
  });

  it('rejects missing, forged, expired, wrong-audience, wrong-issuer, session, and under-scoped tokens', async () => {
    const tokens = new Map<string, TokenClaims>();
    const nowSec = Math.floor(Date.now() / 1000);

    const forgedJwt = makeFakeJwt({
      sub: testUserId,
      aud: RESOURCE_URL,
      iss: CLERK_ISSUER,
      exp: nowSec + 3600,
    });

    tokens.set('expired-tok', {
      kind: 'oauth_token',
      userId: testUserId,
      clientId: testClientId,
      scopes: ['profile'],
      audience: RESOURCE_URL,
      issuer: CLERK_ISSUER,
      expiresAt: nowSec - 60,
    });
    tokens.set('wrong-aud-tok', {
      kind: 'oauth_token',
      userId: testUserId,
      clientId: testClientId,
      scopes: ['profile'],
      audience: 'https://other-service.example.com/mcp',
      issuer: CLERK_ISSUER,
      expiresAt: nowSec + 3600,
    });
    tokens.set('wrong-iss-tok', {
      kind: 'oauth_token',
      userId: testUserId,
      clientId: testClientId,
      scopes: ['profile'],
      audience: RESOURCE_URL,
      issuer: 'https://evil-issuer.example.com',
      expiresAt: nowSec + 3600,
    });
    tokens.set('session-tok', {
      kind: 'session_token',
      userId: testUserId,
      clientId: testClientId,
      scopes: ['profile'],
      audience: RESOURCE_URL,
      issuer: CLERK_ISSUER,
      expiresAt: nowSec + 3600,
    });
    tokens.set('no-scope-tok', {
      kind: 'oauth_token',
      userId: testUserId,
      clientId: testClientId,
      scopes: [],
      audience: RESOURCE_URL,
      issuer: CLERK_ISSUER,
      expiresAt: nowSec + 3600,
    });

    const handlers = createAgentMemoryMcpRouteHandlers({
      authOptions: {
        resourceUrl: RESOURCE_URL,
        requiredScopes: ['profile'],
        discoverable: false,
        clerkClient: createTestClerkClient(tokens) as never,
      },
      recordDiagnostic: async () => undefined,
    });

    // 0. Unauthenticated GET and MCP handshake/list requests must return 401 with scope guidance
    const unauthGetRes = await handlers.GET(new Request(RESOURCE_URL, { method: 'GET' }));
    expect(unauthGetRes.status).toBe(401);
    expect(unauthGetRes.headers.get('www-authenticate')).toContain(
      'resource_metadata="https://agent-memory-jade.vercel.app/.well-known/oauth-protected-resource/mcp"'
    );
    expect(unauthGetRes.headers.get('www-authenticate')).toContain('scope="profile"');

    const unauthInitRes = await handlers.POST(
      new Request(RESOURCE_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'init-1',
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test-client', version: '1.0.0' },
          },
        }),
      })
    );
    expect(unauthInitRes.status).toBe(401);
    expect(unauthInitRes.headers.get('www-authenticate')).toContain('scope="profile"');

    // 1. Missing token on tools/call
    const missingRes = await handlers.POST(makeMcpCallRequest('get_task_context', {}));
    expect(missingRes.status).toBe(401);
    expect(missingRes.headers.get('www-authenticate')).toContain(
      'resource_metadata="https://agent-memory-jade.vercel.app/.well-known/oauth-protected-resource/mcp"'
    );
    expect(missingRes.headers.get('www-authenticate')).toContain('scope="profile"');

    // 2. Forged unverified JWT (must never be trusted)
    const forgedRes = await handlers.POST(makeMcpCallRequest('get_task_context', {}, forgedJwt));
    expect(forgedRes.status).toBe(401);
    expect(forgedRes.headers.get('www-authenticate')).toContain('error="invalid_token"');

    // 3. Expired token
    const expRes = await handlers.POST(makeMcpCallRequest('get_task_context', {}, 'expired-tok'));
    expect(expRes.status).toBe(401);

    // 4. Wrong audience token
    const audRes = await handlers.POST(makeMcpCallRequest('get_task_context', {}, 'wrong-aud-tok'));
    expect(audRes.status).toBe(401);

    // 5. Wrong issuer token
    const issRes = await handlers.POST(makeMcpCallRequest('get_task_context', {}, 'wrong-iss-tok'));
    expect(issRes.status).toBe(401);

    // 6. Session token rejected in place of OAuth access token
    const sessRes = await handlers.POST(makeMcpCallRequest('get_task_context', {}, 'session-tok'));
    expect(sessRes.status).toBe(401);

    // 7. Insufficient scope
    const scopeRes = await handlers.POST(makeMcpCallRequest('get_task_context', {}, 'no-scope-tok'));
    expect(scopeRes.status).toBe(403);
    expect(scopeRes.headers.get('www-authenticate')).toContain('error="insufficient_scope"');
  });

  it('allows authenticated tool calls, supports repeated & concurrent stateless HTTP calls, and enforces connection revocation', async () => {
    const tokens = new Map<string, TokenClaims>();
    const nowSec = Math.floor(Date.now() / 1000);
    const validToken = 'valid-clerk-oauth-token';
    tokens.set(validToken, {
      kind: 'oauth_token',
      userId: testUserId,
      clientId: testClientId,
      scopes: ['profile'],
      audience: RESOURCE_URL,
      issuer: CLERK_ISSUER,
      expiresAt: nowSec + 3600,
    });

    const handlers = createAgentMemoryMcpRouteHandlers({
      authOptions: {
        resourceUrl: RESOURCE_URL,
        requiredScopes: ['profile'],
        discoverable: false,
        clerkClient: createTestClerkClient(tokens) as never,
      },
    });

    // 0. Before any captures exist, get_task_context returns empty state (no sample project)
    const emptyCtxRes = await handlers.POST(makeMcpCallRequest('get_task_context', {}, validToken));
    expect(emptyCtxRes.status).toBe(200);
    const emptyParsed = await parseMcpToolJson(emptyCtxRes);
    expect(emptyParsed.data.project).toBeNull();

    // Seed a real project via handleCapturePost / ingestCaptureBatch
    const { ingestCaptureBatch } = await import('@/lib/workspace');
    const seeded = await ingestCaptureBatch(testUserId, {
      source: 'claude_code',
      sessionId: `oauth-sess-${testUserId}`,
      sessionEnded: true,
      project: {
        repoUrl: `https://github.com/test/oauth-project-${testUserId}.git`,
      },
      events: [
        {
          eventType: 'file_edit',
          filePath: 'lib/mcp.ts',
          content: 'Edited lib/mcp.ts during OAuth verification',
          dedupeKey: `oauth-edit-${testUserId}`,
        },
        {
          eventType: 'commit',
          content: 'commit 1234567: Enable auto-capture OAuth checks',
          dedupeKey: `oauth-commit-${testUserId}`,
        },
      ],
    });

    // 1. Authenticated retrieval returns project + whereYouStopped summary
    const ctxRes = await handlers.POST(makeMcpCallRequest('get_task_context', {}, validToken));
    expect(ctxRes.status).toBe(200);
    const ctxParsed = await parseMcpToolJson(ctxRes);
    expect(ctxParsed.isError).toBe(false);
    expect(ctxParsed.data.project.id).toBe(seeded.projectId);
    expect(ctxParsed.data.whereYouStopped.text).toContain('lib/mcp.ts');
    const projectId = ctxParsed.data.project.id as string;

    // 1b. list_projects_status & search_memory tools return project and captured file edit
    const listRes = await handlers.POST(makeMcpCallRequest('list_projects_status', {}, validToken));
    expect(listRes.status).toBe(200);
    const listParsed = await parseMcpToolJson(listRes);
    expect(listParsed.data.projects[0].whereYouStopped).toContain('lib/mcp.ts');

    const searchRes = await handlers.POST(
      makeMcpCallRequest('search_memory', { query: 'auto-capture' }, validToken)
    );
    expect(searchRes.status).toBe(200);
    const searchParsed = await parseMcpToolJson(searchRes);
    expect(searchParsed.data.matches.length).toBeGreaterThan(0);

    // Track created connection ID for cleanup
    const [conn] = await db
      .select()
      .from(agentConnections)
      .where(eq(agentConnections.userId, testUserId))
      .limit(1);
    expect(conn).toBeDefined();
    createdConnectionIds.push(conn.connectionId);

    // 2. Concurrent & repeated stateless HTTP tool calls
    const concurrentUpdates = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        handlers.POST(
          makeMcpCallRequest(
            'save_context_update',
            {
              updateId: `upd-concurrent-${n}`,
              projectId,
              kind: 'milestone',
              summary: `Concurrent milestone ${n}`,
            },
            validToken
          )
        )
      )
    );
    for (const r of concurrentUpdates) {
      expect(r.status).toBe(200);
      const parsed = await parseMcpToolJson(r);
      expect(parsed.isError).toBe(false);
      expect(parsed.data.status).toBe('confirmed');
    }

    // 3. Duplicate protection on repeated call
    const dupRes = await handlers.POST(
      makeMcpCallRequest(
        'save_context_update',
        {
          updateId: 'upd-concurrent-1',
          projectId,
          kind: 'milestone',
          summary: 'Concurrent milestone 1',
        },
        validToken
      )
    );
    const dupParsed = await parseMcpToolJson(dupRes);
    expect(dupParsed.data.deduplicated).toBe(true);

    // 4. Connection revocation blocks subsequent authenticated calls
    await revokeAgentConnection(testUserId, conn.connectionId);
    const afterRevokeRes = await handlers.POST(
      makeMcpCallRequest('get_task_context', { projectId }, validToken)
    );
    expect(afterRevokeRes.status).toBe(200);
    const afterRevokeParsed = await parseMcpToolJson(afterRevokeRes);
    expect(afterRevokeParsed.isError).toBe(true);
    expect(afterRevokeParsed.data.errorCode).toBe('REVOKED');
  });

  it('serves OAuth discovery and WWW-Authenticate challenge on standalone NeonWorkspaceMcpServer', async () => {
    const { NeonWorkspaceMcpServer } = await import('@/mcp/server');
    const srv = new NeonWorkspaceMcpServer({
      host: '127.0.0.1',
      port: 0,
      resourceUrl: RESOURCE_URL,
    });
    const mcpUrl = await srv.start();
    const baseUrl = mcpUrl.replace(/\/mcp$/, '');
    try {
      const prmRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
      expect(prmRes.status).toBe(200);
      const prm = (await prmRes.json()) as {
        resource: string;
        authorization_servers: string[];
      };
      expect(prm.resource).toBe(RESOURCE_URL);
      expect(prm.authorization_servers).toEqual([CLERK_ISSUER]);

      const unauthRes = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.headers.get('www-authenticate')).toContain(
        'resource_metadata="https://agent-memory-jade.vercel.app/.well-known/oauth-protected-resource/mcp"'
      );
    } finally {
      await srv.stop();
    }
  });
});
