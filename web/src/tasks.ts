// The domain: tasks, their lifecycle, consent and who hears about what.
//
// A task goes from a sender to one address. On the recipient's side it lands
// in one of three places, decided by consent (EW-RFC 0007): the inbox (allowed
// sender), requests (first contact) or nowhere (blocked sender, silently). The
// sender never learns which: a blocked sender just keeps seeing "sent".

import { newTaskEmail, updateEmail } from './emails.ts';
import { newId, nowIso } from './ids.ts';
import { isLocale, translator, type Locale, type Vars } from './i18n.ts';
import { queueMail, recentMails, type Services } from './services.ts';
import { notify } from './notifications.ts';
import { isTimeZone, zonedToIso } from './time.ts';
import { emitWebhook, type EventType } from './webhooks.ts';

/** `awaiting_confirmation`: the sender did the work and the recipient has to confirm it (EW-RFC 0014 §5). */
export type Status = 'sent' | 'accepted' | 'awaiting_confirmation' | 'declined' | 'completed' | 'canceled';
export type Priority = 'low' | 'normal' | 'high' | 'urgent';
/** Where the recipient sees it: here (inbox or requests), nowhere (blocked) or on their own e-work host (remote). */
export type Placement = 'inbox' | 'request' | 'hidden' | 'remote';
export type ActionName = 'accept' | 'decline' | 'complete' | 'reopen' | 'cancel' | 'confirm' | 'contest';
export type Role = 'sender' | 'recipient' | 'both';
/**
 * Who does the work. `recipient` is the default. `sender`: whoever asks does it
 * once the recipient approves, and the recipient confirms it was done (ADR-0029).
 * `none`: there is no work, only an answer that closes the task.
 */
export type Executor = 'recipient' | 'sender' | 'none';
/** With nobody doing work: a decision (yes or no) or a notice (seen). */
export type AnswerKind = 'decision' | 'notice';
export interface AnswerOption {
  id: string;
  label: string | null;
}

export const PRIORITIES: Priority[] = ['low', 'normal', 'high', 'urgent'];
export const STATUSES: Status[] = ['sent', 'accepted', 'awaiting_confirmation', 'declined', 'completed', 'canceled'];
export const ACTIONS: ActionName[] = ['accept', 'decline', 'complete', 'reopen', 'cancel', 'confirm', 'contest'];
export const OPEN: Status[] = ['sent', 'accepted', 'awaiting_confirmation'];
export const EXECUTORS: Executor[] = ['recipient', 'sender', 'none'];
/** A decision made here: the labels come from the reader's language. */
export const DECISION_OPTIONS: AnswerOption[] = [
  { id: 'yes', label: null },
  { id: 'no', label: null },
];

export interface Account {
  id: string;
  email: string;
  name: string | null;
  locale: string;
  /** The IANA time zone their browser last reported; null until it did. */
  time_zone: string | null;
  notify_email: number;
  created_at: string;
}

/** The time zone someone reads times in: theirs, or the site's until their browser says. */
export function zoneOf(s: Services, who: { accountId?: string | null; email?: string | null }): string {
  const row = who.accountId
    ? s.db.get<{ time_zone: string | null }>(`SELECT time_zone FROM accounts WHERE id = :id`, { id: who.accountId })
    : who.email
      ? s.db.get<{ time_zone: string | null }>(`SELECT time_zone FROM accounts WHERE email = :email`, { email: who.email })
      : undefined;
  const zone = row?.time_zone;
  return isTimeZone(zone) ? zone : s.config.timeZone;
}

/** Who is acting. `via` is the API key name when an agent acts. */
export interface Actor {
  accountId: string | null;
  email: string;
  kind: 'human' | 'agent';
  via: string | null;
}

export interface Viewer {
  accountId: string;
  email: string;
}

export interface TaskRow {
  id: string;
  sender_id: string;
  sender_email: string;
  recipient_email: string;
  placement: Placement;
  title: string;
  description: string | null;
  due: string | null;
  priority: Priority;
  status: Status;
  action_label: string | null;
  action_url: string | null;
  requires_human: number;
  metadata: string | null;
  via: string | null;
  created_at: string;
  updated_at: string;
  seen_at: string | null;
  /** `poc`: delivered here (and by e-mail). `ework`: sent out through e-work. `ework-in`: arrived from e-work. */
  channel: 'poc' | 'ework' | 'ework-in';
  /** The e-work address that issued it: the gateway or a person's own address. */
  bridge_issuer: string | null;
  bridge_state: 'pending' | 'awaiting_consent' | 'delivering' | 'delivered' | 'failed' | 'other_sender' | null;
  bridge_uid: string | null;
  bridge_alias: string | null;
  bridge_error: string | null;
  /** How many entries the host listed at the last read. Which ones were applied is in `bridge_entries`, by uid. */
  bridge_seen: number;
  bridge_checked_at: string | null;
  /** On `ework-in`: the uid of the relationship this account granted the sender. */
  bridge_consent: string | null;
  /** On `ework-in`: the effective status level, the lower of the relationship's and the task's (EW-RFC 0007 §6). */
  bridge_level: 'none' | 'receipt' | 'milestones' | 'full' | null;
  /** On `ework-in`: JSON list of the actions the task's policy asks a reason for (`messageRequired`, EW-RFC 0014 §3). */
  message_required: string | null;
  executor: Executor;
  /** Only when `executor` is `none`. */
  answer_kind: AnswerKind | null;
  /** The option chosen: `yes`, `no`, `ack`, or an id from `answer_options`. */
  answer: string | null;
  /** JSON `AnswerOption[]`, for a decision that came from e-work with its own options. */
  answer_options: string | null;
}

export interface EventRow {
  id: string;
  task_id: string;
  type: string;
  actor_email: string | null;
  actor_kind: 'human' | 'agent' | 'system';
  via: string | null;
  body: string | null;
  created_at: string;
}

export interface ContactRow {
  owner_email: string;
  sender_email: string;
  state: 'allowed' | 'blocked';
  auto_accept: number;
  updated_at: string;
}

