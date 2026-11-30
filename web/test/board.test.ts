// The board: private columns over the official statuses. A move within one
// status tells nobody; a move into another status is the action, and reaches
// the other side (e-mail, webhook, e-work entry) exactly as the task page does.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { addColumn, boardColumns, deleteColumn, loadBoard, renameColumn, shiftColumn } from '../src/board.ts';
import { allowRequest, pendingRequests, processBridge, syncAccount } from '../src/bridge.ts';
import { createIdentity, fullAccount } from '../src/identity.ts';
import { accountByEmail, taskEvents, TaskError } from '../src/tasks.ts';
import { startFakeEwork, type FakeHost } from './fake-ework.ts';
import { form, harness, Jar, ORIGIN, postForm, signIn, type Harness } from './helpers.ts';

const json = async (res: Response) => (await res.json()) as Record<string, any>;

function moveVia(h: Harness, jar: Jar, task: string, column: string) {
  return h.request('/board/move', {
    method: 'POST',
    headers: { origin: ORIGIN, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', cookie: jar.header() },
    body: form({ task, column }),
  });
}

const reason = (expected: string) => (error: unknown) => {
  assert.ok(error instanceof TaskError, String(error));
  assert.equal(error.reason, expected, error.message);
  return true;
};

describe('board', () => {
  let h: Harness;
  let alice: ReturnType<Harness['account']>;
  let bob: Jar;
  let bobId: string;
  const BOB = 'bob.board@example.com';
  const deliveries = () => h.s.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM deliveries`)!.n;
  const columnsOf = () => boardColumns(h.s, bobId);
  const first = (status: string) => columnsOf().find((c) => c.status === status)!;
  const cardColumn = (taskId: string) => {
    const board = loadBoard(h.s, accountByEmail(h.s, BOB)!);
    for (const [column, cards] of board.cards) if (cards.some((card) => card.task.id === taskId)) return column;
    return null;
  };
  const send = async (title: string) => json(await h.api(alice.key, 'POST', '/v1/tasks', { to: BOB, title }));

  before(async () => {
    h = harness();
    alice = h.account('alice.board@example.com');
    await h.api(alice.key, 'POST', '/v1/webhooks', { url: 'http://127.0.0.1:9/hook', events: ['task.accepted', 'task.completed'] });
    bob = await signIn(h, BOB);
    bobId = accountByEmail(h.s, BOB)!.id;
  });
  after(async () => {
    await h.settle();
    h.close();
  });

  it('starts with one column for work to start, going on and done, named after the status', async () => {
    const page = await (await h.request('/board', { headers: { cookie: bob.header() } })).text();
    assert.deepEqual(
      columnsOf().map((c) => [c.status, c.name]),
      [
        ['sent', null],
        ['accepted', null],
        ['completed', null],
      ],
    );
    for (const name of ['New', 'Doing', 'Done']) assert.match(page, new RegExp(`<h3><span>${name}</span>`));
    assert.match(page, /Moving a card between columns of the same status stays with you/);
  });

  it('keeps first contacts off the board, on the contact requests page', async () => {
    const task = await send('First contact');
    assert.equal(cardColumn(task.id), null);
    const requests = await (await h.request('/requests', { headers: { cookie: bob.header() } })).text();
    assert.match(requests, /First contact/);
    // Accepting it there makes alice a contact; her next tasks land on the board.
    await postForm(h, `/t/${task.id}/act`, bob, { action: 'accept' });
    assert.equal(cardColumn(task.id), first('accepted').id);
  });

  it('keeps a move between columns of one status to the person: no event, no e-mail, no webhook', async () => {
    const task = await send('Private shuffle');
    await moveVia(h, bob, task.id, first('accepted').id);
    const waiting = addColumn(h.s, bobId, 'Waiting on others', 'accepted');
    await h.settle();
    const before = { events: taskEvents(h.s, task.id).length, mails: h.mailer.sent.length, hooks: deliveries() };

    const res = await json(await moveVia(h, bob, task.id, waiting.id));
    assert.deepEqual(res, {
      ok: true,
      status: 'accepted',
      targets: ['accepted', 'completed', 'declined'],
      column: waiting.id,
      message: 'Moved to Waiting on others. Only you see columns.',
    });
    await h.settle();
    assert.equal(taskEvents(h.s, task.id).length, before.events);
    assert.equal(h.mailer.sent.length, before.mails);
    assert.equal(deliveries(), before.hooks);
    assert.equal(cardColumn(task.id), waiting.id);
    const seen = await json(await h.api(alice.key, 'GET', `/v1/tasks/${task.id}`));
    assert.equal(seen.status, 'accepted');
    assert.ok(!JSON.stringify(seen).includes('Waiting on others'), 'the sender never sees a column');
  });

  it('takes the action when a card crosses into another status, and tells the sender', async () => {
    const task = await send('Cross over');
    assert.equal(cardColumn(task.id), first('sent').id);
    const hooks = deliveries();
    const res = await json(await moveVia(h, bob, task.id, first('accepted').id));
    assert.equal(res.ok, true);
    assert.equal(res.status, 'accepted');
    assert.equal(res.message, 'Task accepted. We let alice.board@example.com know.');
    assert.ok(taskEvents(h.s, task.id).some((e) => e.type === 'accepted'));
    assert.equal(deliveries(), hooks + 1, 'task.accepted reached the sender webhook');
    assert.equal((await json(await h.api(alice.key, 'GET', `/v1/tasks/${task.id}`))).status, 'accepted');

    const done = await json(await moveVia(h, bob, task.id, first('completed').id));
    assert.equal(done.status, 'completed');
    assert.deepEqual(done.targets, ['accepted', 'completed'], 'a done task can only be reopened');
    assert.equal(deliveries(), hooks + 2);
  });

  it('sends an e-mail to a sender who asked from the web, only when the status changes', async () => {
    const carolJar = await signIn(h, 'carol.board@example.com');
    const made = await postForm(h, '/new', carolJar, { to: BOB, title: 'From the web' });
    const id = made.headers.get('location')!.split('/').pop()!;
    await postForm(h, `/t/${id}/act`, bob, { action: 'accept' });
    await h.settle();
    const mails = h.mailer.sent.filter((m) => m.to === 'carol.board@example.com').length;
    const waiting = columnsOf().find((c) => c.name === 'Waiting on others')!;
    await moveVia(h, bob, id, waiting.id);
    await h.settle();
    assert.equal(h.mailer.sent.filter((m) => m.to === 'carol.board@example.com').length, mails, 'a private move sends nothing');
    await moveVia(h, bob, id, first('completed').id);
    await h.settle();
    assert.equal(h.mailer.sent.filter((m) => m.to === 'carol.board@example.com').length, mails + 1, 'completing does');
  });

  it('refuses a move no action makes, and leaves the task as it was', async () => {
    const task = await send('Stay put');
    await moveVia(h, bob, task.id, first('accepted').id);
    const back = await moveVia(h, bob, task.id, first('sent').id);
    assert.equal(back.status, 409);
    assert.deepEqual(await json(back), { ok: false, message: 'This task cannot go from Accepted to New.' });
    const canceled = addColumn(h.s, bobId, '', 'canceled');
    const cancel = await json(await moveVia(h, bob, task.id, canceled.id));
    assert.equal(cancel.message, 'This task cannot go from Accepted to Canceled.', 'only the sender cancels');
    assert.equal((await json(await h.api(alice.key, 'GET', `/v1/tasks/${task.id}`))).status, 'accepted');
    deleteColumn(h.s, bobId, canceled.id);
  });

  it('follows a status changed elsewhere to the first column of that status', async () => {
    const task = await send('Changed elsewhere');
    const waiting = columnsOf().find((c) => c.name === 'Waiting on others')!;
    await moveVia(h, bob, task.id, first('accepted').id);
    await moveVia(h, bob, task.id, waiting.id);
    await postForm(h, `/t/${task.id}/act`, bob, { action: 'complete' });
    assert.equal(cardColumn(task.id), first('completed').id);
    await h.api(alice.key, 'POST', `/v1/tasks/${task.id}/reopen`);
    assert.equal(cardColumn(task.id), first('accepted').id, 'reopened lands in the first accepted column, not the old one');
  });

  it('lets columns be renamed, reordered and removed, keeping one per required status', async () => {
    const waiting = columnsOf().find((c) => c.name === 'Waiting on others')!;
    const task = await send('In a removed column');
    await moveVia(h, bob, task.id, first('accepted').id);
    await moveVia(h, bob, task.id, waiting.id);

    shiftColumn(h.s, bobId, waiting.id, -1);
    assert.equal(first('accepted').id, waiting.id, 'now the first accepted column');
    shiftColumn(h.s, bobId, waiting.id, 1);
    renameColumn(h.s, bobId, waiting.id, '  Blocked   by others ');
    assert.equal(columnsOf().find((c) => c.id === waiting.id)!.name, 'Blocked by others');

    assert.throws(() => deleteColumn(h.s, bobId, first('sent').id), reason('board_last'));
    deleteColumn(h.s, bobId, waiting.id);
    assert.equal(cardColumn(task.id), first('accepted').id, 'its cards went back to the first column of their status');
    assert.throws(() => addColumn(h.s, bobId, 'x', 'archived'), reason('board_status'));

    const page = await (await h.request('/board/columns', { headers: { cookie: bob.header() } })).text();
    assert.match(page, /Keeps at least one column/);
    assert.match(page, /No column yet: tasks with this status stay off the board\./);
  });

  it('is private to its owner', async () => {
    const task = await send('Not yours');
    const dave = await signIn(h, 'dave.board@example.com');
    const daveId = accountByEmail(h.s, 'dave.board@example.com')!.id;
    const theirs = boardColumns(h.s, daveId).find((c) => c.status === 'accepted')!;
    const withBobColumn = await moveVia(h, dave, task.id, first('accepted').id);
    assert.equal(withBobColumn.status, 404);
    const withOwnColumn = await moveVia(h, dave, task.id, theirs.id);
    assert.equal(withOwnColumn.status, 404);
    assert.equal(cardColumn(task.id), first('sent').id);
    const rename = await postForm(h, `/board/columns/${first('sent').id}/rename`, dave, { name: 'hijacked' });
    assert.equal(rename.status, 303);
    assert.equal(first('sent').name, null);
  });

  it('works without JavaScript: the form posts and comes back with a message', async () => {
    const task = await send('No script');
    const res = bob.take(await postForm(h, '/board/move', bob, { task: task.id, column: first('accepted').id }));
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/board');
    const page = await (await h.request('/board', { headers: { cookie: bob.header() } })).text();
    assert.match(page, /Task accepted\. We let alice\.board@example\.com know\./);
  });

});

describe('board over e-work', () => {
  let fake: FakeHost;
  let h: Harness;

  before(async () => {
    fake = await startFakeEwork('partner.example');
    h = harness({ discoveryOverrides: { 'partner.example': fake.base }, eworkAddressDomain: 'partner.example' });
  });
  after(async () => {
    h.close();
    await fake.close();
  });

  it('sends an e-work entry for a move across statuses, and none within one', async () => {
    const full = (id: string) => fullAccount(h.s, id)!;
    const alice = h.account('alice.wb@example.com');
    const bobKey = h.account('bob.wb@example.com');
    await createIdentity(h.s, full(alice.id), 'alicewb');
    await createIdentity(h.s, full(bobKey.id), 'bobwb');
    await h.api(alice.key, 'POST', '/v1/tasks', { to: 'bobwb@partner.example', title: 'Over the protocol' });
    await processBridge(h.s);
    await syncAccount(h.s, full(bobKey.id), true);
    const [request] = pendingRequests(h.s, bobKey.id);
    await allowRequest(h.s, full(bobKey.id), request.id);
    await processBridge(h.s);
    await syncAccount(h.s, full(bobKey.id), true);

    const bob = await signIn(h, 'bob.wb@example.com');
    const board = loadBoard(h.s, accountByEmail(h.s, 'bob.wb@example.com')!);
    const card = [...board.cards.values()].flat().find((c) => c.task.title === 'Over the protocol')!;
    assert.equal(card.task.channel, 'ework-in');
    const uid = card.task.bridge_uid!;
    const columns = boardColumns(h.s, bobKey.id);
    const doing = columns.find((c) => c.status === 'accepted')!;
    const later = addColumn(h.s, bobKey.id, 'Later', 'accepted');

    assert.equal((await json(await moveVia(h, bob, card.task.id, doing.id))).status, 'accepted');
    assert.deepEqual(
      fake.entriesOf(uid).map((e) => [e.action?.type, e.actorClass]),
      [['accept', 'human']],
      'one signed entry, from the person',
    );
    await moveVia(h, bob, card.task.id, later.id);
    assert.equal(fake.entriesOf(uid).length, 1, 'a private move sends nothing over e-work');
    const done = await json(await moveVia(h, bob, card.task.id, columns.find((c) => c.status === 'completed')!.id));
    assert.deepEqual(done.targets, ['completed'], 'whoever sent it reopens an e-work task');
    assert.deepEqual(
      fake.entriesOf(uid).map((e) => e.action?.type),
      ['accept', 'complete'],
    );
  });
});
