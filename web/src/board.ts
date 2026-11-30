// A person's board: the tasks asked of them, in columns.
//
// Columns are private organization on top of the official statuses. Each
// column belongs to exactly one status (sent, accepted, completed, declined,
// canceled), and a status can be split into as many columns as the person
// likes. Moving a card between columns of the same status changes nothing
// anyone else can see: no event, no e-mail, no webhook, no e-work entry.
// Moving it into a column of another status IS the action that changes the
// status (accept, complete, decline, reopen, cancel), through the same path as
// the buttons on the task page, and only that reaches the other side. Like
// archiving in e-work (ADR-0019), columns are a local preference, never state.

import { act } from './bridge.ts';
import { newId, nowIso } from './ids.ts';
import type { Services } from './services.ts';
import {
  actionBetween,
  reasonRequired,
  sortForTodo,
  TaskError,
  visibleTask,
  type Account,
  type ActionName,
  type Actor,
  type Role,
  type Status,
  type TaskRow,
} from './tasks.ts';

/** Display order of the status groups. */
export const BOARD_STATUSES: Status[] = ['sent', 'accepted', 'awaiting_confirmation', 'completed', 'declined', 'canceled'];
/** Statuses that get their first column the day a card needs one, not before. */
const ON_DEMAND: Status[] = ['awaiting_confirmation'];
/** Statuses that always keep at least one column: work to start, work going on, work done. */
export const REQUIRED_STATUSES: Status[] = ['sent', 'accepted', 'completed'];
export const MAX_COLUMNS = 20;
export const NAME_MAX = 40;
/** A closed card stays on the board for this long after its last change. */
const CLOSED_DAYS = 30;

export interface BoardColumn {
  id: string;
  account_id: string;
  status: Status;
  /** NULL shows the status's own name, in the person's language. */
  name: string | null;
  position: number;
  created_at: string;
}

export interface BoardCard {
  task: TaskRow;
  role: Role;
  /** Statuses this person can move the card to, its own included. */
  targets: Status[];
}

export interface Board {
  columns: BoardColumn[];
  cards: Map<string, BoardCard[]>;
  /** Recent closed tasks whose status has no column, so they are not shown. */
  hidden: number;
}

function insertColumn(s: Services, column: BoardColumn): void {
  s.db.run(
    `INSERT INTO board_columns (id, account_id, status, name, position, created_at)
     VALUES (:id, :account_id, :status, :name, :position, :created_at)`,
    { ...column },
  );
}

const order = (columns: BoardColumn[]): BoardColumn[] =>
  [...columns].sort(
    (a, b) =>
      BOARD_STATUSES.indexOf(a.status) - BOARD_STATUSES.indexOf(b.status) ||
      a.position - b.position ||
      a.created_at.localeCompare(b.created_at),
  );

/** The person's columns, in display order. Any required status without one gets its default column. */
export function boardColumns(s: Services, accountId: string): BoardColumn[] {
  const rows = s.db.all<BoardColumn>(`SELECT * FROM board_columns WHERE account_id = :id`, { id: accountId });
  for (const status of REQUIRED_STATUSES) {
    if (rows.some((c) => c.status === status)) continue;
    const column: BoardColumn = { id: newId('col'), account_id: accountId, status, name: null, position: 0, created_at: nowIso() };
    insertColumn(s, column);
    rows.push(column);
  }
  return order(rows);
}

/**
 * Where this person can take the card: its own status, and every status one of
 * their actions reaches. Some actions need more than a drop, so they stay on the
 * task page: a contest needs a reason, so does a decline when the task's policy
 * asks for one, and a decision needs its answer chosen.
 */
