// The notification center on the web: the page behind the bell, and the stream
// that keeps the bell, the toasts and the open lists current.

import type { Context, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { html } from '../html.ts';
import { listNotifications, markRead, notificationText, unreadCount, webPayload, type NotificationRow } from '../notifications.ts';
import type { Services } from '../services.ts';
import { ago, appPage, menuCounts, viewOf, type View, type WebEnv } from './layout.ts';
import { back, signedIn } from './util.ts';

function item(v: View, n: NotificationRow): ReturnType<typeof html> {
  const url = n.task_id ? `/t/${n.task_id}` : '/requests';
  return html`<li class="notification ${n.read_at ? '' : 'unread'}">
  <a href="${url}">
    <span class="notification-text">${notificationText(v.t, n)}</span>
    ${n.body && n.kind !== 'task.answered' ? html`<span class="notification-body">${n.body}</span>` : ''}
    <span class="notification-when">${ago(v, n.created_at)}</span>
  </a>
</li>`;
}

function notificationsPage(v: View): string {
  const t = v.t;
  const account = v.account!;
  const list = listNotifications(v.s, account.id);
  const unread = list.filter((n) => !n.read_at).length;
  const body = html`
<div class="page-head">
  <div><h1>${t('notif.title')}</h1><p class="muted">${t('notif.lead')}</p></div>
  ${
    unread
      ? html`<form method="post" action="/notifications/read-all"><button class="button" type="submit">${t('notif.readAll')}</button></form>`
      : ''
  }
</div>
${
  list.length
    ? html`<ul class="notifications" data-notifications>${list.map((n) => item(v, n))}</ul>`
    : html`<ul class="notifications" data-notifications></ul><div class="empty" data-notifications-empty>${t('notif.empty')}</div>`
}`;
  return appPage(v, t('notif.title'), body);
}

/**
 * Server-Sent Events for one account: `hello` once, then one `notification` per
 * event as it happens. While idle it pings every `heartbeatMs`; a page that
 * passes `state` (the bell and the menu counters) also gets a `counts` event
 * whenever that state changed without news, such as a task read on the phone.
 */
export function notificationStream(
  s: Services,
  c: Context,
  accountId: string,
  options: { hello: () => unknown; shape: (n: NotificationRow) => unknown; state?: () => unknown },
) {
  c.header('X-Accel-Buffering', 'no');
  return streamSSE(c, async (stream) => {
    const queue: NotificationRow[] = [];
    let wake: (() => void) | null = null;
    const off = s.notifier.subscribe(accountId, (n) => {
      queue.push(n);
      wake?.();
    });
    stream.onAbort(() => {
      off();
      wake?.();
    });
    const snapshot = () => (options.state ? JSON.stringify(options.state()) : null);
    try {
      await stream.writeSSE({ event: 'hello', data: JSON.stringify(options.hello()) });
      let last = snapshot();
      while (!stream.aborted) {
        if (!queue.length) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, s.notifier.heartbeatMs);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wake = null;
        }
        if (stream.aborted) break;
        if (!queue.length) {
          const now = snapshot();
          if (now !== last) {
            last = now;
            await stream.writeSSE({ event: 'counts', data: now! });
          } else {
            await stream.write(': ping\n\n');
          }
          continue;
        }
        while (queue.length && !stream.aborted) {
          const n = queue.shift()!;
          await stream.writeSSE({ event: 'notification', id: n.id, data: JSON.stringify(options.shape(n)) });
        }
        last = snapshot();
      }
    } finally {
      off();
    }
  });
}

export function registerNotifications(app: Hono<WebEnv>, s: Services): void {
  const guard = signedIn();
  for (const path of ['/notifications', '/notifications/*']) app.use(path, guard);

  app.get('/notifications', (c) => c.html(notificationsPage(viewOf(s, c))));

  app.post('/notifications/read-all', (c) => {
    const v = viewOf(s, c);
    markRead(s, v.account!.id);
    return back(s, c, '/notifications', 'ok', v.t('notif.allRead'));
  });

  app.get('/notifications/stream', (c) => {
    const account = c.get('account')!;
    const state = () => ({ unread: unreadCount(s, account.id), menu: menuCounts(s, account) });
    return notificationStream(s, c, account.id, {
      hello: state,
      shape: (n) => ({ ...webPayload(s, n, unreadCount(s, account.id)), menu: menuCounts(s, account) }),
      state,
    });
  });
}
