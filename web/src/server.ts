import { serve } from '@hono/node-server';
import { Agent, setGlobalDispatcher } from 'undici';
import { adoptEmailTasks, backfillIssuers, startBridgeWorker } from './bridge.ts';
import { createApp } from './app.ts';
import { loadConfig, siteDomain } from './config.ts';
import { housekeeping } from './housekeeping.ts';
import { createServices } from './services.ts';
import { resumeSandbox } from './tasks.ts';
import { startWebhookWorker } from './webhooks.ts';

// Outgoing connections stay open for 30 s instead of fetch's 4 s. The bridge
// talks to the e-work host every 15 to 30 s, so the connection is warm when a
// person acts; with the default, every action paid a new TLS connection to the
// host (150 to 430 ms, measured from the container on 2026-11-05).
setGlobalDispatcher(new Agent({ keepAliveTimeout: 30_000, keepAliveMaxTimeout: 120_000 }));

const config = loadConfig();
const s = createServices(config);

if (!config.smtpUrl) {
  console.warn('[mail] SMTP_URL is not set: e-mails are printed here instead of sent.');
}

const stopWebhooks = startWebhookWorker(s);
const stopBridge = startBridgeWorker(s);
backfillIssuers(s);
if (s.bridge) {
  console.log(`[bridge] issuing as ${s.bridge.client.handle}`);
  void adoptEmailTasks(s).then((n) => {
    if (n) console.log(`[bridge] adopted ${n} task(s) sent by e-mail to domains that run e-work`);
    s.kickBridge();
  });
} else {
  console.log('[bridge] gateway off: EWORK_BRIDGE_PROFILE is not set; people with their own e-work address still send and receive');
  s.kickBridge();
}
resumeSandbox(s);
housekeeping(s);
const sweep = setInterval(() => housekeeping(s), 3_600_000);

const app = createApp(s);
const server = serve({ fetch: app.fetch, port: config.port, hostname: '0.0.0.0' }, (info) => {
  console.log(`e-work ${config.version} on :${info.port}, public at ${config.publicUrl}, mail via ${s.mailer.kind}`);
  const site = siteDomain(config.publicUrl);
  if (site && site !== config.eworkAddressDomain) {
    console.warn(`[config] addresses are @${config.eworkAddressDomain} but this site is ${site}: check EWORK_ADDRESS_DOMAIN`);
  }
  // Counted, not listed: the single e-mails are people's, and the log is kept.
  const lock = config.addressLock;
  if (lock) {
    const domains = lock.domains.map((domain) => `@${domain}`).join(', ') || 'no domain';
    console.log(`[config] addresses @${config.eworkAddressDomain} only for e-mails ending in ${domains}, and ${lock.exceptions.length} single e-mail(s)`);
  }
});

function shutdown(signal: string) {
  console.log(`${signal}: shutting down`);
  stopWebhooks();
  stopBridge();
  clearInterval(sweep);
  for (const timer of s.timers) clearTimeout(timer);
  server.close(() => {
    s.db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
