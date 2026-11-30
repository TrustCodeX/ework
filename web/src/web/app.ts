import type { Context, Hono } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import { act, allowRequest, comment, ignoreRequest, pendingRequests, sendTask, shareComments, syncAccount } from '../bridge.ts';
import { safeNext } from '../auth.ts';
import { listDevices, removeDevice, type DeviceView } from '../custody.ts';
import { createIdentity, fullAccount, hasIdentity, lockEndings, lockRule, mayCreateAddress, nameState, type IdentityColumns } from '../identity.ts';
import { html, raw, type Raw } from '../html.ts';
import { formatDateTime, intlTag, isLocale, translator } from '../i18n.ts';
import { renderMarkdown } from '../markdown.ts';
import { markRead } from '../notifications.ts';
import type { Services } from '../services.ts';
import {
  ACTIONS,
  allowSender,
  answerOptions,
  blockSender,
  COMMENT_MAX,
  deleteAccount,
  forgetSender,
  getContact,
  listContacts,
  listInbox,
  listSent,
  markSeen,
  normalizeEmail,
  ownCopyOf,
  PRIORITIES,
  reasonRequired,
  sortForTodo,
  TaskError,
  taskEvents,
  visibleTask,
  type ActionName,
  type EventRow,
  type InboxView,
  type Role,
  type TaskRow,
} from '../tasks.ts';
import type { T } from '../i18n.ts';
import {
  ago,
  answerLabel,
  appPage,
  dueText,
  executorChip,
  priorityChip,
  quickAddForm,
  statusBadge,
  viaChip,
  viewOf,
  type View,
  type WebEnv,
} from './layout.ts';
import { back, form, humanActor, secureCookies, SESSION_COOKIE, signedIn } from './util.ts';

export function errorText(v: View, error: unknown): string {
  if (error instanceof TaskError) {
    const key = `error.${error.reason ?? error.code}`;
    // Numbers read in the reader's own way: 65.536 in Portuguese, 65,536 in English.
    const number = new Intl.NumberFormat(intlTag(v.locale));
    const params = Object.fromEntries(
      Object.entries(error.params).map(([name, value]) => [name, typeof value === 'number' ? number.format(value) : value]),
    );
    const translated = v.t(key, params);
    return translated === key ? error.message : translated;
  }
  console.error('[web]', error);
  return v.t('error.generic');
}

/** Pulls what just arrived on e-work, without letting a slow host hold the page. */
export async function freshen(s: Services, accountId: string) {
  const full = fullAccount(s, accountId)!;
  if (hasIdentity(full)) {
    await Promise.race([syncAccount(s, full).catch(() => {}), new Promise((resolve) => setTimeout(resolve, 2500))]);
  }
  return full;
}

function actionForm(id: string, action: ActionName | 'block', label: string, style = '', confirm?: string): Raw {
  const target = action === 'block' ? `/t/${id}/block` : `/t/${id}/act`;
  return html`<form method="post" action="${target}" ${confirm ? html`data-confirm="${confirm}"` : ''}>
  ${action === 'block' ? '' : html`<input type="hidden" name="action" value="${action}">`}
  <button class="button ${style}" type="submit">${label}</button>
</form>`;
}

/**
 * The buttons this person gets, by who does the work. Answers to a task nobody
 * does are buttons of their own (`answerButtons`), and a contest needs a
 * reason, so it has its own form (`contestForm`).
 */
function availableActions(task: TaskRow, role: Role): ActionName[] {
  const recipient = role === 'recipient' || role === 'both';
  const sender = role === 'sender' || role === 'both';
  const open = task.status === 'sent' || task.status === 'accepted';
  const list: ActionName[] = [];
  if (task.executor === 'sender') {
    // ADR-0029: the recipient approves, the sender does it, the recipient confirms.
    if (recipient && (task.status === 'sent' || task.status === 'declined')) list.push('accept');
    if (sender && task.status === 'accepted') list.push('complete');
    if (recipient && task.status === 'awaiting_confirmation') list.push('confirm');
    if (recipient && open) list.push('decline');
  } else if (task.executor === 'recipient' && recipient) {
    if (task.status === 'sent' && role !== 'both') list.push('accept');
    if (task.status === 'declined') list.push('accept');
    if (open) list.push('complete');
    if (open && role !== 'both') list.push('decline');
  }
  if (task.status === 'completed' && (recipient || sender)) list.push('reopen');
  if (sender && (open || task.status === 'awaiting_confirmation')) list.push('cancel');
  return list;
}

const ACTION_LABEL: Record<ActionName, string> = {
  accept: 'action.accept',
  decline: 'action.decline',
  complete: 'action.complete',
  reopen: 'action.reopen',
  cancel: 'action.cancel',
  confirm: 'action.confirm',
  contest: 'action.contest',
};

/** When the sender does the work, accepting is approving it. */
function actionLabel(t: T, task: TaskRow, action: ActionName): string {
  if (task.executor === 'sender' && action === 'accept') return t('action.approve');
  return t(ACTION_LABEL[action]);
}

/** One button per answer to a task nobody does. The first one is the main one. */
function answerButtons(t: T, task: TaskRow, size = ''): Raw {
  return html`${answerOptions(task).map(
    (option, index) => html`<form method="post" action="/t/${task.id}/act">
  <input type="hidden" name="action" value="complete"><input type="hidden" name="option" value="${option.id}">
  <button class="button ${size} ${index === 0 ? 'primary' : ''}" type="submit">${answerLabel(t, task, option.id)}</button>
</form>`,
  )}`;
}

/** Sending the work back always says what is missing. */
function contestForm(t: T, task: TaskRow): Raw {
  return html`<form class="inline-form contest" method="post" action="/t/${task.id}/act">
  <input type="hidden" name="action" value="contest">
  <label class="sr-only" for="contest-${task.id}">${t('action.contestReason')}</label>
  <input id="contest-${task.id}" name="comment" required maxlength="${COMMENT_MAX}" placeholder="${t('action.contestReason')}">
  <button class="button" type="submit">${t('action.contest')}</button>
</form>`;
}

