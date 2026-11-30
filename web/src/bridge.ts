// e-work, both ways.
//
// Outbound (EW-RFC 0010 §2: e-work first, e-mail only where there is none):
// a task to an address whose domain publishes /.well-known/ework is issued
// through the protocol. The issuer is the sender's own e-work address when
// they have one (name@eworkprotocol.org, see identity.ts), else this proof of
// concept's gateway identity (an issuer gateway, EW-RFC 0010 §3). Per
// recipient: knock (a consent request in their quarantine), wait for the
// grant, offer the task to the relationship address, read their entries back.
//
// Inbound: for people with their own address, their e-work box is mirrored
// here. Consent requests become permission requests to allow or ignore, offered
// tasks land in the inbox, and what they do here goes back as signed entries.
//
// What does not cross, as EW-RFC 0010 asks every bridge to say: under the
// gateway the protocol sees one issuer, so a grant is bound here to the sender
// named in the request; and nothing here is end-to-end encrypted.

import { EworkError, type EworkClient } from './ework/client.ts';
import { contentHash, nowRfc3339, uuidv7 } from './ework/crypto.ts';
import { detached } from './ework/timing.ts';
import { newId, nowIso } from './ids.ts';
import { clientFor, DEVICES, fullAccount, hasIdentity, networkAccountId, accountByHandle, type IdentityColumns } from './identity.ts';
import { isLocale, translator, type Locale } from './i18n.ts';
import { track, type Services } from './services.ts';
import {
  accountById,
  addComment,
  answerFor,
  answerOptions,
  applyAction,
  checkAction,
  COMMENT_MAX,
  commentText,
  createTask,
  domainOf,
  getTask,
  normalizeEmail,
  requireReason,
  roleOf,
  serializeTask,
  TaskError,
  taskUrl,
  zoneOf,
  type Account,
  type ActionName,
  type Actor,
  type AnswerKind,
  type AnswerOption,
  type Executor,
  type SendInput,
  type TaskRow,
} from './tasks.ts';
import { notify } from './notifications.ts';
import { isoToZoned, zonedToIso } from './time.ts';
import { emitWebhook } from './webhooks.ts';

export interface Bridge {
  client: EworkClient;
  name: string;
}

type Full = Account & IdentityColumns;

// ---------------------------------------------------------------- routing

export interface Route {
  channel: 'poc' | 'ework';
  issuer: string | null;
}

/** Where a task to `to` goes, and as whom. */
export async function routeFor(s: Services, to: string, actor: Actor): Promise<Route> {
  const local: Route = { channel: 'poc', issuer: null };
  if (!actor.accountId || to === actor.email) return local;
  const account = fullAccount(s, actor.accountId);
  if (account?.ework_handle === to) return local;
  const domain = domainOf(to);
  if (domain === s.config.sandboxDomain || to === s.bridge?.client.handle) return local;
  const issuer = hasIdentity(account) ? account!.ework_handle! : (s.bridge?.client.handle ?? null);
  if (!issuer) return local;
  return (await s.discover(domain)) ? { channel: 'ework', issuer } : local;
}

/** Sends a task through the right channel. Request handlers use this rather than `createTask`. */
export async function sendTask(s: Services, actor: Actor, input: SendInput, locale: Locale = 'en'): Promise<TaskRow> {
  const to = normalizeEmail(input.to);
  const route = to ? await routeFor(s, to, actor) : { channel: 'poc' as const, issuer: null };
  return createTask(s, actor, input, locale, route.channel, route.issuer);
}

interface Issuer {
  client: EworkClient;
  gateway: boolean;
  name: string;
}

/** The identity that issued a task, through the device that matches who acts. */
function issuerOf(s: Services, handle: string | null, device: 'web' | 'agent'): Issuer | null {
  if (!handle) return null;
  if (s.bridge && handle === s.bridge.client.handle) return { client: s.bridge.client, gateway: true, name: s.bridge.name };
  const account = accountByHandle(s, handle);
  if (!account || !hasIdentity(account)) return null;
  return { client: clientFor(s, account, device), gateway: false, name: account.name || handle };
}

// ---------------------------------------------------------------- outbound

interface ConsentRow {
  issuer: string;
  handle: string;
  state: string;
  alias: string | null;
  knocked_at: string | null;
  requested_by: string | null;
}

const KNOCK_AGAIN_AFTER_MS = 7 * 86_400_000;
const CHECK_EVERY_MS = 30_000;

function event(s: Services, taskId: string, type: string, body: string | null): void {
  const now = nowIso();
  s.db.run(
    `INSERT INTO events (id, task_id, type, actor_email, actor_kind, via, body, created_at)
     VALUES (:id, :task, :type, NULL, 'system', 'e-work', :body, :now)`,
    { id: newId('evt'), task: taskId, type, body, now },
  );
  s.db.run(`UPDATE tasks SET updated_at = :now WHERE id = :id`, { id: taskId, now });
  s.waiters.notify(taskId);
}

function setState(s: Services, task: TaskRow, state: string, extra: Record<string, unknown> = {}): void {
  s.db.run(
    `UPDATE tasks SET bridge_state = :state, bridge_uid = COALESCE(:uid, bridge_uid), bridge_alias = COALESCE(:alias, bridge_alias),
       bridge_error = :error WHERE id = :id`,
    { id: task.id, state, uid: extra.uid ?? null, alias: extra.alias ?? null, error: extra.error ?? null },
  );
}

/**
 * JSCalendar `due` is a local date-time plus a time zone (EW-RFC 0002): the
 * sender's zone, so the recipient's client can say "until 17:00 in São Paulo".
 * A calendar day is the end of that day there.
 */
function dueFields(due: string | null, timeZone: string): Record<string, string> {
  if (!due) return {};
  if (/^\d{4}-\d{2}-\d{2}$/.test(due)) return { due: `${due}T23:59:00`, timeZone };
  return { due: isoToZoned(due, timeZone), timeZone };
}

const URGENCY = { low: 'low', normal: 'normal', high: 'high', urgent: 'high' } as const;

