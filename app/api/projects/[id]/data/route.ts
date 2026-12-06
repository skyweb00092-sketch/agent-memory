import { NextResponse } from 'next/server';
import { authenticateRequestOrClerk } from '@/lib/authToken';
import {
  deleteProjectData,
  WorkspaceForbiddenError,
  WorkspaceNotFoundError,
} from '@/lib/workspace';

export async function DELETE(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id: projectId } = await context.params;
  const authResult = await authenticateRequestOrClerk(req);
  if (!authResult.ok) {
    return NextResponse.json({ error: authResult.error }, { status: authResult.status });
  }

  try {
    const res = await deleteProjectData(authResult.userId, projectId);
    return NextResponse.json(res);
  } catch (err) {
    if (err instanceof WorkspaceForbiddenError) {
      return NextResponse.json({ error: err.message }, { status: 403 });
    }
    if (err instanceof WorkspaceNotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Delete failed' },
      { status: 500 }
    );
  }
}