export function targetsFor(task: TaskRow, role: Role): Status[] {
  const decision = task.executor === 'none' && task.answer_kind !== 'notice';
  return BOARD_STATUSES.filter((to) => {
    if (to === task.status) return true;
    if (decision) return false;
    const action = actionBetween(task.status, to, role, task.executor);
    // A task that came from e-work is reopened by whoever sent it (see bridge `act`).
    if (action === 'reopen' && task.channel === 'ework-in' && role === 'recipient') return false;
    // A drop cannot say why: a contest, or what the task's policy wants a reason for.
    if (action !== null && reasonRequired(task, action)) return false;
    // A notice is only ever seen: it neither goes to a "doing" column nor gets refused.
    if ((action === 'accept' || action === 'decline') && task.executor === 'none') return false;
    return action !== null;
  });
}

/** The board as this person sees it: every task asked of them, each in its column. */
export function loadBoard(s: Services, account: Account): Board {
  const since = new Date(Date.now() - CLOSED_DAYS * 86_400_000).toISOString();
  const tasks = s.db.all<TaskRow>(
    `SELECT * FROM tasks WHERE recipient_email = :email AND placement = 'inbox'
       AND (status IN ('sent', 'accepted', 'awaiting_confirmation') OR updated_at >= :since)
     ORDER BY updated_at DESC, id DESC LIMIT 500`,
    { email: account.email, since },
  );
  let columns = boardColumns(s, account.id);
  // A status that waits on this person (a confirmation) must be on the board
  // the moment a card is in it, even if the board never had that column.
  const missing = ON_DEMAND.filter((status) => tasks.some((task) => task.status === status) && !columns.some((c) => c.status === status));
  if (missing.length) {
    for (const status of missing) {
      insertColumn(s, { id: newId('col'), account_id: account.id, status, name: null, position: 0, created_at: nowIso() });
    }
    columns = boardColumns(s, account.id);
  }
  const byId = new Map(columns.map((c) => [c.id, c]));
  const first = new Map<Status, BoardColumn>();
  for (const column of columns) if (!first.has(column.status)) first.set(column.status, column);
  const placed = new Map(
    s.db
      .all<{ task_id: string; column_id: string }>(`SELECT task_id, column_id FROM board_cards WHERE account_id = :id`, { id: account.id })
      .map((row) => [row.task_id, row.column_id]),
  );
  const cards = new Map<string, BoardCard[]>(columns.map((c) => [c.id, []]));
  let hidden = 0;
  for (const task of tasks) {
    const own = byId.get(placed.get(task.id) ?? '');
    // A card whose status changed elsewhere (the sender canceled, an agent
    // completed it) leaves its private column for the first one of its status.
    const column = own && own.status === task.status ? own : first.get(task.status);
    if (!column) {
      hidden++;
      continue;
    }
    const role: Role = task.sender_id === account.id ? 'both' : 'recipient';
    cards.get(column.id)!.push({ task, role, targets: targetsFor(task, role) });
  }
  for (const column of columns) {
    if (column.status !== 'sent' && column.status !== 'accepted' && column.status !== 'awaiting_confirmation') continue;
    const list = cards.get(column.id)!;
    const rank = new Map(sortForTodo(list.map((card) => card.task)).map((task, index) => [task.id, index]));
    list.sort((a, b) => rank.get(a.task.id)! - rank.get(b.task.id)!);
  }
  return { columns, cards, hidden };
}

export interface Moved {
  task: TaskRow;
  role: Role;
  column: BoardColumn;
  /** The action the move took, or null when it stayed within one status and told nobody. */
  action: ActionName | null;
}

