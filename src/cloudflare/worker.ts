import APP_HTML from './app.html';
import { ICON_180_PNG, ICON_192_PNG, ICON_512_PNG, ICON_SVG } from './icons.js';
import { MANIFEST, SERVICE_WORKER } from './pwa.js';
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
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  // Token logos come only from DexScreener's and Jupiter's CDNs (the server filters URLs too).
  'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: https://*.dexscreener.com https://static.datapi.jup.ag; "
    + "connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const png = (b64: string) => {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new Response(bytes, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800' } });
};

/** Static app routes: the iPhone web app, its manifest, service worker and icons. */
function staticRoute(path: string): Response | undefined {
  switch (path) {
    case '/': case '/index.html':
      return new Response(APP_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...securityHeaders } });
    case '/manifest.webmanifest':
      return new Response(JSON.stringify(MANIFEST), { headers: { 'content-type': 'application/manifest+json', 'cache-control': 'public, max-age=3600' } });
    case '/sw.js':
      return new Response(SERVICE_WORKER, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'service-worker-allowed': '/' } });
    case '/apple-touch-icon.png': case '/apple-touch-icon-precomposed.png': return png(ICON_180_PNG);
    case '/icon-192.png': return png(ICON_192_PNG);
    case '/icon-512.png': return png(ICON_512_PNG);
    case '/icon.svg': case '/favicon.ico':
      return new Response(ICON_SVG, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=604800' } });
    case '/health': return new Response('ok');
  }
  return undefined;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const page = req.method === 'GET' ? staticRoute(url.pathname) : undefined;
    if (page) return page;
    // Public, reveals nothing secret: lets the app show setup steps until a token is configured.
    if (url.pathname === '/setup') return Response.json({ ready: tokenReady(env.DASHBOARD_TOKEN) }, { headers: { 'cache-control': 'no-store' } });
    if (!url.pathname.startsWith('/api/')) return new Response('not found', { status: 404 });

    // Every API call needs the dashboard token. No token configured = API disabled (fail closed).
    const token = env.DASHBOARD_TOKEN;
    if (!tokenReady(token)) return Response.json({ error: 'set a DASHBOARD_TOKEN secret (16+ chars) to enable the API', setup: true }, { status: 503 });
    const given = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!safeEqual(given, token)) return Response.json({ error: 'unauthorized' }, { status: 401 });

    const fwd = new Request(`https://trader${url.pathname}${url.search}`, req);
    fwd.headers.set('x-app-origin', url.origin);
    return trader(env).fetch(fwd);
  },

  /** Cron watchdog: wakes the Durable Object and makes sure its alarm loop is running. */
  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(trader(env).fetch('https://trader/ensure', { method: 'POST' }));
  },
};