export class TaskError extends Error {
  readonly code: string;
  readonly status: number;
  /** Finer reason, used to pick a translated message in the web app. */
  readonly reason: string | null;
  /** Values the translated message fills in, such as the address that was taken. */
  readonly params: Vars;
  constructor(code: string, status: number, message: string, reason: string | null = null, params: Vars = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.reason = reason;
    this.params = params;
  }
}

const invalid = (reason: string, message: string) => new TaskError('validation_error', 422, message, reason);
const notFound = () => new TaskError('not_found', 404, 'Task not found.', 'not_found');

/**
 * The longest comment, counted the way a browser counts a textarea: UTF-16
 * code units, a line break being one. The comment box carries the same number
 * as its `maxlength`, so the page stops typing exactly where this would refuse.
 *
 * A comment also travels as an e-work entry, and it fits there with room to
 * spare: without control characters (see `commentText`), a code unit takes at
 * most three bytes of JSON, so the longest comment is 192 KiB, under the
 * 256 KiB per envelope the reference host announces in `limits`
 * (EW-RFC 0004 §1) and that EW-RFC 0001 proposes as the normative limit.
 */
export const COMMENT_MAX = 65_536;

/**
 * A comment as the person wrote it. Browsers count a line break as one
 * character and send it as CRLF; control characters other than tab and line
 * break are never meant and print as nothing.
 */
export function commentText(body: unknown): string {
  if (typeof body !== 'string') return '';
  return body
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
}

// ---------------------------------------------------------------- input

const EMAIL = /^[^\s@<>()",;:\\]+@[^\s@<>()",;:\\]+\.[a-z0-9-]{2,}$/i;

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && EMAIL.test(email) ? email : null;
}

export const domainOf = (email: string): string => email.slice(email.lastIndexOf('@') + 1);
export const localPartOf = (email: string): string => email.slice(0, email.lastIndexOf('@'));

export interface SendInput {
  to?: unknown;
  title?: unknown;
  description?: unknown;
  due?: unknown;
  priority?: unknown;
  action?: unknown;
  requires_human?: unknown;
  metadata?: unknown;
  /** `recipient` (default), `sender` or `none`. */
  executor?: unknown;
  /** With `executor: none`: `decision` (default) or `notice`. */
  answer?: unknown;
}

interface Clean {
  to: string;
  title: string;
  description: string | null;
  due: string | null;
  priority: Priority;
  actionLabel: string | null;
  actionUrl: string | null;
  requiresHuman: boolean;
  metadata: string | null;
  executor: Executor;
  answerKind: AnswerKind | null;
}

const given = (value: unknown): boolean => value !== undefined && value !== null && value !== '';

/**
 * A calendar day stays a day. A date-time becomes an instant: with an offset
 * it is exact, and without one it is the sender's local time in `timeZone`.
 * Read without a zone, it would be UTC, the server's: "17:00" would land three
 * hours early for someone in Brazil.
 */
export function parseDue(value: unknown, timeZone: string): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw invalid('due', '`due` must be a date (2026-11-10) or an ISO 8601 date-time.');
  const text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [y, m, d] = text.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    if (date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d) return text;
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) {
    const iso = zonedToIso(text.replace(/\.\d+$/, ''), timeZone);
    if (!Number.isNaN(new Date(iso).getTime())) return iso;
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)) {
    const date = new Date(text);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  throw invalid('due', '`due` must be a date (2026-11-10) or an ISO 8601 date-time.');
}

function truthy(value: unknown): boolean {
  return value === true || value === 'true' || value === 'on' || value === '1' || value === 1;
}

function clean(input: SendInput, timeZone: string): Clean {
  const to = normalizeEmail(input.to);
  if (!to) throw invalid('to', '`to` must be a valid e-mail address.');

  const title = typeof input.title === 'string' ? input.title.trim().replace(/\s+/g, ' ') : '';
  if (!title || title.length > 200) throw invalid('title', '`title` is required, up to 200 characters.');

  let description: string | null = null;
  if (input.description !== undefined && input.description !== null && input.description !== '') {
    if (typeof input.description !== 'string' || input.description.length > 10_000) {
      throw invalid('description', '`description` must be a string up to 10,000 characters.');
    }
    description = input.description.trim() || null;
  }

  let priority: Priority = 'normal';
  if (input.priority !== undefined && input.priority !== null && input.priority !== '') {
    if (!PRIORITIES.includes(input.priority as Priority)) {
      throw invalid('priority', '`priority` must be one of low, normal, high, urgent.');
    }
    priority = input.priority as Priority;
  }

  let actionLabel: string | null = null;
  let actionUrl: string | null = null;
  if (input.action !== undefined && input.action !== null) {
    const action = input.action as { label?: unknown; url?: unknown };
    const label = typeof action.label === 'string' ? action.label.trim() : '';
    const url = typeof action.url === 'string' ? action.url.trim() : '';
    let ok = label.length > 0 && label.length <= 40 && url.length <= 2000;
    try {
      ok = ok && new URL(url).protocol === 'https:';
    } catch {
      ok = false;
    }
    if (!ok) throw invalid('action', '`action` needs a `label` (up to 40 characters) and an https `url`.');
    actionLabel = label;
    actionUrl = url;
  }

  let metadata: string | null = null;
  if (input.metadata !== undefined && input.metadata !== null) {
    const valid = typeof input.metadata === 'object' && !Array.isArray(input.metadata);
    metadata = valid ? JSON.stringify(input.metadata) : null;
    if (!valid || (metadata?.length ?? 0) > 4096) throw invalid('metadata', '`metadata` must be a JSON object up to 4 KB.');
  }

  let executor: Executor = 'recipient';
  if (given(input.executor)) {
    if (!EXECUTORS.includes(input.executor as Executor)) {
      throw invalid('executor', '`executor` must be one of recipient, sender, none.');
    }
    executor = input.executor as Executor;
  }
  let answerKind: AnswerKind | null = null;
  if (executor === 'none') {
    const kind = given(input.answer) ? input.answer : 'decision';
    if (kind !== 'decision' && kind !== 'notice') throw invalid('answer', '`answer` must be decision or notice.');
    answerKind = kind;
  } else if (given(input.answer)) {
    throw invalid('answer', '`answer` only applies when `executor` is none.');
  }

  return {
    to,
    title,
    description,
    due: parseDue(input.due, timeZone),
    priority,
    actionLabel,
    actionUrl,
    requiresHuman: truthy(input.requires_human),
    metadata,
    executor,
    answerKind,
  };
}

