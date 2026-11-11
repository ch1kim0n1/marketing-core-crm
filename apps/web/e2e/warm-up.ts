// `next dev` compiles each route on its first visit, which can take longer than a test's timeout
// on a busy machine. Visit every route once before the specs run so they start from warm pages.
const ROUTES = ['/', '/workspace', '/pipeline', '/segments', '/campaigns', '/settings', '/ask', '/kit', '/login', '/imports/warm-up', '/readiness', '/connect/callback'];

export default async function warmUp(): Promise<void> {
  const base = `http://localhost:${process.env.PW_PORT ?? 4201}`;
  for (const route of ROUTES) {
    await fetch(base + route, { signal: AbortSignal.timeout(180_000) }).catch(() => undefined);
  }
}
