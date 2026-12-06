import { auth } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
import { authenticateCaptureBearer } from '@/lib/authToken';
import { getPipelineStatus } from '@/lib/workspace';

export async function GET(req: Request) {
  let userId: string | null = null;
  const authHeader = req.headers.get('authorization');
  if (authHeader?.startsWith('Bearer ')) {
    const bearer = await authenticateCaptureBearer(authHeader);
    if (bearer.ok) userId = bearer.userId;
  } else {
    const session = await auth().catch(() => ({ userId: null }));
    userId = session.userId ?? null;
  }

  const status = await getPipelineStatus(userId);
  // Strip potentially identifying fields when called unauthenticated (returns numeric lag metadata only)
  if (!userId) {
    return NextResponse.json({
      projects: status.projects.map((p) => ({
        projectId: p.projectId,
        maxSeq: p.maxSeq,
        lag: p.lag,
        lastError: p.lastError,
        consumers: p.consumers,
      })),
    });
  }

  return NextResponse.json(status);
}
