import { auth } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
import { authorizeAgentConnection } from '@/lib/workspace';

export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as { agentName?: string };
  const agentName = body.agentName?.trim() || 'agent-memory-collector';
  const result = await authorizeAgentConnection(userId, agentName);

  return NextResponse.json({
    connectionId: result.connection.connectionId,
    token: result.internalSessionToken,
    agentName: result.connection.agentName,
  });
}
