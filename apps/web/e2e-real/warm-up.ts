// `next dev` compiles each route on its first visit, which can outlast a click timeout when the machine is
// busy. Visit the routes the journey uses once before the specs start (same idea as e2e/warm-up.ts).
const ROUTES = ['/login', '/', '/workspace', '/pipeline', '/settings', '/auth/callback'];

export default async function warmUp(): Promise<void> {
  const base = `http://localhost:${process.env.PW_REAL_WEB_PORT ?? 4301}`;
  for (const route of ROUTES) {
    await fetch(base + route, { signal: AbortSignal.timeout(180_000) }).catch(() => undefined);
  }
}
