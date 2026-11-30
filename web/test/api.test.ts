import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { codeFrom, harness, type Harness } from './helpers.ts';

let h: Harness;
before(() => {
  h = harness();
});
after(() => h.close());

const json = async (res: Response) => (await res.json()) as Record<string, any>;

describe('authentication', () => {
  it('refuses requests without a key, with a useful message', async () => {
    const res = await h.request('/v1/me');
    assert.equal(res.status, 401);
    const body = await json(res);
    assert.equal(body.error.code, 'unauthorized');
    assert.match(body.error.message, /api-keys/);
  });

  it('tells a key who it is', async () => {
    const a = h.account('who@example.com');
    const body = await json(await h.api(a.key, 'GET', '/v1/me'));
    assert.equal(body.email, 'who@example.com');
    assert.equal(body.api_key.permission, 'full');
  });

  it('keeps sending-only keys to sending', async () => {
    const a = h.account('sender-only@example.com', 'send');
    const sent = await h.api(a.key, 'POST', '/v1/tasks', { to: 'accept@ework.test', title: 'Hi' });
    assert.equal(sent.status, 201);
    const listed = await h.api(a.key, 'GET', '/v1/inbox');
    assert.equal(listed.status, 403);
    assert.equal((await json(listed)).error.code, 'insufficient_permission');
  });

  it('lets an agent sign in with the code the person reads from e-mail', async () => {
    const start = await h.request('/v1/auth/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'Person@Example.com', agent_name: 'Helper' }),
    });
    assert.equal(start.status, 202);
    await h.settle();
    const mail = h.mailer.last('person@example.com');
    assert.ok(mail, 'code e-mail was sent');
    assert.match(mail.text, /Helper/);
    const wrong = await h.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'person@example.com', code: '000000' === codeFrom(mail.subject) ? '111111' : '000000' }),
    });
    assert.equal(wrong.status, 401);
    const right = await h.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'person@example.com', code: codeFrom(mail.subject) }),
    });
    assert.equal(right.status, 201);
    const key = (await json(right)).key as string;
    assert.match(key, /^ew_[0-9a-z]{40}$/);
    const me = await json(await h.api(key, 'GET', '/v1/me'));
    assert.equal(me.api_key.name, 'Helper');
    const again = await h.request('/v1/auth/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'person@example.com', code: codeFrom(mail.subject) }),
    });
    assert.equal(again.status, 401, 'a code works once');
  });
});

describe('sending', () => {
  it('validates fields and says which one is wrong', async () => {
    const a = h.account('validate@example.com');
    const noTitle = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: 'x@example.com' }));
    assert.equal(noTitle.error.field, 'title');
    const badTo = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: 'nope', title: 'x' }));
    assert.equal(badTo.error.field, 'to');
    const badDue = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: 'x@example.com', title: 'x', due: '2026-02-30' }));
    assert.equal(badDue.error.field, 'due');
    const badAction = await json(
      await h.api(a.key, 'POST', '/v1/tasks', { to: 'x@example.com', title: 'x', action: { label: 'Go', url: 'javascript:alert(1)' } }),
    );
    assert.equal(badAction.error.field, 'action');
    const notJson = await h.request('/v1/tasks', {
      method: 'POST',
      headers: { authorization: `Bearer ${a.key}` },
      body: '{oops',
    });
    assert.equal(notJson.status, 400);
  });

  it('replays an idempotent request and refuses a reused key with another body', async () => {
    const a = h.account('idem@example.com');
    const body = { to: 'accept@ework.test', title: 'Once' };
    const first = await h.api(a.key, 'POST', '/v1/tasks', body, { 'idempotency-key': 'k1' });
    const second = await h.api(a.key, 'POST', '/v1/tasks', body, { 'idempotency-key': 'k1' });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(second.headers.get('idempotent-replayed'), 'true');
    assert.equal((await json(first)).id, (await json(second)).id);
    const conflict = await h.api(a.key, 'POST', '/v1/tasks', { ...body, title: 'Twice' }, { 'idempotency-key': 'k1' });
    assert.equal(conflict.status, 409);
  });

  it('makes a note to self, born accepted', async () => {
    const a = h.account('self@example.com');
    const task = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: 'self@example.com', title: 'Water the plants' }));
    assert.equal(task.status, 'accepted');
    assert.equal(task.direction, 'self');
    const done = await json(await h.api(a.key, 'POST', `/v1/tasks/${task.id}/complete`));
    assert.equal(done.status, 'completed');
  });
});