function senderLocale(s: Services, task: TaskRow): Locale {
  const account = accountById(s, task.sender_id);
  return account && isLocale(account.locale) ? account.locale : 'en';
}

/**
 * The task as an offer. Under the gateway, the real sender is named in the
 * text. When the sender does the work, the offer proposes the issuer as
 * executor (ADR-0029): the recipient's acceptance makes it one, and its
 * completion goes back to the recipient to confirm. A decision travels as an
 * approval (EW-RFC 0008 §5), answered by `complete` with the chosen option.
 */
export function offerFor(s: Services, task: TaskRow, uid: string, gateway: boolean, issuerDid: string): Record<string, unknown> {
  const t = translator(senderLocale(s, task));
  const lines = [task.description ?? ''];
  if (task.action_url) lines.push(`[${task.action_label ?? task.action_url}](${task.action_url})`);
  if (gateway) {
    lines.push(
      `---\n${t('bridge.footer', { sender: task.sender_email })}${task.via ? ` (${t('task.via', { name: task.via })})` : ''}: ${taskUrl(s, task.id)}`,
    );
  }
  const now = nowRfc3339();
  const offer: Record<string, unknown> = {
    '@type': 'Task',
    uid,
    title: task.title,
    description: lines.filter(Boolean).join('\n\n'),
    created: now,
    updated: now,
    priority: 0,
    progress: 'needs-action',
    'ework:urgency': URGENCY[task.priority] ?? 'normal',
    'ework:payloads': [],
    'ework:attachments': [],
    'ework:actions': [],
    // Re-offering after a timeout updates the same task instead of duplicating it.
    'ework:dedupKey': `ework-poc:${task.id}`,
    ...dueFields(task.due, zoneOf(s, { accountId: task.sender_id })),
  };
  if (task.executor === 'sender') {
    // The only thing an offer may say about participants: the issuer itself,
    // as issuer and executor. The approval before is the recipient's accept.
    offer.participants = { issuer: { identity: issuerDid, roles: ['issuer', 'executor'] } };
    offer['ework:execution'] = { humanApproval: 'before', confirmedBy: [], messageRequired: ['decline', 'fail'], autonomousAllowed: true };
  } else if (task.requires_human) {
    offer['ework:execution'] = { humanApproval: 'before', confirmedBy: [], messageRequired: ['decline', 'fail'], autonomousAllowed: false };
  }
  if (task.executor === 'none' && task.answer_kind === 'decision') {
    offer['ework:payloads'] = [
      {
        type: 'ework.dev/payload/approval@1',
        data: {
          question: task.title,
          options: [
            { id: 'yes', label: t('answer.yes') },
            { id: 'no', label: t('answer.no') },
          ],
        },
      },
    ];
  }
  return offer;
}

async function refreshConsents(s: Services, issuerHandle: string, client: EworkClient): Promise<void> {
  for (const consent of await client.consents()) {
    if (consent.role && consent.role !== 'issuer') continue;
    // The issuer's host records the grant under the handle it knocked on.
    const handles = [consent.issuer, consent.to, consent.handle, consent.recipient, consent.target]
      .flat()
      .filter((v): v is string => typeof v === 'string' && v.includes('@'))
      .map((v) => v.toLowerCase());
    for (const handle of handles) {
      s.db.run(
        `INSERT INTO ework_consents (issuer, handle, state, alias, updated_at) VALUES (:issuer, :handle, :state, :alias, :now)
         ON CONFLICT (issuer, handle) DO UPDATE SET state = :state, alias = :alias, updated_at = :now`,
        {
          issuer: issuerHandle,
          handle,
          state: String(consent.state ?? 'unknown'),
          alias: typeof consent.alias === 'string' ? consent.alias : null,
          now: nowIso(),
        },
      );
    }
  }
}

async function knock(s: Services, issuer: Issuer, task: TaskRow): Promise<void> {
  const t = translator(senderLocale(s, task));
  const result = await issuer.client.knock(task.recipient_email, {
    name: issuer.name,
    purpose: issuer.gateway
      ? t('bridge.purpose', { sender: task.sender_email, host: new URL(s.config.publicUrl).host })
      : t('bridge.purpose.person', { handle: issuer.client.handle }),
    sample: task.title,
  });
  if (result?.sent !== true) {
    throw new Error(result?.error ? `${result.error}: ${result.message ?? ''}` : 'the consent request was refused');
  }
  const now = nowIso();
  s.db.run(
    `INSERT INTO ework_consents (issuer, handle, state, alias, knocked_at, requested_by, updated_at)
     VALUES (:issuer, :handle, 'knocked', NULL, :now, :sender, :now)
     ON CONFLICT (issuer, handle) DO UPDATE SET state = 'knocked', knocked_at = :now, requested_by = :sender, updated_at = :now`,
    { issuer: issuer.client.handle, handle: task.recipient_email, sender: task.sender_email, now },
  );
}

async function deliver(s: Services, issuer: Issuer, task: TaskRow, alias: string): Promise<void> {
  const uid = task.bridge_uid ?? uuidv7();
  setState(s, task, 'delivering', { uid });
  const result = await issuer.client.offer(alias, offerFor(s, task, uid, issuer.gateway, issuer.client.did));
  if (result && typeof result === 'object' && 'error' in result) throw new Error(`${result.error}: ${result.message ?? ''}`);
  setState(s, task, 'delivered', { uid, alias });
  event(s, task.id, 'ework.delivered', domainOf(task.recipient_email));
}

