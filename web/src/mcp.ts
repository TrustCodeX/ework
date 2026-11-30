// MCP server over Streamable HTTP, stateless: every POST carries JSON-RPC and
// gets JSON back, no session and no server-sent stream. Authentication is the
// same API key as the REST API, as a Bearer header.

import { Hono } from 'hono';
import { authenticate, logRequest } from './api.ts';
import { act, comment, sendTask } from './bridge.ts';
import type { ApiKeyRow } from './auth.ts';
import { isLocale } from './i18n.ts';
import type { Services } from './services.ts';
import {
  ACTIONS,
  COMMENT_MAX,
  inboxCounts,
  listInbox,
  listSent,
  markSeen,
  serializeTask,
  STATUSES,
  TaskError,
  visibleTask,
  waitForTask,
  type Account,
  type ActionName,
  type Actor,
  type InboxView,
  type SentView,
  type Status,
} from './tasks.ts';

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export const INSTRUCTIONS = `e-work delivers tasks to people and agents by e-mail address and tracks what happens to them.
- send_task asks someone (or yourself) to do or approve something. It returns at once with status "sent".
- Say who does the work with executor: "recipient" (default), "sender" (you do it once they approve: accept is their approval, then you complete it and they confirm or contest), or "none" (no work, just an answer: answer "decision" for approve or decline, "notice" for seen).
- wait_for_task blocks until the task changes (accepted, declined, completed, canceled, awaiting_confirmation) or the timeout passes. Prefer it to polling.
- Tasks with requires_human=true can only be accepted, declined or completed by a person in the browser. If you get human_required, give the person the task URL and wait.
- The first task to someone new lands in their Requests: they must accept it before it counts. Tell the user that.
- Test addresses accept@ework.test, complete@ework.test and decline@ework.test answer by themselves within seconds.
- Everything you do is labeled with your API key name, so people can tell you apart from them.`;

interface Ctx {
  s: Services;
  account: Account;
  apiKey: ApiKeyRow;
  actor: Actor;
  signal: AbortSignal;
}

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean>;
  sendOnly?: boolean;
  run(ctx: Ctx, args: Record<string, unknown>): Promise<Record<string, unknown>> | Record<string, unknown>;
}

const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra });

const viewerOf = (ctx: Ctx) => ({ accountId: ctx.account.id, email: ctx.account.email });

function requireId(args: Record<string, unknown>): string {
  if (typeof args.id !== 'string' || !args.id) throw new TaskError('validation_error', 422, '`id` is required.');
  return args.id;
}

