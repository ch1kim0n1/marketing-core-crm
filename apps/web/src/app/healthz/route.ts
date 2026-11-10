import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

// Liveness probe for the host platform. No data, no auth.
export function GET() {
  return NextResponse.json({ status: 'ok' });
}