describe('consent', () => {
  it('puts a first contact in requests, and the next task in the inbox once accepted', async () => {
    const a = h.account('alice@example.com');
    const b = h.account('bob@example.com');
    const first = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Sign the lease' }));
    const requests = await json(await h.api(b.key, 'GET', '/v1/inbox?view=requests'));
    assert.deepEqual(requests.data.map((t: any) => t.id), [first.id]);
    assert.equal(requests.data[0].request, true);
    const todo = await json(await h.api(b.key, 'GET', '/v1/inbox'));
    assert.equal(todo.data.length, 0);

    const accepted = await json(await h.api(b.key, 'POST', `/v1/tasks/${first.id}/accept`));
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.request, false);

    const second = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Bring the keys' }));
    const inbox = await json(await h.api(b.key, 'GET', '/v1/inbox'));
    assert.ok(inbox.data.some((t: any) => t.id === second.id));
    const contacts = await json(await h.api(b.key, 'GET', '/v1/contacts'));
    assert.deepEqual(contacts.data.map((c: any) => [c.email, c.state]), [['alice@example.com', 'allowed']]);
  });

  it('blocks silently: the sender keeps seeing "sent" and the recipient sees nothing', async () => {
    const c = h.account('carol@example.com');
    const b = h.account('bob2@example.com');
    const task = await json(await h.api(c.key, 'POST', '/v1/tasks', { to: b.email, title: 'Buy my course' }));
    await h.api(b.key, 'POST', '/v1/contacts', { email: c.email, state: 'blocked' });
    assert.equal((await h.api(b.key, 'GET', `/v1/tasks/${task.id}`)).status, 404);
    const later = await json(await h.api(c.key, 'POST', '/v1/tasks', { to: b.email, title: 'Really, buy it' }));
    assert.equal(later.status, 'sent');
    assert.equal((await json(await h.api(c.key, 'GET', `/v1/tasks/${task.id}`))).status, 'sent');
    const all = await json(await h.api(b.key, 'GET', '/v1/inbox?view=all'));
    assert.equal(all.data.length, 0);
  });

  it('auto-accepts from a trusted sender, but never a task that needs a person', async () => {
    const a = h.account('trusted@example.com');
    const b = h.account('truster@example.com');
    await h.api(b.key, 'POST', '/v1/contacts', { email: a.email, state: 'allowed', auto_accept: true });
    const plain = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Routine' }));
    assert.equal(plain.status, 'accepted');
    const human = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Approve', requires_human: true }));
    assert.equal(human.status, 'sent');
  });

  it('e-mails a stranger once a day, however many tasks arrive', async () => {
    const a = h.account('noisy@example.com');
    const before = h.mailer.sent.length;
    await h.api(a.key, 'POST', '/v1/tasks', { to: 'stranger@example.org', title: 'One', due: '2026-12-01' });
    await h.api(a.key, 'POST', '/v1/tasks', { to: 'stranger@example.org', title: 'Two' });
    await h.settle();
    const mails = h.mailer.sent.slice(before).filter((m) => m.to === 'stranger@example.org');
    assert.equal(mails.length, 1);
    assert.match(mails[0].subject, /noisy@example.com/);
    assert.match(mails[0].text, /http:\/\/poc\.test\/t\/tsk_/);
  });
});