// ---------------------------------------------------------------- queries

export function getTask(s: Services, id: string): TaskRow | undefined {
  return s.db.get<TaskRow>(`SELECT * FROM tasks WHERE id = :id`, { id });
}

export function accountByEmail(s: Services, email: string): Account | undefined {
  return s.db.get<Account>(`SELECT * FROM accounts WHERE email = :email`, { email });
}

export function accountById(s: Services, id: string): Account | undefined {
  return s.db.get<Account>(`SELECT * FROM accounts WHERE id = :id`, { id });
}

export function roleOf(task: TaskRow, viewer: { accountId: string | null; email: string }): Role | null {
  const sender = viewer.accountId !== null && task.sender_id === viewer.accountId;
  // A remote task lives on the recipient's own e-work host: only the bridge,
  // which has no account here, acts for them.
  const recipient =
    task.recipient_email === viewer.email &&
    (task.placement === 'inbox' || task.placement === 'request' || (task.placement === 'remote' && viewer.accountId === null));
  if (sender && recipient) return 'both';
  if (sender) return 'sender';
  if (recipient) return 'recipient';
  return null;
}

export function visibleTask(s: Services, viewer: Viewer, id: string): { task: TaskRow; role: Role } | null {
  const task = getTask(s, id);
  if (!task) return null;
  const role = roleOf(task, viewer);
  return role ? { task, role } : null;
}

/**
 * This person's own copy of the e-work task behind another copy's id, if they
 * have one. A task that went over e-work has a copy on each side, and a link
 * to the other side's (in an e-mail or a notification sent before 2026-11-14)
 * should open theirs.
 */
export function ownCopyOf(s: Services, viewer: Viewer, id: string): string | null {
  const uid = s.db.get<{ bridge_uid: string | null }>(`SELECT bridge_uid FROM tasks WHERE id = :id`, { id })?.bridge_uid;
  if (!uid) return null;
  const copies = s.db.all<{ id: string }>(`SELECT id FROM tasks WHERE bridge_uid = :uid AND id <> :id`, { uid, id });
  return copies.find((copy) => visibleTask(s, viewer, copy.id))?.id ?? null;
}

export function taskEvents(s: Services, taskId: string): EventRow[] {
  return s.db.all<EventRow>(`SELECT * FROM events WHERE task_id = :id ORDER BY created_at, rowid`, { id: taskId });
}

export type InboxView = 'todo' | 'requests' | 'done' | 'all';
export type SentView = 'open' | 'closed' | 'all';

const INBOX_WHERE: Record<InboxView, string> = {
  todo: `placement = 'inbox' AND status IN ('sent', 'accepted', 'awaiting_confirmation')`,
  requests: `placement = 'request' AND status = 'sent'`,
  done: `placement IN ('inbox', 'request') AND status IN ('completed', 'declined', 'canceled')`,
  all: `placement IN ('inbox', 'request')`,
};

const SENT_WHERE: Record<SentView, string> = {
  open: `status IN ('sent', 'accepted', 'awaiting_confirmation')`,
  closed: `status IN ('completed', 'declined', 'canceled')`,
  all: `1 = 1`,
};

function cursorClause(cursor: string | null | undefined): { sql: string; params: Record<string, string> } {
  if (!cursor) return { sql: '', params: {} };
  try {
    const [at, id] = Buffer.from(cursor, 'base64url').toString().split('|');
    if (!at || !id) return { sql: '', params: {} };
    return { sql: ` AND (created_at < :c_at OR (created_at = :c_at AND id < :c_id))`, params: { c_at: at, c_id: id } };
  } catch {
    return { sql: '', params: {} };
  }
}

export const cursorOf = (task: TaskRow): string => Buffer.from(`${task.created_at}|${task.id}`).toString('base64url');

export function listInbox(s: Services, email: string, view: InboxView, limit = 50, cursor?: string | null): TaskRow[] {
  const c = cursorClause(cursor);
  return s.db.all<TaskRow>(
    `SELECT * FROM tasks WHERE recipient_email = :email AND ${INBOX_WHERE[view]}${c.sql}
     ORDER BY created_at DESC, id DESC LIMIT :limit`,
    { email, limit, ...c.params },
  );
}

export function listSent(s: Services, accountId: string, view: SentView, limit = 50, cursor?: string | null): TaskRow[] {
  const c = cursorClause(cursor);
  return s.db.all<TaskRow>(
    `SELECT * FROM tasks WHERE sender_id = :account AND ${SENT_WHERE[view]}${c.sql}
     ORDER BY created_at DESC, id DESC LIMIT :limit`,
    { account: accountId, limit, ...c.params },
  );
}

export function inboxCounts(s: Services, email: string): { todo: number; requests: number; unseen: number } {
  const row = s.db.get<{ todo: number; requests: number; unseen: number }>(
    `SELECT
       SUM(CASE WHEN ${INBOX_WHERE.todo} THEN 1 ELSE 0 END) AS todo,
       SUM(CASE WHEN ${INBOX_WHERE.requests} THEN 1 ELSE 0 END) AS requests,
       SUM(CASE WHEN placement = 'inbox' AND status = 'sent' AND seen_at IS NULL THEN 1 ELSE 0 END) AS unseen
     FROM tasks WHERE recipient_email = :email`,
    { email },
  );
  return { todo: row?.todo ?? 0, requests: row?.requests ?? 0, unseen: row?.unseen ?? 0 };
}

const PRIORITY_RANK: Record<Priority, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

/** Order for a to-do list: urgent first, then whatever is due soonest. */
export function sortForTodo(tasks: TaskRow[]): TaskRow[] {
  return [...tasks].sort((a, b) => {
    const p = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
    if (p !== 0) return p;
    if (a.due && b.due) return a.due.localeCompare(b.due);
    if (a.due) return -1;
    if (b.due) return 1;
    return b.created_at.localeCompare(a.created_at);
  });
}

