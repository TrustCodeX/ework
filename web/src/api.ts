// REST API, version 1. Bearer API keys, JSON in and out, one shape for errors.

import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  apiKeyAccount,
  bearer,
  createApiKey,
  ensureAccount,
  startLogin,
  verifyLoginByEmail,
  type ApiKeyRow,
} from './auth.ts';
import { act, allowRequest, comment, ignoreRequest, pendingRequests, routeFor, syncAccount, type RequestRow } from './bridge.ts';
import { fullAccount, hasIdentity } from './identity.ts';
import { CODE_TTL_S, confirmDevice, requestDevice } from './custody.ts';
import { nowIso, sha256 } from './ids.ts';
import { isLocale } from './i18n.ts';
import { apiPayload, unreadCount } from './notifications.ts';
import type { Services } from './services.ts';
import {
  ACTIONS,
  allowSender,
  blockSender,
  COMMENT_MAX,
  createTask,
  cursorOf,
  forgetSender,
  inboxCounts,
  listContacts,
  listInbox,
  listSent,
  markSeen,
  normalizeEmail,
  serializeTask,
  STATUSES,
  TaskError,
  visibleTask,
  waitForTask,
  type Account,
  type ActionName,
  type Actor,
  type InboxView,
  type SentView,
  type Status,
} from './tasks.ts';
import { checkWebhookUrl, createWebhook, deleteWebhook, listWebhooks, serializeWebhook } from './webhooks.ts';
import { notificationStream } from './web/notifications.ts';

type ApiEnv = { Variables: { account: Account; apiKey: ApiKeyRow; actor: Actor } };

/**
 * The largest request body, sized by the longest comment. An encoder that
 * escapes everything outside ASCII, as Python's `json.dumps` does by default,
 * writes six bytes per character (`\u00e3` for an `ã`), so a comment at its
 * limit takes 384 KiB, and the rest of a request fits in what is left.
 */
export const BODY_MAX = 8 * COMMENT_MAX;

const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, idempotency-key, mcp-protocol-version, mcp-session-id',
  'access-control-expose-headers': 'ratelimit-limit, ratelimit-remaining, ratelimit-reset, idempotent-replayed',
  'access-control-max-age': '600',
};

export function clientIp(c: Context): string {
  return c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'local';
}

export function apiError(
  s: Services,
  c: Context,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): Response {
  return c.json({ error: { code, message, ...extra, docs: `${s.config.publicUrl}/docs#errors` } }, status as 400);
}

function fromError(s: Services, c: Context, error: unknown): Response {
  if (error instanceof TaskError) {
    const field = error.code === 'validation_error' ? { field: error.reason } : {};
    return apiError(s, c, error.status, error.code, error.message, field);
  }
  console.error('[api]', error);
  return apiError(s, c, 500, 'internal_error', 'Something went wrong on our side.');
}

/**
 * The custody endpoints answer the e-work app, which reads `error.code` and
 * the numbers next to it (`attemptsLeft`, `retryAfter`), and the `retry-after`
 * header on a 429.
 */
function custodyError(s: Services, c: Context, error: unknown): Response {
  if (!(error instanceof TaskError)) return fromError(s, c, error);
  if (error.status === 429) c.header('retry-after', String(error.params.retryAfter ?? 60));
  const extra = error.code === 'validation_error' ? { field: error.reason } : error.code === 'ework_error' ? {} : error.params;
  return apiError(s, c, error.status, error.code, error.message, extra);
}

async function readJson(s: Services, c: Context): Promise<Record<string, unknown> | Response> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  return apiError(s, c, 400, 'invalid_json', 'The body must be a JSON object.');
}

function limitParam(value: string | undefined): number {
  const n = Number(value ?? 20);
  return Number.isFinite(n) ? Math.min(100, Math.max(1, Math.floor(n))) : 20;
}

export function logRequest(s: Services, accountId: string, keyName: string | null, method: string, path: string, status: number, ms: number): void {
  s.db.run(
    `INSERT INTO request_logs (account_id, key_name, method, path, status, duration_ms, created_at)
     VALUES (:account, :key, :method, :path, :status, :ms, :now)`,
    { account: accountId, key: keyName, method, path: path.slice(0, 200), status, ms, now: nowIso() },
  );
  s.db.run(
    `DELETE FROM request_logs WHERE account_id = :account AND id <= (
       SELECT id FROM request_logs WHERE account_id = :account ORDER BY id DESC LIMIT 1 OFFSET 100)`,
    { account: accountId },
  );
}

