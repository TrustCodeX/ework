// Webhooks in the Standard Webhooks format (https://www.standardwebhooks.com):
// headers webhook-id, webhook-timestamp and webhook-signature, where the
// signature is `v1,` + base64 HMAC-SHA256 over `id.timestamp.body` with the
// base64 key that follows `whsec_` in the secret.
//
// Deliveries leave from a server, so the target is checked twice: the URL when
// it is saved, and every resolved address at connection time, which also
// covers a hostname that later starts resolving to a private address.

import dns, { type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { hmacBase64, isoIn, newId, newWebhookSecret, nowIso } from './ids.ts';
import { track, type Services } from './services.ts';

export const EVENT_TYPES = [
  'task.received',
  'task.accepted',
  'task.declined',
  'task.completed',
  'task.reopened',
  'task.canceled',
  'task.commented',
  // When the sender does the work (ADR-0029): done and waiting, then confirmed or sent back.
  'task.executed',
  'task.confirmed',
  'task.contested',
] as const;
export type EventType = (typeof EVENT_TYPES)[number] | 'webhook.test';

export interface WebhookRow {
  id: string;
  account_id: string;
  url: string;
  events: string;
  secret: string;
  created_at: string;
  disabled_at: string | null;
}

export interface DeliveryRow {
  id: string;
  webhook_id: string;
  event_type: string;
  payload: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  response_status: number | null;
  error: string | null;
  next_attempt_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Seconds to wait before attempt n+1. Five attempts over about 36 minutes. */
const BACKOFF = [10, 60, 300, 1800];
const MAX_ATTEMPTS = BACKOFF.length + 1;

// ---------------------------------------------------------------- addresses

function ipv4ToNumber(ip: string): number {
  return ip.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
}

const V4_BLOCKED: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

export function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const value = ipv4ToNumber(address);
    return V4_BLOCKED.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return ((value & mask) >>> 0) === ((ipv4ToNumber(base) & mask) >>> 0);
    });
  }
  if (net.isIPv6(address)) {
    const lower = address.toLowerCase();
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    if (lower === '::' || lower === '::1') return true;
    const first = parseInt(lower.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
    if ((first & 0xff00) === 0xff00) return true; // multicast
    if (lower.startsWith('64:ff9b:')) return true; // NAT64 can reach IPv4 inside
    if (lower.startsWith('2001:db8:')) return true; // documentation
    return false;
  }
  return true;
}

/** Returns the normalized URL, or null when it may not be used as a target. */
export function checkWebhookUrl(raw: string, allowPrivate: boolean): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol !== 'https:' && !(allowPrivate && url.protocol === 'http:')) return null;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivate) {
    if (net.isIP(host) && isPrivateAddress(host)) return null;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) return null;
    if (!host.includes('.')) return null;
  }
  if (url.toString().length > 2000) return null;
  return url.toString();
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

function guardedLookup(hostname: string, options: dns.LookupOptions, callback: LookupCallback): void {
  dns.lookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err, '');
    const list = addresses as LookupAddress[];
    const blocked = list.find((a) => isPrivateAddress(a.address));
    if (blocked || list.length === 0) {
      return callback(Object.assign(new Error(`refusing to connect to ${blocked?.address ?? hostname}`), { code: 'EBLOCKED' }), '');
    }
    if (options.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}

// ---------------------------------------------------------------- signing

export function signatureFor(secret: string, id: string, timestamp: number, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return `v1,${hmacBase64(key, `${id}.${timestamp}.${body}`)}`;
}

// ---------------------------------------------------------------- endpoints

export function parseEvents(row: WebhookRow): string[] {
  try {
    const parsed = JSON.parse(row.events);
    return Array.isArray(parsed) ? parsed.map(String) : ['*'];
  } catch {
    return ['*'];
  }
}

export function createWebhook(s: Services, accountId: string, url: string, events: string[]): WebhookRow {
  const wanted = events.filter((e) => e === '*' || (EVENT_TYPES as readonly string[]).includes(e));
  const id = newId('wh');
  s.db.run(
    `INSERT INTO webhooks (id, account_id, url, events, secret, created_at)
     VALUES (:id, :account, :url, :events, :secret, :now)`,
    {
      id,
      account: accountId,
      url,
      events: JSON.stringify(wanted.length && !wanted.includes('*') ? wanted : ['*']),
      secret: newWebhookSecret(),
      now: nowIso(),
    },
  );
  return s.db.get<WebhookRow>(`SELECT * FROM webhooks WHERE id = :id`, { id })!;
}

export function listWebhooks(s: Services, accountId: string): WebhookRow[] {
  return s.db.all<WebhookRow>(
    `SELECT * FROM webhooks WHERE account_id = :account AND disabled_at IS NULL ORDER BY created_at`,
    { account: accountId },
  );
}

export function deleteWebhook(s: Services, accountId: string, id: string): boolean {
  return s.db.run(`DELETE FROM webhooks WHERE id = :id AND account_id = :account`, { id, account: accountId }) > 0;
}

export function recentDeliveries(s: Services, webhookId: string, limit = 15): DeliveryRow[] {
  return s.db.all<DeliveryRow>(
    `SELECT * FROM deliveries WHERE webhook_id = :id ORDER BY created_at DESC LIMIT :limit`,
    { id: webhookId, limit },
  );
}