export function markSeen(s: Services, task: TaskRow, role: Role): void {
  if (role !== 'sender' && !task.seen_at) {
    s.db.run(`UPDATE tasks SET seen_at = :now WHERE id = :id`, { id: task.id, now: nowIso() });
  }
}

// ---------------------------------------------------------------- output

export function taskUrl(s: Services, id: string): string {
  return `${s.config.publicUrl}/t/${id}`;
}

export function serializeEvent(event: EventRow) {
  return {
    type: event.type,
    actor: event.actor_email,
    actor_type: event.actor_kind,
    via: event.via,
    body: event.body,
    created_at: event.created_at,
  };
}

/** The answers a task with nobody doing work accepts: its own options, yes or no, or just "seen". */
export function answerOptions(task: TaskRow): AnswerOption[] {
  if (task.executor !== 'none') return [];
  if (task.answer_kind === 'notice') return [{ id: 'ack', label: null }];
  if (task.answer_options) {
    try {
      const parsed = JSON.parse(task.answer_options) as AnswerOption[];
      if (Array.isArray(parsed) && parsed.length) return parsed;
    } catch {
      // A stored list that does not parse falls back to yes or no.
    }
  }
  return DECISION_OPTIONS;
}

export function serializeTask(s: Services, task: TaskRow, viewer: { accountId: string | null; email: string }, withEvents = true) {
  const role = roleOf(task, viewer);
  const isSender = role === 'sender' || role === 'both';
  return {
    object: 'task',
    id: task.id,
    from: task.sender_email,
    to: task.recipient_email,
    title: task.title,
    description: task.description,
    due: task.due,
    priority: task.priority,
    status: task.status,
    direction: role === 'both' ? 'self' : isSender ? 'outgoing' : 'incoming',
    request: !isSender && task.placement === 'request',
    executor: task.executor,
    ...(task.executor === 'none'
      ? { answer: { kind: task.answer_kind, options: answerOptions(task).map((o) => o.id), given: task.answer } }
      : {}),
    requires_human: task.requires_human === 1,
    action: task.action_url ? { label: task.action_label, url: task.action_url } : null,
    via: task.via,
    ...(isSender ? { metadata: task.metadata ? JSON.parse(task.metadata) : null } : {}),
    channel: task.channel === 'poc' ? 'poc' : 'ework',
    ...(isSender && task.channel === 'ework'
      ? { delivery: { network: 'ework', domain: domainOf(task.recipient_email), state: task.bridge_state, error: task.bridge_error } }
      : {}),
    url: taskUrl(s, task.id),
    created_at: task.created_at,
    updated_at: task.updated_at,
    ...(withEvents ? { events: taskEvents(s, task.id).map(serializeEvent) } : {}),
  };
}

// ---------------------------------------------------------------- contacts

export function getContact(s: Services, ownerEmail: string, senderEmail: string): ContactRow | undefined {
  return s.db.get<ContactRow>(`SELECT * FROM contacts WHERE owner_email = :owner AND sender_email = :sender`, {
    owner: ownerEmail,
    sender: senderEmail,
  });
}

export function listContacts(s: Services, ownerEmail: string): ContactRow[] {
  return s.db.all<ContactRow>(`SELECT * FROM contacts WHERE owner_email = :owner ORDER BY state, sender_email`, {
    owner: ownerEmail,
  });
}

/** Allowing a sender also moves their waiting requests to the inbox. */
export function allowSender(s: Services, ownerEmail: string, senderEmail: string, autoAccept?: boolean): void {
  const existing = getContact(s, ownerEmail, senderEmail);
  const auto = autoAccept ?? (existing?.state === 'allowed' ? existing.auto_accept === 1 : false);
  s.db.tx(() => {
    s.db.run(
      `INSERT INTO contacts (owner_email, sender_email, state, auto_accept, updated_at) VALUES (:owner, :sender, 'allowed', :auto, :now)
       ON CONFLICT (owner_email, sender_email) DO UPDATE SET state = 'allowed', auto_accept = :auto, updated_at = :now`,
      { owner: ownerEmail, sender: senderEmail, auto, now: nowIso() },
    );
    s.db.run(
      `UPDATE tasks SET placement = 'inbox' WHERE recipient_email = :owner AND sender_email = :sender AND placement = 'request'`,
      { owner: ownerEmail, sender: senderEmail },
    );
  });
}

/** Blocking is silent: the sender is not told, and their waiting requests disappear. */
export function blockSender(s: Services, ownerEmail: string, senderEmail: string): void {
  s.db.tx(() => {
    s.db.run(
      `INSERT INTO contacts (owner_email, sender_email, state, auto_accept, updated_at) VALUES (:owner, :sender, 'blocked', 0, :now)
       ON CONFLICT (owner_email, sender_email) DO UPDATE SET state = 'blocked', auto_accept = 0, updated_at = :now`,
      { owner: ownerEmail, sender: senderEmail, now: nowIso() },
    );
    s.db.run(
      `UPDATE tasks SET placement = 'hidden' WHERE recipient_email = :owner AND sender_email = :sender AND placement = 'request'`,
      { owner: ownerEmail, sender: senderEmail },
    );
  });
}

export function forgetSender(s: Services, ownerEmail: string, senderEmail: string): void {
  s.db.run(`DELETE FROM contacts WHERE owner_email = :owner AND sender_email = :sender`, {
    owner: ownerEmail,
    sender: senderEmail,
  });
}

// ---------------------------------------------------------------- events

function addEvent(
  s: Services,
  taskId: string,
  type: string,
  actor: { email: string | null; kind: 'human' | 'agent' | 'system'; via: string | null },
  body: string | null,
  at: string,
): void {
  s.db.run(
    `INSERT INTO events (id, task_id, type, actor_email, actor_kind, via, body, created_at)
     VALUES (:id, :task, :type, :email, :kind, :via, :body, :at)`,
    { id: newId('evt'), task: taskId, type, email: actor.email, kind: actor.kind, via: actor.via, body, at },
  );
}

// ---------------------------------------------------------------- limits

/**
 * Anti-abuse for an open demo. Asking a stranger is the scarce act (it can put
 * an e-mail in someone's mailbox), so it has the tightest budget.
 */
