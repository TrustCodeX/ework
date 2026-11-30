import type { Context } from 'hono';
import { ASSET_VERSION } from '../assets.ts';
import { html, raw, type Raw } from '../html.ts';
import { dueLabel, relativeTime, type Locale, type T } from '../i18n.ts';
import { unreadCount } from '../notifications.ts';
import type { Services } from '../services.ts';
import { answerOptions, inboxCounts, type Account, type Role, type TaskRow } from '../tasks.ts';

export interface Flash {
  kind: 'ok' | 'error';
  message: string;
}

export type WebEnv = {
  Variables: {
    account: Account | null;
    locale: Locale;
    t: T;
    flash: Flash | null;
    /** The IANA time zone times on this page are shown in (see src/time.ts). */
    timeZone: string;
  };
};

export interface View {
  s: Services;
  t: T;
  locale: Locale;
  account: Account | null;
  flash: Flash | null;
  path: string;
  timeZone: string;
}

export function viewOf(s: Services, c: Context<WebEnv>): View {
  return {
    s,
    t: c.get('t'),
    locale: c.get('locale'),
    account: c.get('account'),
    flash: c.get('flash'),
    path: c.req.path + (c.req.query('view') ? `?view=${c.req.query('view')}` : ''),
    timeZone: c.get('timeZone') ?? s.config.timeZone,
  };
}

function head(v: View, title: string): Raw {
  const version = ASSET_VERSION;
  return html`<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · e-work</title>
<meta name="description" content="${v.t('landing.lead')}">
<link rel="icon" href="/static/icon.svg" type="image/svg+xml">
<link rel="manifest" href="/static/manifest.webmanifest">
<meta name="theme-color" content="#1d6f56">
<link rel="stylesheet" href="/static/style.css?v=${version}">
<script src="/static/app.js?v=${version}" defer></script>
</head>`;
}

export const brand = (href: string): Raw =>
  html`<a class="brand" href="${href}"><span class="brand-mark" aria-hidden="true">e</span>e-work</a>`;

function flashBlock(v: View): Raw {
  return v.flash ? html`<div class="flash ${v.flash.kind}" role="status">${v.flash.message}</div>` : html``;
}

function languageLinks(v: View): Raw {
  return html`<span>${v.t('footer.language')}:
    ${v.locale === 'en' ? html`<strong>English</strong>` : html`<a href="?lang=en">English</a>`} ·
    ${v.locale === 'pt' ? html`<strong>Português</strong>` : html`<a href="?lang=pt">Português</a>`}</span>`;
}

export function publicPage(v: View, title: string, body: Raw): string {
  return `<!doctype html>${html`<html lang="${v.locale === 'pt' ? 'pt-BR' : 'en'}">
${head(v, title)}
<body>
<header class="public-header">
  ${brand('/')}
  <nav>
    <a href="/docs">${v.t('nav.docs')}</a>
    ${v.account ? html`<a class="button small" href="/inbox">${v.t('nav.openApp')}</a>` : html`<a class="button small" href="/login">${v.t('nav.signIn')}</a>`}
  </nav>
</header>
<main class="public-main">
${flashBlock(v)}
${body}
</main>
<footer class="public-footer">
  <span>${v.t('footer.about')} <a href="https://eworkprotocol.org">eworkprotocol.org</a></span>
  ${languageLinks(v)}
</footer>
</body></html>`.value}`;
}

export interface MenuCount {
  count: number;
  /** Something new there: the counter turns into a badge. */
  hot: boolean;
}