export function serializeWebhook(row: WebhookRow, withSecret = false) {
  return {
    object: 'webhook',
    id: row.id,
    url: row.url,
    events: parseEvents(row),
    ...(withSecret ? { secret: row.secret } : {}),
    created_at: row.created_at,
  };
}

// ---------------------------------------------------------------- queue

function insertDelivery(s: Services, webhook: WebhookRow, type: EventType, data: unknown): void {
  const id = newId('msg');
  const now = nowIso();
  const payload = JSON.stringify({ type, timestamp: now, data });
  s.db.run(
    `INSERT INTO deliveries (id, webhook_id, event_type, payload, status, attempts, next_attempt_at, created_at, updated_at)
     VALUES (:id, :webhook, :type, :payload, 'pending', 0, :now, :now, :now)`,
    { id, webhook: webhook.id, type, payload, now },
  );
}

/** Queues `type` for every endpoint of the account that listens to it. */
export function emitWebhook(s: Services, accountId: string, type: EventType, data: unknown): number {
  let queued = 0;
  for (const webhook of listWebhooks(s, accountId)) {
    const events = parseEvents(webhook);
    if (type !== 'webhook.test' && !events.includes('*') && !events.includes(type)) continue;
    insertDelivery(s, webhook, type, data);
    queued++;
  }
  if (queued) s.kickWebhooks();
  return queued;
}

export function sendTestEvent(s: Services, accountId: string, webhookId: string): boolean {
  const webhook = s.db.get<WebhookRow>(`SELECT * FROM webhooks WHERE id = :id AND account_id = :account`, {
    id: webhookId,
    account: accountId,
  });
  if (!webhook) return false;
  insertDelivery(s, webhook, 'webhook.test', { message: 'This is a test event from e-work.', webhook_id: webhook.id });
  s.kickWebhooks();
  return true;
}

function post(
  target: string,
  headers: Record<string, string>,
  body: string,
  allowPrivate: boolean,
): Promise<{ status: number } | { error: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: { status: number } | { error: string }) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    const url = new URL(target);
    const client = url.protocol === 'https:' ? https : http;
    const request = client.request(
      url,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        timeout: 10_000,
        ...(allowPrivate ? {} : { lookup: guardedLookup as never }),
      },
      (response) => {
        response.resume();
        response.on('end', () => finish({ status: response.statusCode ?? 0 }));
        response.on('error', (err) => finish({ error: err.message }));
      },
    );
    request.on('timeout', () => request.destroy(new Error('timed out after 10 s')));
    request.on('error', (err) => finish({ error: err.message }));
    request.end(body);
  });
}

async function deliver(s: Services, delivery: DeliveryRow): Promise<void> {
  const webhook = s.db.get<WebhookRow>(`SELECT * FROM webhooks WHERE id = :id`, { id: delivery.webhook_id });
  if (!webhook || webhook.disabled_at) {
    s.db.run(`UPDATE deliveries SET status = 'failed', error = 'endpoint removed', updated_at = :now WHERE id = :id`, {
      id: delivery.id,
      now: nowIso(),
    });
    return;
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const headers = {
    'content-type': 'application/json',
    'user-agent': 'ework-poc-webhooks/1.0',
    'webhook-id': delivery.id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': signatureFor(webhook.secret, delivery.id, timestamp, delivery.payload),
  };
  const result = await post(webhook.url, headers, delivery.payload, s.config.allowPrivateWebhooks);
  const attempts = delivery.attempts + 1;
  const ok = 'status' in result && result.status >= 200 && result.status < 300;
  const exhausted = attempts >= MAX_ATTEMPTS;
  s.db.run(
    `UPDATE deliveries SET status = :status, attempts = :attempts, response_status = :code, error = :error,
       next_attempt_at = :next, updated_at = :now WHERE id = :id`,
    {
      id: delivery.id,
      status: ok ? 'delivered' : exhausted ? 'failed' : 'pending',
      attempts,
      code: 'status' in result ? result.status : null,
      error: 'error' in result ? result.error.slice(0, 300) : ok ? null : `HTTP ${'status' in result ? result.status : ''}`,
      next: ok || exhausted ? null : isoIn(BACKOFF[attempts - 1] * 1000),
      now: nowIso(),
    },
  );
}

/** One pass over the due queue. Claims rows first so overlapping passes do not double send. */
export async function processDueDeliveries(s: Services): Promise<number> {
  const due = s.db.all<DeliveryRow>(
    `SELECT * FROM deliveries WHERE status = 'pending' AND next_attempt_at <= :now ORDER BY next_attempt_at LIMIT 25`,
    { now: nowIso() },
  );
  const claimed = due.filter(
    (d) =>
      s.db.run(`UPDATE deliveries SET next_attempt_at = :later WHERE id = :id AND next_attempt_at = :seen`, {
        id: d.id,
        later: isoIn(120_000),
        seen: d.next_attempt_at,
      }) === 1,
  );
  await Promise.all(claimed.map((d) => deliver(s, d)));
  return claimed.length;
}

/** Starts the worker: a slow poll for retries plus an immediate pass on demand. */
export function startWebhookWorker(s: Services): () => void {
  let running = false;
  let again = false;
  const pass = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        await processDueDeliveries(s);
      } while (again);
    } catch (err) {
      console.error('[webhooks]', err);
    } finally {
      running = false;
    }
  };
  s.kickWebhooks = () => {
    track(s, pass());
  };
  const interval = setInterval(() => void pass(), 5_000);
  return () => clearInterval(interval);
}