export const TOOLS: Tool[] = [
  {
    name: 'whoami',
    title: 'Who am I',
    description: 'Shows which account and API key you are using, and how many tasks wait in the inbox.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    sendOnly: true,
    run: (ctx) => ({
      email: ctx.account.email,
      api_key: { name: ctx.apiKey.name, permission: ctx.apiKey.permission },
      inbox: inboxCounts(ctx.s, ctx.account.email),
      dashboard: `${ctx.s.config.publicUrl}/inbox`,
    }),
  },
  {
    name: 'send_task',
    title: 'Send a task',
    description:
      'Sends a task to an e-mail address (a person, an agent, or the account itself). Returns the task with its id, status and URL. Use requires_human for anything a person must approve.',
    inputSchema: {
      type: 'object',
      properties: {
        to: str('Recipient e-mail address. Use the account own address for a note to self.'),
        title: str('Short imperative title, up to 200 characters. Example: "Approve the March invoice".'),
        description: str('Optional details. Markdown subset: bold, italic, lists, links, code.'),
        due: str('Optional due date: YYYY-MM-DD, or an ISO 8601 date-time.'),
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'], description: 'Defaults to normal.' },
        action_label: str('Optional button label, up to 40 characters, shown with action_url.'),
        action_url: str('Optional https link the recipient can act on.'),
        requires_human: { type: 'boolean', description: 'If true, only a person in the browser can accept, decline or complete it.' },
        executor: {
          type: 'string',
          enum: ['recipient', 'sender', 'none'],
          description:
            'Who does the work. recipient (default). sender: you do it after they approve, then they confirm. none: nothing to do, only an answer.',
        },
        answer: {
          type: 'string',
          enum: ['decision', 'notice'],
          description: 'Only with executor none: decision (approve or decline, the default) or notice (they just mark it as seen).',
        },
      },
      required: ['to', 'title'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    sendOnly: true,
    run: async (ctx, args) => {
      const action =
        args.action_url || args.action_label ? { label: args.action_label ?? 'Open', url: args.action_url } : undefined;
      const locale = isLocale(ctx.account.locale) ? ctx.account.locale : 'en';
      const task = await sendTask(ctx.s, ctx.actor, { ...args, action }, locale);
      return serializeTask(ctx.s, task, viewerOf(ctx), false);
    },
  },
  {
    name: 'list_inbox',
    title: 'List inbox',
    description:
      'Lists tasks other people and agents sent to this account. view: todo (default, open tasks), requests (first contacts waiting for consent), done, all.',
    inputSchema: {
      type: 'object',
      properties: {
        view: { type: 'string', enum: ['todo', 'requests', 'done', 'all'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (ctx, args) => {
      const view = (['todo', 'requests', 'done', 'all'].includes(String(args.view)) ? args.view : 'todo') as InboxView;
      const limit = Math.min(100, Math.max(1, Number(args.limit) || 20));
      const tasks = listInbox(ctx.s, ctx.account.email, view, limit).map((t) => serializeTask(ctx.s, t, viewerOf(ctx), false));
      return { view, count: tasks.length, tasks };
    },
  },
  {
    name: 'list_sent',
    title: 'List sent tasks',
    description: 'Lists tasks this account sent, newest first. view: open, closed, all (default).',
    inputSchema: {
      type: 'object',
      properties: {
        view: { type: 'string', enum: ['open', 'closed', 'all'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (ctx, args) => {
      const view = (['open', 'closed', 'all'].includes(String(args.view)) ? args.view : 'all') as SentView;
      const limit = Math.min(100, Math.max(1, Number(args.limit) || 20));
      const tasks = listSent(ctx.s, ctx.account.id, view, limit).map((t) => serializeTask(ctx.s, t, viewerOf(ctx), false));
      return { view, count: tasks.length, tasks };
    },
  },
  {
    name: 'get_task',
    title: 'Get a task',
    description: 'Gets one task with its full activity (who did what, comments).',
    inputSchema: { type: 'object', properties: { id: str('Task id, like tsk_...') }, required: ['id'], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (ctx, args) => {
      const found = visibleTask(ctx.s, viewerOf(ctx), requireId(args));
      if (!found) throw new TaskError('not_found', 404, 'Task not found.');
      markSeen(ctx.s, found.task, found.role);
      return serializeTask(ctx.s, found.task, viewerOf(ctx));
    },
  },
  {
    name: 'update_task',
    title: 'Respond to or change a task',
    description:
      'Changes a task. As recipient: accept, decline, complete, reopen, and confirm or contest work the sender did (contest needs a comment, and so does decline when the task asks for a reason). As sender: cancel, complete when you are the one who does it, or reopen a completed task you dispute. To answer a task with executor none, complete it with option (yes, no, ack, or one of its own). Optional comment is added to the activity.',
    inputSchema: {
      type: 'object',
      properties: {
        id: str('Task id'),
        action: { type: 'string', enum: ACTIONS },
        comment: str('Optional note that explains the change. Required to contest.'),
        option: str('With complete, on a task with executor none: the answer (yes, no, ack, or one of its own options).'),
      },
      required: ['id', 'action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (ctx, args) => {
      const action = args.action as ActionName;
      if (!ACTIONS.includes(action)) throw new TaskError('validation_error', 422, `action must be one of ${ACTIONS.join(', ')}.`);
      const option = typeof args.option === 'string' && args.option ? args.option : undefined;
      const task = await act(ctx.s, ctx.actor, requireId(args), action, typeof args.comment === 'string' ? args.comment : null, option);
      return serializeTask(ctx.s, task, viewerOf(ctx), false);
    },
  },
  {
    name: 'comment_on_task',
    title: 'Comment on a task',
    description: 'Adds a comment both sides can see.',
    inputSchema: {
      type: 'object',
      properties: { id: str('Task id'), body: str(`The comment, up to ${COMMENT_MAX.toLocaleString('en-US')} characters.`) },
      required: ['id', 'body'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: async (ctx, args) => {
      const task = await comment(ctx.s, ctx.actor, requireId(args), args.body);
      return serializeTask(ctx.s, task, viewerOf(ctx), false);
    },
  },
  {
    name: 'wait_for_task',
    title: 'Wait for a task to change',
    description:
      'Waits until the task reaches one of the given statuses (default: accepted, declined, completed, canceled, awaiting_confirmation), up to timeout_seconds (max 50). Returns the task and whether it timed out. Call again to keep waiting.',
    inputSchema: {
      type: 'object',
      properties: {
        id: str('Task id'),
        until: {
          type: 'array',
          items: { type: 'string', enum: STATUSES },
        },
        timeout_seconds: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (ctx, args) => {
      const id = requireId(args);
      const until = (Array.isArray(args.until) && args.until.length
        ? args.until
        : ['accepted', 'declined', 'completed', 'canceled', 'awaiting_confirmation']) as Status[];
      const timeout = Math.min(50, Math.max(1, Number(args.timeout_seconds) || 30));
      const task = await waitForTask(ctx.s, viewerOf(ctx), id, { timeoutMs: timeout * 1000, until, signal: ctx.signal });
      if (!task) throw new TaskError('not_found', 404, 'Task not found.');
      return { timed_out: !until.includes(task.status), task: serializeTask(ctx.s, task, viewerOf(ctx)) };
    },
  },
];

type RpcId = string | number | null;
interface RpcMessage {
  jsonrpc?: unknown;
  id?: RpcId;
  method?: unknown;
  params?: Record<string, unknown>;
}

const ok = (id: RpcId, result: unknown) => ({ jsonrpc: '2.0', id, result });
const fail = (id: RpcId, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(ctx: Ctx, message: RpcMessage): Promise<object | null> {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return fail(message?.id ?? null, -32600, 'Invalid Request');
  }
  const id = message.id ?? null;
  const isNotification = message.id === undefined;
  const params = message.params ?? {};
  switch (message.method) {
    case 'initialize': {
      const requested = String(params.protocolVersion ?? '');
      return ok(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ework', title: 'e-work', version: ctx.s.config.version },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, {
        tools: TOOLS.filter((t) => ctx.apiKey.permission === 'full' || t.sendOnly).map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { title: t.title, ...t.annotations },
        })),
      });
    case 'tools/call': {
      const name = String(params.name ?? '');
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) return fail(id, -32602, `Unknown tool: ${name}`);
      if (ctx.apiKey.permission !== 'full' && !tool.sendOnly) {
        return ok(id, { content: [{ type: 'text', text: 'This key can only send tasks. Use a full access key.' }], isError: true });
      }
      try {
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        const result = await tool.run(ctx, args);
        return ok(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result });
      } catch (error) {
        const text =
          error instanceof TaskError ? `${error.code}: ${error.message}` : 'internal_error: Something went wrong on our side.';
        if (!(error instanceof TaskError)) console.error('[mcp]', error);
        return ok(id, { content: [{ type: 'text', text }], isError: true });
      }
    }
    default:
      if (isNotification) return null;
      return fail(id, -32601, `Method not found: ${message.method}`);
  }
}

export function createMcp(s: Services): Hono {
  const mcp = new Hono();

  mcp.get('/', (c) =>
    c.json(fail(null, -32000, 'This server does not offer a server-sent event stream. POST JSON-RPC messages instead.'), 405, {
      allow: 'POST',
    }),
  );
  mcp.delete('/', (c) => c.body(null, 405, { allow: 'POST' }));

  mcp.post('/', async (c) => {
    const auth = authenticate(s, c);
    if (auth instanceof Response) return auth;
    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return c.json(fail(null, -32700, 'Parse error'), 400);
    }
    const started = Date.now();
    const ctx: Ctx = { s, ...auth, signal: c.req.raw.signal };
    const messages = (Array.isArray(payload) ? payload : [payload]) as RpcMessage[];
    const replies: object[] = [];
    for (const message of messages) {
      const reply = await handle(ctx, message);
      if (reply) replies.push(reply);
    }
    const label = messages
      .map((m) => (m?.method === 'tools/call' ? `tools/call ${String(m.params?.name ?? '')}` : String(m?.method ?? '?')))
      .join(', ');
    if (!label.startsWith('notifications/')) {
      logRequest(s, auth.account.id, auth.apiKey.name, 'MCP', label, replies.length ? 200 : 202, Date.now() - started);
    }
    if (replies.length === 0) return c.body(null, 202);
    return c.json(Array.isArray(payload) ? replies : replies[0]);
  });

  return mcp;
}