/**
 * Declining a task whose sender asks why (`messageRequired`, EW-RFC 0014 §3):
 * the reason goes with the decline, or the person's e-work host refuses it.
 */
function declineForm(t: T, task: TaskRow): Raw {
  return html`<form class="inline-form decline" method="post" action="/t/${task.id}/act">
  <input type="hidden" name="action" value="decline">
  <label class="sr-only" for="decline-${task.id}">${t('action.declineReason')}</label>
  <input id="decline-${task.id}" name="comment" required maxlength="${COMMENT_MAX}" placeholder="${t('action.declineReason')}">
  <button class="button" type="submit">${t('action.decline')}</button>
</form>`;
}

/** Whether the person can answer now: a task nobody does, still open, on their side. */
const canAnswer = (task: TaskRow, role: Role): boolean =>
  task.executor === 'none' && role !== 'sender' && (task.status === 'sent' || task.status === 'accepted');

function taskItem(v: View, task: TaskRow, role: Role, mode: 'inbox' | 'requests' | 'sent'): Raw {
  const t = v.t;
  const open = task.status === 'sent' || task.status === 'accepted';
  // The round button marks it done in one click: only for work the person does
  // themselves, or a notice to acknowledge. A decision is answered on purpose.
  const notice = task.executor === 'none' && task.answer_kind === 'notice';
  const quick = mode === 'inbox' && open && role !== 'sender' && (task.executor === 'recipient' || notice);
  const quickLabel = notice ? t('answer.ack') : t('action.complete');
  const left = quick
    ? html`<form method="post" action="/t/${task.id}/act"><input type="hidden" name="action" value="complete"><button class="dot-button" type="submit" title="${quickLabel}" aria-label="${quickLabel}"></button></form>`
    : task.status === 'completed'
      ? html`<span class="dot-done" aria-hidden="true">✓</span>`
      : html`<span class="dot-off" aria-hidden="true"></span>`;
  const who =
    role === 'both'
      ? html`<span>${t('task.self')}</span>`
      : mode === 'sent'
        ? html`<span>${t('task.to')} ${task.recipient_email}</span>`
        : html`<span>${t('task.from')} ${task.sender_email}</span>`;
  // When the sender does the work, an approved task waits for them in this list.
  const myTurn = mode === 'sent' && task.executor === 'sender' && task.status === 'accepted';
  const side =
    mode === 'requests'
      ? html`${actionForm(task.id, 'accept', actionLabel(t, task, 'accept'), 'small primary')}${actionForm(task.id, 'decline', t('action.decline'), 'small')}${actionForm(task.id, 'block', t('action.block'), 'small ghost', t('action.confirmBlock'))}`
      : myTurn
        ? actionForm(task.id, 'complete', t('action.complete'), 'small primary')
        : role === 'both' && task.status === 'accepted'
          ? ''
          : statusBadge(t, task, role);
  const unseen = mode === 'inbox' && role === 'recipient' && task.status === 'sent' && !task.seen_at;
  return html`<li class="task ${unseen ? 'unseen' : ''}">
  ${left}
  <div class="task-main">
    <a class="task-title" href="/t/${task.id}">${task.title}</a>
    <div class="task-meta">${who}${executorChip(t, task, role)}${dueText(v, task)}${priorityChip(t, task)}${viaChip(t, task.via)}${
      task.requires_human ? html`<span class="chip human">${t('task.needsHuman')}</span>` : ''
    }</div>
  </div>
  <div class="task-side">${side}</div>
</li>`;
}

function eventLine(v: View, task: TaskRow, event: EventRow): Raw {
  const t = v.t;
  const me = v.account!.email;
  const you = t('common.you');
  const who = event.actor_email === me ? you.charAt(0).toUpperCase() + you.slice(1) : (event.actor_email ?? 'e-work');
  let what: string;
  if (event.type === 'created') what = task.sender_email === task.recipient_email ? t('event.created.self') : t('event.created');
  else if (event.type === 'accepted' && event.body === 'auto') what = t('event.accepted.auto');
  else if (event.type === 'accepted' && task.executor === 'sender') what = t('event.approved');
  else if (event.type === 'answered') what = event.body ? t('event.answered', { answer: answerLabel(t, task, event.body) }) : t('event.answered.none');
  else if (event.type.startsWith('ework.')) what = t(`event.${event.type}`, { domain: event.body ?? '' });
  else what = t(`event.${event.type}`);
  const isComment = event.type === 'commented' || event.type === 'ework.failed';
  const via = event.type.startsWith('ework.') ? null : event.via;
  return html`<li>
  <span class="who">${who}</span> ${viaChip(t, via)} ${what} <span class="when">· ${ago(v, event.created_at)}</span>
  ${isComment && event.body ? html`<div class="comment-body">${event.body}</div>` : ''}
</li>`;
}

/** Who does the work, said from where this person stands. */
function executorText(t: T, task: TaskRow, role: Role): string {
  if (task.executor === 'none') return t(task.answer_kind === 'notice' ? 'task.executor.notice' : 'task.executor.decision');
  if (task.executor === 'sender') {
    // "Once approved" only while the approval is still to come.
    const approved = task.status !== 'sent' && task.status !== 'declined';
    if (role === 'sender') return approved ? t('task.executor.you') : t('task.executor.senderYou', { email: task.recipient_email });
    return approved ? task.sender_email : t('task.executor.sender', { email: task.sender_email });
  }
  return role === 'sender' ? task.recipient_email : t('task.executor.you');
}

