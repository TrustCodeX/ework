// The custody service of ADR-0035 (e-work repository). This app keeps the root
// of every identity it created (`ework_secret`), so it can be the "other
// device" of pairing (EW-RFC 0003 §5) for the native e-work app:
//
//   1. the phone makes its own key and sends only the public half, with the
//      account's e-mail (`requestDevice`);
//   2. a code e-mailed to the account proves the account (`confirmDevice`);
//   3. this app adds the key to the identity document, one `seq` up, signs it
//      with the root and publishes it on the host of the address.
//
// The phone then checks on the host, not here, that its key is in. The host
// announces this service in its discovery document (`custody`) and never talks
// to it: to the host, the new document is a pairing like any other.
//
// No oracle (EW-RFC 0003 §7.4) is a property of the two endpoints together.
// Asking always gets the same 202, and confirming answers the same whether a
// code was ever sent, because a request for an address with no identity here
// keeps a row too, with a code nobody has. The limits are counted before the
// account is looked up, for the same reason.

import { deviceCodeEmail, deviceNoAddressEmail } from './emails.ts';
import { deviceDigits, edKeyBytes, Keypair, nowRfc3339, stripProofs, verifyValue } from './ework/crypto.ts';
import { timed } from './ework/timing.ts';
import { isLocale } from './i18n.ts';
import { accountByHandle, DEVICES, fullAccount, hasIdentity, lockRule, mayCreateAddress, NETWORK_EMAIL, type IdentityColumns } from './identity.ts';
import { isoIn, newCode, newId, newSecretToken, nowIso, safeEqual, sha256 } from './ids.ts';
import { queueMail, type Services } from './services.ts';
import { domainOf, normalizeEmail, TaskError, type Account } from './tasks.ts';

/** How long a code lasts, in seconds. `POST /v1/custody/devices` answers it. */
export const CODE_TTL_S = 900;
const MAX_ATTEMPTS = 5;
const HOUR_MS = 3_600_000;
/**
 * The platforms the e-work app runs on. It names each device after its own:
 * `dev-<platform>-<8 hex>-<8 hex>` (`device_id` in impl/ework-client), and the
 * desktop app takes the platform from Dart's `Platform.operatingSystem`.
 */
const APP_PLATFORMS = ['android', 'ios', 'macos', 'linux', 'windows'] as const;
export type AppPlatform = (typeof APP_PLATFORMS)[number];
/** The ids the e-work app gives itself: `dev-android-...`, `dev-ios-...`, `dev-macos-...` and so on. */
const APP_ID = new RegExp(`^dev-(${APP_PLATFORMS.join('|')})-[a-z0-9-]+$`);
const PLATFORM_LIST = `${APP_PLATFORMS.slice(0, -1).join(', ')} or ${APP_PLATFORMS.at(-1)}`;

/** The platform of an id the e-work app made, or null for any other id. */
function appPlatform(id: string): AppPlatform | null {
  return (APP_ID.exec(id)?.[1] as AppPlatform | undefined) ?? null;
}

type Person = Account & IdentityColumns;

/** A device in the identity document, as the reference host keeps it. */
export interface DeviceRef {
  id: string;
  key: string;
  actorClass: string;
  addedAt: string;
}

interface IdentityDocument extends Record<string, unknown> {
  id: string;
  seq: number;
  devices: DeviceRef[];
}

interface EntryRow {
  id: string;
  email: string;
  account_id: string | null;
  device_id: string;
  device_key: string;
  code_hash: string;
  attempts: number;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
}

export type DeviceType = 'web' | 'agent' | AppPlatform | 'other';

export function deviceType(id: string): DeviceType {
  if (id === DEVICES.web.id) return 'web';
  if (id === DEVICES.agent.id) return 'agent';
  return appPlatform(id) ?? 'other';
}

/** This app's own devices. They are how it acts for the person, so they never leave. */
const KEPT = new Set([DEVICES.web.id, DEVICES.agent.id]);

const codeHash = (entryId: string, code: string) => sha256(`${entryId}:${code}`);

