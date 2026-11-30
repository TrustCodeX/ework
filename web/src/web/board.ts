// The board page and its columns page. The rules live in ../board.ts: columns
// are private, and only a move into another official status takes an action.

import type { Hono } from 'hono';
import {
  addColumn,
  BOARD_STATUSES,
  boardColumns,
  deleteColumn,
  loadBoard,
  MAX_COLUMNS,
  moveCard,
  NAME_MAX,
  renameColumn,
  REQUIRED_STATUSES,
  shiftColumn,
  targetsFor,
  type BoardCard,
  type BoardColumn,
} from '../board.ts';
import { html, type Raw } from '../html.ts';
import type { T } from '../i18n.ts';
import type { Services } from '../services.ts';
import { TaskError, type Status } from '../tasks.ts';
import { errorText, freshen } from './app.ts';
import { answeredLabel, appPage, dueText, executorChip, priorityChip, quickAddForm, viaChip, viewOf, type View, type WebEnv } from './layout.ts';
import { back, form, humanActor, signedIn } from './util.ts';

/** The official name of a status, as seen by the person asked to do the task. */
export const statusName = (t: T, status: Status): string => t(status === 'sent' ? 'status.sent.in' : `status.${status}`);
const columnName = (t: T, column: BoardColumn): string => column.name ?? t(`board.column.${column.status}`);
const badgeClass = (status: Status): string => (status === 'sent' ? 'sent-in' : status);

function groupsOf(columns: BoardColumn[]): Array<[Status, BoardColumn[]]> {
  const groups = new Map<Status, BoardColumn[]>();
  for (const column of columns) groups.set(column.status, [...(groups.get(column.status) ?? []), column]);
  return [...groups];
}

function boardError(v: View, error: unknown): string {
  if (error instanceof TaskError && error.reason === 'board_move') {
    const { from, to } = error.params as { from: Status; to: Status };
    return v.t('error.board_move', { from: statusName(v.t, from), to: statusName(v.t, to) });
  }
  return errorText(v, error);
}

function moveMenu(v: View, card: BoardCard, column: BoardColumn, columns: BoardColumn[]): Raw {
  const t = v.t;
  const id = card.task.id;
  return html`<form class="board-move" method="post" action="/board/move">
    <input type="hidden" name="task" value="${id}">
    <label class="board-move-label" for="move-${id}">${t('board.moveTo')}</label>
    <select id="move-${id}" name="column">${groupsOf(columns).map(
      ([status, group]) =>
        html`<optgroup label="${statusName(t, status)}">${group.map(
          (c) =>
            html`<option value="${c.id}" data-status="${c.status}"${c.id === column.id ? html` selected` : ''}${
              card.targets.includes(c.status) ? '' : html` disabled`
            }>${columnName(t, c)}</option>`,
        )}</optgroup>`,
    )}</select>
    <button class="button small" type="submit">${t('board.move')}</button>
  </form>`;
}

function cardItem(v: View, card: BoardCard, column: BoardColumn, columns: BoardColumn[]): Raw {
  const t = v.t;
  const { task } = card;
  const who = card.role === 'both' ? html`<span>${t('task.self')}</span>` : html`<span>${t('task.from')} ${task.sender_email}</span>`;
  return html`<li class="board-card" draggable="true" data-task="${task.id}" data-status="${task.status}" data-targets="${card.targets.join(' ')}">
  <a class="task-title" href="/t/${task.id}" draggable="false">${task.title}</a>
  <div class="task-meta">${who}${executorChip(t, task, card.role)}${
    // A decision closes as Done whatever the answer, so the card says which it was.
    task.executor === 'none' && task.answer ? html`<span class="badge ${task.answer === 'no' ? 'declined' : 'completed'}">${answeredLabel(t, task)}</span>` : ''
  }${dueText(v, task)}${priorityChip(t, task)}${viaChip(t, task.via)}${
    task.requires_human ? html`<span class="chip human">${t('task.needsHuman')}</span>` : ''
  }${task.channel === 'ework-in' ? html`<span class="chip">${t('task.fromEwork')}</span>` : ''}</div>
  ${moveMenu(v, card, column, columns)}
</li>`;
}