/** A line that says whose move it is, when the work goes back and forth. */
function whoseTurn(t: T, task: TaskRow, role: Role): Raw {
  if (task.executor !== 'sender') return html``;
  let key: string | null = null;
  if (role === 'sender' && task.status === 'sent') key = 'task.turn.waitApproval';
  if (role === 'sender' && task.status === 'accepted') key = 'task.turn.doIt';
  if (role === 'sender' && task.status === 'awaiting_confirmation') key = 'task.turn.waitConfirm';
  if (role !== 'sender' && task.status === 'sent') key = 'task.turn.approve';
  if (role !== 'sender' && task.status === 'accepted') key = 'task.turn.theyDo';
  if (role !== 'sender' && task.status === 'awaiting_confirmation') key = 'task.turn.confirm';
  const other = role === 'sender' ? task.recipient_email : task.sender_email;
  return key ? html`<div class="notice">${t(key, { email: other })}</div>` : html``;
}

/**
 * Who reads a comment, said before it is written (EW-RFC 0015 §5), because
 * writing to the wrong audience is the most likely leak there is. On a task
 * that came in over e-work, the sender only reads it when the relationship
 * includes comments (EW-RFC 0015 §5.1), and the page offers to change that.
 */
function commentAudience(t: T, task: TaskRow, role: Role): { hint: Raw; share: Raw } {
  if (role === 'both' || task.sender_email === task.recipient_email) {
    return { hint: html`<div class="hint">${t('comment.audience.self')}</div>`, share: html`` };
  }
  const other = role === 'sender' ? task.recipient_email : task.sender_email;
  if (task.channel === 'ework-in' && role === 'recipient' && task.bridge_level !== 'full') {
    const share = task.bridge_consent
      ? html`<form class="share-comments" method="post" action="/t/${task.id}/share-comments">
    <button class="button ghost" type="submit">${t('comment.share', { who: other })}</button>
    <div class="hint">${t('comment.shareHint', { who: other })}</div>
  </form>`
      : html``;
    return { hint: html`<div class="hint">${t('comment.audience.private', { who: other })}</div>`, share };
  }
  return { hint: html`<div class="hint">${t('comment.audience.reads', { who: other })}</div>`, share: html`` };
}

function taskPage(v: View, task: TaskRow, role: Role): string {
  const t = v.t;
  const events = taskEvents(v.s, task.id);
  // A decline the task wants a reason for gets its own form, with the field.
  const declineWithReason = availableActions(task, role).includes('decline') && reasonRequired(task, 'decline');
  const actions = availableActions(task, role).filter((a) => !(a === 'decline' && declineWithReason));
  const audience = commentAudience(t, task, role);
  const fromMe = role === 'sender' || role === 'both';
  const backHref = role === 'sender' ? '/sent' : task.placement === 'request' ? '/requests' : '/inbox';
  const body = html`
<p><a href="${backHref}" class="small">← ${t('common.back')}</a></p>
<div class="card">
  <div class="task-head">
    <h1>${task.title}</h1>
    ${statusBadge(t, task, role)}
  </div>
  ${task.placement === 'request' && role === 'recipient' && task.status === 'sent' ? html`<div class="notice">${t('task.request')}. ${t('inbox.requestsHint')}</div>` : ''}
  <dl class="facts">
    <dt>${t('task.from')}</dt><dd>${task.sender_email}${fromMe ? html` <span class="muted">(${t('common.you')})</span>` : ''} ${viaChip(t, task.via)}${
      task.channel === 'ework-in' ? html` <span class="chip">${t('task.fromEwork')}</span>` : ''
    }</dd>
    <dt>${t('task.to')}</dt><dd>${task.recipient_email}${role !== 'sender' ? html` <span class="muted">(${t('common.you')})</span>` : ''}</dd>
    <dt>${t('task.executor')}</dt><dd>${executorText(t, task, role)}</dd>
    ${task.due ? html`<dt>${t('task.due')}</dt><dd>${dueText(v, task)}</dd>` : ''}
    <dt>${t('task.priority')}</dt><dd>${t(`priority.${task.priority}`)}</dd>
    ${
      fromMe && role !== 'both'
        ? task.channel === 'ework'
          ? html`<dt>${t('task.channel')}</dt><dd>${t('task.channel.ework', { domain: task.recipient_email.split('@')[1] })} · ${t(`bridge.state.${task.bridge_state ?? 'pending'}`, { email: task.recipient_email, error: task.bridge_error ?? '' })}</dd>`
          : html`<dt>${t('task.channel')}</dt><dd>${t('task.channel.poc')}</dd>`
        : ''
    }
    ${task.requires_human ? html`<dt>${t('task.needsHuman')}</dt><dd class="muted">${t('task.needsHumanHelp')}</dd>` : ''}
  </dl>
  ${task.channel === 'ework' && fromMe ? html`<div class="notice">${t('bridge.note')}</div>` : ''}
  ${task.description ? html`<div class="description">${raw(renderMarkdown(task.description))}</div>` : ''}
  ${
    task.action_url
      ? html`<p style="margin-top:16px"><a class="button" href="${task.action_url}" target="_blank" rel="noopener noreferrer nofollow">${task.action_label} ↗</a></p>`
      : ''
  }
  ${whoseTurn(t, task, role)}
  ${
    actions.length || canAnswer(task, role) || (task.placement === 'request' && role === 'recipient')
      ? html`<div class="actions">
    ${canAnswer(task, role) ? answerButtons(t, task) : ''}
    ${actions.map((a) =>
      actionForm(
        task.id,
        a,
        actionLabel(t, task, a),
        a === 'accept' || a === 'complete' || a === 'confirm' ? 'primary' : a === 'cancel' ? 'danger' : '',
        a === 'cancel' ? t('action.confirmCancel') : undefined,
      ),
    )}
    ${task.placement === 'request' && role === 'recipient' && task.status === 'sent' ? actionForm(task.id, 'block', t('action.block'), 'ghost', t('action.confirmBlock')) : ''}
  </div>`
      : ''
  }
  ${task.executor === 'sender' && role !== 'sender' && task.status === 'awaiting_confirmation' ? contestForm(t, task) : ''}
  ${declineWithReason ? declineForm(t, task) : ''}
</div>
<div class="card">
  <h2 style="margin-top:0">${t('task.timeline')}</h2>
  <ul class="timeline">${events.map((e) => eventLine(v, task, e))}</ul>
  <form class="comment-form" method="post" action="/t/${task.id}/comment">
    <div class="field"><textarea name="body" required maxlength="${COMMENT_MAX}" placeholder="${t('action.commentPlaceholder')}"></textarea>${audience.hint}</div>
    <button class="button" type="submit">${t('action.comment')}</button>
  </form>
  ${audience.share}
</div>`;
  return appPage(v, task.title, body, { live: task.id });
}