const invalid = (field: string, message: string) => new TaskError('validation_error', 422, message, field);
const tooMany = (seconds: number) =>
  new TaskError('rate_limited', 429, 'Too many requests for this address or from this network. Wait and try again.', null, {
    retryAfter: Math.max(1, seconds),
  });
const expired = () => new TaskError('code_expired', 410, 'There is no valid code for this device. Ask for a new one.');
const wrong = (left: number) => new TaskError('code_invalid', 422, 'That code is not right.', null, { attemptsLeft: Math.max(0, left) });
const taken = () => new TaskError('device_taken', 409, 'This identity already has a device with this id or this key.');

/** A host failure. The person reads that e-work did not take it; the log says why. */
function hostError(what: string, reason: unknown): TaskError {
  const message = reason instanceof Error ? reason.message : String(reason);
  console.warn(`[ework] ${what}: ${message}`);
  return new TaskError('ework_error', 502, `e-work refused: ${message}`, 'ework');
}

/** The account an address stands for here: the e-mail it signs in with, or its e-work address. */
function accountFor(s: Services, email: string): Person | undefined {
  if (email === NETWORK_EMAIL) return undefined;
  return s.db.get<Person>(`SELECT * FROM accounts WHERE email = :email`, { email }) ?? accountByHandle(s, email);
}

/**
 * `POST /v1/custody/devices`: mails a code to the account behind `email`, for
 * the device to be added. It throws only for a malformed request or a limit,
 * and neither depends on whether the account exists.
 */
export function requestDevice(s: Services, input: Record<string, unknown>, ip: string): void {
  const email = normalizeEmail(input.email);
  if (!email) throw invalid('email', '`email` must be an e-mail address.');
  const device = input.device;
  if (!device || typeof device !== 'object' || Array.isArray(device)) {
    throw invalid('device', '`device` must be an object with `id` and `key`.');
  }
  const { id, key } = device as Record<string, unknown>;
  const platform = typeof id === 'string' && id.length <= 64 ? appPlatform(id) : null;
  if (typeof id !== 'string' || !platform) {
    throw invalid(
      'device.id',
      `\`device.id\` must be dev-<platform>-..., where the platform is ${PLATFORM_LIST}, up to 64 lowercase letters, digits and hyphens.`,
    );
  }
  if (typeof key !== 'string' || !edKeyBytes(key)) {
    throw invalid('device.key', '`device.key` must be ed25519: followed by the base64 of 32 bytes.');
  }
  const perEmail = s.limits.hit(`custody:email:${email}`, 5, HOUR_MS);
  const perIp = s.limits.hit(`custody:ip:${ip}`, 20, HOUR_MS);
  if (!perEmail.ok || !perIp.ok) throw tooMany(Math.max(perEmail.ok ? 0 : perEmail.reset, perIp.ok ? 0 : perIp.reset));

  const account = accountFor(s, email);
  const person = account && hasIdentity(account) ? account : null;
  const entryId = newId('dve');
  const code = newCode();
  s.db.run(
    `INSERT INTO device_entries (id, email, account_id, device_id, device_key, code_hash, created_at, expires_at)
     VALUES (:id, :email, :account, :device, :key, :hash, :now, :expires)`,
    {
      id: entryId,
      email,
      account: person?.id ?? null,
      device: id,
      key,
      // Where no code goes out, the row keeps one nobody has, so confirming fails as with a wrong code.
      hash: person ? codeHash(entryId, code) : sha256(newSecretToken()),
      now: nowIso(),
      expires: isoIn(CODE_TTL_S * 1000),
    },
  );
  const locale = account && isLocale(account.locale) ? account.locale : 'en';
  if (person) {
    const mail = deviceCodeEmail(locale, {
      to: person.email,
      handle: person.ework_handle!,
      code,
      digits: deviceDigits(key),
      kind: platform,
      settingsUrl: `${s.config.publicUrl}/settings`,
    });
    queueMail(s, 'custody', entryId, mail);
  } else if (account) {
    // On a locked site the account may have no way to an address: the e-mail says so instead.
    const locked = mayCreateAddress(s.config, account.email) ? null : lockRule(s.config, locale);
    queueMail(s, 'custody', entryId, deviceNoAddressEmail(locale, { to: account.email, welcomeUrl: `${s.config.publicUrl}/welcome`, locked }));
  }
}

