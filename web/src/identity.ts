// Each person can have an e-work address of their own, name@eworkprotocol.org,
// created on the e-work host that serves that domain. This app
// keeps the keys (said so on screen) and signs for the person:
//
//   - the root key signs what only the identity may sign (consent requests);
//   - the `dev-web` device, class `human`, signs what the person does here;
//   - the `dev-agent` device, class `autonomous`, signs what their API keys and
//     agents do, so e-work itself tells "I did it" from "my agent did it"
//     (EW-RFC 0014 §1), not just a label of ours.

import type { Config } from './config.ts';
import { EworkClient, EworkError, type BridgeProfile } from './ework/client.ts';
import { Keypair, nowRfc3339 } from './ework/crypto.ts';
import { intlTag, translator, type Locale } from './i18n.ts';
import { newId, nowIso } from './ids.ts';
import type { Services } from './services.ts';
import { domainOf, TaskError, type Account } from './tasks.ts';

export type DeviceKind = 'web' | 'agent';

export const DEVICES: Record<DeviceKind, { id: string; actorClass: 'human' | 'autonomous' }> = {
  web: { id: 'dev-web', actorClass: 'human' },
  agent: { id: 'dev-agent', actorClass: 'autonomous' },
};

/** Account columns that hold the identity. Selected with `SELECT *`. */
export interface IdentityColumns {
  ework_handle: string | null;
  ework_did: string | null;
  ework_secret: string | null;
  ework_web_secret: string | null;
  ework_agent_secret: string | null;
  ework_created_at: string | null;
}

const NAME = /^[a-z0-9](?:[a-z0-9.-]{1,28})[a-z0-9]$/;
/** Role names nobody gets here. Whether a person's name is free is the address host's call, not ours. */
const RESERVED = new Set(['poc', 'admin', 'root', 'postmaster', 'hostmaster', 'webmaster', 'abuse', 'noreply', 'no-reply', 'support', 'security']);

export type NameProblem = 'format' | 'reserved';

/** The name, normalized, or what is wrong with it. Checked here, before the host is asked anything. */
export function checkName(raw: unknown): { name: string } | { problem: NameProblem } {
  const name = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!NAME.test(name) || name.includes('..')) return { problem: 'format' };
  if (RESERVED.has(name)) return { problem: 'reserved' };
  return { name };
}

export function hasIdentity(account: Partial<IdentityColumns> | null | undefined): boolean {
  return Boolean(account?.ework_handle && account.ework_secret && account.ework_web_secret && account.ework_agent_secret);
}

/**
 * Whether the account that signed in with this e-mail may create an address
 * here. Anyone may, unless the site is locked (`Config.addressLock`): a
 * company's own site gives addresses only to its people, by the domain of their
 * e-mail, and to the single e-mails it names. Otherwise a stranger who signs in
 * with any e-mail could take finance@ and send tasks in the company's name.
 * Signing in stays open: it is how people answer the tasks e-mailed to them.
 */
export function mayCreateAddress(config: Config, email: string): boolean {
  const lock = config.addressLock;
  if (!lock) return true;
  const address = email.trim().toLowerCase();
  return lock.exceptions.includes(address) || lock.domains.includes(domainOf(address));
}

/** The domains a locked site gives addresses to, as `@a.com or @b.com` in the reader's language. Null when it names none. */
export function lockEndings(config: Config, locale: Locale): string | null {
  const domains = config.addressLock?.domains ?? [];
  if (!domains.length) return null;
  return new Intl.ListFormat(intlTag(locale), { type: 'disjunction' }).format(domains.map((domain) => `@${domain}`));
}

/** Who may create an address here, in one sentence in the reader's language. Null when anyone may. */
export function lockRule(config: Config, locale: Locale): string | null {
  if (!config.addressLock) return null;
  const t = translator(locale);
  const domain = config.eworkAddressDomain;
  const endings = lockEndings(config, locale);
  return endings ? t('identity.locked', { domain, domains: endings }) : t('identity.lockedNamed', { domain });
}