/** The counters of the menu, the same on the page and in its live stream. */
export function menuCounts(s: Services, account: { id: string; email: string }): { inbox: MenuCount; requests: MenuCount } {
  const counts = inboxCounts(s, account.email);
  const permissions =
    s.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ework_requests WHERE account_id = :id AND state = 'pending'`, { id: account.id })?.n ?? 0;
  const requests = counts.requests + permissions;
  return {
    inbox: { count: counts.todo, hot: counts.unseen > 0 },
    requests: { count: requests, hot: requests > 0 },
  };
}

function navLink(v: View, href: string, label: string, counter?: { key: string } & MenuCount): Raw {
  const active =
    v.path === href ||
    (href === '/inbox' && (v.path === '/inbox?view=todo' || v.path === '/inbox?view=done')) ||
    (href === '/sent' && v.path === '/sent?view=closed') ||
    (href === '/board' && v.path === '/board/columns');
  return html`<a href="${href}" class="${active ? 'active' : ''}">${label}${
    counter
      ? html`<span class="count${counter.hot ? ' hot' : ''}" data-count="${counter.key}"${counter.count ? '' : raw(' hidden')}>${counter.count}</span>`
      : ''
  }</a>`;
}

const BELL = raw(
  '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>',
);

/**
 * `wide` lets the content take the whole width, for the board. `live` tells the
 * page script what a new notification makes stale: the list on screen (`inbox`,
 * `requests`, `sent` or `board`), or the id of the task on screen.
 */
export function appPage(v: View, title: string, body: Raw, options: { wide?: boolean; live?: string } = {}): string {
  const account = v.account! as Account & { ework_handle?: string | null };
  const menu = menuCounts(v.s, account);
  const unread = unreadCount(v.s, account.id);
  return `<!doctype html>${html`<html lang="${v.locale === 'pt' ? 'pt-BR' : 'en'}">
${head(v, title)}
<body>
<div class="shell">
  <aside class="sidebar">
    <div class="sidebar-top">
      ${brand('/inbox')}
      <div class="top-actions">
        <a class="bell${v.path === '/notifications' ? ' active' : ''}" href="/notifications" data-bell data-stream="/notifications/stream"
          title="${v.t('notif.title')}">${BELL}<span class="sr-only">${v.t('notif.title')}</span><span class="bell-count" data-bell-count${unread ? '' : raw(' hidden')}>${unread > 99 ? '99+' : unread}</span></a>
        <label for="menu-toggle" class="button small menu-button">${v.t('nav.menu')}</label>
      </div>
    </div>
    <input type="checkbox" id="menu-toggle" class="menu-toggle">
    <a class="button primary block new-task" href="/new">+ ${v.t('nav.newTask')}</a>
    <nav aria-label="Main">
      <div class="nav-label">${v.t('nav.tasks')}</div>
      ${navLink(v, '/inbox', v.t('nav.inbox'), { key: 'inbox', ...menu.inbox })}
      ${navLink(v, '/board', v.t('nav.board'))}
      ${navLink(v, '/sent', v.t('nav.sent'))}
      <div class="nav-label">${v.t('nav.people')}</div>
      ${navLink(v, '/requests', v.t('nav.requests'), { key: 'requests', ...menu.requests })}
      ${navLink(v, '/contacts', v.t('nav.contacts'))}
      <div class="nav-label">${v.t('nav.developers')}</div>
      ${navLink(v, '/api-keys', v.t('nav.apiKeys'))}
      ${navLink(v, '/webhooks', v.t('nav.webhooks'))}
      ${navLink(v, '/logs', v.t('nav.logs'))}
      ${navLink(v, '/agents', v.t('nav.agents'))}
      ${navLink(v, '/docs', v.t('nav.docs'))}
    </nav>
    <div class="sidebar-foot">
      <a href="/settings">${v.t('nav.settings')}</a>
      <span class="me">${account.email}${account.ework_handle ? html`<br><strong title="${v.t('identity.label')}">${account.ework_handle}</strong>` : ''}</span>
      <form method="post" action="/logout"><button class="link" type="submit">${v.t('nav.signOut')}</button></form>
    </div>
  </aside>
  <main class="main"${options.live ? html` data-live="${options.live}"` : ''} data-live-text="${v.t('notif.live')}" data-live-action="${v.t('notif.refresh')}">
    <div class="content${options.wide ? ' wide' : ''}">
      ${flashBlock(v)}
      ${body}
    </div>
    <footer class="app-footer">
      <span>${v.t('footer.about')} <a href="https://eworkprotocol.org">eworkprotocol.org</a></span>
      ${languageLinks(v)}
    </footer>
  </main>
</div>
</body></html>`.value}`;
}

// ---------------------------------------------------------------- pieces

/** How to say one of a task's answers: its own label, or yes, no and seen in the reader's language. */
export function answerLabel(t: T, task: TaskRow, id: string): string {
  return answerOptions(task).find((option) => option.id === id)?.label ?? t(`answer.${id}`);
}

/** The answer a task got, said as its outcome: approved, declined, seen, or the option's own label. */
export function answeredLabel(t: T, task: TaskRow): string {
  const id = task.answer ?? '';
  if (id === 'yes' || id === 'no' || id === 'ack') return t(`answered.${id}`);
  return answerOptions(task).find((option) => option.id === id)?.label ?? id;
}

export function statusBadge(t: T, task: TaskRow, role: Role): Raw {
  if (task.status === 'sent') {
    const incoming = role !== 'sender';
    return html`<span class="badge ${incoming ? 'sent-in' : 'sent-out'}">${t(incoming ? 'status.sent.in' : 'status.sent.out')}</span>`;
  }
  if (task.status === 'awaiting_confirmation') {
    // The recipient is the one who has to act now.
    const mine = role !== 'sender';
    return html`<span class="badge ${mine ? 'awaiting-in' : 'awaiting-out'}">${t(mine ? 'status.awaiting.in' : 'status.awaiting.out')}</span>`;
  }
  if (task.status === 'completed' && task.executor === 'none' && task.answer) {
    return html`<span class="badge ${task.answer === 'no' ? 'declined' : 'completed'}">${answeredLabel(t, task)}</span>`;
  }
  return html`<span class="badge ${task.status}">${t(`status.${task.status}`)}</span>`;
}

/** Says who does the work when it is not whoever received the task. */
export function executorChip(t: T, task: TaskRow, role: Role): Raw {
  if (task.executor === 'sender') {
    return html`<span class="chip executor">${t(role === 'sender' ? 'executor.chip.you' : 'executor.chip.sender')}</span>`;
  }
  if (task.executor === 'none') {
    return html`<span class="chip executor">${t(task.answer_kind === 'notice' ? 'executor.chip.notice' : 'executor.chip.decision')}</span>`;
  }
  return html``;
}

export function priorityChip(t: T, task: TaskRow): Raw {
  if (task.priority === 'normal') return html``;
  return html`<span class="chip ${task.priority}">${t(`priority.${task.priority}`)}</span>`;
}

export function dueText(v: View, task: TaskRow): Raw {
  if (!task.due) return html``;
  const label = dueLabel(v.locale, task.due, v.timeZone);
  const open = task.status === 'sent' || task.status === 'accepted' || task.status === 'awaiting_confirmation';
  return html`<span class="${label.overdue && open ? 'overdue' : ''}">${v.t('time.due', { when: label.text })}${
    label.overdue && open ? html` · ${v.t('time.overdue')}` : ''
  }</span>`;
}

export function viaChip(t: T, via: string | null): Raw {
  return via ? html`<span class="chip agent" title="API key">${t('task.via', { name: via })}</span>` : html``;
}

export function ago(v: View, iso: string): Raw {
  return html`<time datetime="${iso}" title="${iso}">${relativeTime(v.locale, iso)}</time>`;
}

/** A one-line form that notes a task for yourself, then comes back to `next`. */
export function quickAddForm(v: View, next: string): Raw {
  return html`<form class="inline-form quick-add" method="post" action="/inbox/quick">
  <input type="hidden" name="next" value="${next}">
  <label class="sr-only" for="quick">${v.t('inbox.quickPlaceholder')}</label>
  <input id="quick" name="title" maxlength="200" required placeholder="${v.t('inbox.quickPlaceholder')}">
  <button class="button" type="submit">${v.t('inbox.quickAdd')}</button>
</form>`;
}

export function copyButton(v: View, text: string): Raw {
  return html`<button type="button" class="button small" data-copy="${text}" data-copied="${v.t('common.copied')}">${v.t('common.copy')}</button>`;
}

export const nothing = raw('');