async function processOutbound(s: Services): Promise<void> {
  const waiting = s.db.all<TaskRow>(
    `SELECT * FROM tasks WHERE channel = 'ework' AND bridge_state IN ('pending', 'awaiting_consent', 'delivering')
       AND status IN ('sent', 'accepted') ORDER BY created_at`,
  );
  const refreshed = new Set<string>();
  for (const stale of waiting) {
    const task = getTask(s, stale.id)!;
    const issuer = issuerOf(s, task.bridge_issuer, task.via ? 'agent' : 'web');
    try {
      if (!issuer) throw new Error(`no identity to issue as ${task.bridge_issuer ?? '(none)'}`);
      if (!refreshed.has(issuer.client.handle)) {
        await refreshConsents(s, issuer.client.handle, issuer.client);
        refreshed.add(issuer.client.handle);
      }
      const consent = s.db.get<ConsentRow>(`SELECT * FROM ework_consents WHERE issuer = :issuer AND handle = :handle`, {
        issuer: issuer.client.handle,
        handle: task.recipient_email,
      });
      if (consent?.state === 'granted' && consent.alias) {
        // Under the gateway a grant answers a request that named one sender.
        if (issuer.gateway && consent.requested_by && consent.requested_by !== task.sender_email) {
          setState(s, task, 'other_sender', { error: consent.requested_by });
          event(s, task.id, 'ework.failed', 'other_sender');
          continue;
        }
        await deliver(s, issuer, task, consent.alias);
      } else if (!consent?.knocked_at || Date.now() - new Date(consent.knocked_at).getTime() > KNOCK_AGAIN_AFTER_MS) {
        await knock(s, issuer, task);
        setState(s, task, 'awaiting_consent');
        event(s, task.id, 'ework.knocked', domainOf(task.recipient_email));
      } else if (task.bridge_state !== 'awaiting_consent') {
        setState(s, task, 'awaiting_consent');
        event(s, task.id, 'ework.knocked', domainOf(task.recipient_email));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ework] ${task.id} to ${task.recipient_email}: ${message}`);
      setState(s, task, 'failed', { error: message.slice(0, 300) });
      event(s, task.id, 'ework.failed', message.slice(0, 300));
    }
  }

  // Answers to what we sent: the recipient's entries, read as the issuer.
  const due = s.db.all<TaskRow>(
    `SELECT * FROM tasks WHERE channel = 'ework' AND bridge_state = 'delivered' AND bridge_uid IS NOT NULL
       AND status IN ('sent', 'accepted', 'awaiting_confirmation') AND (bridge_checked_at IS NULL OR bridge_checked_at < :before)
     ORDER BY bridge_checked_at LIMIT 20`,
    { before: new Date(Date.now() - CHECK_EVERY_MS).toISOString() },
  );
  for (const task of due) {
    const issuer = issuerOf(s, task.bridge_issuer, 'web');
    if (!issuer) continue;
    const entries = (await issuer.client.entriesOf([task.bridge_uid!])).get(task.bridge_uid!) ?? [];
    applyEntries(s, getTask(s, task.id)!, entries, {
      did: issuer.client.did,
      devices: issuer.gateway ? new Set([issuer.client.profile.device]) : APP_DEVICES,
      other: (entry) => ({ accountId: null, email: task.recipient_email, kind: kindOf(entry), via: 'e-work' }),
      self: (entry) => ({ accountId: task.sender_id, email: task.sender_email, kind: kindOf(entry), via: 'e-work' }),
    });
  }
}

type EntryJson = Record<string, any>;

/**
 * The content hash `after` refers to an entry by (EW-RFC 0015 §1): the
 * canonical form of the entry as signed, `proof` included, without the fields
 * a host adds when it lists (`_hash`, `_recebidoEm`, `_semEfeito`). The host's
 * own `_hash` is not used: the reference host computes it after adding
 * `_recebidoEm`, so it never matches what clients chain on. Trusting it left
 * every entry without a parent, and the history fell back to the order of the
 * hashes, which is no order at all (seen on 2026-11-14).
 */
function hashOf(entry: EntryJson): string {
  return contentHash(Object.fromEntries(Object.entries(entry).filter(([key]) => !key.startsWith('_'))));
}

/**
 * The entries each entry declares it knew (`after`), among those listed: by
 * hash, or by uid in `entry` (EW-RFC 0015 §1). The uid is what finds the
 * parent across sides: the reader's copy of an entry written by the other
 * side can differ from the copy its author hashed (the host shows a person's
 * entries to the issuer through the relationship's key).
 */
function parentsOf(entries: EntryJson[]): Map<EntryJson, EntryJson[]> {
  const byHash = new Map(entries.map((e) => [hashOf(e), e] as const));
  const byUid = new Map(entries.filter((e) => typeof e.uid === 'string').map((e) => [e.uid as string, e] as const));
  const uidOf = (ref: any) => (typeof ref?.entry === 'string' ? ref.entry : typeof ref?.id === 'string' ? ref.id : null);
  return new Map(
    entries.map((entry) => {
      const refs: unknown[] = Array.isArray(entry.after) ? entry.after : [];
      const parents = refs
        .map((r: any) => (typeof r?.hash === 'string' && byHash.get(r.hash)) || (uidOf(r) !== null && byUid.get(uidOf(r))) || null)
        .filter((p): p is EntryJson => p !== null && p !== entry);
      return [entry, [...new Set(parents)]] as const;
    }),
  );
}

/**
 * The order EW-RFC 0015 §6 renders a history in: each entry after what it
 * declares it knew, ties by content hash, and never by `sentAt`, which the
 * author chooses. What a cycle leaves (no honest signer makes one) keeps the
 * host's order at the end.
 */
function causalOrder(entries: EntryJson[], parents: Map<EntryJson, EntryJson[]>): EntryJson[] {
  const waiting = new Map(entries.map((e) => [e, parents.get(e)!.length] as const));
  const children = new Map(entries.map((e) => [e, [] as EntryJson[]] as const));
  for (const [entry, ps] of parents) for (const parent of ps) children.get(parent)!.push(entry);
  const ready = entries.filter((e) => waiting.get(e) === 0);
  const out: EntryJson[] = [];
  while (ready.length) {
    ready.sort((a, b) => (hashOf(a) < hashOf(b) ? -1 : hashOf(a) > hashOf(b) ? 1 : 0));
    const next = ready.shift()!;
    out.push(next);
    for (const child of children.get(next)!) {
      waiting.set(child, waiting.get(child)! - 1);
      if (waiting.get(child) === 0) ready.push(child);
    }
  }
  const placed = new Set(out);
  return [...out, ...entries.filter((e) => !placed.has(e))];
}

/** Everything `entry` declared it knew, directly or through what it knew. */
function knownBy(entry: EntryJson, parents: Map<EntryJson, EntryJson[]>, into: Set<EntryJson>): void {
  for (const parent of parents.get(entry) ?? []) {
    if (into.has(parent)) continue;
    into.add(parent);
    knownBy(parent, parents, into);
  }
}

/** When the host received an entry, by `min(sentAt, recebidoEm)` (EW-RFC 0015 §6), or null. */
function receivedAtOf(entry: EntryJson): number | null {
  const times = [entry._recebidoEm, entry.sentAt].map((t) => (typeof t === 'string' ? Date.parse(t) : NaN)).filter((t) => !Number.isNaN(t));
  return times.length ? Math.min(...times) : null;
}

/**
 * Who reads a task's entries here, and who acts for each one.
 *
 * `devices` are the devices this app signs with for `did`: what they wrote was
 * applied here when it was written, by `act()` or `comment()`. The same
 * identity can also sign on a device of its own elsewhere (the native app joins
 * it through this app's custody, ADR-0035 of e-work), and what it does there
 * reaches this copy only through the host, so `self` acts for it. Until
 * 2026-11-14 every entry of the reader's identity was skipped: an approval
 * given on the phone never reached the copy here, and the completion that
 * answered it was refused and dropped.
 */
interface Reader {
  did: string;
  devices: ReadonlySet<string>;
  other: (entry: EntryJson) => Actor;
  self: (entry: EntryJson) => Actor;
}

/** The devices this app signs with for an account's identity (`DEVICES` in identity.ts). */
const APP_DEVICES: ReadonlySet<string> = new Set(Object.values(DEVICES).map((device) => device.id));

/** Who wrote an entry, as an actor here: a person, or anything autonomous. */
function kindOf(entry: EntryJson): Actor['kind'] {
  return entry.actorClass === 'human' ? 'human' : 'agent';
}

/** A comment the bridge carries for an entry already decided: logged, never thrown. */
function keepComment(s: Services, actor: Actor, taskId: string, text: string, uid: string): void {
  try {
    addComment(s, actor, taskId, text);
  } catch (error) {
    console.error(`[ework] comment of entry ${uid} on ${taskId} not kept:`, error instanceof Error ? error.message : error);
  }
}

/**
 * Turns a task's entries into status and activity here, once each, in the
 * order EW-RFC 0015 §6 gives the history: what the other side wrote, and what
 * the reader's own identity wrote on a device that is not this app's.
 *
 * Once means by uid, and not by place in the host's list. The reference host
 * orders that list by a counter of each identity, and prefers the reader's own
 * copy of an entry, so the same entry can come back further down. Counting
 * places applied it again: on 2026-11-06 an approval from the day before was
 * applied a second time right after a decline, and the task went back to
 * accepted.
 *
 * And an action that an action already applied declared it knew is history,
 * not a change: it arrived late, and applying it now would undo what answered it.
 *
 * An entry the task's status refuses (a complete while the task is still sent)
 * is kept with that status and tried again once the task has moved. Its
 * message shows as a comment right away, so nothing written waits unseen. On
 * 2026-11-11 and 12 six completions were refused once and dropped for good.
 */
function applyEntries(s: Services, task: TaskRow, listed: EntryJson[], reader: Reader): void {
  const parents = parentsOf(listed);
  const entries = causalOrder(listed, parents);
  const rows = s.db.all<{ uid: string; refused_status: string | null }>(
    `SELECT uid, refused_status FROM bridge_entries WHERE task_id = :id`,
    { id: task.id },
  );
  const seen = new Set(rows.filter((row) => row.refused_status === null).map((row) => row.uid));
  const refused = new Map(rows.filter((row) => row.refused_status !== null).map((row) => [row.uid, row.refused_status!] as const));
  const remember = (uid: string) => {
    seen.add(uid);
    refused.delete(uid);
    s.db.run(
      `INSERT INTO bridge_entries (task_id, uid) VALUES (:id, :uid)
       ON CONFLICT (task_id, uid) DO UPDATE SET refused_status = NULL`,
      { id: task.id, uid },
    );
  };
  const refuse = (uid: string, status: string) => {
    refused.set(uid, status);
    s.db.run(
      `INSERT INTO bridge_entries (task_id, uid, refused_status) VALUES (:id, :uid, :status)
       ON CONFLICT (task_id, uid) DO UPDATE SET refused_status = :status`,
      { id: task.id, uid, status },
    );
  };
  const isAction = (entry: EntryJson) => Boolean(typeof entry.action === 'string' ? entry.action : entry.action?.type);
  // What this app wrote for the reader was applied when it was written.
  const writtenHere = (entry: EntryJson) => entry.author === reader.did && reader.devices.has(String(entry.authorKey ?? ''));
  // A task from before this table: what reached the host before the last read
  // was in the list then, wherever it sits now. Without a time, the old count
  // decides, in the host's order, which is what it counted.
  if (rows.length === 0 && task.bridge_seen > 0) {
    const checked = task.bridge_checked_at ? Date.parse(task.bridge_checked_at) : NaN;
    listed.forEach((entry, i) => {
      if (typeof entry.uid !== 'string') return;
      const at = receivedAtOf(entry);
      if (at !== null && !Number.isNaN(checked) ? at <= checked : i < task.bridge_seen) remember(entry.uid);
    });
  }
  // What the actions already applied knew: arriving now, it is history. The
  // reader's own actions do not count: one of them can know an entry refused
  // here (an approval given after it), and that entry still has to be applied.
  const history = new Set<EntryJson>();
  for (const entry of entries) {
    if (typeof entry.uid === 'string' && seen.has(entry.uid) && entry.author !== reader.did && isAction(entry)) knownBy(entry, parents, history);
  }
  for (const entry of entries) {
    if (typeof entry.uid !== 'string' || seen.has(entry.uid)) continue;
    if (writtenHere(entry)) {
      remember(entry.uid);
      continue;
    }
    const current = getTask(s, task.id)!;
    // Refused before: tried again only once the task has moved.
    const refusedAt = refused.get(entry.uid);
    if (refusedAt === current.status) continue;
    const actor = entry.author === reader.did ? reader.self(entry) : reader.other(entry);
    const type = typeof entry.action === 'string' ? entry.action : entry.action?.type;
    const optionId = typeof entry.action?.optionId === 'string' ? entry.action.optionId : null;
    const message = typeof entry.message === 'string' && entry.message.trim() ? entry.message.trim() : null;
    // A refused action showed its message when it was refused.
    const note = refusedAt === undefined ? message : null;
    // When the sender does the work, confirm and contest answer its completion
    // (EW-RFC 0014 §5). Otherwise a contest is the issuer disputing a completion.
    const sender = current.executor === 'sender';
    const map: Record<string, ActionName> = {
      accept: 'accept',
      decline: 'decline',
      complete: 'complete',
      cancel: 'cancel',
      contest: sender ? 'contest' : 'reopen',
      ...(sender ? { confirm: 'confirm' as const } : {}),
    };
    // An answer with an option this task does not know still closes it; the
    // option is kept as a comment instead of being guessed. A plain complete,
    // from a client that does not read approvals, is the first option.
    const known = optionId && answerOptions(current).some((o) => o.id === optionId) ? optionId : null;
    const option = known ?? (optionId ? null : undefined);
    const action = type ? map[type] : undefined;
    const late = Boolean(action) && history.has(entry);
    try {
      if (late) {
        console.warn(`[ework] entry ${entry.uid} on ${task.id}: a ${type} an applied action already knew, kept as history`);
        if (note) addComment(s, actor, task.id, note);
      } else if (action) {
        applyAction(s, actor, task.id, action, note, option);
        knownBy(entry, parents, history);
        if (refusedAt !== undefined) console.log(`[ework] entry ${entry.uid} on ${task.id}: the ${type} refused while ${refusedAt} is applied now`);
      } else if (note) addComment(s, actor, task.id, note);
    } catch (error) {
      const status = getTask(s, task.id)!.status;
      console.error(
        `[ework] entry ${entry.uid} on ${task.id} not applied, tried again once the task moves from ${status}:`,
        error instanceof Error ? error.message : error,
      );
      refuse(entry.uid, status);
      // The message shows while its action waits.
      if (action && !late && note) keepComment(s, actor, task.id, note, entry.uid);
      continue;
    }
    remember(entry.uid);
    if (!late && type === 'complete' && optionId && !known) keepComment(s, actor, task.id, optionId, entry.uid);
  }
  s.db.run(`UPDATE tasks SET bridge_seen = :seen, bridge_checked_at = :now WHERE id = :id`, {
    id: task.id,
    seen: listed.length,
    now: nowIso(),
  });
}

// ---------------------------------------------------------------- inbound

const PRIORITY_FROM_URGENCY: Record<string, string> = { min: 'low', low: 'low', normal: 'normal', high: 'high', critical: 'urgent' };

function dueFromEwork(task: Record<string, any>): string | null {
  const due = typeof task.due === 'string' ? task.due : null;
  if (!due) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(due) || /T(23:59|00:00)(:00)?$/.test(due)) return due.slice(0, 10);
  try {
    return zonedToIso(due, typeof task.timeZone === 'string' ? task.timeZone : 'UTC');
  } catch {
    return due.slice(0, 10);
  }
}

/**
 * Who does an offered task. The host keeps an executor proposal only when it
 * names the issuer (ADR-0029), so an executor in the participants that is not
 * this person is the sender. An approval payload is a question to answer.
 */
function whoDoesIt(account: Full, task: Record<string, any>): { executor: Executor; answerKind: AnswerKind | null; options: AnswerOption[] } {
  const participants = (task.participants && typeof task.participants === 'object' ? Object.values(task.participants) : []) as Array<
    Record<string, any>
  >;
  const issuerExecutes = participants.some(
    (p) => Array.isArray(p?.roles) && p.roles.includes('executor') && typeof p.identity === 'string' && p.identity !== account.ework_did,
  );
  if (issuerExecutes) return { executor: 'sender', answerKind: null, options: [] };
  const payloads = Array.isArray(task['ework:payloads']) ? (task['ework:payloads'] as Array<Record<string, any>>) : [];
  const approval = payloads.find((p) => p?.type === 'ework.dev/payload/approval@1');
  if (!approval) return { executor: 'recipient', answerKind: null, options: [] };
  const options = (Array.isArray(approval.data?.options) ? (approval.data.options as Array<Record<string, any>>) : [])
    .filter((o) => typeof o?.id === 'string' && o.id.trim())
    .slice(0, 6)
    .map((o) => ({ id: String(o.id).slice(0, 40), label: typeof o.label === 'string' ? o.label.slice(0, 60) : null }));
  return { executor: 'none', answerKind: 'decision', options };
}

/** The status levels of EW-RFC 0007 §6, from the one that tells least. */
const LEVELS = ['none', 'receipt', 'milestones', 'full'] as const;
type Level = (typeof LEVELS)[number];

/**
 * The level in force for a task that came in: the lower of the relationship's
 * and the task's own, which can only narrow (EW-RFC 0007 §6). Read the way the
 * reference host reads it (`status_efetivo`), so this page says what the host
 * will do: an unknown value counts as `receipt`, and so does a missing relationship.
 */
export function effectiveLevel(relation: unknown, task: unknown): Level {
  const rank = (level: unknown) => {
    const index = LEVELS.indexOf(level as Level);
    return index < 0 ? 1 : index;
  };
  return LEVELS[Math.min(rank(relation ?? 'receipt'), typeof task === 'string' ? rank(task) : LEVELS.length - 1)];
}

/** The relationships this account granted, by the issuer's address: the newest one, as the host picks. */
type Relations = Map<string, { uid: string; level: string }>;

/**
 * The actions an offer's policy asks a written reason for (`messageRequired`
 * of `ework:execution`, EW-RFC 0014 §3), as stored on the task: a sorted JSON
 * list, or null when it asks for none.
 */
export function reasonsAsked(execution: unknown): string | null {
  const list = execution && typeof execution === 'object' ? (execution as { messageRequired?: unknown }).messageRequired : undefined;
  if (!Array.isArray(list)) return null;
  const names = [...new Set(list.filter((name): name is string => typeof name === 'string' && name.length > 0 && name.length <= 40))];
  return names.length ? JSON.stringify(names.sort()) : null;
}

function mirror(s: Services, account: Full, task: Record<string, any>, relations: Relations | null): void {
  const origin = task['ework:origin'] as { issuer?: string } | undefined;
  if (!origin?.issuer || typeof task.uid !== 'string') return;
  if (origin.issuer.toLowerCase() === account.ework_handle) return;
  const issuer = origin.issuer.toLowerCase();
  const existing = s.db.get<TaskRow>(
    `SELECT * FROM tasks WHERE channel = 'ework-in' AND bridge_uid = :uid AND recipient_email = :email`,
    { uid: task.uid, email: account.email },
  );
  const title = String(task.title ?? '').slice(0, 200) || '(untitled)';
  const description = typeof task.description === 'string' ? task.description.slice(0, 10_000) : null;
  const due = dueFromEwork(task);
  // Whether a comment reaches the sender. Without the list of relationships
  // this pass knows nothing new, and what was known stays.
  const relation = relations?.get(issuer);
  const consent = relations ? (relation?.uid ?? null) : (existing?.bridge_consent ?? null);
  const level = relations ? effectiveLevel(relation?.level, task['ework:statusSharing']) : (existing?.bridge_level ?? null);
  // What the sender's policy asks a reason for: this person's host refuses
  // those actions without one, so the page asks for it first. Kept up to date
  // like the rest, which also fills in the tasks that came before this column.
  const required = reasonsAsked(task['ework:execution']);
  if (existing) {
    if (existing.title !== title || existing.description !== description || existing.due !== due) {
      s.db.run(`UPDATE tasks SET title = :title, description = :description, due = :due, updated_at = :now WHERE id = :id`, {
        id: existing.id,
        title,
        description,
        due,
        now: nowIso(),
      });
      s.waiters.notify(existing.id);
    }
    if (existing.bridge_consent !== consent || existing.bridge_level !== level || existing.message_required !== required) {
      s.db.run(`UPDATE tasks SET bridge_consent = :consent, bridge_level = :level, message_required = :required WHERE id = :id`, {
        id: existing.id,
        consent,
        level,
        required,
      });
    }
    return;
  }
  const execution = task['ework:execution'] as { humanApproval?: string; autonomousAllowed?: boolean } | undefined;
  const { executor, answerKind, options } = whoDoesIt(account, task);
  const id = newId('tsk');
  const now = nowIso();
  s.db.tx(() => {
    s.db.run(
      `INSERT INTO tasks (id, sender_id, sender_email, recipient_email, placement, title, description, due, priority, status,
         requires_human, created_at, updated_at, channel, bridge_state, bridge_uid, bridge_issuer, bridge_consent, bridge_level,
         executor, answer_kind, answer_options, message_required)
       VALUES (:id, :sender_id, :issuer, :to, 'inbox', :title, :description, :due, :priority, 'sent',
         :requires_human, :now, :now, 'ework-in', 'delivered', :uid, :issuer, :consent, :level,
         :executor, :answer_kind, :answer_options, :required)`,
      {
        consent,
        level,
        required,
        executor,
        answer_kind: answerKind,
        answer_options: options.length ? JSON.stringify(options) : null,
        id,
        sender_id: networkAccountId(s),
        issuer,
        to: account.email,
        title,
        description,
        due,
        priority: PRIORITY_FROM_URGENCY[String(task['ework:urgency'] ?? 'normal')] ?? 'normal',
        requires_human: execution?.autonomousAllowed === false,
        now,
        uid: task.uid,
      },
    );
    s.db.run(
      `INSERT INTO events (id, task_id, type, actor_email, actor_kind, via, body, created_at)
       VALUES (:id, :task, 'created', :issuer, 'human', 'e-work', NULL, :now)`,
      { id: newId('evt'), task: id, issuer, now },
    );
  });
  const mirrored = getTask(s, id)!;
  emitWebhook(s, account.id, 'task.received', serializeTask(s, mirrored, { accountId: account.id, email: account.email }, false));
  notify(s, account.id, 'task.received', mirrored);
}

const lastSync = new Map<string, number>();

/** Mirrors one person's e-work box: permission requests and offered tasks. */
export async function syncAccount(s: Services, account: Full, force = false): Promise<void> {
  if (!force && Date.now() - (lastSync.get(account.id) ?? 0) < 20_000) return;
  lastSync.set(account.id, Date.now());
  const client = clientFor(s, account, 'web');
  const [tasks, quarantine, consents] = await client.rpc([
    ['Task/get', {}],
    ['Quarantine/list', {}],
    ['Consent/list', {}],
  ]);
  // The relationships this person granted, and the level each one tells the
  // sender (EW-RFC 0007 §6): `role` is `recipient` on the side that granted.
  let relations: Relations | null = null;
  if (consents && !('error' in consents)) {
    relations = new Map();
    for (const c of (consents.list ?? []) as Array<Record<string, any>>) {
      const issuer = String(c.issuer ?? '').toLowerCase();
      if (c.role !== 'recipient' || c.state !== 'granted' || !issuer || typeof c.uid !== 'string' || relations.has(issuer)) continue;
      relations.set(issuer, { uid: c.uid, level: String(c.statusPolicy ?? 'receipt') });
    }
  }
  if (quarantine && !('error' in quarantine)) {
    const ids: string[] = [];
    for (const request of (quarantine.list ?? []) as Array<Record<string, any>>) {
      ids.push(String(request.id));
      const body = request.request?.body ?? {};
      const added = s.db.run(
        `INSERT INTO ework_requests (id, account_id, issuer, name, purpose, sample, created, state, updated_at)
         VALUES (:id, :account, :issuer, :name, :purpose, :sample, :created, 'pending', :now)
         ON CONFLICT (id) DO NOTHING`,
        {
          id: String(request.id),
          account: account.id,
          issuer: String(request.issuer ?? '').toLowerCase(),
          name: typeof body.name === 'string' ? body.name.slice(0, 120) : null,
          purpose: typeof body.purpose === 'string' ? body.purpose.slice(0, 500) : null,
          sample: typeof body.sample === 'string' ? body.sample.slice(0, 200) : null,
          created: String(request.created ?? nowIso()),
          now: nowIso(),
        },
      );
      // Someone new asking to send tasks: the first thing a person should not miss.
      if (added) {
        notify(s, account.id, 'contact.request', null, {
          actor: String(request.issuer ?? '').toLowerCase() || null,
          body: typeof body.sample === 'string' ? body.sample.slice(0, 200) : null,
        });
      }
    }
    const pending = s.db.all<{ id: string }>(`SELECT id FROM ework_requests WHERE account_id = :account AND state = 'pending'`, {
      account: account.id,
    });
    for (const row of pending) {
      if (!ids.includes(row.id)) {
        s.db.run(`UPDATE ework_requests SET state = 'gone', updated_at = :now WHERE id = :id`, { id: row.id, now: nowIso() });
      }
    }
  }
  if (tasks && !('error' in tasks)) {
    for (const task of (tasks.list ?? []) as Array<Record<string, any>>) mirror(s, account, task, relations);
  }
}

async function processInbound(s: Services): Promise<void> {
  const accounts = s.db.all<Full>(`SELECT * FROM accounts WHERE ework_handle IS NOT NULL AND ework_secret IS NOT NULL`);
  for (const account of accounts) {
    try {
      await syncAccount(s, account);
    } catch (error) {
      console.error(`[ework] sync ${account.ework_handle}:`, error instanceof Error ? error.message : error);
    }
  }
  // The issuer's side of tasks that came in: cancellations, disputes, messages.
  const due = s.db.all<TaskRow>(
    `SELECT * FROM tasks WHERE channel = 'ework-in' AND bridge_uid IS NOT NULL
       AND status IN ('sent', 'accepted', 'awaiting_confirmation', 'completed')
       AND (bridge_checked_at IS NULL OR bridge_checked_at < :before) ORDER BY bridge_checked_at LIMIT 30`,
    { before: new Date(Date.now() - CHECK_EVERY_MS).toISOString() },
  );
  const network = due.length ? networkAccountId(s) : '';
  for (const task of due) {
    const account = s.db.get<Full>(`SELECT * FROM accounts WHERE email = :email`, { email: task.recipient_email });
    if (!account || !hasIdentity(account)) continue;
    try {
      const entries = (await clientFor(s, account, 'web').entriesOf([task.bridge_uid!])).get(task.bridge_uid!) ?? [];
      applyEntries(s, getTask(s, task.id)!, entries, {
        did: account.ework_did!,
        devices: APP_DEVICES,
        other: (entry) => ({ accountId: network, email: task.sender_email, kind: kindOf(entry), via: 'e-work' }),
        self: (entry) => ({ accountId: account.id, email: account.email, kind: kindOf(entry), via: 'e-work' }),
      });
    } catch (error) {
      console.error(`[ework] entries of ${task.id}:`, error instanceof Error ? error.message : error);
    }
  }
}

export interface RequestRow {
  id: string;
  account_id: string;
  issuer: string;
  name: string | null;
  purpose: string | null;
  sample: string | null;
  created: string;
  state: 'pending' | 'granted' | 'ignored' | 'gone';
}

export function pendingRequests(s: Services, accountId: string): RequestRow[] {
  return s.db.all<RequestRow>(`SELECT * FROM ework_requests WHERE account_id = :account AND state = 'pending' ORDER BY created DESC`, {
    account: accountId,
  });
}

/**
 * Grants the request on the person's e-work host: their host mints the
 * relationship address. At the `full` level (EW-RFC 0007 §6), because here
 * both sides of a task see its comments: below it, what the recipient writes
 * would stay with them (EW-RFC 0015 §5.1).
 */
export async function allowRequest(s: Services, account: Full, id: string, device: 'web' | 'agent' = 'web'): Promise<RequestRow> {
  const row = s.db.get<RequestRow>(`SELECT * FROM ework_requests WHERE id = :id AND account_id = :account`, { id, account: account.id });
  if (!row || row.state !== 'pending') throw new TaskError('not_found', 404, 'Request not found.', 'not_found');
  try {
    // The device that signs says who granted: the website (a person) or an
    // API key (an agent), as every other entry does.
    await clientFor(s, account, device).call('Consent/grant', { id, statusPolicy: 'full' });
  } catch (error) {
    throw new TaskError('ework_error', 502, `e-work refused: ${error instanceof Error ? error.message : error}`, 'ework');
  }
  s.db.run(`UPDATE ework_requests SET state = 'granted', updated_at = :now WHERE id = :id`, { id, now: nowIso() });
  return row;
}

/** Ignoring is local and silent: the request stays in their e-work quarantine, unanswered. */
export function ignoreRequest(s: Services, accountId: string, id: string): boolean {
  return (
    s.db.run(`UPDATE ework_requests SET state = 'ignored', updated_at = :now WHERE id = :id AND account_id = :account AND state = 'pending'`, {
      id,
      account: accountId,
      now: nowIso(),
    }) > 0
  );
}

// ---------------------------------------------------------------- actions here, mirrored there

/**
 * The person sees a generic "e-work did not accept it"; the host's reason goes
 * to the log, since it is the only place that says why (a policy, the chain of
 * entries, a pending dependency).
 */
function ework(error: unknown, what: string): TaskError {
  const message = error instanceof EworkError || error instanceof Error ? error.message : String(error);
  console.warn(`[ework] refused ${what}: ${message}`);
  return new TaskError('ework_error', 502, `e-work refused: ${message}`, 'ework');
}

/**
 * Applies an action, telling the e-work host first when the task lives there
 * too. `option` is the answer chosen for a task nobody does.
 */
export async function act(
  s: Services,
  actor: Actor,
  taskId: string,
  action: ActionName,
  comment?: string | null,
  option?: string | null,
): Promise<TaskRow> {
  const { task, role, noop } = checkAction(s, actor, taskId, action);
  if (noop) return task;
  requireReason(task, action, comment);
  const answer = answerFor(task, action, option);
  const note = commentText(comment).slice(0, COMMENT_MAX);
  const device = actor.kind === 'human' ? 'web' : 'agent';
  try {
    if (task.channel === 'ework' && task.bridge_uid && task.bridge_state === 'delivered' && role === 'sender') {
      const issuer = issuerOf(s, task.bridge_issuer, device);
      if (issuer && action === 'cancel') await issuer.client.addEntry(task.bridge_uid, note, 'cancel');
      // The issuer is the executor here (ADR-0029): its completion goes to the
      // recipient's host, which waits for the recipient to confirm it.
      if (issuer && action === 'complete') await issuer.client.addEntry(task.bridge_uid, note, 'complete');
      if (issuer && action === 'reopen') {
        if (task.executor === 'sender') {
          throw new TaskError('invalid_state', 409, 'On e-work, a confirmed task is reopened by whoever received it.', 'invalid_state');
        }
        await issuer.client.addEntry(task.bridge_uid, note, 'contest');
      }
    } else if (task.channel === 'ework-in' && task.bridge_uid && role === 'recipient') {
      if (action === 'reopen') {
        throw new TaskError('invalid_state', 409, 'A task that came from e-work is reopened by whoever sent it.', 'invalid_state');
      }
      const account = fullAccount(s, actor.accountId!);
      if (!account || !hasIdentity(account)) throw new TaskError('forbidden', 403, 'This account has no e-work address.', 'forbidden');
      // An answer travels as `complete` with the option (EW-RFC 0008 §5); seeing a notice is a plain complete.
      const entryAction = action === 'complete' && answer && answer !== 'ack' ? { type: 'complete', optionId: answer } : action;
      await clientFor(s, account, device).addEntry(task.bridge_uid, note, entryAction);
    }
  } catch (error) {
    throw error instanceof TaskError ? error : ework(error, `${action} on ${taskId}`);
  }
  return applyAction(s, actor, taskId, action, comment, option);
}

/** Adds a comment, and sends it as an entry when the task lives on e-work too. */
export async function comment(s: Services, actor: Actor, taskId: string, body: unknown): Promise<TaskRow> {
  const task = getTask(s, taskId);
  const role = task ? roleOf(task, actor) : null;
  const text = commentText(body);
  if (task && role && text && text.length <= COMMENT_MAX && task.bridge_uid) {
    const device = actor.kind === 'human' ? 'web' : 'agent';
    try {
      if (task.channel === 'ework' && task.bridge_state === 'delivered' && role === 'sender') {
        await issuerOf(s, task.bridge_issuer, device)?.client.addEntry(task.bridge_uid, text);
      } else if (task.channel === 'ework-in' && role === 'recipient') {
        // Directed at the sender when the relationship lets comments out
        // (EW-RFC 0015 §5.1), and a personal note otherwise: the page said
        // which before the person wrote it.
        const account = fullAccount(s, actor.accountId!);
        const audience = task.bridge_level === 'full' ? 'relation' : undefined;
        if (account && hasIdentity(account)) await clientFor(s, account, device).addEntry(task.bridge_uid, text, undefined, audience);
      }
    } catch (error) {
      throw ework(error, `comment on ${taskId}`);
    }
  }
  return addComment(s, actor, taskId, body);
}

/**
 * Lets the sender of a task that came in read this person's comments: the
 * relationship goes to `full`, by revising the agreement (EW-RFC 0007 §4.1).
 * It covers what is written from now on, on every task of that relationship;
 * what was already written stays a personal note.
 */
export async function shareComments(s: Services, account: Full, taskId: string): Promise<TaskRow> {
  const task = getTask(s, taskId);
  if (!task || task.channel !== 'ework-in' || task.recipient_email !== account.email || !task.bridge_consent) {
    throw new TaskError('not_found', 404, 'Task not found.', 'not_found');
  }
  try {
    await clientFor(s, account, 'web').call('Consent/revise', { uid: task.bridge_consent, statusPolicy: 'full' });
  } catch (error) {
    throw ework(error, `share comments on ${taskId}`);
  }
  await syncAccount(s, account, true);
  return getTask(s, taskId)!;
}

// ---------------------------------------------------------------- start

/** Tasks sent by e-mail to domains that run e-work, before routing knew better. */
export async function adoptEmailTasks(s: Services): Promise<number> {
  const open = s.db.all<TaskRow>(
    `SELECT * FROM tasks WHERE channel = 'poc' AND placement = 'request' AND status = 'sent' AND created_at > :since`,
    { since: new Date(Date.now() - 30 * 86_400_000).toISOString() },
  );
  let adopted = 0;
  for (const task of open) {
    const route = await routeFor(s, task.recipient_email, { accountId: task.sender_id, email: task.sender_email, kind: 'human', via: task.via });
    if (route.channel !== 'ework') continue;
    s.db.run(`UPDATE tasks SET channel = 'ework', placement = 'remote', bridge_state = 'pending', bridge_issuer = :issuer WHERE id = :id`, {
      id: task.id,
      issuer: route.issuer,
    });
    adopted++;
  }
  return adopted;
}

/** One-time fixes for rows written before issuers had a name. */
export function backfillIssuers(s: Services): void {
  if (!s.bridge) return;
  const gateway = s.bridge.client.handle;
  s.db.run(`UPDATE OR IGNORE ework_consents SET issuer = :gateway WHERE issuer = ''`, { gateway });
  s.db.run(`DELETE FROM ework_consents WHERE issuer = ''`);
  s.db.run(`UPDATE tasks SET bridge_issuer = :gateway WHERE channel = 'ework' AND bridge_issuer IS NULL`, { gateway });
}

export async function processBridge(s: Services): Promise<void> {
  await processOutbound(s);
  await processInbound(s);
}

export function startBridgeWorker(s: Services): () => void {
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
        await processBridge(s);
      } while (again);
    } catch (error) {
      console.error('[ework]', error instanceof Error ? error.message : error);
    } finally {
      running = false;
    }
  };
  // Started by a request, never awaited by it: its e-work steps are not the request's.
  s.kickBridge = () => {
    detached(() => track(s, pass()));
  };
  const interval = setInterval(() => void pass(), 15_000);
  return () => clearInterval(interval);
}
