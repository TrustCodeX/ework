import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { harness, type Harness } from './helpers.ts';

let h: Harness;
before(() => {
  h = harness();
});
after(() => h.close());

let nextId = 1;
async function rpc(key: string, method: string, params?: unknown) {
  const res = await h.request('/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, ...(params ? { params } : {}) }),
  });
  return { status: res.status, body: res.status === 202 ? null : ((await res.json()) as Record<string, any>) };
}

async function call(key: string, name: string, args: Record<string, unknown> = {}) {
  const { body } = await rpc(key, 'tools/call', { name, arguments: args });
  return body!.result as { content: Array<{ text: string }>; structuredContent?: Record<string, any>; isError?: boolean };
}

describe('mcp', () => {
  it('needs the API key', async () => {
    const res = await h.request('/mcp', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    assert.equal(res.status, 401);
  });

  it('initializes with the protocol version the client asks for', async () => {
    const a = h.account('mcp@example.com');
    const { body } = await rpc(a.key, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    assert.equal(body!.result.protocolVersion, '2025-06-18');
    assert.equal(body!.result.serverInfo.name, 'ework');
    assert.match(body!.result.instructions, /requires_human/);
    const unknownVersion = await rpc(a.key, 'initialize', { protocolVersion: '1999-01-01' });
    assert.equal(unknownVersion.body!.result.protocolVersion, '2025-11-25');
  });

  it('accepts notifications without a body', async () => {
    const a = h.account('mcp-notify@example.com');
    const res = await h.request('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${a.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(res.status, 202);
  });

  it('lists the tools, fewer for a sending-only key', async () => {
    const full = h.account('mcp-full@example.com');
    const send = h.account('mcp-send@example.com', 'send');
    const names = (await rpc(full.key, 'tools/list')).body!.result.tools.map((t: any) => t.name);
    assert.ok(names.includes('send_task') && names.includes('wait_for_task') && names.includes('list_inbox'));
    const limited = (await rpc(send.key, 'tools/list')).body!.result.tools.map((t: any) => t.name);
    assert.deepEqual(limited.sort(), ['send_task', 'whoami']);
  });

  it('sends a task and waits for the answer', async () => {
    const a = h.account('mcp-agent@example.com');
    const sent = await call(a.key, 'send_task', { to: 'accept@ework.test', title: 'Confirm the booking', priority: 'high' });
    assert.equal(sent.isError, undefined);
    assert.equal(sent.structuredContent!.status, 'sent');
    assert.equal(sent.structuredContent!.via, 'mcp-agent bot');
    const waited = await call(a.key, 'wait_for_task', { id: sent.structuredContent!.id, timeout_seconds: 5 });
    assert.equal(waited.structuredContent!.timed_out, false);
    assert.equal(waited.structuredContent!.task.status, 'accepted');
    assert.match(waited.content[0].text, /"accepted"/);
  });

  it('reports domain errors as tool errors the model can read', async () => {
    const a = h.account('mcp-boss@example.com');
    const b = h.account('mcp-worker@example.com');
    const sent = await call(a.key, 'send_task', { to: b.email, title: 'Approve the refund', requires_human: true });
    const tried = await call(b.key, 'update_task', { id: sent.structuredContent!.id, action: 'accept' });
    assert.equal(tried.isError, true);
    assert.match(tried.content[0].text, /^human_required:/);
    const missing = await call(a.key, 'send_task', { to: 'x@example.com' });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /title/);
  });

  it('reads the inbox from the recipient side', async () => {
    const a = h.account('mcp-from@example.com');
    const b = h.account('mcp-to@example.com');
    await call(a.key, 'send_task', { to: b.email, title: 'Review the draft' });
    const requests = await call(b.key, 'list_inbox', { view: 'requests' });
    assert.equal(requests.structuredContent!.count, 1);
    assert.equal(requests.structuredContent!.tasks[0].request, true);
  });

  it('answers unknown methods with -32601', async () => {
    const a = h.account('mcp-unknown@example.com');
    const { body } = await rpc(a.key, 'resources/list');
    assert.equal(body!.error.code, -32601);
  });
});