function checkSendingLimits(s: Services, actor: Actor, to: string): void {
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const row = s.db.get<{ total: number; strangers: number }>(
    `SELECT COUNT(*) AS total,
            COUNT(DISTINCT CASE WHEN placement IN ('request', 'remote') THEN recipient_email END) AS strangers
       FROM tasks WHERE sender_id = :account AND created_at > :since`,
    { account: actor.accountId, since },
  );
  if ((row?.total ?? 0) >= 500) {
    throw new TaskError('rate_limited', 429, 'Daily limit of 500 tasks reached.', 'rate_limited');
  }
  const self = to === actor.email;
  const sandbox = domainOf(to) === s.config.sandboxDomain;
  if (!self && !sandbox && !getContact(s, to, actor.email) && (row?.strangers ?? 0) >= 30) {
    throw new TaskError(
      'rate_limited',
      429,
      'Daily limit of 30 new recipients reached. Tasks to people who already allowed you still go through.',
      'rate_limited',
    );
  }
}

// ---------------------------------------------------------------- notifications

function localeFor(s: Services, email: string, fallback: Locale): Locale {
  const account = accountByEmail(s, email);
  return account && isLocale(account.locale) ? account.locale : fallback;
}

function notifyNewTask(s: Services, task: TaskRow, senderLocale: Locale): void {
  const recipient = accountByEmail(s, task.recipient_email);
  if (recipient && recipient.notify_email !== 1) return;
  if (task.placement === 'request') {
    // One e-mail per stranger per day, however many tasks they send.
    if (recentMails(s, task.recipient_email, 'task', 86_400_000, task.sender_email) > 0) return;
  } else if (recentMails(s, task.recipient_email, 'task', 3_600_000) >= 20) {
    return;
  }
  const locale = recipient && isLocale(recipient.locale) ? recipient.locale : senderLocale;
  queueMail(
    s,
    'task',
    task.sender_email,
    newTaskEmail(locale, {
      to: task.recipient_email,
      sender: task.sender_email,
      title: task.title,
      due: task.due,
      url: taskUrl(s, task.id),
      isRequest: task.placement === 'request',
      via: task.via,
      host: new URL(s.config.publicUrl).host,
      executorNote: executorNoteKey(task),
      timeZone: zoneOf(s, { email: task.recipient_email }),
    }),
  );
}

/** What the recipient should know about who does the work, when it is not them. */
export function executorNoteKey(task: TaskRow): string | null {
  if (task.executor === 'sender') return 'mail.task.executor.sender';
  if (task.executor === 'none') return task.answer_kind === 'notice' ? 'mail.task.executor.notice' : 'mail.task.executor.decision';
  return null;
}

const EVENT_WORD: Record<string, string> = {
  accepted: 'event.accepted',
  declined: 'event.declined',
  completed: 'event.completed',
  reopened: 'event.reopened',
  canceled: 'event.canceled',
  commented: 'event.commented',
  executed: 'event.executed',
  confirmed: 'event.confirmed',
  contested: 'event.contested',
  answered: 'event.answered',
};

/** Tells the other party by e-mail, if they are a person with an account who wants that, about a task they can open. */
function notifyUpdate(s: Services, task: TaskRow, toEmail: string, actor: Actor, event: string, comment: string | null): void {
  const account = accountByEmail(s, toEmail);
  if (!account || account.notify_email !== 1) return;
  if (!roleOf(task, { accountId: account.id, email: toEmail })) return;
  if (recentMails(s, toEmail, 'update', 600_000, task.id) >= 3) return;
  const locale: Locale = isLocale(account.locale) ? account.locale : 'en';
  const t = translator(locale);
  queueMail(
    s,
    'update',
    task.id,
    updateEmail(locale, {
      to: toEmail,
      actor: actor.via ? `${actor.email} (${t('task.via', { name: actor.via })})` : actor.email,
      what: t(EVENT_WORD[event] ?? 'event.commented'),
      title: task.title,
      url: taskUrl(s, task.id),
      comment,
    }),
  );
}

/**
 * Tells the account on the other side: its webhooks, and its notification
 * center. Only about a task it can open: a task that went over e-work has a
 * copy on each side, each with its own id, and the other side's account (when
 * it lives here too) hears from its own copy. A word about this one sent it to
 * a page it cannot open, where the bell never cleared (until 2026-11-14).
 */
function emitTo(s: Services, accountId: string | null | undefined, type: EventType, task: TaskRow, viewerEmail: string): void {
  if (!accountId) return;
  if (!roleOf(task, { accountId, email: viewerEmail })) return;
  emitWebhook(s, accountId, type, serializeTask(s, task, { accountId, email: viewerEmail }, false));
  notify(s, accountId, type, task);
}

// ---------------------------------------------------------------- create

/**
 * Creates a task. `route` comes from the bridge (`routeFor`), which needs the
 * network to know whether the recipient's domain runs e-work; keeping that
 * outside makes this function synchronous, so a check and an insert never
 * interleave with another request.
 */
