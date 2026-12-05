import { auth } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
import { authorizeAgentConnection, revokeAgentConnection } from '@/lib/workspace';

export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { agentName?: string };
  const result = await authorizeAgentConnection(userId, body.agentName ?? 'coding-agent');
  // Never expose internalSessionToken in UI responses (no copyable keys for users).
  return NextResponse.json({
    connection: result.connection,
    notice: 'Agent connection registered. Token bound internally without exposing copyable keys.',
  });
}

export async function DELETE(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const body = (await req.json()) as { connectionId?: string };
  if (!body.connectionId) {
    return NextResponse.json({ error: 'connectionId is required' }, { status: 400 });
  }
  const revoked = await revokeAgentConnection(userId, body.connectionId);
  return NextResponse.json({ connection: revoked });
}
