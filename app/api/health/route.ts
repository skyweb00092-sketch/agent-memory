import { sql } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { db } from '@/db';

export async function GET() {
  try {
    const start = performance.now();
    await db.execute(sql`SELECT 1`);
    const latencyMs = Math.round(performance.now() - start);
    const branch = process.env.NEON_BRANCH ?? 'unknown';

    return NextResponse.json({
      ok: true,
      database: {
        status: 'connected',
        branch,
        latencyMs,
      },
      services: {
        postgres: {
          status: 'connected',
          branch,
          latencyMs,
        },
        clerk: {
          publishableKeyConfigured: Boolean(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY),
          secretKeyConfigured: Boolean(process.env.CLERK_SECRET_KEY),
        },
      },
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : 'Database connection check failed',
      },
      { status: 500 }
    );
  }
}