/** The composer asks one question, "who does it?", with four answers. */
const WHO = ['recipient', 'sender', 'decision', 'notice'] as const;

function executorFromWho(who: string | undefined): { executor: string; answer?: string } {
  if (who === 'sender') return { executor: 'sender' };
  if (who === 'decision' || who === 'notice') return { executor: 'none', answer: who };
  return { executor: 'recipient' };
}

function composer(v: View, values: Record<string, string>, error: string | null): string {
  const t = v.t;
  const body = html`
<div class="page-head"><div><h1>${t('new.title')}</h1></div></div>
${error ? html`<div class="flash error">${error}</div>` : ''}
<form class="card" method="post" action="/new">
  <div class="field">
    <label for="to">${t('new.to')}</label>
    <input id="to" type="email" name="to" required value="${values.to ?? ''}" autocomplete="email" placeholder="maria@example.com">
    <div class="hint">${(v.account as { ework_handle?: string | null } | null)?.ework_handle ? html`<strong>${t('new.fromHint', { handle: (v.account as { ework_handle?: string }).ework_handle! })}</strong> ` : ''}${t('new.toHint')}</div>
  </div>
  <div class="field">
    <label for="title">${t('new.titleLabel')}</label>
    <input id="title" name="title" required maxlength="200" value="${values.title ?? ''}" placeholder="${t('new.titlePlaceholder')}">
  </div>
  <div class="field">
    <label for="description">${t('new.description')}</label>
    <textarea id="description" name="description" maxlength="10000">${values.description ?? ''}</textarea>
    <div class="hint">${t('new.descriptionHint')}</div>
  </div>
  <div class="field">
    <label for="who">${t('new.who')}</label>
    <select id="who" name="who">
      ${WHO.map((who) => html`<option value="${who}" ${(values.who ?? 'recipient') === who ? raw('selected') : ''}>${t(`new.who.${who}`)}</option>`)}
    </select>
    <div class="hint">${t('new.whoHint')}</div>
  </div>
  <div class="row-2">
    <div class="field">
      <label for="due">${t('new.due')}</label>
      <input id="due" type="date" name="due" value="${values.due ?? ''}">
    </div>
    <div class="field">
      <label for="priority">${t('new.priority')}</label>
      <select id="priority" name="priority">
        ${PRIORITIES.map((p) => html`<option value="${p}" ${(values.priority ?? 'normal') === p ? raw('selected') : ''}>${t(`priority.${p}`)}</option>`)}
      </select>
    </div>
  </div>
  <details class="more" ${values.action_url || values.requires_human ? raw('open') : ''}>
    <summary>${t('new.more')}</summary>
    <div class="row-2">
      <div class="field">
        <label for="action_label">${t('new.actionLabel')}</label>
        <input id="action_label" name="action_label" maxlength="40" value="${values.action_label ?? ''}">
      </div>
      <div class="field">
        <label for="action_url">${t('new.actionUrl')}</label>
        <input id="action_url" type="url" name="action_url" value="${values.action_url ?? ''}" placeholder="https://">
      </div>
    </div>
    <div class="hint" style="margin:-8px 0 14px">${t('new.actionHint')}</div>
    <label class="check"><input type="checkbox" name="requires_human" value="1" ${values.requires_human ? raw('checked') : ''}>
      <span>${t('new.requiresHuman')}<span class="hint" style="display:block">${t('new.requiresHumanHint')}</span></span></label>
  </details>
  <button class="button primary" type="submit">${t('new.send')}</button>
</form>`;
  return appPage(v, t('new.title'), body);
}

function deviceName(t: T, device: DeviceView): string {
  switch (device.type) {
    case 'web':
      return t('devices.web');
    case 'agent':
      return t('devices.agent');
    case 'android':
      return t('devices.android');
    case 'ios':
      return t('devices.ios');
    case 'macos':
      return t('devices.macos');
    case 'linux':
      return t('devices.linux');
    case 'windows':
      return t('devices.windows');
    default:
      return t('devices.other');
  }
}

/**
 * The devices of the person's identity, as the host lists them. This app's own
 * two stay; any other came in through the e-work app and can be removed, as an
 * API key can be revoked.
 */
function devicesCard(v: View, handle: string, devices: DeviceView[] | null): Raw {
  const t = v.t;
  if (!devices) {
    return html`<section class="card"><h2 style="margin-top:0">${t('devices.title')}</h2><div class="notice">${t('devices.unavailable')}</div></section>`;
  }
  return html`<section class="card">
  <h2 style="margin-top:0">${t('devices.title')}</h2>
  <p class="muted">${t('devices.lead', { handle })}</p>
  <div class="table-wrap"><table><tbody>${devices.map(
    (d) => html`<tr>
    <td><strong>${deviceName(t, d)}</strong>
      <div class="small muted mono" style="overflow-wrap:anywhere">${d.id}</div>
      <div class="small">${d.removable ? t('devices.there') : t('devices.here')}</div>
      ${d.removable ? html`<div class="small muted mono">${t('devices.digits', { digits: d.digits.join(' ') })}</div>` : ''}
      ${d.addedAt ? html`<div class="small muted">${t('devices.added', { when: formatDateTime(v.locale, d.addedAt, v.timeZone) })}</div>` : ''}</td>
    <td style="text-align:right;width:1%">${
      d.removable
        ? html`<form method="post" action="/settings/devices/${encodeURIComponent(d.id)}/remove" data-confirm="${t('devices.confirmRemove')}"><button class="button small danger" type="submit">${t('devices.remove')}</button></form>`
        : ''
    }</td>
  </tr>`,
  )}</tbody></table></div>
</section>`;
}