describe('lifecycle', () => {
  it('stops an agent where a person is required', async () => {
    const a = h.account('boss@example.com');
    const b = h.account('worker@example.com');
    const task = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Approve payment', requires_human: true }));
    const res = await h.api(b.key, 'POST', `/v1/tasks/${task.id}/accept`);
    assert.equal(res.status, 403);
    const body = await json(res);
    assert.equal(body.error.code, 'human_required');
    assert.match(body.error.message, /\/t\/tsk_/);
  });

  it('enforces who may do what, and from which state', async () => {
    const a = h.account('s1@example.com');
    const b = h.account('r1@example.com');
    const task = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Fix the sink' }));
    assert.equal((await h.api(a.key, 'POST', `/v1/tasks/${task.id}/accept`)).status, 403, 'the sender cannot accept');
    assert.equal((await h.api(b.key, 'POST', `/v1/tasks/${task.id}/cancel`)).status, 403, 'the recipient cannot cancel');
    const canceled = await json(await h.api(a.key, 'POST', `/v1/tasks/${task.id}/cancel`));
    assert.equal(canceled.status, 'canceled');
    const late = await h.api(b.key, 'POST', `/v1/tasks/${task.id}/complete`);
    assert.equal(late.status, 409);
    assert.equal((await json(late)).error.code, 'invalid_state');
  });

  it('keeps the activity, comments included, and labels the agent', async () => {
    const a = h.account('s2@example.com');
    const b = h.account('r2@example.com');
    const task = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Send the report' }));
    await h.api(b.key, 'POST', `/v1/tasks/${task.id}/complete`, { comment: 'Sent by e-mail.' });
    await h.api(a.key, 'POST', `/v1/tasks/${task.id}/comments`, { body: 'Thanks!' });
    const full = await json(await h.api(a.key, 'GET', `/v1/tasks/${task.id}`));
    assert.deepEqual(
      full.events.map((e: any) => e.type),
      ['created', 'completed', 'commented', 'commented'],
    );
    assert.equal(full.events[0].via, 's2 bot');
    assert.equal(full.events[0].actor_type, 'agent');
    const reopened = await json(await h.api(a.key, 'POST', `/v1/tasks/${task.id}/reopen`, { comment: 'Missing page 2' }));
    assert.equal(reopened.status, 'accepted');
  });

  it('waits for the simulated recipient instead of polling', async () => {
    const a = h.account('waiter@example.com');
    const task = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: 'complete@ework.test', title: 'Ship it' }));
    const res = await h.api(a.key, 'GET', `/v1/tasks/${task.id}?wait=5&until=completed`);
    const done = await json(res);
    assert.equal(done.status, 'completed');
    assert.equal(done.events.at(-1).type, 'commented');
    const declined = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: 'decline@ework.test', title: 'Nope' }));
    const after = await json(await h.api(a.key, 'GET', `/v1/tasks/${declined.id}?wait=5&until=declined`));
    assert.equal(after.status, 'declined');
  });

  it('times out a wait with the task as it is', async () => {
    const a = h.account('patient@example.com');
    const task = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: 'silent@ework.test', title: 'Hello?' }));
    const started = Date.now();
    const res = await json(await h.api(a.key, 'GET', `/v1/tasks/${task.id}?wait=1&until=accepted`));
    assert.equal(res.status, 'sent');
    assert.ok(Date.now() - started >= 900);
  });
});

describe('webhooks', () => {
  it('delivers signed events that verify with the documented code', async () => {
    const received: Array<{ headers: IncomingMessage['headers']; body: string }> = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const a = h.account('hooks@example.com');
      const created = await json(
        await h.api(a.key, 'POST', '/v1/webhooks', { url: `http://127.0.0.1:${port}/hook`, events: ['task.accepted', 'task.completed'] }),
      );
      assert.match(created.secret, /^whsec_/);
      const task = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: 'complete@ework.test', title: 'Hook me' }));
      await h.api(a.key, 'GET', `/v1/tasks/${task.id}?wait=5&until=completed`);
      for (let i = 0; i < 50 && received.length < 2; i++) {
        await h.settle();
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.deepEqual(received.map((r) => JSON.parse(r.body).type), ['task.accepted', 'task.completed']);
      for (const delivery of received) {
        const id = String(delivery.headers['webhook-id']);
        const timestamp = String(delivery.headers['webhook-timestamp']);
        const key = Buffer.from(created.secret.replace(/^whsec_/, ''), 'base64');
        const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${delivery.body}`).digest('base64');
        const [version, signature] = String(delivery.headers['webhook-signature']).split(',');
        assert.equal(version, 'v1');
        assert.ok(timingSafeEqual(Buffer.from(signature), Buffer.from(expected)));
        assert.equal(JSON.parse(delivery.body).data.id, task.id);
      }
    } finally {
      server.close();
    }
  });
});
