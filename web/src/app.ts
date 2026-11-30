import { Hono } from 'hono';
import { csrf } from 'hono/csrf';
import { HTTPException } from 'hono/http-exception';
import { createApi } from './api.ts';
import { STATIC } from './assets.ts';
import { serverTiming, SLOW_EWORK_MS, withSteps, type Step } from './ework/timing.ts';
import { createMcp } from './mcp.ts';
import type { Services } from './services.ts';
import { registerApp } from './web/app.ts';
import { registerBoard } from './web/board.ts';
import { registerDevelopers } from './web/developers.ts';
import { registerDocs } from './web/docs.ts';
import { registerNotifications } from './web/notifications.ts';
import type { WebEnv } from './web/layout.ts';
import { registerPublic } from './web/public.ts';
import { webContext } from './web/util.ts';

export function createApp(s: Services): Hono {
  const app = new Hono();

  // What a request waited on e-work hosts: a Server-Timing header for the
  // browser devtools, and a log line when the wait was long.
  app.use('*', async (c, next) => {
    const steps: Step[] = [];
    await withSteps(steps, next);
    if (!steps.length) return;
    c.res.headers.set('Server-Timing', serverTiming(steps));
    // Every write that went through e-work is logged, so its latency has a
    // record over time; a read only when it was slow, since every list page
    // syncs with the host.
    const waited = steps.reduce((sum, step) => sum + step.ms, 0);
    if (c.req.method !== 'GET' || waited >= SLOW_EWORK_MS) {
      const detail = steps.map((step) => `${step.label} ${step.ms} ms`).join(', ');
      console.log(`[ework] ${c.req.method} ${c.req.path} waited ${waited} ms on e-work: ${detail}`);
    }
  });

  // One public address. A request that reaches an older name of this server
  // goes to the same path there: a single origin is what cookies and the CSRF
  // check expect, and what links in e-mails point to.
  const canonical = new URL(s.config.publicUrl);
  app.use('*', async (c, next) => {
    const url = new URL(c.req.url);
    if (!s.config.aliasHosts.includes(url.host.toLowerCase())) return next();
    return c.redirect(`${canonical.origin}${url.pathname}${url.search}`, 308);
  });

  app.get('/healthz', (c) => c.json({ status: 'ok' }));
  app.get('/readyz', (c) => {
    const database = s.db.ping();
    // In production nobody can sign in without outbound e-mail, so that counts as not ready.
    const mail = !s.config.production || s.mailer.kind === 'smtp';
    const ready = database && mail;
    return c.json({ status: ready ? 'ok' : 'unavailable', checks: { database, mail: s.mailer.kind } }, ready ? 200 : 503);
  });

  app.get('/static/:file', (c) => {
    const file = STATIC.get(c.req.param('file'));
    if (!file) return c.text('Not found', 404);
    return c.body(new Uint8Array(file.body), 200, { 'content-type': file.type, 'cache-control': 'public, max-age=31536000, immutable' });
  });
  app.get('/robots.txt', (c) => c.text('User-agent: *\nAllow: /$\nAllow: /docs\nAllow: /llms.txt\nDisallow: /\n'));

  app.route('/v1', createApi(s));
  app.route('/mcp', createMcp(s));

  const web = new Hono<WebEnv>();
  web.use('*', csrf({ origin: [new URL(s.config.publicUrl).origin], secFetchSite: 'same-origin' }));
  web.use('*', webContext(s));
  registerPublic(web, s);
  registerApp(web, s);
  registerBoard(web, s);
  registerNotifications(web, s);
  registerDevelopers(web, s);
  registerDocs(web, s);
  app.route('/', web);

  app.notFound((c) =>
    c.html(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Not found · e-work</title><link rel="stylesheet" href="/static/style.css"><main class="narrow card"><h1>404</h1><p>Not found. <a href="/">e-work</a></p></main>`,
      404,
    ),
  );
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    console.error('[app]', error);
    return c.text('Something went wrong.', 500);
  });
  return app;
}