export function registerApp(app: Hono<WebEnv>, s: Services): void {
  const guard = signedIn();
  for (const path of ['/inbox', '/inbox/*', '/requests', '/requests/*', '/sent', '/new', '/t/*', '/contacts', '/settings', '/settings/*', '/welcome', '/welcome/*']) {
    app.use(path, guard);
  }

  // ------------------------------------------------------------ e-work address

  const welcomePage = (v: View, next: string, error: string | null, name = '') => {
    const t = v.t;
    const domain = v.s.config.eworkAddressDomain;
    return appPage(
      v,
      t('welcome.title'),
      html`<div class="page-head"><div><h1>${t('welcome.title')}</h1><p class="muted">${t('welcome.lead', { domain })}</p></div></div>
<form class="card" method="post" action="/welcome">
  <input type="hidden" name="next" value="${next}">
  <div class="field">
    <label for="ework-name">${t('welcome.name')}</label>
    <div class="inline-form" style="align-items:center">
      <input id="ework-name" name="name" required autofocus autocomplete="off" autocapitalize="none" spellcheck="false" value="${name}" pattern="[A-Za-z0-9][A-Za-z0-9.\\-]{1,28}[A-Za-z0-9]" placeholder="maria" data-check-url="/welcome/check" aria-describedby="ework-name-hint ework-name-status">
      <span class="mono">@${domain}</span>
    </div>
    <div class="hint" id="ework-name-hint">${t('welcome.hint')}</div>
    <div class="hint${error ? ' check-error' : ''}" id="ework-name-status" data-check-status aria-live="polite">${error ?? ''}</div>
  </div>
  <div class="notice">${t('welcome.custody')}</div>
  <div class="actions"><button class="button primary" type="submit">${t('welcome.create')}</button><a class="button ghost" href="${next}">${t('welcome.skip')}</a></div>
</form>`,
    );
  };

  // For an account the lock bars: no form, only why, and the way on.
  const lockedPage = (v: View, next: string) => {
    const t = v.t;
    const endings = lockEndings(v.s.config, v.locale);
    return appPage(
      v,
      t('welcome.locked.title'),
      html`<div class="page-head"><div><h1>${t('welcome.locked.title')}</h1><p class="muted">${lockRule(v.s.config, v.locale)} ${t('welcome.locked.account', { email: v.account!.email })}</p></div></div>
<div class="card">
  <p style="margin-top:0">${t('welcome.locked.still')}</p>
  ${endings ? html`<div class="notice">${t('welcome.locked.switch', { domains: endings })}</div>` : ''}
  <div class="actions"><a class="button primary" href="${next}">${t('welcome.locked.continue')}</a>${
    endings ? html`<form method="post" action="/logout"><button class="button ghost" type="submit">${t('nav.signOut')}</button></form>` : ''
  }</div>
</div>`,
    );
  };

  app.get('/welcome', (c) => {
    const v = viewOf(s, c);
    const next = safeNext(c.req.query('next')) ?? '/inbox';
    if (hasIdentity(v.account as Partial<IdentityColumns>)) return c.redirect(next, 303);
    if (!mayCreateAddress(s.config, v.account!.email)) return c.html(lockedPage(v, next));
    const suggestion = v.account!.email.split('@')[0].toLowerCase().replace(/[^a-z0-9.-]/g, '').slice(0, 30);
    return c.html(welcomePage(v, next, null, suggestion));
  });

  // Says, while the person types, what creating the name would run into.
  app.get('/welcome/check', async (c) => {
    const v = viewOf(s, c);
    const { state, handle } = await nameState(s, v.account!, c.req.query('name'));
    const message =
      state === 'free'
        ? v.t('welcome.free', { handle: handle! })
        : state === 'taken'
          ? v.t('error.identity_taken', { handle: handle! })
          : state === 'reserved'
            ? v.t('error.identity_reserved')
            : state === 'format'
              ? v.t('error.identity_name')
              : state === 'locked'
                ? lockRule(s.config, v.locale)!
                : '';
    c.header('cache-control', 'no-store');
    return c.json({ state, handle, message });
  });

  app.post('/welcome', async (c) => {
    const v = viewOf(s, c);
    const body = await form(c);
    const next = safeNext(body.next) ?? '/inbox';
    try {
      const handle = await createIdentity(s, v.account!, body.name);
      s.kickBridge();
      return back(s, c, next, 'ok', v.t('welcome.done', { handle }));
    } catch (error) {
      if (error instanceof TaskError && error.reason === 'identity_locked') return c.html(lockedPage(v, next), 403);
      return c.html(welcomePage(v, next, errorText(v, error), body.name ?? ''), 422);
    }
  });

  app.post('/requests/:id/allow', async (c) => {
    const v = viewOf(s, c);
    const account = fullAccount(s, v.account!.id)!;
    try {
      await allowRequest(s, account, c.req.param('id'));
      s.kickBridge();
      return back(s, c, '/requests', 'ok', v.t('requests.allowed'));
    } catch (error) {
      return back(s, c, '/requests', 'error', errorText(v, error));
    }
  });

  app.post('/requests/:id/ignore', (c) => {
    const v = viewOf(s, c);
    ignoreRequest(s, v.account!.id, c.req.param('id'));
    return back(s, c, '/requests', 'ok', v.t('requests.ignored'));
  });

  // "For me": what people asked this person to do, and what they noted for themselves.
  app.get('/inbox', async (c) => {
    const v = viewOf(s, c);
    const t = v.t;
    const query = c.req.query('view');
    // First contacts have a page of their own now.
    if (query === 'requests') return c.redirect('/requests', 303);
    const view: InboxView = query === 'done' ? 'done' : 'todo';
    const account = v.account!;
    const full = await freshen(s, account.id);
    let tasks = listInbox(s, account.email, view, 200);
    if (view === 'todo') tasks = sortForTodo(tasks);
    const body = html`
<div class="page-head">
  <div><h1>${t('inbox.title')}</h1><p class="muted">${t('inbox.lead')}</p></div>
  <div class="head-actions"><a class="button" href="/board">${t('inbox.asBoard')}</a><a class="button primary" href="/new">+ ${t('nav.newTask')}</a></div>
</div>
${quickAddForm(v, '/inbox')}
${hasIdentity(full) || !mayCreateAddress(s.config, account.email) ? '' : html`<div class="notice">${t('identity.banner')} <a href="/welcome">${t('identity.create')}</a></div>`}
<nav class="tabs">
  <a href="/inbox" class="${view === 'todo' ? 'active' : ''}">${t('inbox.tab.todo')}</a>
  <a href="/inbox?view=done" class="${view === 'done' ? 'active' : ''}">${t('inbox.tab.done')}</a>
</nav>
${
  tasks.length
    ? html`<ul class="tasks">${tasks.map((task) => taskItem(v, task, task.sender_id === account.id ? 'both' : 'recipient', 'inbox'))}</ul>`
    : html`<div class="empty">${t(view === 'done' ? 'inbox.empty.done' : 'inbox.empty.todo')}</div>`
}`;
    return c.html(appPage(v, t('inbox.title'), body, { live: 'inbox' }));
  });

  // "Contact requests": people who want to send tasks for the first time, through
  // e-work (a consent request) or here (their first task waits for an answer).
  app.get('/requests', async (c) => {
    const v = viewOf(s, c);
    const t = v.t;
    const account = v.account!;
    await freshen(s, account.id);
    const permissions = pendingRequests(s, account.id);
    const tasks = listInbox(s, account.email, 'requests', 200);
    const body = html`
<div class="page-head"><div><h1>${t('requests.title')}</h1><p class="muted">${t('requests.lead')}</p></div></div>
${
  permissions.length
    ? html`<h2 style="margin-top:0">${t('requests.ework.title')}</h2>
<ul class="tasks" style="margin-bottom:18px">${permissions.map(
        (r) => html`<li class="task">
  <span class="dot-off" aria-hidden="true"></span>
  <div class="task-main">
    <span class="task-title">${t('requests.ework.line', { issuer: r.issuer })}</span>
    <div class="task-meta">${r.name && r.name !== r.issuer ? html`<span>${r.name}</span>` : ''}${r.purpose ? html`<span>${r.purpose}</span>` : ''}${
      r.sample ? html`<span>${t('requests.ework.sample', { sample: r.sample })}</span>` : ''
    }<span class="chip">${t('task.fromEwork')}</span></div>
  </div>
  <div class="task-side">
    <form method="post" action="/requests/${r.id}/allow"><button class="button small primary" type="submit">${t('requests.allow')}</button></form>
    <form method="post" action="/requests/${r.id}/ignore"><button class="button small ghost" type="submit">${t('requests.ignore')}</button></form>
  </div>
</li>`,
      )}</ul>`
    : ''
}
${
  tasks.length
    ? html`${permissions.length ? html`<h2>${t('requests.tasks.title')}</h2>` : ''}
<div class="notice">${t('inbox.requestsHint')}</div>
<ul class="tasks">${tasks.map((task) => taskItem(v, task, 'recipient', 'requests'))}</ul>`
    : ''
}
${permissions.length || tasks.length ? '' : html`<div class="empty">${t('requests.empty')}</div>`}`;
    return c.html(appPage(v, t('requests.title'), body, { live: 'requests' }));
  });

  app.post('/inbox/quick', async (c) => {
    const v = viewOf(s, c);
    const body = await form(c);
    const next = safeNext(body.next) ?? '/inbox';
    try {
      await sendTask(s, humanActor(c), { to: v.account!.email, title: body.title }, v.locale);
      return back(s, c, next, 'ok', v.t('inbox.added'));
    } catch (error) {
      return back(s, c, next, 'error', errorText(v, error));
    }
  });

  // "Asked of others": what this person asked someone else to do.
  app.get('/sent', (c) => {
    const v = viewOf(s, c);
    const t = v.t;
    const view = c.req.query('view') === 'closed' ? 'closed' : 'open';
    const tasks = listSent(s, v.account!.id, view, 200);
    const body = html`
<div class="page-head">
  <div><h1>${t('sent.title')}</h1><p class="muted">${t('sent.lead')}</p></div>
  <a class="button primary" href="/new">+ ${t('nav.newTask')}</a>
</div>
<nav class="tabs">
  <a href="/sent" class="${view === 'open' ? 'active' : ''}">${t('sent.tab.open')}</a>
  <a href="/sent?view=closed" class="${view === 'closed' ? 'active' : ''}">${t('sent.tab.closed')}</a>
</nav>
${
  tasks.length
    ? html`<ul class="tasks">${tasks.map((task) =>
        taskItem(v, task, task.recipient_email === v.account!.email ? 'both' : 'sender', 'sent'),
      )}</ul>`
    : html`<div class="empty">${t('sent.empty')}</div>`
}`;
    return c.html(appPage(v, t('sent.title'), body, { live: 'sent' }));
  });

  app.get('/new', (c) => {
    const v = viewOf(s, c);
    return c.html(composer(v, { to: c.req.query('to') ?? '' }, null));
  });

  app.post('/new', async (c) => {
    const v = viewOf(s, c);
    const body = await form(c);
    const action = body.action_url || body.action_label ? { label: body.action_label, url: body.action_url } : undefined;
    try {
      const task = await sendTask(
        s,
        humanActor(c),
        {
          to: body.to,
          title: body.title,
          description: body.description,
          due: body.due,
          priority: body.priority,
          action,
          requires_human: body.requires_human === '1',
          ...executorFromWho(body.who),
        },
        v.locale,
      );
      const self = task.recipient_email === v.account!.email;
      return back(s, c, `/t/${task.id}`, 'ok', self ? v.t('inbox.added') : v.t('new.sent', { email: task.recipient_email }));
    } catch (error) {
      return c.html(composer(v, body, errorText(v, error)), 422);
    }
  });

  app.get('/t/:id', (c) => {
    const v = viewOf(s, c);
    const id = c.req.param('id');
    const viewer = { accountId: v.account!.id, email: v.account!.email };
    const found = visibleTask(s, viewer, id);
    if (!found) {
      // Following a link from the bell reads what it said, whatever is behind it.
      markRead(s, viewer.accountId, id);
      // A link to the other side's copy of a task that went over e-work opens this person's own.
      const own = ownCopyOf(s, viewer, id);
      if (own) return c.redirect(`/t/${own}`);
      return c.html(
        appPage(
          v,
          v.t('error.not_found'),
          html`<div class="empty"><p><strong>${v.t('error.not_found')}</strong></p><p>${v.t('task.openedFromMail', { email: v.account!.email })}</p></div>`,
        ),
        404,
      );
    }
    markSeen(s, found.task, found.role);
    // Opening the task is reading what the bell said about it.
    markRead(s, v.account!.id, found.task.id);
    return c.html(taskPage(v, found.task, found.role));
  });

  app.post('/t/:id/act', async (c) => {
    const v = viewOf(s, c);
    const body = await form(c);
    const id = c.req.param('id');
    const action = body.action as ActionName;
    if (!ACTIONS.includes(action)) return back(s, c, `/t/${id}`, 'error', v.t('error.generic'));
    try {
      const task = await act(s, humanActor(c), id, action, body.comment || null, body.option || undefined);
      const referer = c.req.header('referer');
      const fromList = referer && /^\/(inbox|sent|requests|board)\b/.test(new URL(referer).pathname);
      const target = fromList ? new URL(referer!).pathname + new URL(referer!).search : `/t/${id}`;
      // Answering a task nobody does is not "done": it is the answer. And when
      // the sender did the work, it is done only once the recipient confirms.
      const message =
        action === 'complete' && task.executor === 'none'
          ? v.t('action.done.answer')
          : action === 'complete' && task.executor === 'sender'
            ? v.t('action.done.executed', { email: task.recipient_email })
            : v.t(`action.done.${action}`);
      return back(s, c, target, 'ok', message);
    } catch (error) {
      return back(s, c, `/t/${id}`, 'error', errorText(v, error));
    }
  });

  app.post('/t/:id/comment', async (c) => {
    const v = viewOf(s, c);
    const body = await form(c);
    const id = c.req.param('id');
    try {
      const task = await comment(s, humanActor(c), id, body.body);
      // Say again who it went to: on a relationship without comments, nobody else.
      const kept = task.channel === 'ework-in' && task.bridge_level !== 'full';
      return back(s, c, `/t/${id}`, 'ok', v.t(kept ? 'action.done.commentPrivate' : 'action.done.comment'));
    } catch (error) {
      return back(s, c, `/t/${id}`, 'error', errorText(v, error));
    }
  });

  app.post('/t/:id/share-comments', async (c) => {
    const v = viewOf(s, c);
    const id = c.req.param('id');
    try {
      const account = fullAccount(s, v.account!.id);
      if (!account || !hasIdentity(account)) throw new TaskError('forbidden', 403, 'This account has no e-work address.', 'forbidden');
      const task = await shareComments(s, account, id);
      // The task can still narrow its own level below the relationship's (EW-RFC 0007 §6).
      const key = task.bridge_level === 'full' ? 'action.done.share' : 'action.done.shareTask';
      return back(s, c, `/t/${id}`, 'ok', v.t(key, { who: task.sender_email }));
    } catch (error) {
      return back(s, c, `/t/${id}`, 'error', errorText(v, error));
    }
  });

  app.post('/t/:id/block', (c) => {
    const v = viewOf(s, c);
    const account = v.account!;
    const found = visibleTask(s, { accountId: account.id, email: account.email }, c.req.param('id'));
    if (!found || found.role !== 'recipient') return back(s, c, '/inbox', 'error', v.t('error.not_found'));
    blockSender(s, account.email, found.task.sender_email);
    return back(s, c, '/requests', 'ok', v.t('action.done.block', { email: found.task.sender_email }));
  });

  // -------------------------------------------------------------- contacts

  app.get('/contacts', (c) => {
    const v = viewOf(s, c);
    const t = v.t;
    const contacts = listContacts(s, v.account!.email);
    const allowed = contacts.filter((x) => x.state === 'allowed');
    const blocked = contacts.filter((x) => x.state === 'blocked');
    const op = (email: string, name: string, label: string, style = 'small') =>
      html`<form method="post" action="/contacts"><input type="hidden" name="email" value="${email}"><input type="hidden" name="op" value="${name}"><button class="button ${style}" type="submit">${label}</button></form>`;
    const body = html`
<div class="page-head"><div><h1>${t('contacts.title')}</h1><p class="muted">${t('contacts.lead')}</p></div></div>
<form class="inline-form card" method="post" action="/contacts" style="margin-bottom:18px">
  <input type="hidden" name="op" value="allow">
  <label class="sr-only" for="contact-email">${t('contacts.add')}</label>
  <input id="contact-email" type="email" name="email" required placeholder="${t('contacts.addPlaceholder')}">
  <button class="button" type="submit">${t('contacts.add')}</button>
</form>
${
  contacts.length === 0
    ? html`<div class="empty">${t('contacts.empty')}</div>`
    : html`
<h2>${t('contacts.allowed')}</h2>
${
  allowed.length
    ? html`<div class="table-wrap"><table><tbody>${allowed.map(
        (x) => html`<tr>
  <td class="mono">${x.sender_email}</td>
  <td>${op(x.sender_email, x.auto_accept ? 'auto_off' : 'auto_on', `${x.auto_accept ? '☑' : '☐'} ${t('contacts.autoAccept')}`, 'small ghost')}</td>
  <td style="text-align:right"><div class="actions" style="margin:0;justify-content:flex-end">${op(x.sender_email, 'block', t('contacts.block'))}${op(x.sender_email, 'forget', t('contacts.forget'), 'small ghost')}</div></td>
</tr>`,
      )}</tbody></table></div>`
    : html`<p class="muted">-</p>`
}
<h2>${t('contacts.blocked')}</h2>
${
  blocked.length
    ? html`<div class="table-wrap"><table><tbody>${blocked.map(
        (x) => html`<tr>
  <td class="mono">${x.sender_email}</td>
  <td style="text-align:right"><div class="actions" style="margin:0;justify-content:flex-end">${op(x.sender_email, 'allow', t('contacts.allow'))}${op(x.sender_email, 'forget', t('contacts.forget'), 'small ghost')}</div></td>
</tr>`,
      )}</tbody></table></div>`
    : html`<p class="muted">-</p>`
}`
}`;
    return c.html(appPage(v, t('contacts.title'), body));
  });

  app.post('/contacts', async (c) => {
    const v = viewOf(s, c);
    const body = await form(c);
    const owner = v.account!.email;
    const email = normalizeEmail(body.email);
    if (!email || email === owner) return back(s, c, '/contacts', 'error', v.t('error.to'));
    if (body.op === 'allow') allowSender(s, owner, email);
    else if (body.op === 'block') blockSender(s, owner, email);
    else if (body.op === 'forget') forgetSender(s, owner, email);
    else if ((body.op === 'auto_on' || body.op === 'auto_off') && getContact(s, owner, email)?.state === 'allowed') {
      allowSender(s, owner, email, body.op === 'auto_on');
    }
    return back(s, c, '/contacts', 'ok', v.t('contacts.saved'));
  });

  // -------------------------------------------------------------- settings

  app.get('/settings', async (c) => {
    const v = viewOf(s, c);
    const t = v.t;
    const account = v.account!;
    const person = fullAccount(s, account.id)!;
    const endings = lockEndings(s.config, v.locale);
    // A host that does not answer leaves the rest of the page as it was; the reason is in the log.
    const devices = hasIdentity(person)
      ? await listDevices(s, person).catch((error) => {
          if (!(error instanceof TaskError)) console.error('[settings]', error);
          return null;
        })
      : null;
    const body = html`
<div class="page-head"><div><h1>${t('settings.title')}</h1></div></div>
<form class="card" method="post" action="/settings">
  <h2 style="margin-top:0">${t('settings.account')}</h2>
  <p class="mono">${account.email}</p>
  ${
    (account as { ework_handle?: string | null }).ework_handle
      ? html`<p><strong>${t('identity.label')}:</strong> <span class="mono">${(account as { ework_handle?: string }).ework_handle}</span></p><div class="notice">${t('welcome.custody')}</div>`
      : mayCreateAddress(s.config, account.email)
        ? html`<div class="notice">${t('identity.banner')} <a href="/welcome">${t('identity.create')}</a></div>`
        : html`<div class="notice">${lockRule(s.config, v.locale)} ${endings ? t('welcome.locked.switch', { domains: endings }) : ''}</div>`
  }
  <div class="field">
    <label for="name">${t('settings.name')}</label>
    <input id="name" name="name" maxlength="80" value="${account.name ?? ''}">
    <div class="hint">${t('settings.nameHint')}</div>
  </div>
  <div class="field">
    <label for="locale">${t('settings.language')}</label>
    <select id="locale" name="locale">
      <option value="en" ${v.locale === 'en' ? raw('selected') : ''}>English</option>
      <option value="pt" ${v.locale === 'pt' ? raw('selected') : ''}>Português</option>
    </select>
  </div>
  <div class="field"><label class="check"><input type="checkbox" name="notify" value="1" ${account.notify_email ? raw('checked') : ''}> <span>${t('settings.notify')}</span></label></div>
  <button class="button primary" type="submit">${t('common.save')}</button>
</form>
${hasIdentity(person) ? devicesCard(v, person.ework_handle!, devices) : ''}
<form class="card" method="post" action="/settings/delete" data-confirm="${t('settings.deleteConfirm')}">
  <h2 style="margin-top:0">${t('settings.danger')}</h2>
  <p class="muted">${t('settings.dangerHint')}</p>
  <button class="button danger" type="submit">${t('settings.deleteButton')}</button>
</form>
<p class="small muted">${formatDateTime(v.locale, account.created_at, v.timeZone)}</p>`;
    return c.html(appPage(v, t('settings.title'), body));
  });

  app.post('/settings', async (c) => {
    const body = await form(c);
    const account = c.get('account')!;
    const locale = isLocale(body.locale) ? body.locale : account.locale;
    s.db.run(`UPDATE accounts SET name = :name, locale = :locale, notify_email = :notify WHERE id = :id`, {
      id: account.id,
      name: body.name?.trim().slice(0, 80) || null,
      locale,
      notify: body.notify === '1',
    });
    // The language cookie wins over the account, so keep them in step.
    if (isLocale(locale)) {
      setCookie(c, 'lang', locale, { path: '/', sameSite: 'Lax', secure: secureCookies(s), maxAge: 365 * 86_400 });
    }
    return back(s, c, '/settings', 'ok', (isLocale(locale) ? translator(locale) : c.get('t'))('settings.saved'));
  });

  // The document goes to the host without the device, and the host signs it out.
  app.post('/settings/devices/:id/remove', async (c) => {
    const v = viewOf(s, c);
    const person = fullAccount(s, v.account!.id)!;
    try {
      if (!hasIdentity(person)) throw new TaskError('forbidden', 403, 'This account has no e-work address.', 'forbidden');
      await removeDevice(s, person, c.req.param('id'));
      return back(s, c, '/settings', 'ok', v.t('devices.removed'));
    } catch (error) {
      return back(s, c, '/settings', 'error', errorText(v, error));
    }
  });

  app.post('/settings/delete', (c: Context<WebEnv>) => {
    const account = c.get('account')!;
    const t = c.get('t');
    deleteAccount(s, account);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return back(s, c, '/', 'ok', t('settings.deleted'));
  });
}