export function createTask(
  s: Services,
  actor: Actor,
  input: SendInput,
  senderLocale: Locale = 'en',
  route: 'poc' | 'ework' = 'poc',
  issuer: string | null = null,
): TaskRow {
  if (!actor.accountId) throw new TaskError('forbidden', 403, 'Only accounts can send tasks.', 'forbidden');
  const data = clean(input, zoneOf(s, { accountId: actor.accountId }));
  checkSendingLimits(s, actor, data.to);

  const self = data.to === actor.email;
  const sandbox = domainOf(data.to) === s.config.sandboxDomain;
  const remote = route === 'ework' && !self && !sandbox && issuer !== null;
  // A note to self is done by whoever wrote it, whatever was asked.
  const executor: Executor = self ? 'recipient' : data.executor;
  const answerKind = executor === 'none' ? data.answerKind : null;
  let placement: Placement = 'request';
  let autoAccept = false;
  if (remote) {
    placement = 'remote';
  } else if (self || sandbox) {
    placement = 'inbox';
  } else {
    const contact = getContact(s, data.to, actor.email);
    if (contact?.state === 'blocked') placement = 'hidden';
    else if (contact?.state === 'allowed') {
      placement = 'inbox';
      // Auto-accept covers work the recipient does. Letting the sender do it,
      // or answering a question, is always the recipient's own act.
      autoAccept = contact.auto_accept === 1 && !data.requiresHuman && executor === 'recipient';
    }
  }
  const status: Status = self || autoAccept ? 'accepted' : 'sent';
  const id = newId('tsk');
  const now = nowIso();

  s.db.tx(() => {
    s.db.run(
      `INSERT INTO tasks (id, sender_id, sender_email, recipient_email, placement, title, description, due, priority,
         status, action_label, action_url, requires_human, metadata, via, created_at, updated_at, channel, bridge_state, bridge_issuer,
         executor, answer_kind)
       VALUES (:id, :sender_id, :sender_email, :to, :placement, :title, :description, :due, :priority,
         :status, :action_label, :action_url, :requires_human, :metadata, :via, :now, :now, :channel, :bridge_state, :issuer,
         :executor, :answer_kind)`,
      {
        id,
        sender_id: actor.accountId,
        sender_email: actor.email,
        to: data.to,
        placement,
        title: data.title,
        description: data.description,
        due: data.due,
        priority: data.priority,
        status,
        action_label: data.actionLabel,
        action_url: data.actionUrl,
        requires_human: data.requiresHuman,
        metadata: data.metadata,
        via: actor.via,
        now,
        channel: remote ? 'ework' : 'poc',
        bridge_state: remote ? 'pending' : null,
        issuer: remote ? issuer : null,
        executor,
        answer_kind: answerKind,
      },
    );
    addEvent(s, id, 'created', { email: actor.email, kind: actor.kind, via: actor.via }, null, now);
    if (autoAccept) addEvent(s, id, 'accepted', { email: data.to, kind: 'system', via: null }, 'auto', now);
  });

  const task = getTask(s, id)!;
  s.waiters.notify(id);
  if (remote) {
    // The bridge knocks or delivers in the background; nothing is e-mailed.
    s.kickBridge();
    return task;
  }
  if (placement === 'hidden') return task;
  if (sandbox) {
    scheduleSandbox(s, task);
    return task;
  }
  if (self) return task;
  emitTo(s, accountByEmail(s, task.recipient_email)?.id, 'task.received', task, task.recipient_email);
  notifyNewTask(s, task, senderLocale);
  if (autoAccept) emitTo(s, task.sender_id, 'task.accepted', task, task.sender_email);
  return task;
}

// ---------------------------------------------------------------- lifecycle

export interface Transition {
  from: Status[];
  to: Status;
  who: 'recipient' | 'sender' | 'either';
  /** The line in the activity. */
  event: string;
  /** The webhook it fires, when not `task.<event>`. */
  webhook?: EventType;
}

type Table = Partial<Record<ActionName, Transition>>;

/** The recipient does the work: accept, do it, mark it done. */
const RECIPIENT_DOES: Table = {
  accept: { from: ['sent', 'declined'], to: 'accepted', who: 'recipient', event: 'accepted' },
  decline: { from: ['sent', 'accepted'], to: 'declined', who: 'recipient', event: 'declined' },
  complete: { from: ['sent', 'accepted'], to: 'completed', who: 'recipient', event: 'completed' },
  reopen: { from: ['completed'], to: 'accepted', who: 'either', event: 'reopened' },
  cancel: { from: ['sent', 'accepted'], to: 'canceled', who: 'sender', event: 'canceled' },
};

/**
 * The sender does the work (ADR-0029). The recipient's acceptance is the
 * approval, the sender's completion waits for the recipient to confirm it, and
 * a contest sends it back to the sender with a reason (EW-RFC 0014 §5).
 */
const SENDER_DOES: Table = {
  accept: { from: ['sent', 'declined'], to: 'accepted', who: 'recipient', event: 'accepted' },
  decline: { from: ['sent', 'accepted'], to: 'declined', who: 'recipient', event: 'declined' },
  complete: { from: ['accepted'], to: 'awaiting_confirmation', who: 'sender', event: 'executed' },
  confirm: { from: ['awaiting_confirmation'], to: 'completed', who: 'recipient', event: 'confirmed' },
  contest: { from: ['awaiting_confirmation'], to: 'accepted', who: 'recipient', event: 'contested' },
  reopen: { from: ['completed'], to: 'accepted', who: 'either', event: 'reopened' },
  cancel: { from: ['sent', 'accepted', 'awaiting_confirmation'], to: 'canceled', who: 'sender', event: 'canceled' },
};

/** Nobody does work: completing is answering, and the answer closes the task. */
const NOBODY_DOES: Table = {
  ...RECIPIENT_DOES,
  complete: { from: ['sent', 'accepted'], to: 'completed', who: 'recipient', event: 'answered', webhook: 'task.completed' },
};

export function transitionsFor(executor: Executor): Table {
  return executor === 'sender' ? SENDER_DOES : executor === 'none' ? NOBODY_DOES : RECIPIENT_DOES;
}

/**
 * The one action that takes a task from one status to another for someone in
 * this role, or null when no action does. No two actions of one table share
 * both ends, so the answer is unique. The board uses it to turn a move into an
 * action.
 */
export function actionBetween(from: Status, to: Status, role: Role, executor: Executor = 'recipient'): ActionName | null {
  const asRecipient = role === 'recipient' || role === 'both';
  const asSender = role === 'sender' || role === 'both';
  const table = transitionsFor(executor);
  for (const action of ACTIONS) {
    const transition = table[action];
    if (!transition || transition.to !== to || !transition.from.includes(from)) continue;
    if (transition.who === 'either' || (transition.who === 'recipient' ? asRecipient : asSender)) return action;
  }
  return null;
}

/**
 * Everything that decides whether `actor` may `action` this task, without
 * changing anything. `noop` means it already happened. Callers that must tell
 * another system first (an e-work host) check here before they do.
 */
