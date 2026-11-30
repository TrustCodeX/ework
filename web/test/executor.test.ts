// Who does the work: the recipient (default), the sender once the recipient
// approves (ADR-0029, with a confirmation at the end), or nobody (an answer
// closes the task). Here, between accounts of this server and with simulated
// recipients; test/identity.test.ts covers the same flows over e-work.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { loadBoard, targetsFor } from '../src/board.ts';
import { actionBetween, getTask, type TaskRow } from '../src/tasks.ts';
import { harness, postForm, signIn, sleep, type Harness } from './helpers.ts';

let h: Harness;
before(() => {
  h = harness();
});
after(async () => {
  // Webhook rounds still in flight would write to a closed database.
  await h.settle();
  h.close();
});

const json = async (res: Response) => (await res.json()) as Record<string, any>;

/** Every webhook delivery queued for an account, by event type, in order. */
function hooks(accountId: string): string[] {
  return h.s.db
    .all<{ event_type: string }>(
      `SELECT d.event_type FROM deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE w.account_id = :id ORDER BY d.created_at, d.rowid`,
      { id: accountId },
    )
    .map((row) => row.event_type);
}

/** Two accounts that already know each other, each with a webhook for everything. */
async function pair(sender: string, recipient: string) {
  const a = h.account(sender);
  const b = h.account(recipient);
  await h.api(b.key, 'POST', '/v1/contacts', { email: a.email, state: 'allowed' });
  for (const who of [a, b]) await h.api(who.key, 'POST', '/v1/webhooks', { url: 'http://127.0.0.1:9/hook' });
  return { a, b };
}

describe('the sender does it', () => {
  it('waits for approval, then for confirmation, and a contest sends it back with a reason', async () => {
    const { a, b } = await pair('maker@example.com', 'owner@example.com');
    const created = await json(
      await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Merge the release branch', executor: 'sender' }),
    );
    assert.equal(created.executor, 'sender');
    assert.equal(created.status, 'sent');

    // Only the sender does the work, and only after the approval.
    assert.equal((await h.api(b.key, 'POST', `/v1/tasks/${created.id}/complete`)).status, 403);
    assert.equal((await h.api(a.key, 'POST', `/v1/tasks/${created.id}/complete`)).status, 409);

    assert.equal((await json(await h.api(b.key, 'POST', `/v1/tasks/${created.id}/accept`))).status, 'accepted');
    const done = await json(await h.api(a.key, 'POST', `/v1/tasks/${created.id}/complete`, { comment: 'Merged.' }));
    assert.equal(done.status, 'awaiting_confirmation');
    await h.settle();
    assert.match(h.mailer.last(b.email)!.subject, /waiting for confirmation/);

    // A contest needs a reason, and puts the work back in the sender's hands.
    const bare = await h.api(b.key, 'POST', `/v1/tasks/${created.id}/contest`);
    assert.equal(bare.status, 422);
    assert.equal((await json(bare)).error.field, 'comment');
    const back = await json(await h.api(b.key, 'POST', `/v1/tasks/${created.id}/contest`, { comment: 'Tag is missing.' }));
    assert.equal(back.status, 'accepted');

    await h.api(a.key, 'POST', `/v1/tasks/${created.id}/complete`, { comment: 'Tagged too.' });
    const confirmed = await json(await h.api(b.key, 'POST', `/v1/tasks/${created.id}/confirm`));
    assert.equal(confirmed.status, 'completed');
    assert.deepEqual(
      confirmed.events.map((e: any) => e.type).filter((t: string) => t !== 'commented'),
      ['created', 'accepted', 'executed', 'contested', 'executed', 'confirmed'],
    );

    assert.deepEqual(hooks(a.id), ['task.accepted', 'task.contested', 'task.confirmed']);
    assert.deepEqual(hooks(b.id), ['task.received', 'task.executed', 'task.executed']);
  });

  it('has no confirmation step when the recipient does the work', async () => {
    const { a, b } = await pair('plain.maker@example.com', 'plain.owner@example.com');
    const created = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Water the plants' }));
    assert.equal(created.executor, 'recipient');
    const res = await h.api(b.key, 'POST', `/v1/tasks/${created.id}/confirm`);
    assert.equal(res.status, 409);
  });

  it('keeps a note to self with whoever wrote it', async () => {
    const me = h.account('self.executor@example.com');
    const note = await json(await h.api(me.key, 'POST', '/v1/tasks', { to: me.email, title: 'Call the bank', executor: 'sender' }));
    assert.equal(note.executor, 'recipient');
    assert.equal(note.status, 'accepted');
  });

  it('runs against a simulated recipient, which approves and later confirms', async () => {
    const a = h.account('sandbox.maker@example.com');
    const created = await json(
      await h.api(a.key, 'POST', '/v1/tasks', { to: 'complete@ework.test', title: 'Ship it', executor: 'sender' }),
    );
    await sleep(120);
    assert.equal(getTask(h.s, created.id)!.status, 'accepted', 'approved, and the simulated recipient does not do it itself');
    await h.api(a.key, 'POST', `/v1/tasks/${created.id}/complete`);
    await sleep(120);
    assert.equal(getTask(h.s, created.id)!.status, 'completed');
  });
});