/**
 * `POST /v1/custody/devices/confirm`: with the right code, adds the device to
 * the identity document on the host and says which identity it joined. That
 * answer is not the proof: the device waits until the host lists its key.
 */
export async function confirmDevice(s: Services, input: Record<string, unknown>, ip: string): Promise<{ did: string; device: string }> {
  const verdict = s.limits.hit(`custody:confirm:ip:${ip}`, 30, HOUR_MS);
  if (!verdict.ok) throw tooMany(verdict.reset);
  const email = normalizeEmail(input.email);
  if (!email) throw invalid('email', '`email` must be an e-mail address.');
  const key = typeof input.key === 'string' && edKeyBytes(input.key) ? input.key : null;
  if (!key) throw invalid('key', '`key` must be ed25519: followed by the base64 of 32 bytes.');
  const row = s.db.get<EntryRow>(
    `SELECT * FROM device_entries WHERE email = :email AND device_key = :key ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    { email, key },
  );
  if (!row || row.consumed_at || row.expires_at < nowIso() || row.attempts >= MAX_ATTEMPTS) throw expired();
  const given = typeof input.code === 'string' ? input.code.replace(/\D/g, '') : '';
  if (given.length !== 6 || !safeEqual(codeHash(row.id, given), row.code_hash)) {
    s.db.run(`UPDATE device_entries SET attempts = attempts + 1 WHERE id = :id`, { id: row.id });
    throw wrong(MAX_ATTEMPTS - row.attempts - 1);
  }
  // Used once: taken before e-work is asked anything.
  const claimed = s.db.run(`UPDATE device_entries SET consumed_at = :now WHERE id = :id AND consumed_at IS NULL`, { id: row.id, now: nowIso() });
  const person = row.account_id ? fullAccount(s, row.account_id) : undefined;
  if (claimed !== 1 || !person || !hasIdentity(person)) throw expired();
  try {
    await serialized(person.id, () => addDevice(s, person, { id: row.device_id, key: row.device_key }));
  } catch (error) {
    // The code was right and e-work did not take the device: the same code may try again until it expires.
    if (!(error instanceof TaskError && error.code === 'device_taken')) {
      s.db.run(`UPDATE device_entries SET consumed_at = NULL WHERE id = :id`, { id: row.id });
    }
    throw error;
  }
  return { did: person.ework_did!, device: row.device_id };
}

async function addDevice(s: Services, person: Person, device: { id: string; key: string }): Promise<void> {
  const { api, document } = await currentDocument(s, person);
  // The same device again is a confirmation that worked, whose answer never reached the device.
  if (document.devices.some((d) => d.id === device.id && d.key === device.key)) return;
  if (document.devices.some((d) => d.id === device.id || d.key === device.key)) throw taken();
  const added: DeviceRef = { id: device.id, key: device.key, actorClass: 'human', addedAt: nowRfc3339() };
  await publish(s, person, api, document, [...document.devices, added]);
  console.log(`[custody] ${person.ework_handle}: added ${device.id}`);
}

export interface DeviceView extends DeviceRef {
  type: DeviceType;
  /** False for this app's own devices, which never leave. */
  removable: boolean;
  digits: string[];
}

/** The identity's devices, as the host lists them now. */
export async function listDevices(s: Services, person: Person): Promise<DeviceView[]> {
  const { document } = await currentDocument(s, person, 5_000);
  return document.devices.map((d) => ({
    ...d,
    type: deviceType(String(d.id)),
    removable: !KEPT.has(d.id),
    digits: deviceDigits(String(d.key)),
  }));
}

/** Takes a device out of the identity: the document without it, one `seq` up. The host signs it out. */
export async function removeDevice(s: Services, person: Person, deviceId: string): Promise<void> {
  if (KEPT.has(deviceId)) throw new TaskError('forbidden', 403, 'This app acts for the person with this device, so it stays.', 'device_fixed');
  await serialized(person.id, async () => {
    const { api, document } = await currentDocument(s, person);
    if (!document.devices.some((d) => d.id === deviceId)) {
      throw new TaskError('not_found', 404, 'That device is not in this identity.', 'device_gone');
    }
    await publish(s, person, api, document, document.devices.filter((d) => d.id !== deviceId));
    console.log(`[custody] ${person.ework_handle}: removed ${deviceId}`);
  });
}

/**
 * The identity document as the host serves it now, at the origin of its client
 * API, checked to be this identity's and signed by the root kept here. Every
 * change starts from it, so that nothing the host has is lost.
 */
async function currentDocument(s: Services, person: Person, timeoutMs = 10_000): Promise<{ api: string; document: IdentityDocument }> {
  const handle = person.ework_handle!;
  const did = person.ework_did!;
  const domain = domainOf(handle);
  const discovery = await timed('discovery', () => s.discover(domain));
  if (!discovery) throw hostError(`no discovery for ${domain}`, `${domain} does not publish /.well-known/ework`);
  const api = discovery.clientApi.replace(/\/+$/, '');
  const what = `could not read the identity document of ${handle}`;
  let res: Response;
  let body: { id?: unknown; document?: unknown } | null;
  try {
    res = await timed('identity document', () =>
      fetch(`${new URL(api).origin}/.well-known/ework/identities/${encodeURIComponent(did)}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      }),
    );
    body = (await res.json().catch(() => null)) as typeof body;
  } catch (error) {
    throw hostError(what, error);
  }
  const document = body?.document as IdentityDocument | undefined;
  if (!res.ok || !document || typeof document !== 'object') throw hostError(what, `HTTP ${res.status}`);
  const root = Keypair.fromSecretB64(person.ework_secret!).publicEd();
  const proof = document.proof as { by?: unknown; key?: unknown; sig?: unknown } | undefined;
  const signed =
    body!.id === did &&
    document.id === did &&
    proof?.by === did &&
    proof.key === root &&
    typeof proof.sig === 'string' &&
    verifyValue(document, proof.sig, root);
  if (!signed) throw hostError(what, 'the host serves a document that the root kept here did not sign');
  if (!Number.isSafeInteger(document.seq) || document.seq < 1 || !Array.isArray(document.devices)) {
    throw hostError(what, 'the document has no seq or no device list');
  }
  return { api, document };
}