export function checkAction(
  s: Services,
  actor: Actor,
  taskId: string,
  action: ActionName,
): { task: TaskRow; role: Role; transition: Transition; noop: boolean } {
  if (!ACTIONS.includes(action)) throw new TaskError('validation_error', 422, `Unknown action ${action}.`, 'invalid_state');
  const task = getTask(s, taskId);
  const role = task ? roleOf(task, actor) : null;
  if (!task || !role) throw notFound();
  const transition = transitionsFor(task.executor)[action];
  if (!transition) {
    const why =
      action === 'confirm' || action === 'contest'
        ? 'Only a task the sender does waits for a confirmation.'
        : `A task with executor ${task.executor} has no ${action}.`;
    throw new TaskError('invalid_state', 409, why, 'invalid_state');
  }

  const asRecipient = role === 'recipient' || role === 'both';
  const asSender = role === 'sender' || role === 'both';
  const allowed = transition.who === 'either' || (transition.who === 'recipient' ? asRecipient : asSender);
  if (!allowed) {
    throw new TaskError('forbidden', 403, `Only the ${transition.who} can ${action} this task.`, 'forbidden');
  }
  if (task.status === transition.to && action !== 'reopen') return { task, role, transition, noop: true };
  if (!transition.from.includes(task.status)) {
    throw new TaskError('invalid_state', 409, `Cannot ${action} a task that is ${task.status}.`, 'invalid_state');
  }
  if (task.requires_human === 1 && transition.who === 'recipient' && actor.kind !== 'human') {
    throw new TaskError(
      'human_required',
      403,
      `This task needs a person. Ask ${task.recipient_email} to open ${taskUrl(s, task.id)} and respond there.`,
      'human_required',
    );
  }
  return { task, role, transition, noop: false };
}

/**
 * The answer an action leaves on a task nobody does: the option chosen when
 * completing, the first one (yes, or seen) when none is named, and nothing
 * after a reopen. `null` records no answer at all, for an option that came from
 * elsewhere and is not this task's. Throws for an option the task does not
 * offer, so callers that tell another system first can check before they do.
 */
export function answerFor(task: TaskRow, action: ActionName, option?: string | null): string | null {
  if (task.executor !== 'none' || action === 'reopen') return null;
  if (action !== 'complete') return task.answer;
  const options = answerOptions(task);
  if (option === undefined || option === '') return options[0].id;
  if (option === null) return null;
  if (!options.some((o) => o.id === option)) {
    throw invalid('option', `\`option\` must be one of ${options.map((o) => o.id).join(', ')}.`);
  }
  return option;
}