const lockedError = (config: Config) =>
  new TaskError('forbidden', 403, lockRule(config, 'en')!, 'identity_locked', { domain: config.eworkAddressDomain });

const nameError = (problem: NameProblem) =>
  problem === 'reserved'
    ? new TaskError('validation_error', 422, 'That address is reserved.', 'identity_reserved')
    : new TaskError('validation_error', 422, 'Use 3 to 30 lowercase letters, digits, dots or hyphens.', 'identity_name');

const takenError = (handle: string) => new TaskError('conflict', 409, `${handle} is taken.`, 'identity_taken', { handle });

async function addressApi(s: Services): Promise<string | null> {
  const doc = await s.discover(s.config.eworkAddressDomain);
  return doc ? doc.clientApi.replace(/\/+$/, '') : null;
}

type HostAnswer = 'free' | 'taken' | 'invalid' | 'unknown';

/**
 * Asks the address host whether a name is free, without registering anything.
 * The reference host answers only free or taken, never who (EW-RFC 0012: it is
 * not a directory). No EW-RFC defines this endpoint, so a host without it is
 * `unknown` and registration itself decides.
 */
async function askHost(api: string, name: string): Promise<HostAnswer> {
  try {
    const res = await fetch(`${api}/signup/check/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return 'unknown';
    const out = (await res.json()) as { available?: unknown; valid?: unknown };
    if (out.valid === false) return 'invalid';
    if (out.available === true) return 'free';
    if (out.available === false) return 'taken';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export type NameState = 'free' | 'taken' | NameProblem | 'locked' | 'unknown';

/**
 * What creating this name would run into, for the form to say while the person
 * types. An account the lock bars learns nothing about the names, and the host
 * is not asked.
 */
export async function nameState(s: Services, account: Account, raw: unknown): Promise<{ state: NameState; handle: string | null }> {
  if (!mayCreateAddress(s.config, account.email)) return { state: 'locked', handle: null };
  const checked = checkName(raw);
  if ('problem' in checked) return { state: checked.problem, handle: null };
  const handle = `${checked.name}@${s.config.eworkAddressDomain}`;
  const api = await addressApi(s);
  const answer = api ? await askHost(api, checked.name) : 'unknown';
  return { state: answer === 'invalid' ? 'format' : answer, handle };
}

// The reference host answers every refused registration with `malformed` and a
// sentence, so the sentence is what tells a taken address from a closed host.
const TAKEN = /já pertence a outra identidade|não está disponível|already (?:taken|registered|in use)|is taken|not available/i;
const CLOSED = /não aceita cadastro aberto|sign-?up is closed|registration is closed/i;

function registrationError(status: number, out: Record<string, unknown>, handle: string, domain: string): TaskError {
  const detail = String(out.message ?? out.error ?? `HTTP ${status}`);
  if (status === 429 || out.error === 'over-rate') {
    const minutes = Math.max(1, Math.ceil((Number(out.retryAfter) || 60) / 60));
    return new TaskError('rate_limited', 429, detail, 'identity_rate', { minutes });
  }
  if (TAKEN.test(detail)) return takenError(handle);
  if (CLOSED.test(detail)) return new TaskError('unavailable', 503, detail, 'identity_closed', { domain });
  if (status >= 500) return new TaskError('unavailable', 502, detail, 'identity_host');
  return new TaskError('unavailable', 502, detail, 'identity_refused', { detail });
}

/** Registers name@<address domain> on its e-work host, with the two devices, and keeps the keys. */
export async function createIdentity(s: Services, account: Account, rawName: unknown): Promise<string> {
  if (hasIdentity(account as Account & IdentityColumns)) {
    throw new TaskError('invalid_state', 409, 'This account already has an e-work address.', 'identity_exists');
  }
  // Every way to an address comes through here, so this is where the lock
  // holds. Before the name, and before the host is asked anything.
  if (!mayCreateAddress(s.config, account.email)) throw lockedError(s.config);
  const checked = checkName(rawName);
  if ('problem' in checked) throw nameError(checked.problem);
  const domain = s.config.eworkAddressDomain;
  const handle = `${checked.name}@${domain}`;
  const api = await addressApi(s);
  if (!api) throw new TaskError('unavailable', 503, `${domain} has no e-work host right now.`, 'identity_host');
  // Ask before registering: the host counts every registration attempt against
  // a small hourly limit per client address, and this whole server is one
  // client address. A taken name should not spend any of it.
  const answer = await askHost(api, checked.name);
  if (answer === 'taken') throw takenError(handle);
  if (answer === 'invalid') throw nameError('format');
  const root = Keypair.generate();
  const web = Keypair.generate();
  const agent = Keypair.generate();
  const document: Record<string, unknown> = {
    id: root.did(),
    seq: 1,
    handles: [handle],
    hosts: [{ handle, clientApi: api }],
    devices: [
      { id: DEVICES.web.id, key: web.publicEd(), actorClass: DEVICES.web.actorClass, addedAt: nowRfc3339() },
      { id: DEVICES.agent.id, key: agent.publicEd(), actorClass: DEVICES.agent.actorClass, addedAt: nowRfc3339() },
    ],
    recoveryKeys: [],
    previousKeys: [],
    updatedAt: nowRfc3339(),
  };
  document.proof = root.signValue(document);
  let res: Response;
  try {
    res = await fetch(`${api}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ document, kind: 'person' }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new TaskError('unavailable', 503, `${domain} did not answer.`, 'identity_host');
  }
  const out = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if ('error' in out || !res.ok) throw registrationError(res.status, out, handle, domain);
  s.db.run(
    `UPDATE accounts SET ework_handle = :handle, ework_did = :did, ework_secret = :root, ework_web_secret = :web,
       ework_agent_secret = :agent, ework_created_at = :now WHERE id = :id`,
    {
      id: account.id,
      handle,
      did: root.did(),
      root: root.secretB64(),
      web: web.secretB64(),
      agent: agent.secretB64(),
      now: nowIso(),
    },
  );
  return handle;
}

