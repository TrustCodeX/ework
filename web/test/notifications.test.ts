// The notification center: what reaches a person about their tasks, stored for
// the bell and pushed as it happens over Server-Sent Events, to the open page
// and to agents on GET /v1/events.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { allowRequest, pendingRequests, processBridge, syncAccount } from '../src/bridge.ts';
import { housekeeping } from '../src/housekeeping.ts';
import { createIdentity, fullAccount } from '../src/identity.ts';
import { listNotifications, Notifier, unreadCount } from '../src/notifications.ts';
import { startFakeEwork, type FakeHost } from './fake-ework.ts';
import { harness, ORIGIN, postForm, signIn, sleep, type Harness } from './helpers.ts';

const json = async (res: Response) => (await res.json()) as Record<string, any>;

/** Notification kinds of an account, oldest first. */
const kinds = (h: Harness, accountId: string) =>
  listNotifications(h.s, accountId)
    .map((n) => n.kind)
    .reverse();

async function waitFor(check: () => boolean, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition never held');
    await sleep(10);
  }
}

/** Reads a Server-Sent Events body one event at a time, skipping pings. */
class Events {
  private text = '';
  private readonly decoder = new TextDecoder();
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;

  constructor(res: Response) {
    this.reader = res.body!.getReader();
  }

