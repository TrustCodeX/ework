// The notification center: what happened to a person's tasks, in one place.
//
// A notification is born where the app already tells the other side about a
// change (the same moments that fire a webhook to that account), and when
// someone new asks, over e-work, to send them tasks. Each one is stored, so the
// bell can count what is unread, and published on an in-process bus, so open
// pages and agents hear it at once over Server-Sent Events.

import { newId, nowIso } from './ids.ts';
import { isLocale, relativeTime, translator, type Locale, type T } from './i18n.ts';
import type { Services } from './services.ts';
import type { TaskRow } from './tasks.ts';

export interface NotificationRow {
  id: string;
  account_id: string;
  kind: string;
  task_id: string | null;
  actor: string | null;
  body: string | null;
  created_at: string;
  read_at: string | null;
  /** Joined from the task, when there is one. */
  title?: string | null;
}

type Listener = (n: NotificationRow) => void;

/** Per-account fan-out to whoever is listening right now. Nothing is buffered: the table is the memory. */
export class Notifier {
  private readonly listeners = new Map<string, Set<Listener>>();
  /** How often an idle stream speaks: under the 100 s a proxy waits on a quiet connection. */
  heartbeatMs = 25_000;

  subscribe(accountId: string, listener: Listener): () => void {
    let set = this.listeners.get(accountId);
    if (!set) {
      set = new Set();
      this.listeners.set(accountId, set);
    }
    set.add(listener);
    // Safe to call twice: a stream unsubscribes on abort and again on its way
    // out, and by then a reloaded page may already listen on a fresh set.
    return () => {
      if (!set.delete(listener)) return;
      if (!set.size && this.listeners.get(accountId) === set) this.listeners.delete(accountId);
    };
  }

  publish(n: NotificationRow): void {
    for (const listener of this.listeners.get(n.account_id) ?? []) {
      try {
        listener(n);
      } catch (error) {
        console.error('[notify]', error);
      }
    }
  }

  listening(accountId: string): number {
    return this.listeners.get(accountId)?.size ?? 0;
  }
}

/**
 * Stores and publishes one notification. `kind` is a webhook type (`task.accepted`)
 * or `contact.request`. Who did it, and their comment, come from the task's
 * activity: the action is logged first and its comment right after.
 */
export function notify(
  s: Services,
  accountId: string,
  kind: string,
  task: TaskRow | null,
  extra: { actor?: string | null; body?: string | null } = {},
): NotificationRow | null {
  let actor = extra.actor ?? null;
  let body = extra.body ?? null;
  let finalKind = kind;
  if (task) {
    // Consent before attention: a stranger's task reaches the recipient once, as
    // a request, and what the stranger does with it afterwards stays quiet until
    // the recipient allows them. A sender the recipient blocked is never heard.
    const recipientSide = task.sender_id !== accountId;
    if (recipientSide && task.placement === 'hidden') return null;
    if (recipientSide && task.placement === 'request' && kind !== 'task.received') return null;
    const recent = s.db.all<{ type: string; actor_email: string | null; body: string | null }>(
      `SELECT type, actor_email, body FROM events WHERE task_id = :id ORDER BY created_at DESC, rowid DESC LIMIT 2`,
      { id: task.id },
    );
    if (kind === 'task.received') actor ??= task.sender_email;
    actor ??= recent.find((e) => e.actor_email)?.actor_email ?? null;
    if (recent[0]?.type === 'commented') body ??= recent[0].body;
    // A decision closes with an answer, not with work done.
    if (kind === 'task.completed' && task.executor === 'none') {
      finalKind = 'task.answered';
      body = task.answer;
    }
    if (kind === 'task.received' && task.placement === 'request') finalKind = 'task.request';
  }
  const row: NotificationRow = {
    id: newId('ntf'),
    account_id: accountId,
    kind: finalKind,
    task_id: task?.id ?? null,
    actor,
    body: body ? body.slice(0, 500) : null,
    created_at: nowIso(),
    read_at: null,
  };
  s.db.run(
    `INSERT INTO notifications (id, account_id, kind, task_id, actor, body, created_at, read_at)
     VALUES (:id, :account_id, :kind, :task_id, :actor, :body, :created_at, :read_at)`,
    { ...row },
  );
  s.notifier.publish({ ...row, title: task?.title ?? null });
  return row;
}

export function listNotifications(s: Services, accountId: string, limit = 100): NotificationRow[] {
  return s.db.all<NotificationRow>(
    `SELECT n.*, t.title FROM notifications n LEFT JOIN tasks t ON t.id = n.task_id
     WHERE n.account_id = :account ORDER BY n.created_at DESC, n.rowid DESC LIMIT :limit`,
    { account: accountId, limit },
  );
}

export function unreadCount(s: Services, accountId: string): number {
  return (
    s.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM notifications WHERE account_id = :account AND read_at IS NULL`, {
      account: accountId,
    })?.n ?? 0
  );
}

/** Marks as read everything of the account, or only what is about one task. */
export function markRead(s: Services, accountId: string, taskId?: string): number {
  return s.db.run(
    `UPDATE notifications SET read_at = :now WHERE account_id = :account AND read_at IS NULL
       AND (:task IS NULL OR task_id = :task)`,
    { account: accountId, task: taskId ?? null, now: nowIso() },
  );
}

/** One sentence, in the reader's language. */
export function notificationText(t: T, n: NotificationRow): string {
  const vars = { actor: n.actor ?? 'e-work', title: n.title ?? '', answer: n.body ? t(`answer.${n.body}`) : '' };
  const key = `notif.${n.kind}`;
  const text = t(key, vars);
  return text === key ? t('notif.other', vars) : text;
}

export function localeOf(s: Services, accountId: string): Locale {
  const locale = s.db.get<{ locale: string }>(`SELECT locale FROM accounts WHERE id = :id`, { id: accountId })?.locale;
  return isLocale(locale) ? locale : 'en';
}

/**
 * The web lists where the news shows up for this account, so an open list only
 * offers a refresh when it is the one that changed: a stranger's task lands in
 * the contact requests, not in the inbox.
 */
export function listsOf(s: Services, n: NotificationRow): string[] {
  if (!n.task_id) return ['requests'];
  const task = s.db.get<{ sender_id: string | null; placement: string }>(`SELECT sender_id, placement FROM tasks WHERE id = :id`, {
    id: n.task_id,
  });
  if (!task) return [];
  if (task.sender_id === n.account_id) return ['sent'];
  return task.placement === 'request' ? ['requests'] : ['inbox', 'board'];
}

/** What a page receives: ready to show. */
export function webPayload(s: Services, n: NotificationRow, unread: number) {
  const locale = localeOf(s, n.account_id);
  const t = translator(locale);
  return {
    id: n.id,
    kind: n.kind,
    text: notificationText(t, n),
    // The answer is already in the sentence; a comment or a request's sample is not.
    body: n.kind === 'task.answered' ? null : n.body,
    when: relativeTime(locale, n.created_at),
    url: n.task_id ? `/t/${n.task_id}` : '/requests',
    task: n.task_id,
    lists: listsOf(s, n),
    created_at: n.created_at,
    unread,
  };
}

/** What an agent receives over `GET /v1/events`. */
export function apiPayload(s: Services, n: NotificationRow) {
  return {
    object: 'event',
    id: n.id,
    type: n.kind,
    task: n.task_id,
    actor: n.actor,
    body: n.body,
    url: n.task_id ? `${s.config.publicUrl}/t/${n.task_id}` : `${s.config.publicUrl}/requests`,
    created_at: n.created_at,
  };
}
