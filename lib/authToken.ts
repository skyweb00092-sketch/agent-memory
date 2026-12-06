import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { auth } from '@clerk/nextjs/server';
import { and, eq, gt } from 'drizzle-orm';
import { db } from '@/db';
import {
  agentConnections,
  captureTokens,
  deviceAuthCodes,
  devices,
} from '@/db/schema';

export type CaptureScope = 'capture:write' | 'mcp:read';

export function hashSecret(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function generateUserCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(8);
  let raw = '';
  for (let i = 0; i < 8; i++) {
    raw += alphabet[bytes[i] % alphabet.length];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export async function issueCaptureToken(
  userId: string,
  input: {
    agentName?: string;
    deviceName?: string;
    platform?: string;
    scopes?: CaptureScope[];
  }
): Promise<{
  token: string;
  tokenLast4: string;
  tokenId: string;
  connectionId: string;
  deviceId: string;
  scopes: CaptureScope[];
}> {
  const rawToken = `amc_${randomBytes(32).toString('base64url')}`;
  const tokenHash = hashSecret(rawToken);
  const tokenLast4 = rawToken.slice(-4);
  const tokenId = `ctok-${randomUUID().slice(0, 10)}`;
  const connectionId = `conn-${randomUUID().slice(0, 10)}`;
  const deviceId = `dev-${randomUUID().slice(0, 10)}`;
  const scopes: CaptureScope[] = input.scopes?.length
    ? input.scopes
    : ['capture:write', 'mcp:read'];

  const deviceName = input.deviceName?.trim() || 'linux-devbox';
  const agentName = input.agentName?.trim() || `Devbox Collector (${deviceName})`;

  await db.transaction(async (tx) => {
    await tx.insert(devices).values({
      id: deviceId,
      userId,
      name: deviceName,
      platform: input.platform?.trim() || 'linux',
      lastSeenAt: new Date(),
    });

    await tx.insert(agentConnections).values({
      connectionId,
      userId,
      agentName,
      tokenHash,
      status: 'active',
    });

    await tx.insert(captureTokens).values({
      id: tokenId,
      userId,
      connectionId,
      tokenHash,
      tokenLast4,
      scopes,
      deviceId,
    });
  });

  return {
    token: rawToken,
    tokenLast4,
    tokenId,
    connectionId,
    deviceId,
    scopes,
  };
}

export async function revokeCaptureTokenOrConnection(
  userId: string,
  target: { connectionId?: string; tokenId?: string }
): Promise<{ connectionId: string; revokedAt: string } | null> {
  const now = new Date();
  let connId = target.connectionId;

  if (!connId && target.tokenId) {
    const [tok] = await db
      .select()
      .from(captureTokens)
      .where(and(eq(captureTokens.id, target.tokenId), eq(captureTokens.userId, userId)))
      .limit(1);
    if (!tok) return null;
    connId = tok.connectionId;
  }
  if (!connId) return null;

  const [updatedConn] = await db
    .update(agentConnections)
    .set({ status: 'revoked', revokedAt: now })
    .where(and(eq(agentConnections.connectionId, connId), eq(agentConnections.userId, userId)))
    .returning();

  if (!updatedConn) return null;

  await db
    .update(captureTokens)
    .set({ revokedAt: now })
    .where(and(eq(captureTokens.connectionId, connId), eq(captureTokens.userId, userId)));

  return {
    connectionId: updatedConn.connectionId,
    revokedAt: now.toISOString(),
  };
}

export async function authenticateCaptureBearer(
  authHeader: string | null | undefined,
  requiredScope?: CaptureScope
): Promise<
  | {
      ok: true;
      userId: string;
      connectionId: string;
      deviceId: string | null;
      scopes: string[];
      tokenId: string;
    }
  | {
      ok: false;
      reason: 'unauthorized' | 'revoked' | 'forbidden';
      connectionId?: string;
    }
> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { ok: false, reason: 'unauthorized' };
  }
  const rawToken = authHeader.slice('Bearer '.length).trim();
  if (!rawToken) {
    return { ok: false, reason: 'unauthorized' };
  }

  const tokenHash = hashSecret(rawToken);

  const [tokRow] = await db
    .select({
      tokenId: captureTokens.id,
      userId: captureTokens.userId,
      connectionId: captureTokens.connectionId,
      deviceId: captureTokens.deviceId,
      scopes: captureTokens.scopes,
      tokenRevokedAt: captureTokens.revokedAt,
      connStatus: agentConnections.status,
    })
    .from(captureTokens)
    .innerJoin(
      agentConnections,
      eq(agentConnections.connectionId, captureTokens.connectionId)
    )
    .where(eq(captureTokens.tokenHash, tokenHash))
    .limit(1);

  if (!tokRow) {
    // Fallback check against legacy agent_connections direct tokens
    const [legacy] = await db
      .select()
      .from(agentConnections)
      .where(eq(agentConnections.tokenHash, tokenHash))
      .limit(1);

    if (!legacy) {
      return { ok: false, reason: 'unauthorized' };
    }
    if (legacy.status === 'revoked') {
      return { ok: false, reason: 'revoked', connectionId: legacy.connectionId };
    }
    return {
      ok: true,
      userId: legacy.userId,
      connectionId: legacy.connectionId,
      deviceId: null,
      scopes: ['capture:write', 'mcp:read'],
      tokenId: legacy.connectionId,
    };
  }

  if (tokRow.tokenRevokedAt || tokRow.connStatus === 'revoked') {
    return { ok: false, reason: 'revoked', connectionId: tokRow.connectionId };
  }

  if (requiredScope && !tokRow.scopes.includes(requiredScope)) {
    return { ok: false, reason: 'forbidden', connectionId: tokRow.connectionId };
  }

  const now = new Date();
  await db
    .update(captureTokens)
    .set({ lastUsedAt: now })
    .where(eq(captureTokens.id, tokRow.tokenId));

  if (tokRow.deviceId) {
    await db
      .update(devices)
      .set({ lastSeenAt: now })
      .where(eq(devices.id, tokRow.deviceId));
  }

  return {
    ok: true,
    userId: tokRow.userId,
    connectionId: tokRow.connectionId,
    deviceId: tokRow.deviceId,
    scopes: tokRow.scopes,
    tokenId: tokRow.tokenId,
  };
}