  async next(name: string, ms = 2000): Promise<{ id?: string; data: any }> {
    const deadline = Date.now() + ms;
    for (;;) {
      const end = this.text.indexOf('\n\n');
      if (end >= 0) {
        const block = this.text.slice(0, end);
        this.text = this.text.slice(end + 2);
        const fields: Record<string, string> = {};
        for (const line of block.split('\n')) {
          if (!line || line.startsWith(':')) continue;
          const colon = line.indexOf(':');
          const key = line.slice(0, colon);
          const value = line.slice(colon + 1).replace(/^ /, '');
          fields[key] = key in fields ? `${fields[key]}\n${value}` : value;
        }
        if (fields.event === name) return { id: fields.id, data: JSON.parse(fields.data) };
        continue;
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no "${name}" event within ${ms} ms`);
      let timer: NodeJS.Timeout | undefined;
      const chunk = await Promise.race([
        this.reader.read(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), left);
        }),
      ]);
      clearTimeout(timer);
      if (!chunk) throw new Error(`no "${name}" event within ${ms} ms`);
      if (chunk.done) throw new Error(`the stream ended before a "${name}" event`);
      this.text += this.decoder.decode(chunk.value, { stream: true });
    }
  }

  close(): Promise<void> {
    return this.reader.cancel();
  }
}

describe('notifications', () => {
  let h: Harness;
  before(() => {
    h = harness();
  });
  after(async () => {
    await h.settle();
    h.close();
  });

  /** Two accounts where the recipient already allows the sender. */
  async function pair(sender: string, recipient: string) {
    const a = h.account(sender);
    const b = h.account(recipient);
    await h.api(b.key, 'POST', '/v1/contacts', { email: a.email, state: 'allowed' });
    return { a, b };
  }

  it('tells the other side of each change, never the one who made it', async () => {
    const { a, b } = await pair('ana.n@example.com', 'bia.n@example.com');
    const task = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Water the plants' }));
    assert.deepEqual(kinds(h, b.id), ['task.received']);
    assert.deepEqual(kinds(h, a.id), []);
    const [received] = listNotifications(h.s, b.id);
    assert.equal(received.actor, a.email);
    assert.equal(received.title, 'Water the plants');

    await h.api(b.key, 'POST', `/v1/tasks/${task.id}/accept`, { comment: 'On it.' });
    await h.api(a.key, 'POST', `/v1/tasks/${task.id}/comments`, { body: 'Thanks!' });
    assert.deepEqual(kinds(h, a.id), ['task.accepted'], 'a message typed with the action is not a second notification');
    assert.deepEqual(kinds(h, b.id), ['task.received', 'task.commented']);
    const [accepted] = listNotifications(h.s, a.id);
    assert.equal(accepted.actor, b.email);
    assert.equal(accepted.body, 'On it.', 'the message typed with the action comes along');
    assert.equal(listNotifications(h.s, b.id)[0].body, 'Thanks!');
    assert.equal(unreadCount(h.s, b.id), 2);
  });

  it('closes a question with the answer, not with work done', async () => {
    const { a, b } = await pair('caio.n@example.com', 'dora.n@example.com');
    const task = await json(
      await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Can we move the meeting?', executor: 'none' }),
    );
    await h.api(b.key, 'POST', `/v1/tasks/${task.id}/complete`, { option: 'yes' });
    const [answered] = listNotifications(h.s, a.id);
    assert.equal(answered.kind, 'task.answered');
    assert.equal(answered.body, 'yes');
  });

  it('hears a stranger once, as a request, and a blocked sender never', async () => {
    const owner = h.account('owner.n@example.com');
    const stranger = h.account('stranger.n@example.com');
    const blocked = h.account('blocked.n@example.com');
    await h.api(owner.key, 'POST', '/v1/contacts', { email: blocked.email, state: 'blocked' });

    const asked = await json(await h.api(stranger.key, 'POST', '/v1/tasks', { to: owner.email, title: 'Can I send you invoices?' }));
    await h.api(stranger.key, 'POST', `/v1/tasks/${asked.id}/comments`, { body: 'Hello? Hello?' });
    await h.api(stranger.key, 'POST', `/v1/tasks/${asked.id}/cancel`);
    await h.api(blocked.key, 'POST', '/v1/tasks', { to: owner.email, title: 'Buy now' });
    assert.deepEqual(kinds(h, owner.id), ['task.request']);
  });

  it('lists them on the page; opening a task reads what was about it, and one click reads the rest', async () => {
    const { a, b } = await pair('eva.n@example.com', 'fabio.n@example.com');
    const jar = await signIn(h, b.email);
    const get = (path: string) => h.request(path, { headers: { cookie: jar.header() }, redirect: 'manual' });
    const one = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Renew the passport' }));
    await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Pay the electricity bill' });

    const page = await (await get('/notifications')).text();
    assert.match(page, /eva\.n@example\.com sent you a task: Renew the passport/);
    assert.equal((page.match(/class="notification unread"/g) ?? []).length, 2);
    assert.match(page, /data-bell-count>2</, 'the bell counts what is unread');
    assert.match(page, /data-stream="\/notifications\/stream"/);
    assert.match(page, /<span class="count hot" data-count="inbox">2<\/span>/, 'the menu counts what is new, ready to change live');
    assert.match(page, /<span class="count" data-count="requests" hidden>0<\/span>/, 'a counter at zero is there, hidden');

    await get(`/t/${one.id}`);
    assert.equal(unreadCount(h.s, b.id), 1, 'opening the task reads its notifications');
    const done = await postForm(h, '/notifications/read-all', jar, {});
    assert.equal(done.status, 303);
    assert.equal(unreadCount(h.s, b.id), 0);
    const after = await (await get('/notifications')).text();
    assert.doesNotMatch(after, /class="notification unread"/);
    assert.match(after, /data-bell-count hidden>0</, 'nothing unread hides the count');

    const anonymous = await h.request('/notifications/stream', { redirect: 'manual' });
    assert.equal(anonymous.status, 303);
    assert.match(anonymous.headers.get('location') ?? '', /^\/login/);
  });

  it('streams to agents: hello with the count, then each notification as it happens', async () => {
    const { a, b } = await pair('gil.n@example.com', 'helo.n@example.com');
    const task = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Book the flight' }));
    const res = await h.api(a.key, 'GET', '/v1/events');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.equal(res.headers.get('x-accel-buffering'), 'no', 'a proxy must not hold the events back');
    const events = new Events(res);
    assert.deepEqual((await events.next('hello')).data, { object: 'hello', unread: 0 });
    assert.equal(h.s.notifier.listening(a.id), 1);

    await h.api(b.key, 'POST', `/v1/tasks/${task.id}/accept`, { comment: 'Window seat?' });
    const accepted = await events.next('notification');
    assert.equal(accepted.id, accepted.data.id, 'the event id is the notification id');
    assert.equal(accepted.data.object, 'event');
    assert.equal(accepted.data.type, 'task.accepted');
    assert.equal(accepted.data.task, task.id);
    assert.equal(accepted.data.actor, b.email);
    assert.equal(accepted.data.body, 'Window seat?');
    assert.equal(accepted.data.url, `${ORIGIN}/t/${task.id}`);
    await h.api(b.key, 'POST', `/v1/tasks/${task.id}/complete`);
    assert.equal((await events.next('notification')).data.type, 'task.completed');

    await events.close();
    await waitFor(() => h.s.notifier.listening(a.id) === 0);
  });

  it('streams to the page in its language, with the count for the bell', async () => {
    const { a, b } = await pair('ines.n@example.com', 'joao.n@example.com');
    const jar = await signIn(h, b.email);
    const res = await h.request('/notifications/stream', { headers: { cookie: jar.header() } });
    assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
    const events = new Events(res);
    assert.deepEqual((await events.next('hello')).data, {
      unread: 0,
      menu: { inbox: { count: 0, hot: false }, requests: { count: 0, hot: false } },
    });

    const task = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Call the plumber' }));
    const n = (await events.next('notification')).data;
    assert.equal(n.kind, 'task.received');
    assert.equal(n.text, 'ines.n@example.com sent you a task: Call the plumber');
    assert.equal(n.body, null);
    assert.equal(typeof n.when, 'string');
    assert.equal(n.url, `/t/${task.id}`);
    assert.equal(n.task, task.id);
    assert.deepEqual(n.lists, ['inbox', 'board'], 'the lists that changed, so only those offer a refresh');
    assert.equal(n.unread, 1);
    assert.deepEqual(n.menu, { inbox: { count: 1, hot: true }, requests: { count: 0, hot: false } });
    await events.close();
  });

  it('brings the bell and the menu up to date when they change with no news', async () => {
    const { a, b } = await pair('lia.n@example.com', 'max.n@example.com');
    const jar = await signIn(h, b.email);
    const saved = h.s.notifier.heartbeatMs;
    h.s.notifier.heartbeatMs = 30;
    try {
      const events = new Events(await h.request('/notifications/stream', { headers: { cookie: jar.header() } }));
      await events.next('hello');

      // A note to self tells nobody, and still adds to the to-do count.
      await h.api(b.key, 'POST', '/v1/tasks', { to: b.email, title: 'Note to self' });
      assert.deepEqual((await events.next('counts')).data.menu.inbox, { count: 1, hot: false });

      const task = await json(await h.api(a.key, 'POST', '/v1/tasks', { to: b.email, title: 'Sign the lease' }));
      const news = (await events.next('notification')).data;
      assert.equal(news.unread, 1);
      assert.deepEqual(news.menu.inbox, { count: 2, hot: true });

      // Read on another device: this page catches up on its own.
      await h.request(`/t/${task.id}`, { headers: { cookie: jar.header() } });
      const caught = (await events.next('counts')).data;
      assert.equal(caught.unread, 0);
      assert.deepEqual(caught.menu.inbox, { count: 2, hot: false });
      await events.close();
    } finally {
      h.s.notifier.heartbeatMs = saved;
    }
  });

  it('forgets what is older than 90 days', () => {
    const a = h.account('kim.n@example.com');
    const at = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    for (const [id, days] of [
      ['ntf_old', 91],
      ['ntf_new', 89],
    ] as const) {
      h.s.db.run(`INSERT INTO notifications (id, account_id, kind, created_at) VALUES (:id, :account, 'task.received', :at)`, {
        id,
        account: a.id,
        at: at(days),
      });
    }
    housekeeping(h.s);
    assert.deepEqual(
      listNotifications(h.s, a.id).map((n) => n.id),
      ['ntf_new'],
    );
  });
});

describe('the notifier', () => {
  it('keeps a newer listener when an old one unsubscribes twice', () => {
    const notifier = new Notifier();
    const heard: string[] = [];
    const first = notifier.subscribe('acc', () => heard.push('first'));
    first();
    notifier.subscribe('acc', () => heard.push('second'));
    first();
    notifier.publish({ id: 'n', account_id: 'acc', kind: 'k', task_id: null, actor: null, body: null, created_at: '', read_at: null });
    assert.deepEqual(heard, ['second']);
  });
});

describe('notifications over e-work', () => {
  let fake: FakeHost;
  let h: Harness;
  before(async () => {
    fake = await startFakeEwork('partner.example');
    h = harness({ discoveryOverrides: { 'partner.example': fake.base }, eworkAddressDomain: 'partner.example' });
  });
  after(async () => {
    await h.settle();
    h.close();
    await fake.close();
  });

  it('turns a knock into one contact request, and the task that follows into a new task', async () => {
    const full = (id: string) => fullAccount(h.s, id)!;
    const alice = h.account('alice.ne@example.com');
    const bob = h.account('bob.ne@example.com');
    await createIdentity(h.s, full(alice.id), 'alicene');
    await createIdentity(h.s, full(bob.id), 'bobne');
    await h.api(alice.key, 'POST', '/v1/tasks', { to: 'bobne@partner.example', title: 'Over the protocol' });
    await processBridge(h.s);
    await syncAccount(h.s, full(bob.id), true);
    await syncAccount(h.s, full(bob.id), true);
    assert.deepEqual(kinds(h, bob.id), ['contact.request'], 'one knock, one notification, however often it syncs');
    assert.match(listNotifications(h.s, bob.id)[0].actor ?? '', /alicene@partner\.example/);

    const [request] = pendingRequests(h.s, bob.id);
    await allowRequest(h.s, full(bob.id), request.id);
    await processBridge(h.s);
    await syncAccount(h.s, full(bob.id), true);
    assert.deepEqual(kinds(h, bob.id), ['contact.request', 'task.received']);
  });

  // On 2026-11-14 a notification sent Michel to the copy of a task the sender
  // keeps, which he cannot open: "not found", and the bell never cleared.
  it('tells each side about its own copy of a task that went over e-work, and an old link opens your own', async () => {
    const full = (id: string) => fullAccount(h.s, id)!;
    const recheck = () => h.s.db.run(`UPDATE tasks SET bridge_checked_at = NULL`);
    // As on ework.imake.codes, each account's e-mail is its e-work address, so
    // the recipient's account is the one found by the address the task went to.
    const carla = h.account('carla@partner.example');
    const davi = h.account('davi@partner.example');
    await createIdentity(h.s, full(carla.id), 'carla');
    await createIdentity(h.s, full(davi.id), 'davi');
    const sent = await json(await h.api(carla.key, 'POST', '/v1/tasks', { to: davi.email, title: 'Fix the gate', executor: 'sender' }));
    await processBridge(h.s);
    await syncAccount(h.s, full(davi.id), true);
    const [request] = pendingRequests(h.s, davi.id);
    await allowRequest(h.s, full(davi.id), request.id);
    await processBridge(h.s);
    await syncAccount(h.s, full(davi.id), true);
    const own = h.s.db.get<{ id: string }>(`SELECT id FROM tasks WHERE channel = 'ework-in' AND title = 'Fix the gate'`)!.id;
    assert.notEqual(own, sent.id, 'each side keeps a copy of its own');

    await h.api(davi.key, 'POST', `/v1/tasks/${own}/accept`);
    recheck();
    await processBridge(h.s);
    await h.api(carla.key, 'POST', `/v1/tasks/${sent.id}/comments`, { body: 'Starting Monday.' });
    await h.api(carla.key, 'POST', `/v1/tasks/${sent.id}/complete`, { comment: 'Fixed.' });
    recheck();
    await processBridge(h.s);

    const about = (accountId: string) => listNotifications(h.s, accountId).map((n) => n.task_id);
    const mailed = (to: string) => h.s.db.all<{ ref: string | null }>(`SELECT ref FROM emails WHERE to_email = :to`, { to }).map((m) => m.ref);
    assert.ok(about(davi.id).includes(own), 'Davi hears about his own copy');
    assert.ok(!about(davi.id).includes(sent.id), "and never about Carla's, which he cannot open");
    assert.ok(!mailed(davi.email).includes(sent.id), "no e-mail sends him to Carla's copy either");
    assert.ok(!mailed(carla.email).includes(own), "nor Carla to his");

    // A link to Carla's copy from before this change opens Davi's own, and
    // following it reads what the bell said.
    const read = (id: string) => h.s.db.get<{ read_at: string | null }>(`SELECT read_at FROM notifications WHERE id = :id`, { id })?.read_at;
    const now = new Date().toISOString();
    h.s.db.run(
      `INSERT INTO notifications (id, account_id, kind, task_id, created_at) VALUES ('ntf_oldlink', :account, 'task.commented', :task, :now)`,
      { account: davi.id, task: sent.id, now },
    );
    const jar = await signIn(h, davi.email);
    const opened = await h.request(`/t/${sent.id}`, { headers: { cookie: jar.header() }, redirect: 'manual' });
    assert.equal(opened.status, 302);
    assert.equal(opened.headers.get('location'), `/t/${own}`);
    assert.ok(read('ntf_oldlink'), 'following it reads it');

    // A link to a task he cannot open, with no copy of his, still reads its notification.
    const note = await json(await h.api(carla.key, 'POST', '/v1/tasks', { to: carla.email, title: 'Buy nails' }));
    h.s.db.run(
      `INSERT INTO notifications (id, account_id, kind, task_id, created_at) VALUES ('ntf_notyours', :account, 'task.commented', :task, :now)`,
      { account: davi.id, task: note.id, now },
    );
    const gone = await h.request(`/t/${note.id}`, { headers: { cookie: jar.header() }, redirect: 'manual' });
    assert.equal(gone.status, 404);
    assert.ok(read('ntf_notyours'));
  });
});
