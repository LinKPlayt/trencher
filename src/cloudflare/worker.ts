import { DASHBOARD_HTML } from './dashboard.js';
import type { Env, ExecutionContext, ScheduledController } from './types.js';

export { TraderAgent } from './agent.js';

/** Constant-time string comparison for the bearer token. */
function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

/** A usable token: set, long enough, and not a placeholder from an example file. */
function tokenReady(token: string | undefined): token is string {
  return !!token && token.length >= 16 && !/change[_-]?me|replace|example|your[_-]?token/i.test(token);
}

const trader = (env: Env) => env.TRADER.get(env.TRADER.idFromName('main'));

const securityHeaders = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
};

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return new Response(DASHBOARD_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', ...securityHeaders } });
    }
    if (url.pathname === '/health') return new Response('ok');
    // Public, reveals nothing secret: lets the dashboard show setup steps until a token is configured.
    if (url.pathname === '/setup') return Response.json({ ready: tokenReady(env.DASHBOARD_TOKEN) }, { headers: { 'cache-control': 'no-store' } });
    if (!url.pathname.startsWith('/api/')) return new Response('not found', { status: 404 });

    // Every API call needs the dashboard token. No token configured = API disabled (fail closed).
    const token = env.DASHBOARD_TOKEN;
    if (!tokenReady(token)) return Response.json({ error: 'set a DASHBOARD_TOKEN secret (16+ chars) to enable the API', setup: true }, { status: 503 });
    const given = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!safeEqual(given, token)) return Response.json({ error: 'unauthorized' }, { status: 401 });

    return trader(env).fetch(new Request(`https://trader${url.pathname}${url.search}`, req));
  },

  /** Cron watchdog: wakes the Durable Object and makes sure its alarm loop is running. */
  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(trader(env).fetch('https://trader/ensure', { method: 'POST' }));
  },
};