/** Resolves an API key, applies the rate limit and sets the headers. Null when refused. */
export function authenticate(
  s: Services,
  c: Context,
): { account: Account; apiKey: ApiKeyRow; actor: Actor } | Response {
  const key = bearer(c.req.header('authorization'));
  const found = key ? apiKeyAccount(s, key) : null;
  if (!found) {
    c.header('www-authenticate', 'Bearer realm="e-work"');
    return apiError(
      s,
      c,
      401,
      'unauthorized',
      `Missing or invalid API key. Send "Authorization: Bearer ew_...". Create a key at ${s.config.publicUrl}/api-keys.`,
    );
  }
  const verdict = s.limits.take(`api:${found.apiKey.id}`, 10, 20);
  c.header('ratelimit-limit', String(verdict.limit));
  c.header('ratelimit-remaining', String(verdict.remaining));
  c.header('ratelimit-reset', String(verdict.reset));
  if (!verdict.ok) return apiError(s, c, 429, 'rate_limited', 'Too many requests. The limit is 10 per second per key.');
  return {
    ...found,
    actor: { accountId: found.account.id, email: found.account.email, kind: 'agent', via: found.apiKey.name },
  };
}

export function createApi(s: Services): Hono<ApiEnv> {
  const api = new Hono<ApiEnv>();

  api.use('*', async (c, next) => {
    if (c.req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    await next();
    for (const [name, value] of Object.entries(CORS)) c.res.headers.set(name, value);
  });

  api.use(
    '*',
    bodyLimit({
      maxSize: BODY_MAX,
      onError: (c) => apiError(s, c, 413, 'payload_too_large', `The body must be at most ${BODY_MAX / 1024} KB.`),
    }),
  );

  // -------------------------------------------------------------- public

  api.get('/', (c) =>
    c.json({
      object: 'api',
      name: 'e-work',
      version: 'v1',
      docs: `${s.config.publicUrl}/docs`,
      llms: `${s.config.publicUrl}/llms.txt`,
      mcp: `${s.config.publicUrl}/mcp`,
    }),
  );

  // Agent sign in: the agent asks for a code, the person reads it from their
  // e-mail and tells the agent, and the agent trades it for an API key.
  api.post('/auth/email', async (c) => {
    const body = await readJson(s, c);
    if (body instanceof Response) return body;
    const agentName = typeof body.agent_name === 'string' && body.agent_name.trim() ? body.agent_name.trim().slice(0, 60) : 'Agent';
    const locale = isLocale(body.locale) ? body.locale : 'en';
    const result = startLogin(s, { email: body.email, purpose: 'api', ip: clientIp(c), locale, keyName: agentName });
    if (!result.ok) {
      return result.error === 'rate_limited'
        ? apiError(s, c, 429, 'rate_limited', 'Too many codes requested for this address or network. Wait an hour.')
        : apiError(s, c, 422, 'validation_error', '`email` must be a valid e-mail address.', { field: 'email' });
    }
    return c.json(
      {
        object: 'sign_in',
        email: result.email,
        expires_in: 900,
        next: 'Ask the person for the 6-digit code we just e-mailed them, then POST /v1/auth/verify with {"email", "code"}.',
      },
      202,
    );
  });

  api.post('/auth/verify', async (c) => {
    const body = await readJson(s, c);
    if (body instanceof Response) return body;
    const verdict = s.limits.hit(`verify:ip:${clientIp(c)}`, 30, 3_600_000);
    if (!verdict.ok) return apiError(s, c, 429, 'rate_limited', 'Too many attempts from this network. Wait an hour.');
    const result = verifyLoginByEmail(s, body.email, 'api', body.code);
    if (!result.ok) {
      const messages = {
        invalid_code: 'That code is not right.',
        expired: 'No valid code for this address. Request a new one with POST /v1/auth/email.',
        too_many_attempts: 'Too many wrong codes. Request a new one with POST /v1/auth/email.',
      };
      return apiError(s, c, 401, result.error, messages[result.error]);
    }
    const account = ensureAccount(s, result.email, result.locale);
    const { key, row } = createApiKey(s, account.id, result.keyName ?? 'Agent', 'full');
    return c.json(
      {
        object: 'api_key',
        key,
        name: row.name,
        permission: row.permission,
        account: { email: account.email },
        note: 'Store this key now; it is not shown again. Use it as "Authorization: Bearer <key>".',
      },
      201,
    );
  });

  // The e-work app enters an identity whose root this app keeps with the
  // account's e-mail and a code, and keeps a key of its own (src/custody.ts).
  // No API key: the code is the proof. The host of the address announces this
  // base, `/v1/custody`, in the `custody` field of its discovery.
  api.post('/custody/devices', async (c) => {
    const body = await readJson(s, c);
    if (body instanceof Response) return body;
    try {
      requestDevice(s, body, clientIp(c));
      return c.json({ expiresIn: CODE_TTL_S }, 202);
    } catch (error) {
      return custodyError(s, c, error);
    }
  });

  api.post('/custody/devices/confirm', async (c) => {
    const body = await readJson(s, c);
    if (body instanceof Response) return body;
    try {
      return c.json(await confirmDevice(s, body, clientIp(c)));
    } catch (error) {
      return custodyError(s, c, error);
    }
  });

  // -------------------------------------------------------------- authenticated

  api.use('*', async (c, next) => {
    const auth = authenticate(s, c);
    if (auth instanceof Response) return auth;
    const sendOnly = auth.apiKey.permission === 'send';
    const path = c.req.path.replace(/\/+$/, '');
    if (sendOnly && !((c.req.method === 'POST' && path === '/v1/tasks') || path === '/v1/me')) {
      return apiError(s, c, 403, 'insufficient_permission', 'This key can only send tasks. Use a full access key.');
    }
    c.set('account', auth.account);
    c.set('apiKey', auth.apiKey);
    c.set('actor', auth.actor);
    const started = Date.now();
    await next();
    logRequest(s, auth.account.id, auth.apiKey.name, c.req.method, c.req.path, c.res.status, Date.now() - started);
  });

  api.get('/me', (c) => {
    const account = c.get('account');
    const key = c.get('apiKey');
    return c.json({
      object: 'account',
      email: account.email,
      name: account.name,
      ework_address: (account as Account & { ework_handle?: string | null }).ework_handle ?? null,
      api_key: { name: key.name, permission: key.permission },
      inbox: { ...inboxCounts(s, account.email), ework_requests: pendingRequests(s, account.id).length },
      created_at: account.created_at,
    });
  });

  // -------------------------------------------------------------- tasks

  api.post('/tasks', async (c) => {
    const body = await readJson(s, c);
    if (body instanceof Response) return body;
    const account = c.get('account');
    const idempotencyKey = c.req.header('idempotency-key')?.trim();
    const requestHash = sha256(JSON.stringify(body));
    if (idempotencyKey && idempotencyKey.length > 255) {
      return apiError(s, c, 422, 'validation_error', 'Idempotency-Key must be at most 255 characters.');
    }
    const replay = (): Response | null => {
      if (!idempotencyKey) return null;
      const stored = s.db.get<{ request_hash: string; status: number; body: string }>(
        `SELECT request_hash, status, body FROM idempotency WHERE account_id = :account AND key = :key AND created_at > :since`,
        { account: account.id, key: idempotencyKey, since: new Date(Date.now() - 86_400_000).toISOString() },
      );
      if (!stored) return null;
      if (stored.request_hash !== requestHash) {
        return apiError(s, c, 409, 'idempotency_conflict', 'This Idempotency-Key was already used with a different body.');
      }
      c.header('idempotent-replayed', 'true');
      return c.body(stored.body, stored.status as 201, { 'content-type': 'application/json' });
    };
    const early = replay();
    if (early) return early;
    const to = normalizeEmail(body.to);
    const route = to ? await routeFor(s, to, c.get('actor')) : { channel: 'poc' as const, issuer: null };
    // Checked again: a twin request may have finished while discovery ran.
    const late = replay();
    if (late) return late;
    try {
      const locale = isLocale(account.locale) ? account.locale : 'en';
      const task = createTask(s, c.get('actor'), body, locale, route.channel, route.issuer);
      const payload = JSON.stringify(serializeTask(s, task, { accountId: account.id, email: account.email }));
      if (idempotencyKey) {
        s.db.run(
          `INSERT OR REPLACE INTO idempotency (account_id, key, request_hash, status, body, created_at)
           VALUES (:account, :key, :hash, 201, :body, :now)`,
          { account: account.id, key: idempotencyKey, hash: requestHash, body: payload, now: nowIso() },
        );
      }
      return c.body(payload, 201, { 'content-type': 'application/json' });
    } catch (error) {
      return fromError(s, c, error);
    }
  });

  api.get('/tasks', (c) => {
    const account = c.get('account');
    const view = (c.req.query('view') ?? 'all') as SentView;
    if (!['open', 'closed', 'all'].includes(view)) {
      return apiError(s, c, 422, 'validation_error', '`view` must be open, closed or all.', { field: 'view' });
    }
    const limit = limitParam(c.req.query('limit'));
    const rows = listSent(s, account.id, view, limit + 1, c.req.query('cursor'));
    const page = rows.slice(0, limit);
    return c.json({
      object: 'list',
      data: page.map((task) => serializeTask(s, task, { accountId: account.id, email: account.email }, false)),
      has_more: rows.length > limit,
      next_cursor: rows.length > limit ? cursorOf(page[page.length - 1]) : null,
    });
  });

  api.get('/inbox', (c) => {
    const account = c.get('account');
    const view = (c.req.query('view') ?? 'todo') as InboxView;
    if (!['todo', 'requests', 'done', 'all'].includes(view)) {
      return apiError(s, c, 422, 'validation_error', '`view` must be todo, requests, done or all.', { field: 'view' });
    }
    const limit = limitParam(c.req.query('limit'));
    const rows = listInbox(s, account.email, view, limit + 1, c.req.query('cursor'));
    const page = rows.slice(0, limit);
    return c.json({
      object: 'list',
      data: page.map((task) => serializeTask(s, task, { accountId: account.id, email: account.email }, false)),
      has_more: rows.length > limit,
      next_cursor: rows.length > limit ? cursorOf(page[page.length - 1]) : null,
    });
  });

  api.get('/tasks/:id', async (c) => {
    const account = c.get('account');
    const viewer = { accountId: account.id, email: account.email };
    const wait = Math.min(55, Math.max(0, Number(c.req.query('wait') ?? 0) || 0));
    let task = visibleTask(s, viewer, c.req.param('id'))?.task;
    if (!task) return apiError(s, c, 404, 'not_found', 'Task not found.');
    if (wait > 0) {
      const until = (c.req.query('until') ?? '')
        .split(',')
        .map((v) => v.trim())
        .filter((v): v is Status => (STATUSES as string[]).includes(v));
      task =
        (await waitForTask(s, viewer, task.id, {
          timeoutMs: wait * 1000,
          until,
          since: c.req.query('since') ?? null,
          signal: c.req.raw.signal,
        })) ?? task;
    }
    const role = visibleTask(s, viewer, task.id)?.role;
    if (role) markSeen(s, task, role);
    return c.json(serializeTask(s, task, viewer));
  });

  api.post('/tasks/:id/comments', async (c) => {
    const body = await readJson(s, c);
    if (body instanceof Response) return body;
    try {
      const account = c.get('account');
      const task = await comment(s, c.get('actor'), c.req.param('id'), body.body);
      return c.json(serializeTask(s, task, { accountId: account.id, email: account.email }), 201);
    } catch (error) {
      return fromError(s, c, error);
    }
  });

  api.post('/tasks/:id/:action', async (c) => {
    const action = c.req.param('action') as ActionName;
    if (!ACTIONS.includes(action)) {
      return apiError(s, c, 404, 'not_found', `Unknown action. Use one of: ${ACTIONS.join(', ')}.`);
    }
    const body = await readJson(s, c);
    if (body instanceof Response) return body;
    try {
      const account = c.get('account');
      const note = typeof body.comment === 'string' ? body.comment : null;
      // The answer to a task nobody does: `yes`, `no`, `ack`, or one of its own options.
      const option = typeof body.option === 'string' && body.option ? body.option : undefined;
      const task = await act(s, c.get('actor'), c.req.param('id'), action, note, option);
      return c.json(serializeTask(s, task, { accountId: account.id, email: account.email }));
    } catch (error) {
      return fromError(s, c, error);
    }
  });

  // Server-Sent Events: what happens to this account's tasks, as it happens.
  // Same moments as the webhooks, without a public URL to receive them.
  api.get('/events', (c) => {
    const account = c.get('account');
    return notificationStream(s, c, account.id, {
      hello: () => ({ object: 'hello', unread: unreadCount(s, account.id) }),
      shape: (n) => apiPayload(s, n),
    });
  });

  // -------------------------------------------------------------- contacts

  api.get('/contacts', (c) => {
    const account = c.get('account');
    return c.json({
      object: 'list',
      data: listContacts(s, account.email).map((row) => ({
        object: 'contact',
        email: row.sender_email,
        state: row.state,
        auto_accept: row.auto_accept === 1,
        updated_at: row.updated_at,
      })),
    });
  });

  api.post('/contacts', async (c) => {
    const body = await readJson(s, c);
    if (body instanceof Response) return body;
    const account = c.get('account');
    const email = normalizeEmail(body.email);
    if (!email) return apiError(s, c, 422, 'validation_error', '`email` must be a valid e-mail address.', { field: 'email' });
    if (body.state === 'allowed') allowSender(s, account.email, email, body.auto_accept === true);
    else if (body.state === 'blocked') blockSender(s, account.email, email);
    else if (body.state === null || body.state === 'none') forgetSender(s, account.email, email);
    else return apiError(s, c, 422, 'validation_error', '`state` must be allowed, blocked or none.', { field: 'state' });
    return c.json({ object: 'contact', email, state: body.state ?? 'none', auto_accept: body.auto_accept === true });
  });

  // -------------------------------------------------------------- e-work requests

  // A first contact over e-work carries no task: someone asks the address to
  // accept tasks from them, and the task is offered only after the grant.
  // Until 2026-11-14 only the Contact requests page could grant it, so an
  // address run by an agent never received its first task.
  const serializeRequest = (row: RequestRow, state: string = row.state) => ({
    object: 'ework_request',
    id: row.id,
    from: row.issuer,
    name: row.name,
    purpose: row.purpose,
    sample: row.sample,
    state,
    created_at: row.created,
  });

  api.get('/requests', async (c) => {
    const account = fullAccount(s, c.get('account').id)!;
    if (hasIdentity(account)) {
      try {
        await syncAccount(s, account);
      } catch (error) {
        console.error(`[api] sync ${account.ework_handle}:`, error instanceof Error ? error.message : error);
      }
    }
    return c.json({ object: 'list', data: pendingRequests(s, account.id).map((row) => serializeRequest(row)) });
  });

  api.post('/requests/:id/allow', async (c) => {
    const account = fullAccount(s, c.get('account').id)!;
    try {
      const row = await allowRequest(s, account, c.req.param('id'), 'agent');
      s.kickBridge();
      return c.json(serializeRequest(row, 'granted'));
    } catch (error) {
      return fromError(s, c, error);
    }
  });

  api.post('/requests/:id/ignore', (c) => {
    const account = c.get('account');
    const row = pendingRequests(s, account.id).find((r) => r.id === c.req.param('id'));
    if (!row || !ignoreRequest(s, account.id, row.id)) return apiError(s, c, 404, 'not_found', 'Request not found.');
    return c.json(serializeRequest(row, 'ignored'));
  });

  // -------------------------------------------------------------- webhooks

  api.get('/webhooks', (c) =>
    c.json({ object: 'list', data: listWebhooks(s, c.get('account').id).map((w) => serializeWebhook(w)) }),
  );

  api.post('/webhooks', async (c) => {
    const body = await readJson(s, c);
    if (body instanceof Response) return body;
    const url = typeof body.url === 'string' ? checkWebhookUrl(body.url, s.config.allowPrivateWebhooks) : null;
    if (!url) return apiError(s, c, 422, 'validation_error', '`url` must be a public https URL.', { field: 'url' });
    const events = Array.isArray(body.events) ? body.events.map(String) : ['*'];
    if (listWebhooks(s, c.get('account').id).length >= 10) {
      return apiError(s, c, 422, 'validation_error', 'At most 10 webhook endpoints per account.');
    }
    const webhook = createWebhook(s, c.get('account').id, url, events);
    return c.json(serializeWebhook(webhook, true), 201);
  });

  api.delete('/webhooks/:id', (c) => {
    const removed = deleteWebhook(s, c.get('account').id, c.req.param('id'));
    return removed ? c.json({ object: 'webhook', id: c.req.param('id'), deleted: true }) : apiError(s, c, 404, 'not_found', 'Webhook not found.');
  });

  api.all('*', (c) => apiError(s, c, 404, 'not_found', `No route for ${c.req.method} ${c.req.path}. See the docs.`));

  return api;
}