describe('nobody does it', () => {
  it('closes a decision with the answer, yes or no', async () => {
    const { a, b } = await pair('asker@example.com', 'decider@example.com');
    const yes = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Approve the budget', executor: 'none' }));
    assert.deepEqual(yes.answer, { kind: 'decision', options: ['yes', 'no'], given: null });
    const no = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Approve the trip', executor: 'none' }));

    const bad = await h.api(b.key, 'POST', `/v1/tasks/${yes.id}/complete`, { option: 'maybe' });
    assert.equal(bad.status, 422);
    assert.equal((await json(bad)).error.field, 'option');

    const approved = await json(await h.api(b.key, 'POST', `/v1/tasks/${yes.id}/complete`, { option: 'yes' }));
    assert.equal(approved.status, 'completed');
    assert.equal(approved.answer.given, 'yes');
    const answered = approved.events.find((e: any) => e.type === 'answered');
    assert.equal(answered.body, 'yes');

    const declined = await json(await h.api(b.key, 'POST', `/v1/tasks/${no.id}/complete`, { option: 'no' }));
    assert.equal(declined.answer.given, 'no');
    assert.deepEqual(hooks(a.id), ['task.completed', 'task.completed']);
  });

  it('closes a notice when it is seen, and a reopen clears the answer', async () => {
    const { a, b } = await pair('notifier@example.com', 'reader@example.com');
    const created = await json(
      await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Office closed on Friday', executor: 'none', answer: 'notice' }),
    );
    assert.deepEqual(created.answer.options, ['ack']);
    const seen = await json(await h.api(b.key, 'POST', `/v1/tasks/${created.id}/complete`));
    assert.equal(seen.answer.given, 'ack');
    const reopened = await json(await h.api(b.key, 'POST', `/v1/tasks/${created.id}/reopen`));
    assert.equal(reopened.answer.given, null);
  });

  it('refuses a malformed choice of who does it', async () => {
    const a = h.account('picky@example.com');
    const robot = await h.api(a.key, 'POST', '/v1/tasks', { to: 'x@example.com', title: 'x', executor: 'robot' });
    assert.equal((await json(robot)).error.field, 'executor');
    const stray = await h.api(a.key, 'POST', '/v1/tasks', { to: 'x@example.com', title: 'x', answer: 'notice' });
    assert.equal((await json(stray)).error.field, 'answer');
  });

  it('answers by itself at a simulated address: yes, or no at decline@', async () => {
    const a = h.account('sandbox.asker@example.com');
    const yes = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: 'accept@ework.test', title: 'Go?', executor: 'none' }));
    const no = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: 'decline@ework.test', title: 'Go?', executor: 'none' }));
    await sleep(120);
    assert.equal(getTask(h.s, yes.id)!.answer, 'yes');
    assert.equal(getTask(h.s, no.id)!.answer, 'no');
  });
});