export async function authenticateRequestOrClerk(
  req: Request,
  requiredScope?: CaptureScope
): Promise<
  | { ok: true; userId: string; connectionId?: string; deviceId?: string | null; via: 'token' | 'clerk' }
  | { ok: false; status: number; error: string }
> {
  const authHeader = req.headers.get('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearer = await authenticateCaptureBearer(authHeader, requiredScope);
    if (!bearer.ok) {
      return {
        ok: false,
        status: bearer.reason === 'forbidden' ? 403 : 401,
        error:
          bearer.reason === 'revoked'
            ? 'Token or connection revoked'
            : bearer.reason === 'forbidden'
              ? 'Insufficient token scope'
              : 'Invalid bearer token',
      };
    }
    return {
      ok: true,
      userId: bearer.userId,
      connectionId: bearer.connectionId,
      deviceId: bearer.deviceId,
      via: 'token',
    };
  }

  const { userId } = await auth();
  if (!userId) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }
  return { ok: true, userId, via: 'clerk' };
}

export async function createDeviceAuthCode(input: {
  deviceName?: string;
  scopes?: CaptureScope[];
}) {
  const deviceCode = randomBytes(24).toString('base64url');
  const deviceCodeHash = hashSecret(deviceCode);
  const userCode = generateUserCode();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  const scopes: CaptureScope[] = input.scopes?.length
    ? input.scopes
    : ['capture:write', 'mcp:read'];

  await db.insert(deviceAuthCodes).values({
    deviceCodeHash,
    userCode,
    deviceName: input.deviceName?.trim() || 'linux-devbox',
    scopes,
    status: 'pending',
    expiresAt,
  });

  return {
    deviceCode,
    userCode,
    expiresIn: 600,
    interval: 3,
  };
}

export async function approveDeviceAuthCode(userId: string, userCode: string) {
  const cleanCode = userCode.trim().toUpperCase();
  const [updated] = await db
    .update(deviceAuthCodes)
    .set({
      status: 'approved',
      userId,
    })
    .where(
      and(
        eq(deviceAuthCodes.userCode, cleanCode),
        eq(deviceAuthCodes.status, 'pending'),
        gt(deviceAuthCodes.expiresAt, new Date())
      )
    )
    .returning();

  if (!updated) {
    return { ok: false as const, error: 'Device code not found, already used, or expired' };
  }

  return {
    ok: true as const,
    deviceName: updated.deviceName,
  };
}

export async function pollDeviceAuthToken(deviceCode: string) {
  const hash = hashSecret(deviceCode.trim());
  const now = new Date();

  const [consumed] = await db
    .update(deviceAuthCodes)
    .set({ status: 'consumed' })
    .where(
      and(
        eq(deviceAuthCodes.deviceCodeHash, hash),
        eq(deviceAuthCodes.status, 'approved'),
        gt(deviceAuthCodes.expiresAt, now)
      )
    )
    .returning();

  if (consumed && consumed.userId) {
    const issued = await issueCaptureToken(consumed.userId, {
      deviceName: consumed.deviceName,
      agentName: `amc (${consumed.deviceName})`,
      scopes: (consumed.scopes as CaptureScope[]) ?? ['capture:write', 'mcp:read'],
    });
    return {
      status: 'approved' as const,
      token: issued.token,
      tokenLast4: issued.tokenLast4,
      connectionId: issued.connectionId,
      scopes: issued.scopes,
    };
  }

  const [row] = await db
    .select()
    .from(deviceAuthCodes)
    .where(eq(deviceAuthCodes.deviceCodeHash, hash))
    .limit(1);

  if (!row) {
    return { status: 'invalid' as const };
  }
  if (row.expiresAt.getTime() <= Date.now()) {
    return { status: 'expired' as const };
  }
  if (row.status === 'pending') {
    return { status: 'authorization_pending' as const };
  }
  return { status: 'invalid' as const };
}
