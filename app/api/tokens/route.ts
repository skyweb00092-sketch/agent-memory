import { auth } from '@clerk/nextjs/server';
import { desc, eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { db } from '@/db';
import { captureTokens, devices } from '@/db/schema';
import {
  issueCaptureToken,
  revokeCaptureTokenOrConnection,
  type CaptureScope,
} from '@/lib/authToken';

export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const [tokens, userDevices] = await Promise.all([
    db
      .select({
        id: captureTokens.id,
        connectionId: captureTokens.connectionId,
        tokenLast4: captureTokens.tokenLast4,
        scopes: captureTokens.scopes,
        deviceId: captureTokens.deviceId,
        createdAt: captureTokens.createdAt,
        lastUsedAt: captureTokens.lastUsedAt,
        revokedAt: captureTokens.revokedAt,
      })
      .from(captureTokens)
      .where(eq(captureTokens.userId, userId))
      .orderBy(desc(captureTokens.createdAt)),
    db
      .select()
      .from(devices)
      .where(eq(devices.userId, userId))
      .orderBy(desc(devices.lastSeenAt)),
  ]);

  return NextResponse.json({ tokens, devices: userDevices });
}

export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as {
    deviceName?: string;
    agentName?: string;
    scopes?: CaptureScope[];
  };

  const issued = await issueCaptureToken(userId, {
    deviceName: body.deviceName,
    agentName: body.agentName,
    scopes: body.scopes,
  });

  // Returned once on creation so user can save in ~/.agent-memory/credentials.json (0600)
  return NextResponse.json(
    {
      token: issued.token,
      tokenLast4: issued.tokenLast4,
      tokenId: issued.tokenId,
      connectionId: issued.connectionId,
      deviceId: issued.deviceId,
      scopes: issued.scopes,
    },
    { status: 201 }
  );
}

export async function DELETE(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as {
    connectionId?: string;
    tokenId?: string;
  };
  const revoked = await revokeCaptureTokenOrConnection(userId, body);
  if (!revoked) {
    return NextResponse.json({ error: 'Token or connection not found' }, { status: 404 });
  }
  return NextResponse.json({ ok: true, ...revoked });
}