/**
 * The document with these devices and `seq` one up, signed by the root, sent
 * to the host as `createIdentity` sends a new one. Only what the host served is
 * signed, without its proof: the reference host reads the document into its
 * own fields before checking the signature, so a field it does not know would
 * break the proof.
 */
async function publish(s: Services, person: Person, api: string, current: IdentityDocument, devices: DeviceRef[]): Promise<void> {
  const next: Record<string, unknown> = { ...stripProofs(current), seq: current.seq + 1, devices, updatedAt: nowRfc3339() };
  next.proof = Keypair.fromSecretB64(person.ework_secret!).signValue(next);
  const what = `document seq ${current.seq + 1} of ${person.ework_handle}`;
  let res: Response;
  let out: Record<string, unknown>;
  try {
    res = await timed('register', () =>
      fetch(`${api}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ document: next, kind: 'person' }),
        signal: AbortSignal.timeout(30_000),
      }),
    );
    out = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  } catch (error) {
    throw hostError(`${what} did not reach the host`, error);
  }
  if ('error' in out || !res.ok) throw hostError(`the host refused ${what}`, out.message ?? out.error ?? `HTTP ${res.status}`);
}

// One change at a time per identity: two at once would both build on the same
// `seq`, and the host would take only the first.
const queues = new Map<string, Promise<void>>();

function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(work);
  const tail = run.then(
    () => {},
    () => {},
  );
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}
