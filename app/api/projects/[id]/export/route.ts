import { NextResponse } from 'next/server';
import { authenticateRequestOrClerk } from '@/lib/authToken';
import {
  exportProjectNdjson,
  WorkspaceForbiddenError,
  WorkspaceNotFoundError,
} from '@/lib/workspace';

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id: projectId } = await context.params;
  const authResult = await authenticateRequestOrClerk(req, 'mcp:read');
  if (!authResult.ok) {
    return NextResponse.json({ error: authResult.error }, { status: authResult.status });
  }

  try {
    const ndjson = await exportProjectNdjson(authResult.userId, projectId);
    return new Response(ndjson, {
      status: 200,
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Content-Disposition': `attachment; filename="agent-memory-${projectId}.ndjson"`,
      },
    });
  } catch (err) {
    if (err instanceof WorkspaceForbiddenError) {
      return NextResponse.json({ error: err.message }, { status: 403 });
    }
    if (err instanceof WorkspaceNotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Export failed' },
      { status: 500 }
    );
  }
}
