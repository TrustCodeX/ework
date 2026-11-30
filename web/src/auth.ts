// Accounts are e-mail addresses. Signing in is a 6-digit code (or the link next
// to it) sent to that address: no password, no recovery words. API keys are for
// scripts and agents, and every action taken with one carries the key's name.

import { loginCodeEmail } from './emails.ts';
import { isoIn, newApiKey, newCode, newId, newSecretToken, nowIso, safeEqual, sha256 } from './ids.ts';
import type { Locale } from './i18n.ts';
import { queueMail, type Services } from './services.ts';
import { normalizeEmail, type Account } from './tasks.ts';

const CODE_TTL_MS = 15 * 60_000;
const SESSION_TTL_MS = 30 * 86_400_000;
const MAX_ATTEMPTS = 5;

export type Purpose = 'web' | 'api';

interface LoginRow {
  id: string;
  email: string;
  purpose: Purpose;
  code_hash: string;
  link_hash: string | null;
  next_path: string | null;
  key_name: string | null;
  locale: string;
  attempts: number;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
}

export interface ApiKeyRow {
  id: string;
  account_id: string;
  name: string;
  hint: string;
  key_hash: string;
  permission: 'full' | 'send';
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

const codeHash = (loginId: string, code: string) => sha256(`${loginId}:${code}`);

/** Only same-site paths survive as a post-login destination. */
export function safeNext(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return /^\/(?!\/)[\w\-./?=&%]*$/.test(value) && !value.startsWith('/\\') ? value : null;
}

export type StartResult = { ok: true; id: string; email: string } | { ok: false; error: 'invalid_email' | 'rate_limited' };

export function startLogin(
  s: Services,
  input: { email: unknown; purpose: Purpose; ip: string; locale: Locale; nextPath?: string | null; keyName?: string | null },
): StartResult {
  const email = normalizeEmail(input.email);
  if (!email || email.endsWith(`@${s.config.sandboxDomain}`)) return { ok: false, error: 'invalid_email' };
  const perEmail = s.limits.hit(`login:email:${email}`, 5, 3_600_000);
  const perIp = s.limits.hit(`login:ip:${input.ip}`, 20, 3_600_000);
  if (!perEmail.ok || !perIp.ok) return { ok: false, error: 'rate_limited' };

  const id = newId('sgn');
  const code = newCode();
  const link = input.purpose === 'web' ? newSecretToken() : null;
  s.db.run(
    `INSERT INTO login_codes (id, email, purpose, code_hash, link_hash, next_path, key_name, locale, created_at, expires_at)
     VALUES (:id, :email, :purpose, :code, :link, :next, :key_name, :locale, :now, :expires)`,
    {
      id,
      email,
      purpose: input.purpose,
      code: codeHash(id, code),
      link: link ? sha256(link) : null,
      next: safeNext(input.nextPath),
      key_name: input.keyName ?? null,
      locale: input.locale,
      now: nowIso(),
      expires: isoIn(CODE_TTL_MS),
    },
  );
  queueMail(
    s,
    'login',
    null,
    loginCodeEmail(input.locale, {
      to: email,
      code,
      link: link ? `${s.config.publicUrl}/auth/link?t=${encodeURIComponent(link)}` : null,
      agentName: input.purpose === 'api' ? (input.keyName ?? 'an agent') : null,
    }),
  );
  return { ok: true, id, email };
}

export type VerifyResult =
  | { ok: true; email: string; nextPath: string | null; keyName: string | null; locale: string }
  | { ok: false; error: 'invalid_code' | 'expired' | 'too_many_attempts' };

function check(s: Services, row: LoginRow | undefined, code: unknown): VerifyResult {
  if (!row || row.consumed_at) return { ok: false, error: 'expired' };
  if (row.expires_at < nowIso()) return { ok: false, error: 'expired' };
  if (row.attempts >= MAX_ATTEMPTS) return { ok: false, error: 'too_many_attempts' };
  const given = typeof code === 'string' ? code.replace(/\D/g, '') : '';
  if (given.length !== 6 || !safeEqual(codeHash(row.id, given), row.code_hash)) {
    s.db.run(`UPDATE login_codes SET attempts = attempts + 1 WHERE id = :id`, { id: row.id });
    return { ok: false, error: row.attempts + 1 >= MAX_ATTEMPTS ? 'too_many_attempts' : 'invalid_code' };
  }
  const consumed = s.db.run(`UPDATE login_codes SET consumed_at = :now WHERE id = :id AND consumed_at IS NULL`, {
    id: row.id,
    now: nowIso(),
  });
  if (consumed !== 1) return { ok: false, error: 'expired' };
  return { ok: true, email: row.email, nextPath: row.next_path, keyName: row.key_name, locale: row.locale };
}

/** Web flow: the browser remembers which login it started (by id, in a cookie). */
export function verifyLoginById(s: Services, id: string, code: unknown): VerifyResult {
  return check(s, s.db.get<LoginRow>(`SELECT * FROM login_codes WHERE id = :id AND purpose = 'web'`, { id }), code);
}

/** API flow: the agent only knows the address, so the latest code for it counts. */
export function verifyLoginByEmail(s: Services, emailInput: unknown, purpose: Purpose, code: unknown): VerifyResult {
  const email = normalizeEmail(emailInput);
  if (!email) return { ok: false, error: 'invalid_code' };
  const row = s.db.get<LoginRow>(
    `SELECT * FROM login_codes WHERE email = :email AND purpose = :purpose ORDER BY created_at DESC LIMIT 1`,
    { email, purpose },
  );
  return check(s, row, code);
}

export function findLink(s: Services, token: string): LoginRow | undefined {
  const row = s.db.get<LoginRow>(`SELECT * FROM login_codes WHERE link_hash = :hash`, { hash: sha256(token) });
  if (!row || row.consumed_at || row.expires_at < nowIso()) return undefined;
  return row;
}

export function consumeLink(s: Services, token: string): LoginRow | undefined {
  const row = findLink(s, token);
  if (!row) return undefined;
  const consumed = s.db.run(`UPDATE login_codes SET consumed_at = :now WHERE id = :id AND consumed_at IS NULL`, {
    id: row.id,
    now: nowIso(),
  });
  return consumed === 1 ? row : undefined;
}

export function ensureAccount(s: Services, email: string, locale: string): Account {
  const existing = s.db.get<Account>(`SELECT * FROM accounts WHERE email = :email`, { email });
  if (existing) return existing;
  const id = newId('acc');
  s.db.run(`INSERT INTO accounts (id, email, locale, created_at) VALUES (:id, :email, :locale, :now)`, {
    id,
    email,
    locale,
    now: nowIso(),
  });
  return s.db.get<Account>(`SELECT * FROM accounts WHERE id = :id`, { id })!;
}

// ---------------------------------------------------------------- sessions

export function createSession(s: Services, accountId: string, userAgent: string | null): string {
  const token = newSecretToken();
  s.db.run(
    `INSERT INTO sessions (token_hash, account_id, created_at, expires_at, user_agent) VALUES (:hash, :account, :now, :expires, :ua)`,
    { hash: sha256(token), account: accountId, now: nowIso(), expires: isoIn(SESSION_TTL_MS), ua: userAgent?.slice(0, 200) ?? null },
  );
  return token;
}

export function sessionAccount(s: Services, token: string | undefined): Account | null {
  if (!token) return null;
  const row = s.db.get<Account>(
    `SELECT a.* FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = :hash AND s.expires_at > :now`,
    { hash: sha256(token), now: nowIso() },
  );
  return row ?? null;
}

export function destroySession(s: Services, token: string | undefined): void {
  if (token) s.db.run(`DELETE FROM sessions WHERE token_hash = :hash`, { hash: sha256(token) });
}

export const SESSION_MAX_AGE_S = SESSION_TTL_MS / 1000;

// ---------------------------------------------------------------- api keys

export function createApiKey(
  s: Services,
  accountId: string,
  name: string,
  permission: 'full' | 'send',
): { key: string; row: ApiKeyRow } {
  const key = newApiKey();
  const id = newId('key');
  s.db.run(
    `INSERT INTO api_keys (id, account_id, name, hint, key_hash, permission, created_at)
     VALUES (:id, :account, :name, :hint, :hash, :permission, :now)`,
    {
      id,
      account: accountId,
      name: name.trim().slice(0, 60) || 'API key',
      hint: `${key.slice(0, 7)}...${key.slice(-4)}`,
      hash: sha256(key),
      permission,
      now: nowIso(),
    },
  );
  return { key, row: s.db.get<ApiKeyRow>(`SELECT * FROM api_keys WHERE id = :id`, { id })! };
}

export function listApiKeys(s: Services, accountId: string): ApiKeyRow[] {
  return s.db.all<ApiKeyRow>(
    `SELECT * FROM api_keys WHERE account_id = :account AND revoked_at IS NULL ORDER BY created_at DESC`,
    { account: accountId },
  );
}

export function revokeApiKey(s: Services, accountId: string, id: string): boolean {
  return (
    s.db.run(`UPDATE api_keys SET revoked_at = :now WHERE id = :id AND account_id = :account AND revoked_at IS NULL`, {
      id,
      account: accountId,
      now: nowIso(),
    }) > 0
  );
}

export function apiKeyAccount(s: Services, key: string): { account: Account; apiKey: ApiKeyRow } | null {
  if (!/^ew_[0-9a-z]{40}$/.test(key)) return null;
  const apiKey = s.db.get<ApiKeyRow>(`SELECT * FROM api_keys WHERE key_hash = :hash AND revoked_at IS NULL`, {
    hash: sha256(key),
  });
  if (!apiKey) return null;
  const account = s.db.get<Account>(`SELECT * FROM accounts WHERE id = :id`, { id: apiKey.account_id });
  if (!account) return null;
  // Write at most once a minute per key.
  if (!apiKey.last_used_at || Date.now() - new Date(apiKey.last_used_at).getTime() > 60_000) {
    s.db.run(`UPDATE api_keys SET last_used_at = :now WHERE id = :id`, { id: apiKey.id, now: nowIso() });
  }
  return { account, apiKey };
}

export function bearer(header: string | undefined | null): string | null {
  const match = header?.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}