function boardPage(v: View): string {
  const t = v.t;
  const board = loadBoard(v.s, v.account!);
  const body = html`
<div class="page-head">
  <div><h1>${t('board.title')}</h1><p class="muted">${t('board.lead')}</p></div>
  <div class="head-actions"><a class="button" href="/inbox">${t('board.asList')}</a><a class="button" href="/board/columns">${t('board.edit')}</a><a class="button primary" href="/new">+ ${t('nav.newTask')}</a></div>
</div>
${quickAddForm(v, '/board')}
<p class="board-rule">${t('board.rule')}</p>
<div class="board" data-board data-error="${t('error.generic')}">${groupsOf(board.columns).map(([status, group]) => {
    const count = group.reduce((n, column) => n + board.cards.get(column.id)!.length, 0);
    return html`<section class="board-group" data-status="${status}">
  <header class="board-group-head" title="${t(`board.hint.${status}`)}"><span class="badge ${badgeClass(status)}">${statusName(t, status)}</span><span class="count" data-group-count>${count}</span></header>
  <div class="board-group-columns">${group.map((column) => {
    const cards = board.cards.get(column.id)!;
    return html`<div class="board-column" data-column="${column.id}" data-status="${status}">
    <h3><span>${columnName(t, column)}</span><span class="count" data-count>${cards.length}</span></h3>
    <ul class="board-cards" data-empty="${t('board.empty')}">${cards.map((card) => cardItem(v, card, column, board.columns))}</ul>
  </div>`;
  })}</div>
</section>`;
  })}</div>
${
  board.hidden
    ? html`<p class="muted small">${t('board.hidden', { count: board.hidden })} <a href="/inbox?view=done">${t('board.hiddenLink')}</a> · <a href="/board/columns">${t('board.addHidden')}</a></p>`
    : ''
}`;
  return appPage(v, t('board.title'), body, { wide: true, live: 'board' });
}

function columnsPage(v: View, error: string | null): string {
  const t = v.t;
  const columns = boardColumns(v.s, v.account!.id);
  const body = html`
<p><a href="/board" class="small">← ${t('board.columns.back')}</a></p>
<div class="page-head"><div><h1>${t('board.columns.title')}</h1><p class="muted">${t('board.columns.lead')}</p></div></div>
${error ? html`<div class="flash error" role="alert">${error}</div>` : ''}
${BOARD_STATUSES.map((status) => {
  const group = columns.filter((column) => column.status === status);
  const required = REQUIRED_STATUSES.includes(status);
  return html`<div class="card board-status">
  <div class="board-status-head"><span class="badge ${badgeClass(status)}">${statusName(t, status)}</span>${
    required ? html`<span class="muted small">${t('board.columns.required')}</span>` : ''
  }</div>
  <p class="muted small">${t(`board.hint.${status}`)}</p>
  ${
    group.length
      ? html`<ul class="column-list">${group.map(
          (column, index) => html`<li>
    <form class="inline-form" method="post" action="/board/columns/${column.id}/rename">
      <label class="sr-only" for="name-${column.id}">${t('board.columns.name')}</label>
      <input id="name-${column.id}" name="name" maxlength="${NAME_MAX}" value="${column.name ?? ''}" placeholder="${t(`board.column.${status}`)}">
      <button class="button small" type="submit">${t('board.columns.save')}</button>
    </form>
    <div class="column-tools">
      <form method="post" action="/board/columns/${column.id}/move"><input type="hidden" name="dir" value="-1"><button class="button small" type="submit" title="${t('board.columns.left')}" aria-label="${t('board.columns.left')}"${index === 0 ? html` disabled` : ''}>←</button></form>
      <form method="post" action="/board/columns/${column.id}/move"><input type="hidden" name="dir" value="1"><button class="button small" type="submit" title="${t('board.columns.right')}" aria-label="${t('board.columns.right')}"${index === group.length - 1 ? html` disabled` : ''}>→</button></form>
      ${
        required && group.length === 1
          ? ''
          : html`<form method="post" action="/board/columns/${column.id}/delete" data-confirm="${t('board.columns.confirmDelete')}"><button class="button small danger" type="submit">${t('board.columns.delete')}</button></form>`
      }
    </div>
  </li>`,
        )}</ul>`
      : html`<p class="small">${t('board.columns.none')}</p>`
  }
</div>`;
})}
<div class="card">
  <h2 style="margin-top:0">${t('board.columns.add')}</h2>
  <form method="post" action="/board/columns">
    <div class="row-2">
      <div class="field"><label for="new-name">${t('board.columns.name')}</label><input id="new-name" name="name" maxlength="${NAME_MAX}" placeholder="${t('board.columns.namePlaceholder')}"><div class="hint">${t('board.columns.nameHint')}</div></div>
      <div class="field"><label for="new-status">${t('board.columns.status')}</label><select id="new-status" name="status">${BOARD_STATUSES.map(
        (status) => html`<option value="${status}"${status === 'accepted' ? html` selected` : ''}>${statusName(t, status)}</option>`,
      )}</select></div>
    </div>
    <button class="button primary" type="submit"${columns.length >= MAX_COLUMNS ? html` disabled` : ''}>${t('board.columns.create')}</button>
  </form>
</div>`;
  return appPage(v, t('board.columns.title'), body);
}