describe('who does it, on the web', () => {
  it('lets the sender choose in the composer, and the recipient answer on the task page', async () => {
    const asker = await signIn(h, 'web.asker@example.com');
    const decider = await signIn(h, 'web.decider@example.com');
    const sent = await postForm(h, '/new', asker, { to: 'web.decider@example.com', title: 'Pick the venue', who: 'decision' });
    assert.equal(sent.status, 303);
    const id = sent.headers.get('location')!.split('/').pop()!;
    assert.equal(getTask(h.s, id)!.executor, 'none');

    const page = await (await h.request(`/t/${id}`, { headers: { cookie: decider.header() } })).text();
    assert.match(page, /name="option" value="yes"/);
    assert.match(page, /name="option" value="no"/);
    assert.match(page, /Nobody: it is a decision/);

    const answered = await postForm(h, `/t/${id}/act`, decider, { action: 'complete', option: 'no' });
    assert.equal(answered.status, 303);
    assert.equal(getTask(h.s, id)!.answer, 'no');
    const after = await (await h.request(`/t/${id}`, { headers: { cookie: asker.header() } })).text();
    assert.match(after, /answered: Decline/);
  });

  it('asks for a reason before contesting', async () => {
    const maker = await signIn(h, 'web.maker@example.com');
    const owner = await signIn(h, 'web.owner@example.com');
    const sent = await postForm(h, '/new', maker, { to: 'web.owner@example.com', title: 'Fix the gate', who: 'sender' });
    const id = sent.headers.get('location')!.split('/').pop()!;
    await postForm(h, `/t/${id}/act`, owner, { action: 'accept' });
    await postForm(h, `/t/${id}/act`, maker, { action: 'complete' });
    const page = await (await h.request(`/t/${id}`, { headers: { cookie: owner.header() } })).text();
    assert.match(page, /Confirm it was done/);
    assert.match(page, /name="action" value="contest"[\s\S]*name="comment" required/);
    await postForm(h, `/t/${id}/act`, owner, { action: 'contest' });
    assert.equal(getTask(h.s, id)!.status, 'awaiting_confirmation', 'no reason, no contest');
  });
});

describe('who does it, on the board', () => {
  const task = (over: Partial<TaskRow>): TaskRow => ({ ...getTask(h.s, h.s.db.get<{ id: string }>(`SELECT id FROM tasks LIMIT 1`)!.id)!, ...over });

  it('offers only the moves a drop can make', () => {
    assert.equal(actionBetween('awaiting_confirmation', 'completed', 'recipient', 'sender'), 'confirm');
    assert.equal(actionBetween('awaiting_confirmation', 'completed', 'recipient', 'recipient'), null);
    const awaiting = task({ executor: 'sender', status: 'awaiting_confirmation', channel: 'poc' });
    assert.deepEqual(targetsFor(awaiting, 'recipient'), ['awaiting_confirmation', 'completed'], 'confirm, but contest needs a reason');
    const approved = task({ executor: 'sender', status: 'accepted', channel: 'poc' });
    assert.deepEqual(targetsFor(approved, 'recipient'), ['accepted', 'declined'], 'the sender completes, not the recipient');
    const decision = task({ executor: 'none', answer_kind: 'decision', status: 'sent', channel: 'poc' });
    assert.deepEqual(targetsFor(decision, 'recipient'), ['sent'], 'a decision is answered on purpose');
    const notice = task({ executor: 'none', answer_kind: 'notice', status: 'sent', channel: 'poc' });
    assert.deepEqual(targetsFor(notice, 'recipient'), ['sent', 'completed']);
  });

  it('opens the confirmation column the day a card needs it', async () => {
    const { a, b } = await pair('board.maker@example.com', 'board.owner@example.com');
    const owner = h.s.db.get<any>(`SELECT * FROM accounts WHERE id = :id`, { id: b.id });
    const before = loadBoard(h.s, owner).columns.map((c) => c.status);
    assert.ok(!before.includes('awaiting_confirmation'));
    const created = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Paint the fence', executor: 'sender' }));
    await h.api(b.key, 'POST', `/v1/tasks/${created.id}/accept`);
    await h.api(a.key, 'POST', `/v1/tasks/${created.id}/complete`);
    const board = loadBoard(h.s, owner);
    const column = board.columns.find((c) => c.status === 'awaiting_confirmation')!;
    assert.ok(column, 'created on demand');
    assert.deepEqual(
      board.cards.get(column.id)!.map((card) => card.task.id),
      [created.id],
    );
  });
});
