import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Development only: asks the local mock OIDC issuer for a client-credentials
// token. The issuer sets sub to the client_id, which matches the seeded owner
// principal `seed-owner-tenant-a`. This route must never run in production.
export async function GET() {
  if (process.env.NODE_ENV !== 'development') {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  const issuer = process.env.OIDC_ISSUER ?? 'http://localhost:58080/default';
  const audience = process.env.OIDC_AUDIENCE ?? 'bc-dev';
  const subject = process.env.DEV_OIDC_SUBJECT ?? 'seed-owner-tenant-a';
  try {
    const response = await fetch(`${issuer}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: subject,
        audience,
      }),
    });
    if (!response.ok) {
      return NextResponse.json({ error: 'issuer_unavailable' }, { status: 502 });
    }
    const body = (await response.json()) as { access_token?: string };
    if (!body.access_token) {
      return NextResponse.json({ error: 'no_token' }, { status: 502 });
    }
    return NextResponse.json({
      token: body.access_token,
      workspace_id:
        process.env.DEV_WORKSPACE_ID ?? process.env.NEXT_PUBLIC_WORKSPACE_ID ?? null,
    });
  } catch {
    return NextResponse.json({ error: 'issuer_unavailable' }, { status: 502 });
  }
}