/** The actions a task's e-work policy asks a reason for, as stored when it came in. */
export function messageRequired(task: Pick<TaskRow, 'message_required'>): string[] {
  if (!task.message_required) return [];
  try {
    const list: unknown = JSON.parse(task.message_required);
    return Array.isArray(list) ? list.filter((name): name is string => typeof name === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Whether an action needs a reason written with it. A contest always does: it
 * sends the work back, and the one who did it needs to know why. Any other
 * action does when the task came from e-work with a policy that lists it in
 * `messageRequired`, or lists `*` (EW-RFC 0014 §3): the person's host refuses
 * it without one. Actions keep their own names on e-work, so they compare as is.
 */
export function reasonRequired(task: TaskRow, action: ActionName): boolean {
  if (action === 'contest') return true;
  return messageRequired(task).some((name) => name === '*' || name === action);
}

/** Refuses an action that needs a reason and came without one, before anything reaches e-work. */
export function requireReason(task: TaskRow, action: ActionName, comment: string | null | undefined): void {
  if (!reasonRequired(task, action) || (typeof comment === 'string' && comment.trim())) return;
  if (action === 'contest') throw invalid('comment', 'Say what is missing: contesting needs a `comment`.');
  throw invalid('comment_required', `Say why: this task asks for a reason to ${action}, in \`comment\`.`);
}

export function applyAction(
  s: Services,
  actor: Actor,
  taskId: string,
  action: ActionName,
  comment?: string | null,
  option?: string | null,
): TaskRow {
  const { task, role, transition, noop } = checkAction(s, actor, taskId, action);
  if (noop) return task;
  const answer = answerFor(task, action, option);
  const note = commentText(comment).slice(0, COMMENT_MAX) || null;
  const promote = task.placement === 'request' && (action === 'accept' || action === 'complete');
  const now = nowIso();

  s.db.tx(() => {
    s.db.run(
      `UPDATE tasks SET status = :status, updated_at = :now, answer = :answer,
         placement = CASE WHEN :promote = 1 THEN 'inbox' ELSE placement END
       WHERE id = :id`,
      { id: task.id, status: transition.to, now, promote, answer },
    );
    addEvent(
      s,
      task.id,
      transition.event,
      { email: actor.email, kind: actor.kind, via: actor.via },
      transition.event === 'answered' ? answer : null,
      now,
    );
    if (note) addEvent(s, task.id, 'commented', { email: actor.email, kind: actor.kind, via: actor.via }, note, now);
    // A private board column belongs to the status it was chosen in. A new
    // status starts in the first column of that status; a board move that
    // caused this change sets its own column right after (see board.ts).
    s.db.run(`DELETE FROM board_cards WHERE task_id = :id`, { id: task.id });
  });
  if (promote) allowSender(s, task.recipient_email, task.sender_email);

  const updated = getTask(s, task.id)!;
  s.waiters.notify(task.id);
  // Tell the other side. A task sent through the API reports to its sender by
  // webhook and dashboard, not by e-mail: an agent sending a hundred tasks
  // should not turn into a hundred e-mails for the person behind it.
  // Simulated recipients report by webhook only.
  const webhook = transition.webhook ?? (`task.${transition.event}` as EventType);
  if (role === 'recipient') {
    emitTo(s, updated.sender_id, webhook, updated, updated.sender_email);
    if (!updated.via && actor.via !== 'sandbox') notifyUpdate(s, updated, updated.sender_email, actor, transition.event, note);
  } else if (role === 'sender') {
    const recipient = accountByEmail(s, updated.recipient_email);
    emitTo(s, recipient?.id, webhook, updated, updated.recipient_email);
    notifyUpdate(s, updated, updated.recipient_email, actor, transition.event, note);
  }
  // A simulated recipient confirms what the sender says is done.
  if (updated.status === 'awaiting_confirmation' && domainOf(updated.recipient_email) === s.config.sandboxDomain) {
    scheduleSandboxConfirm(s, updated);
  }
  return updated;
}

export function addComment(s: Services, actor: Actor, taskId: string, body: unknown): TaskRow {
  const text = commentText(body);
  if (!text) throw invalid('comment', 'A comment needs a `body`.');
  if (text.length > COMMENT_MAX) {
    throw new TaskError(
      'validation_error',
      422,
      `A comment holds up to ${COMMENT_MAX} characters, and this one has ${text.length}.`,
      'comment_too_long',
      { max: COMMENT_MAX, length: text.length },
    );
  }
  const task = getTask(s, taskId);
  const role = task ? roleOf(task, actor) : null;
  if (!task || !role) throw notFound();
  const now = nowIso();
  s.db.tx(() => {
    addEvent(s, task.id, 'commented', { email: actor.email, kind: actor.kind, via: actor.via }, text, now);
    s.db.run(`UPDATE tasks SET updated_at = :now WHERE id = :id`, { id: task.id, now });
  });
  const updated = getTask(s, task.id)!;
  s.waiters.notify(task.id);
  if (role === 'sender') {
    const recipient = accountByEmail(s, updated.recipient_email);
    emitTo(s, recipient?.id, 'task.commented', updated, updated.recipient_email);
    if (updated.placement === 'inbox') notifyUpdate(s, updated, updated.recipient_email, actor, 'commented', text);
  } else if (role === 'recipient') {
    emitTo(s, updated.sender_id, 'task.commented', updated, updated.sender_email);
    if (!updated.via) notifyUpdate(s, updated, updated.sender_email, actor, 'commented', text);
  }
  return updated;
}

/** Waits until the task leaves the states in `untilNot`, or the time is up. */
export async function waitForTask(
  s: Services,
  viewer: Viewer,
  id: string,
  options: { timeoutMs: number; until?: Status[]; since?: string | null; signal?: AbortSignal },
): Promise<TaskRow | null> {
  const deadline = Date.now() + options.timeoutMs;
  let found = visibleTask(s, viewer, id);
  if (!found) return null;
  const started = options.since ?? found.task.updated_at;
  const done = (task: TaskRow) =>
    options.until?.length ? options.until.includes(task.status) : task.updated_at > started;
  while (!done(found.task) && Date.now() < deadline && !options.signal?.aborted) {
    await s.waiters.wait(id, deadline - Date.now(), options.signal);
    found = visibleTask(s, viewer, id);
    if (!found) return null;
  }
  return found.task;
}

// ---------------------------------------------------------------- sandbox

interface Step {
  after: number;
  action: ActionName;
  comment?: string;
  option?: string;
}

/** Simulated recipients at the reserved `.test` domain, for building integrations. */
const SANDBOX_PLANS: Record<string, Step[]> = {
  accept: [{ after: 1500, action: 'accept' }],
  complete: [
    { after: 1500, action: 'accept' },
    { after: 4000, action: 'complete', comment: 'Done. (This is a simulated recipient.)' },
  ],
  decline: [{ after: 1500, action: 'decline', comment: 'Not this time. (This is a simulated recipient.)' }],
};

export const SANDBOX_ADDRESSES = Object.keys(SANDBOX_PLANS);

/**
 * What a simulated recipient does with this task. When the sender does the
 * work, it only approves or declines, and confirms later. When nobody does, it
 * answers in one step: yes, or no for decline@ (seen, for a notice).
 */
function sandboxSteps(task: TaskRow): Step[] {
  const plan = SANDBOX_PLANS[localPartOf(task.recipient_email)] ?? [];
  if (task.executor === 'sender') return plan.filter((step) => step.action !== 'complete');
  if (task.executor === 'none' && plan.length) {
    const option = task.answer_kind === 'notice' ? 'ack' : plan.some((step) => step.action === 'decline') ? 'no' : 'yes';
    return [{ after: plan[0].after, action: 'complete', option }];
  }
  return plan;
}

function runSandbox(s: Services, task: TaskRow, steps: Step[]): void {
  const actor: Actor = { accountId: null, email: task.recipient_email, kind: 'human', via: 'sandbox' };
  for (const step of steps) {
    const timer = setTimeout(() => {
      s.timers.delete(timer);
      try {
        applyAction(s, actor, task.id, step.action, step.comment ?? null, step.option ?? null);
      } catch {
        // The sender may have canceled in the meantime; nothing to do.
      }
    }, step.after * s.config.sandboxScale);
    s.timers.add(timer);
  }
}

function scheduleSandbox(s: Services, task: TaskRow): void {
  runSandbox(s, task, sandboxSteps(task));
}

function scheduleSandboxConfirm(s: Services, task: TaskRow): void {
  if (!SANDBOX_PLANS[localPartOf(task.recipient_email)]) return;
  runSandbox(s, task, [{ after: 1500, action: 'confirm', comment: 'Confirmed. (This is a simulated recipient.)' }]);
}

/** After a restart, finishes what the simulated recipients had left to do. */
export function resumeSandbox(s: Services): void {
  const open = s.db.all<TaskRow>(
    `SELECT * FROM tasks WHERE recipient_email LIKE :pattern AND status IN ('sent', 'accepted', 'awaiting_confirmation')`,
    { pattern: `%@${s.config.sandboxDomain}` },
  );
  for (const task of open) {
    if (task.status === 'awaiting_confirmation') scheduleSandboxConfirm(s, task);
    else scheduleSandbox(s, task);
  }
}

// ---------------------------------------------------------------- accounts

export function deleteAccount(s: Services, account: Account): void {
  s.db.tx(() => {
    s.db.run(`DELETE FROM tasks WHERE sender_id = :id`, { id: account.id });
    s.db.run(`DELETE FROM contacts WHERE owner_email = :email`, { email: account.email });
    s.db.run(`DELETE FROM login_codes WHERE email = :email`, { email: account.email });
    s.db.run(`DELETE FROM request_logs WHERE account_id = :id`, { id: account.id });
    s.db.run(`DELETE FROM idempotency WHERE account_id = :id`, { id: account.id });
    s.db.run(`DELETE FROM accounts WHERE id = :id`, { id: account.id });
  });
}

export { localeFor };