/** Puts a card in a column. Crossing into another status takes the action that makes that change. */
export async function moveCard(s: Services, actor: Actor, account: Account, taskId: unknown, columnId: unknown): Promise<Moved> {
  const column = boardColumns(s, account.id).find((c) => c.id === columnId);
  if (!column) throw new TaskError('not_found', 404, 'That column is not on your board.', 'board_column');
  const found = typeof taskId === 'string' ? visibleTask(s, { accountId: account.id, email: account.email }, taskId) : null;
  if (!found || found.task.placement !== 'inbox' || found.role === 'sender') {
    throw new TaskError('not_found', 404, 'Task not found.', 'not_found');
  }
  let task = found.task;
  let action: ActionName | null = null;
  if (task.status !== column.status) {
    action = targetsFor(task, found.role).includes(column.status)
      ? actionBetween(task.status, column.status, found.role, task.executor)
      : null;
    if (!action) {
      throw new TaskError('invalid_state', 409, `A task that is ${task.status} cannot become ${column.status}.`, 'board_move', {
        from: task.status,
        to: column.status,
      });
    }
    task = await act(s, actor, task.id, action);
  }
  s.db.run(
    `INSERT INTO board_cards (account_id, task_id, column_id, updated_at) VALUES (:account, :task, :column, :now)
     ON CONFLICT (account_id, task_id) DO UPDATE SET column_id = excluded.column_id, updated_at = excluded.updated_at`,
    { account: account.id, task: task.id, column: column.id, now: nowIso() },
  );
  return { task, role: found.role, column, action };
}

// ---------------------------------------------------------------- columns

function cleanName(raw: unknown): string | null {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) : '';
  return name || null;
}

function ownColumn(s: Services, accountId: string, id: string): { column: BoardColumn; columns: BoardColumn[] } {
  const columns = boardColumns(s, accountId);
  const column = columns.find((c) => c.id === id);
  if (!column) throw new TaskError('not_found', 404, 'That column is not on your board.', 'board_column');
  return { column, columns };
}

/** Adds a column at the end of its status. An empty name shows the status's own name. */
export function addColumn(s: Services, accountId: string, rawName: unknown, rawStatus: unknown): BoardColumn {
  const status = BOARD_STATUSES.find((x) => x === rawStatus);
  if (!status) throw new TaskError('validation_error', 422, 'Pick the status this column belongs to.', 'board_status');
  const columns = boardColumns(s, accountId);
  if (columns.length >= MAX_COLUMNS) {
    throw new TaskError('validation_error', 422, `A board holds up to ${MAX_COLUMNS} columns.`, 'board_full', { max: MAX_COLUMNS });
  }
  const position = Math.max(-1, ...columns.filter((c) => c.status === status).map((c) => c.position)) + 1;
  const column: BoardColumn = { id: newId('col'), account_id: accountId, status, name: cleanName(rawName), position, created_at: nowIso() };
  insertColumn(s, column);
  return column;
}

export function renameColumn(s: Services, accountId: string, id: string, rawName: unknown): void {
  const { column } = ownColumn(s, accountId, id);
  s.db.run(`UPDATE board_columns SET name = :name WHERE id = :id`, { id: column.id, name: cleanName(rawName) });
}

/** Moves a column one place left or right among the columns of its status. A column never changes status. */
export function shiftColumn(s: Services, accountId: string, id: string, direction: number): void {
  const { column, columns } = ownColumn(s, accountId, id);
  const group = columns.filter((c) => c.status === column.status);
  const from = group.indexOf(column);
  const to = from + (direction < 0 ? -1 : 1);
  if (to < 0 || to >= group.length) return;
  [group[from], group[to]] = [group[to], group[from]];
  s.db.tx(() => {
    group.forEach((c, position) => s.db.run(`UPDATE board_columns SET position = :position WHERE id = :id`, { id: c.id, position }));
  });
}

/** Removes a column. Its cards go back to the first column of their status, and nobody is told. */
export function deleteColumn(s: Services, accountId: string, id: string): void {
  const { column, columns } = ownColumn(s, accountId, id);
  if (REQUIRED_STATUSES.includes(column.status) && columns.filter((c) => c.status === column.status).length === 1) {
    throw new TaskError('invalid_state', 409, `The board keeps at least one ${column.status} column.`, 'board_last', { status: column.status });
  }
  s.db.run(`DELETE FROM board_columns WHERE id = :id AND account_id = :account`, { id: column.id, account: accountId });
}