/** A client that acts as this account's identity, through one of its devices. Cached per account and device. */
export function clientFor(s: Services, account: Account & IdentityColumns, device: DeviceKind): EworkClient {
  if (!hasIdentity(account)) throw new EworkError('no-identity', `${account.email} has no e-work address`);
  const key = `${account.id}:${device}`;
  const cached = s.clients.get(key);
  if (cached && cached.handle === account.ework_handle) return cached;
  const profile: BridgeProfile = {
    handle: account.ework_handle!,
    did: account.ework_did!,
    secret: account.ework_secret!,
    device: DEVICES[device].id,
    device_secret: device === 'web' ? account.ework_web_secret! : account.ework_agent_secret!,
    actor_class: DEVICES[device].actorClass,
  };
  const client = new EworkClient(profile, s.discover);
  s.clients.set(key, client);
  return client;
}

export function accountByHandle(s: Services, handle: string): (Account & IdentityColumns) | undefined {
  return s.db.get<Account & IdentityColumns>(`SELECT * FROM accounts WHERE ework_handle = :handle`, { handle });
}

export function fullAccount(s: Services, id: string): (Account & IdentityColumns) | undefined {
  return s.db.get<Account & IdentityColumns>(`SELECT * FROM accounts WHERE id = :id`, { id });
}

/** Tasks that arrive from the e-work network need an owner row; this is it. It cannot sign in. */
export const NETWORK_EMAIL = 'network@ework.invalid';

export function networkAccountId(s: Services): string {
  const existing = s.db.get<{ id: string }>(`SELECT id FROM accounts WHERE email = :email`, { email: NETWORK_EMAIL });
  if (existing) return existing.id;
  const id = newId('acc');
  s.db.run(`INSERT INTO accounts (id, email, name, locale, notify_email, created_at) VALUES (:id, :email, 'e-work', 'en', 0, :now)`, {
    id,
    email: NETWORK_EMAIL,
    now: nowIso(),
  });
  return id;
}