export function registerBoard(app: Hono<WebEnv>, s: Services): void {
  const guard = signedIn();
  for (const path of ['/board', '/board/*']) app.use(path, guard);

  app.get('/board', async (c) => {
    const v = viewOf(s, c);
    await freshen(s, v.account!.id);
    return c.html(boardPage(v));
  });

  // One endpoint for drag and drop, the move menu and the form without JavaScript.
  app.post('/board/move', async (c) => {
    const v = viewOf(s, c);
    const t = v.t;
    const body = await form(c);
    const wantsJson = (c.req.header('accept') ?? '').includes('application/json');
    try {
      const moved = await moveCard(s, humanActor(c), v.account!, body.task, body.column);
      // Seeing a notice is an answer, not work done.
      const done = moved.action === 'complete' && moved.task.executor === 'none' ? t('action.done.answer') : t(`action.done.${moved.action}`);
      const message = moved.action
        ? moved.role === 'both'
          ? done
          : `${done} ${t('board.moved.told', { who: moved.task.sender_email })}`
        : t('board.moved.private', { column: columnName(t, moved.column) });
      if (wantsJson) {
        return c.json({ ok: true, status: moved.task.status, targets: targetsFor(moved.task, moved.role), column: moved.column.id, message });
      }
      return back(s, c, '/board', 'ok', message);
    } catch (error) {
      const message = boardError(v, error);
      if (wantsJson) return c.json({ ok: false, message }, (error instanceof TaskError ? error.status : 500) as 400);
      return back(s, c, '/board', 'error', message);
    }
  });

  app.get('/board/columns', (c) => c.html(columnsPage(viewOf(s, c), null)));

  app.post('/board/columns', async (c) => {
    const v = viewOf(s, c);
    const body = await form(c);
    try {
      addColumn(s, v.account!.id, body.name, body.status);
      return back(s, c, '/board/columns', 'ok', v.t('board.added'));
    } catch (error) {
      return c.html(columnsPage(v, boardError(v, error)), 422);
    }
  });

  app.post('/board/columns/:id/rename', async (c) => {
    const v = viewOf(s, c);
    const body = await form(c);
    try {
      renameColumn(s, v.account!.id, c.req.param('id'), body.name);
      return back(s, c, '/board/columns', 'ok', v.t('board.renamed'));
    } catch (error) {
      return back(s, c, '/board/columns', 'error', boardError(v, error));
    }
  });

  app.post('/board/columns/:id/move', async (c) => {
    const v = viewOf(s, c);
    const body = await form(c);
    try {
      shiftColumn(s, v.account!.id, c.req.param('id'), Number(body.dir));
      return back(s, c, '/board/columns');
    } catch (error) {
      return back(s, c, '/board/columns', 'error', boardError(v, error));
    }
  });

  app.post('/board/columns/:id/delete', (c) => {
    const v = viewOf(s, c);
    try {
      deleteColumn(s, v.account!.id, c.req.param('id'));
      return back(s, c, '/board/columns', 'ok', v.t('board.deleted'));
    } catch (error) {
      return back(s, c, '/board/columns', 'error', boardError(v, error));
    }
  });
}
