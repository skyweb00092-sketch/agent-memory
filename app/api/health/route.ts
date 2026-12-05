import { sql } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { db } from '@/db';

export async function GET() {
  try {
    const start = performance.now();
    await db.execute(sql`SELECT 1`);
    const latencyMs = Math.round(performance.now() - start);

    return NextResponse.json({
      ok: true,
      services: {
        postgres: {
          status: 'connected',
          branch: process.env.NEON_BRANCH ?? 'unknown',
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
