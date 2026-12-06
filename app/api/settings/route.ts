import { and, eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { db } from '@/db';
import { projects } from '@/db/schema';
import { authenticateRequestOrClerk } from '@/lib/authToken';
import { estimateAiExtractorCost } from '@/lib/extract/aiExtractor';
import { DAILY_LIMITS, getUserDailyUsage } from '@/lib/usage';

export async function GET(req: Request) {
  const authResult = await authenticateRequestOrClerk(req, 'mcp:read');
  if (!authResult.ok) {
    return NextResponse.json({ error: authResult.error }, { status: authResult.status });
  }

  const [usage, userProjects] = await Promise.all([
    getUserDailyUsage(authResult.userId),
    db
      .select({
        id: projects.id,
        name: projects.name,
        captureEnabled: projects.captureEnabled,
        captureSubagents: projects.captureSubagents,
        aiExtractorEnabled: projects.aiExtractorEnabled,
        defaultBranch: projects.defaultBranch,
        taskPrefix: projects.taskPrefix,
      })
      .from(projects)
      .where(eq(projects.userId, authResult.userId)),
  ]);

  return NextResponse.json({
    ai_extractor_enabled: false,
    ai_extractor_cost_estimate: estimateAiExtractorCost(),
    daily_caps: DAILY_LIMITS,
    usage,
    projects: userProjects,
  });
}

export async function PATCH(req: Request) {
  const authResult = await authenticateRequestOrClerk(req);
  if (!authResult.ok) {
    return NextResponse.json({ error: authResult.error }, { status: authResult.status });
  }

  const body = (await req.json().catch(() => ({}))) as {
    projectId?: string;
    captureEnabled?: boolean;
    captureSubagents?: boolean;
    defaultBranch?: string;
    taskPrefix?: string;
    aiExtractorEnabled?: boolean;
  };

  if (body.aiExtractorEnabled === true) {
    return NextResponse.json(
      {
        error: 'AI extractor cannot be enabled without explicit paid-tier approval ($0 budget policy).',
        ai_extractor_enabled: false,
        cost_estimate: estimateAiExtractorCost(),
      },
      { status: 400 }
    );
  }

  if (!body.projectId) {
    return NextResponse.json({ error: 'projectId is required' }, { status: 400 });
  }

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (typeof body.captureEnabled === 'boolean') updates.captureEnabled = body.captureEnabled;
  if (typeof body.captureSubagents === 'boolean') updates.captureSubagents = body.captureSubagents;
  if (typeof body.defaultBranch === 'string' && body.defaultBranch.trim()) {
    updates.defaultBranch = body.defaultBranch.trim();
  }
  if (typeof body.taskPrefix === 'string' && body.taskPrefix.trim()) {
    updates.taskPrefix = body.taskPrefix.trim().toUpperCase().slice(0, 6);
  }

  const [updated] = await db
    .update(projects)
    .set(updates)
    .where(and(eq(projects.id, body.projectId), eq(projects.userId, authResult.userId)))
    .returning();

  if (!updated) {
    return NextResponse.json({ error: 'Project not found' }, { status: 404 });
  }

  return NextResponse.json({
    ai_extractor_enabled: false,
    project: updated,
  });
}
