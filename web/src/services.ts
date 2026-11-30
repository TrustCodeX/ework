import { join } from 'node:path';
import type { Bridge } from './bridge.ts';
import type { Config } from './config.ts';
import { EworkClient, makeDiscovery, type Discover } from './ework/client.ts';
import { Db } from './db.ts';
import { newId, nowIso } from './ids.ts';
import { consoleMailer, smtpMailer, type Mailer, type OutgoingMail } from './mail.ts';
import { Notifier } from './notifications.ts';
import { RateLimiter } from './ratelimit.ts';
import { Waiters } from './waiters.ts';

export interface Services {
  config: Config;
  db: Db;
  mailer: Mailer;
  limits: RateLimiter;
  waiters: Waiters;
  /** Notifications as they happen, for the pages and agents listening over SSE. */
  notifier: Notifier;
  /** Timers for simulated recipients, so tests and shutdown can clear them. */
  timers: Set<NodeJS.Timeout>;
  /** In-flight background work (e-mails, webhook rounds). Tests await it. */
  pending: Set<Promise<unknown>>;
  /** Set by the webhook worker: asks it to look at the queue now. */
  kickWebhooks: () => void;
  /** e-work discovery, cached. */
  discover: Discover;
  /** The e-work bridge, when an organization identity is configured. */
  bridge: Bridge | null;
  /** Set by the bridge worker: asks it to run a pass now. */
  kickBridge: () => void;
  /** e-work clients per account and device, so sessions are reused. */
  clients: Map<string, EworkClient>;
}

export function createServices(config: Config, overrides: Partial<Pick<Services, 'db' | 'mailer'>> = {}): Services {
  const db = overrides.db ?? new Db(join(config.dataDir, 'ework.db'));
  const mailer = overrides.mailer ?? (config.smtpUrl ? smtpMailer(config.smtpUrl, config.mailFrom) : consoleMailer());
  const discover = makeDiscovery(config.discoveryOverrides);
  return {
    config,
    db,
    mailer,
    limits: new RateLimiter(),
    waiters: new Waiters(),
    notifier: new Notifier(),
    timers: new Set(),
    pending: new Set(),
    kickWebhooks: () => {},
    discover,
    bridge: config.bridgeProfile
      ? { client: new EworkClient({ ...config.bridgeProfile, actor_class: 'system' }, discover), name: config.bridgeName }
      : null,
    kickBridge: () => {},
    clients: new Map(),
  };
}

export function track<T>(s: Services, work: Promise<T>): Promise<T> {
  s.pending.add(work);
  work.finally(() => s.pending.delete(work)).catch(() => {});
  return work;
}

/** Waits until background work settles, including work started while waiting. */
export async function settle(s: Services): Promise<void> {
  while (s.pending.size > 0) await Promise.allSettled([...s.pending]);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends in the background with a short retry. The row is written first, so
 * throttling sees an e-mail as soon as it is decided, not once it is delivered.
 */
export function queueMail(s: Services, kind: string, ref: string | null, mail: OutgoingMail): void {
  const id = newId('eml');
  s.db.run(
    `INSERT INTO emails (id, to_email, kind, ref, status, created_at) VALUES (:id, :to, :kind, :ref, 'queued', :now)`,
    { id, to: mail.to, kind, ref, now: nowIso() },
  );
  const work = (async () => {
    let error: string | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await s.mailer.send(mail);
        error = null;
        break;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        if (attempt < 2) await sleep(1500 * 2 ** attempt);
      }
    }
    s.db.run(`UPDATE emails SET status = :status, error = :error WHERE id = :id`, {
      id,
      status: error ? 'failed' : 'sent',
      error,
    });
    if (error) console.error(`[mail] ${kind} to ${mail.to} failed: ${error}`);
  })();
  track(s, work);
}

/** How many e-mails of a kind went to an address (optionally about `ref`) recently. */
export function recentMails(s: Services, to: string, kind: string, sinceMs: number, ref?: string): number {
  const since = new Date(Date.now() - sinceMs).toISOString();
  const row = s.db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM emails WHERE to_email = :to AND kind = :kind AND created_at > :since
       AND (:ref IS NULL OR ref = :ref) AND status != 'failed'`,
    { to, kind, since, ref: ref ?? null },
  );
  return row?.n ?? 0;
}
