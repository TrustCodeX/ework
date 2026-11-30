// People with their own e-work address: sending and receiving through the
// protocol, against a fake host that verifies every signature and chain.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { act, allowRequest, comment, pendingRequests, processBridge, syncAccount } from '../src/bridge.ts';
import { checkName, clientFor, createIdentity, fullAccount } from '../src/identity.ts';
import { targetsFor } from '../src/board.ts';
import { COMMENT_MAX, getTask, reasonRequired, taskEvents, TaskError, type Actor } from '../src/tasks.ts';
import { startFakeEwork, type FakeHost } from './fake-ework.ts';
import { harness, postForm, signIn, type Harness } from './helpers.ts';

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

const json = async (res: Response) => (await res.json()) as Record<string, any>;
const recheck = () => h.s.db.run(`UPDATE tasks SET bridge_checked_at = NULL`);
const full = (id: string) => fullAccount(h.s, id)!;
/** Matches the TaskError the web page translates, and optionally what it fills in. */
const reason =
  (expected: string, params: Record<string, unknown> = {}) =>
  (error: unknown) => {
    assert.ok(error instanceof TaskError, String(error));
    assert.equal(error.reason, expected, error.message);
    for (const [key, value] of Object.entries(params)) assert.equal(error.params[key], value);
    return true;
  };

describe('own e-work address', () => {
  let alice: ReturnType<Harness['account']>;
  let bob: ReturnType<Harness['account']>;

  it('creates the address on the host, with keys kept here', async () => {
    alice = h.account('alice.id@example.com');
    bob = h.account('bob.id@example.com');
    assert.equal(await createIdentity(h.s, full(alice.id), 'alice'), 'alice@partner.example');
    assert.equal(await createIdentity(h.s, full(bob.id), 'Bob'), 'bob@partner.example');
    const me = await json(await h.api(alice.key, 'GET', '/v1/me'));
    assert.equal(me.ework_address, 'alice@partner.example');
  });

  it('refuses a taken name and a bad one', async () => {
    const carol = h.account('carol.id@example.com');
    await assert.rejects(createIdentity(h.s, full(carol.id), 'alice'), reason('identity_taken'));
    await assert.rejects(createIdentity(h.s, full(carol.id), 'a'), reason('identity_name'));
  });

  it('sends as the person: their knock, their permission, their offer', async () => {
    const created = await json(
      await h.api(alice.key, 'POST', '/v1/tasks', { to: 'bob@partner.example', title: 'Review the contract', due: '2026-11-12' }),
    );
    assert.equal(created.channel, 'ework');
    await processBridge(h.s);
    const knock = fake.knocks.at(-1)!;
    assert.equal(knock.from, 'alice@partner.example', 'the knock comes from her address, not a gateway');
    assert.match(knock.body.purpose, /alice@partner\.example/);

    await syncAccount(h.s, full(bob.id), true);
    const [request] = pendingRequests(h.s, bob.id);
    assert.equal(request.issuer, 'alice@partner.example');
    assert.equal(request.sample, 'Review the contract');
    await allowRequest(h.s, full(bob.id), request.id);

    await processBridge(h.s);
    let sent = await json(await h.api(alice.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(sent.delivery.state, 'delivered');

    await syncAccount(h.s, full(bob.id), true);
    const inbox = await json(await h.api(bob.key, 'GET', '/v1/inbox'));
    const received = inbox.data.find((t: any) => t.title === 'Review the contract');
    assert.ok(received, 'the offer is in bob inbox here');
    assert.equal(received.from, 'alice@partner.example');
    assert.equal(received.channel, 'ework');
    assert.equal(received.due, '2026-11-12');

    // Bob's agent accepts: the entry is signed by his autonomous device.
    const acceptRes = await h.api(bob.key, 'POST', `/v1/tasks/${received.id}/accept`, { comment: 'On it.' });
    // The wait on the host shows, step by step, in the browser devtools.
    assert.match(acceptRes.headers.get('server-timing') ?? '', /desc="rpc Entry\/list";dur=\d+, .*desc="rpc Entry\/add";dur=\d+/);
    assert.equal((await h.request('/healthz')).headers.get('server-timing'), null, 'no e-work, no header');
    const accepted = await json(acceptRes);
    assert.equal(accepted.status, 'accepted');
    const uid = [...fake.boxes.get('bob@partner.example')!].at(-1)!.uid;
    const entry = fake.entriesOf(uid).at(-1)!;
    assert.equal(entry.actorClass, 'autonomous');
    assert.equal(entry.action?.type, 'accept');

    recheck();
    await processBridge(h.s);
    sent = await json(await h.api(alice.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(sent.status, 'accepted');

    // Alice comments; it travels as her entry and shows up on bob's side.
    await h.api(alice.key, 'POST', `/v1/tasks/${created.id}/comments`, { body: 'Page 3 matters most.' });
    recheck();
    await processBridge(h.s);
    const mirrored = await json(await h.api(bob.key, 'GET', `/v1/tasks/${received.id}`));
    assert.ok(mirrored.events.some((e: any) => e.type === 'commented' && e.body === 'Page 3 matters most.'));

    // A comment pages long travels whole, as one entry, and arrives whole.
    const long = 'Revisão ✓\n'.repeat(6553) + 'enfim.';
    assert.equal(long.length, COMMENT_MAX);
    await h.api(alice.key, 'POST', `/v1/tasks/${created.id}/comments`, { body: long.replaceAll('\n', '\r\n') });
    assert.equal(fake.entriesOf(uid).at(-1)!.message, long);
    recheck();
    await processBridge(h.s);
    const whole = await json(await h.api(bob.key, 'GET', `/v1/tasks/${received.id}`));
    assert.equal(whole.events.filter((e: any) => e.type === 'commented').at(-1).body, long);
    const entries = fake.entriesOf(uid).length;
    const tooLong = await h.api(alice.key, 'POST', `/v1/tasks/${created.id}/comments`, { body: `${long}!` });
    assert.equal(tooLong.status, 422);
    const error = (await json(tooLong)).error;
    assert.equal(error.field, 'comment_too_long');
    assert.equal(error.message, 'A comment holds up to 65536 characters, and this one has 65537.');
    assert.equal(fake.entriesOf(uid).length, entries, 'a refused comment never reaches e-work');

    // Bob completes; alice sees it.
    await h.api(bob.key, 'POST', `/v1/tasks/${received.id}/complete`, { comment: 'Signed.' });
    recheck();
    await processBridge(h.s);
    sent = await json(await h.api(alice.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(sent.status, 'completed');
    assert.equal(fake.knocks.filter((k) => k.from === 'alice@partner.example').length, 1);
  });

  it('sends the recipient comments to the sender only when the relationship includes them', async () => {
    const created = await json(await h.api(alice.key, 'POST', '/v1/tasks', { to: 'bob@partner.example', title: 'Read the draft' }));
    await processBridge(h.s);
    await syncAccount(h.s, full(bob.id), true);
    const received = (await json(await h.api(bob.key, 'GET', '/v1/inbox'))).data.find((t: any) => t.title === 'Read the draft');
    const aliceSees = async () => {
      recheck();
      await processBridge(h.s);
      const sent = await json(await h.api(alice.key, 'GET', `/v1/tasks/${created.id}`));
      return sent.events.filter((e: any) => e.type === 'commented').map((e: any) => e.body);
    };

    // The relationship this app grants includes comments: bob's goes to alice.
    const page = await signIn(h, bob.email);
    const view = async () => (await h.request(`/t/${received.id}`, { headers: { cookie: page.header() } })).text();
    assert.match(await view(), /alice@partner\.example will read this comment\./);
    await h.api(bob.key, 'POST', `/v1/tasks/${received.id}/comments`, { body: 'Page 2 has a typo.' });
    assert.deepEqual(await aliceSees(), ['Page 2 has a typo.']);

    // An older relationship, at milestones: the comment stays with bob, and the page says so first.
    const consent = (await clientFor(h.s, full(bob.id), 'web').call('Consent/list', {})).list.find((c: any) => c.role === 'recipient');
    await clientFor(h.s, full(bob.id), 'web').call('Consent/revise', { uid: consent.uid, statusPolicy: 'milestones' });
    await syncAccount(h.s, full(bob.id), true);
    const before = await view();
    assert.match(before, /Only you will read this comment: your relationship with alice@partner\.example does not include comments\./);
    assert.match(before, /action="\/t\/[^"]+\/share-comments"/);
    await h.api(bob.key, 'POST', `/v1/tasks/${received.id}/comments`, { body: 'Note: ask about page 3.' });
    assert.deepEqual(await aliceSees(), ['Page 2 has a typo.'], 'a personal note does not leave');

    // One click raises the relationship, and from then on comments reach alice again.
    const shared = page.take(await postForm(h, `/t/${received.id}/share-comments`, page, {}));
    assert.equal(shared.status, 303);
    assert.match(await view(), /alice@partner\.example will read this comment\./);
    await h.api(bob.key, 'POST', `/v1/tasks/${received.id}/comments`, { body: 'Page 3 is fine.' });
    assert.deepEqual(await aliceSees(), ['Page 2 has a typo.', 'Page 3 is fine.'], 'the earlier note stays with bob');
  });

  it('keeps a task that needs a person away from agents, and lets the person answer', async () => {
    const created = await json(
      await h.api(alice.key, 'POST', '/v1/tasks', { to: 'bob@partner.example', title: 'Approve the payment', requires_human: true }),
    );
    await processBridge(h.s);
    await syncAccount(h.s, full(bob.id), true);
    const inbox = await json(await h.api(bob.key, 'GET', '/v1/inbox'));
    const received = inbox.data.find((t: any) => t.title === 'Approve the payment');
    assert.equal(received.requires_human, true);
    const refused = await h.api(bob.key, 'POST', `/v1/tasks/${received.id}/accept`);
    assert.equal(refused.status, 403);
    const person = { accountId: bob.id, email: bob.email, kind: 'human' as const, via: null };
    const done = await act(h.s, person, received.id, 'accept');
    assert.equal(done.status, 'accepted');
    const uid = [...fake.boxes.get('bob@partner.example')!].at(-1)!.uid;
    assert.equal(fake.entriesOf(uid).at(-1)!.actorClass, 'human');
    recheck();
    await processBridge(h.s);
    const sent = await json(await h.api(alice.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(sent.status, 'accepted');
  });

  it('carries a cancellation from the sender to the recipient', async () => {
    const created = await json(await h.api(alice.key, 'POST', '/v1/tasks', { to: 'bob@partner.example', title: 'Old request' }));
    await processBridge(h.s);
    await syncAccount(h.s, full(bob.id), true);
    await h.api(alice.key, 'POST', `/v1/tasks/${created.id}/cancel`, { comment: 'Not needed anymore.' });
    recheck();
    await processBridge(h.s);
    const inbox = await json(await h.api(bob.key, 'GET', '/v1/inbox?view=done'));
    const received = inbox.data.find((t: any) => t.title === 'Old request');
    assert.equal(received.status, 'canceled');
  });

  it('lets an API key list and grant a first contact, so an agent address gets its first task', async () => {
    const dana = h.account('dana.id@example.com');
    const robo = h.account('robo.id@example.com');
    await createIdentity(h.s, full(dana.id), 'dana');
    await createIdentity(h.s, full(robo.id), 'robo');
    const created = await json(await h.api(dana.key, 'POST', '/v1/tasks', { to: 'robo@partner.example', title: 'Write a poem' }));
    await processBridge(h.s);

    // The knock carries no task: the inbox stays empty, the request is listed here.
    assert.equal((await json(await h.api(robo.key, 'GET', '/v1/inbox?view=all'))).data.length, 0);
    const listed = await json(await h.api(robo.key, 'GET', '/v1/requests'));
    assert.equal(listed.data.length, 1);
    const [request] = listed.data;
    assert.equal(request.object, 'ework_request');
    assert.equal(request.from, 'dana@partner.example');
    assert.equal(request.sample, 'Write a poem');
    assert.equal(request.state, 'pending');
    assert.equal((await json(await h.api(robo.key, 'GET', '/v1/me'))).inbox.ework_requests, 1);

    const granted = await json(await h.api(robo.key, 'POST', `/v1/requests/${request.id}/allow`));
    assert.equal(granted.state, 'granted');
    assert.equal((await h.api(robo.key, 'POST', `/v1/requests/${request.id}/allow`)).status, 404, 'granted once');
    assert.equal((await json(await h.api(robo.key, 'GET', '/v1/requests'))).data.length, 0);

    await processBridge(h.s);
    const sent = await json(await h.api(dana.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(sent.delivery.state, 'delivered');
    await syncAccount(h.s, full(robo.id), true);
    const inbox = await json(await h.api(robo.key, 'GET', '/v1/inbox'));
    assert.ok(inbox.data.some((t: any) => t.title === 'Write a poem' && t.from === 'dana@partner.example'));
  });

  it('ignores a first contact quietly, and says so only about requests it has', async () => {
    const eve = h.account('eve.id@example.com');
    const sam = h.account('sam.id@example.com');
    await createIdentity(h.s, full(eve.id), 'eve');
    await createIdentity(h.s, full(sam.id), 'sam');
    await h.api(eve.key, 'POST', '/v1/tasks', { to: 'sam@partner.example', title: 'Unwanted' });
    await processBridge(h.s);
    const [request] = (await json(await h.api(sam.key, 'GET', '/v1/requests'))).data;
    assert.equal((await h.api(alice.key, 'POST', `/v1/requests/${request.id}/ignore`)).status, 404, 'not her request');
    assert.equal((await json(await h.api(sam.key, 'POST', `/v1/requests/${request.id}/ignore`))).state, 'ignored');
    assert.equal((await json(await h.api(sam.key, 'GET', '/v1/requests'))).data.length, 0);
  });
});

describe('choosing the address', () => {
  it('normalizes a name and tells a reserved one from a malformed one', () => {
    assert.deepEqual(checkName('  Maria.Souza '), { name: 'maria.souza' });
    assert.deepEqual(checkName('admin'), { problem: 'reserved' });
    assert.deepEqual(checkName('ab'), { problem: 'format' });
    assert.deepEqual(checkName('a..b'), { problem: 'format' });
    assert.deepEqual(checkName('maria_'), { problem: 'format' });
  });

  it('refuses a reserved name as reserved, and asks the host nothing', async () => {
    const calls = fake.registration.calls;
    const dave = full(h.account('dave.id@example.com').id);
    await assert.rejects(createIdentity(h.s, dave, 'admin'), reason('identity_reserved'));
    assert.equal(fake.registration.calls, calls);
  });

  it('says a taken address is taken, without spending a registration on it', async () => {
    const calls = fake.registration.calls;
    const dave = full(h.account('dave2.id@example.com').id);
    await assert.rejects(createIdentity(h.s, dave, 'Alice'), reason('identity_taken', { handle: 'alice@partner.example' }));
    assert.equal(fake.registration.calls, calls, 'asked first, so the hourly limit is untouched');
  });

  it('reads the host refusal as taken when it cannot ask first', async () => {
    fake.registration.checkEndpoint = false;
    try {
      const calls = fake.registration.calls;
      const dave = full(h.account('dave3.id@example.com').id);
      await assert.rejects(createIdentity(h.s, dave, 'alice'), reason('identity_taken', { handle: 'alice@partner.example' }));
      assert.equal(fake.registration.calls, calls + 1);
    } finally {
      fake.registration.checkEndpoint = true;
    }
  });

  it('says how long to wait when the host limits registrations', async () => {
    fake.registration.overRate = true;
    try {
      const dave = full(h.account('dave4.id@example.com').id);
      await assert.rejects(createIdentity(h.s, dave, 'dave4'), reason('identity_rate', { minutes: 25 }));
    } finally {
      fake.registration.overRate = false;
    }
  });

  it('says the host did not answer only when it did not', async () => {
    const down = harness({ discoveryOverrides: { 'down.example': 'http://127.0.0.1:9' }, eworkAddressDomain: 'down.example' });
    try {
      const erin = fullAccount(down.s, down.account('erin.id@example.com').id)!;
      await assert.rejects(createIdentity(down.s, erin, 'erin'), reason('identity_host'));
    } finally {
      down.close();
    }
  });

  it('shows each answer while typing and on the page, in the person language', async () => {
    const jar = await signIn(h, 'frank.id@example.com');
    const get = (path: string) => h.request(path, { headers: { cookie: jar.header() }, redirect: 'manual' });
    const check = async (name: string) => json(await get(`/welcome/check?name=${encodeURIComponent(name)}`));

    // The browser compiles the field's pattern with the v flag, and ignores it if that fails.
    const pattern = /pattern="([^"]+)"/.exec(await (await get('/welcome')).text())![1];
    const field = new RegExp(`^(?:${pattern})$`, 'v');
    assert.ok(field.test('michel') && field.test('Maria.Souza') && !field.test('a') && !field.test('maria_'));

    assert.deepEqual(await check('admin'), { state: 'reserved', handle: null, message: 'That name is reserved. Choose another one.' });
    assert.deepEqual(await check('x'), { state: 'format', handle: null, message: 'Use 3 to 30 lowercase letters, digits, dots or hyphens.' });
    assert.deepEqual(await check('Alice'), {
      state: 'taken',
      handle: 'alice@partner.example',
      message: 'alice@partner.example already belongs to someone. Try another one.',
    });
    assert.deepEqual(await check('frank'), { state: 'free', handle: 'frank@partner.example', message: 'frank@partner.example is free.' });
    assert.equal((await h.request('/welcome/check?name=frank', { redirect: 'manual' })).status, 303, 'only for people signed in');

    // The case from the screenshot: a reserved name in Portuguese, then a taken one.
    assert.equal(jar.take(await get('/inbox?lang=pt')).status, 303);
    const reserved = await postForm(h, '/welcome', jar, { name: 'admin' });
    assert.equal(reserved.status, 422);
    const reservedPage = await reserved.text();
    assert.match(reservedPage, /Esse nome é reservado\. Escolha outro\./);
    assert.doesNotMatch(reservedPage, /Use de 3 a 30/);
    const taken = await (await postForm(h, '/welcome', jar, { name: 'alice' })).text();
    assert.match(taken, /alice@partner\.example já tem dono\. Tente outro\./);
    assert.doesNotMatch(taken, /não respondeu/);

    const made = await postForm(h, '/welcome', jar, { name: 'frank' });
    assert.equal(made.status, 303);
    assert.equal((await check('frank')).state, 'taken');
  });
});

describe('who does it, over e-work', () => {
  let gina: ReturnType<Harness['account']>;
  let hugo: ReturnType<Harness['account']>;

  before(async () => {
    gina = h.account('gina.id@example.com');
    hugo = h.account('hugo.id@example.com');
    await createIdentity(h.s, full(gina.id), 'gina');
    await createIdentity(h.s, full(hugo.id), 'hugo');
  });

  beforeEach(() => {
    // Keep each test's API calls in its own per-key rate limit bucket.
    gina = h.account('gina.id@example.com');
    hugo = h.account('hugo.id@example.com');
  });

  /** Gina asks Hugo through e-work, Hugo allows her the first time, and the offer lands on his side. */
  async function deliver(input: Record<string, unknown>) {
    const response = await h.api(gina.key, 'POST', '/v1/tasks', { to: 'hugo@partner.example', ...input });
    assert.equal(response.status, 201);
    const created = await json(response);
    await processBridge(h.s);
    await syncAccount(h.s, full(hugo.id), true);
    const request = pendingRequests(h.s, hugo.id).find((r) => r.issuer === 'gina@partner.example');
    if (request) await allowRequest(h.s, full(hugo.id), request.id);
    await processBridge(h.s);
    await syncAccount(h.s, full(hugo.id), true);
    const inbox = await json(await h.api(hugo.key, 'GET', '/v1/inbox'));
    const received = inbox.data.find((t: any) => t.title === input.title);
    const offer = [...fake.offers.values()].find((o) => o.task.title === input.title)!;
    return { created, received, offer };
  }

  it('proposes the sender as executor, and brings the work back to be confirmed', async () => {
    const { created, received, offer } = await deliver({ title: 'Renew the domain', executor: 'sender' });
    assert.deepEqual(offer.task.participants, { issuer: { identity: full(gina.id).ework_did, roles: ['issuer', 'executor'] } });
    assert.equal(offer.task['ework:execution'].autonomousAllowed, true);
    assert.equal(received.executor, 'sender', 'the proposal is read on the receiving side');

    await h.api(hugo.key, 'POST', `/v1/tasks/${received.id}/accept`);
    recheck();
    await processBridge(h.s);
    assert.equal((await json(await h.api(gina.key, 'GET', `/v1/tasks/${created.id}`))).status, 'accepted');

    // Gina does the work: her completion is an entry from the issuer.
    const done = await json(await h.api(gina.key, 'POST', `/v1/tasks/${created.id}/complete`, { comment: 'Renewed for a year.' }));
    assert.equal(done.status, 'awaiting_confirmation');
    const fromGina = fake.entriesOf(offer.task.uid).at(-1)!;
    assert.equal(fromGina.action?.type, 'complete');
    assert.equal(fromGina.author, full(gina.id).ework_did);

    recheck();
    await processBridge(h.s);
    assert.equal((await json(await h.api(hugo.key, 'GET', `/v1/tasks/${received.id}`))).status, 'awaiting_confirmation');

    await h.api(hugo.key, 'POST', `/v1/tasks/${received.id}/confirm`);
    assert.equal(fake.entriesOf(offer.task.uid).at(-1)!.action?.type, 'confirm');
    recheck();
    await processBridge(h.s);
    assert.equal((await json(await h.api(gina.key, 'GET', `/v1/tasks/${created.id}`))).status, 'completed');
  });

  it('asks for the reason to decline when the task asks for one, and sends it along', async () => {
    // A task the sender does asks for a reason to decline (EW-RFC 0014 §3).
    const { created, received, offer } = await deliver({ title: 'Rotate the keys', executor: 'sender' });
    assert.deepEqual(offer.task['ework:execution'].messageRequired, ['decline', 'fail']);
    const row = () => getTask(h.s, received.id)!;
    assert.equal(reasonRequired(row(), 'decline'), true);
    assert.equal(reasonRequired(row(), 'accept'), false);
    assert.ok(!targetsFor(row(), 'recipient').includes('declined'), 'a drop cannot say why, so the board does not decline it');
    const entries = () => fake.entriesOf(offer.task.uid).length;
    const before = entries();
    // What the person hit: e-work itself refuses a bare decline, as the reference host does.
    await assert.rejects(
      clientFor(h.s, full(hugo.id), 'web').addEntry(offer.task.uid, '', 'decline'),
      /a política desta tarefa exige justificativa para a ação 'decline'/,
    );

    // The page asks for the reason with the button, and has no bare button.
    const page = await signIn(h, hugo.email);
    const view = async () => (await h.request(`/t/${received.id}`, { headers: { cookie: page.header() } })).text();
    const html = await view();
    assert.match(html, /<input type="hidden" name="action" value="decline">\s*<label[^>]*>[^<]*<\/label>\s*<input id="decline-[^"]+" name="comment" required/);
    assert.equal(html.match(/name="action" value="decline"/g)?.length, 1, 'one way to decline: with the reason');

    // Without one, nothing reaches e-work, and the page and the API say what is missing.
    page.take(await postForm(h, `/t/${received.id}/act`, page, { action: 'decline' }));
    assert.match(await view(), /Write the reason first: whoever sent this task asks for one\./);
    const bare = await h.api(hugo.key, 'POST', `/v1/tasks/${received.id}/decline`);
    assert.equal(bare.status, 422);
    assert.equal((await json(bare)).error.field, 'comment_required');
    assert.equal(entries(), before, 'nothing was sent to e-work');
    assert.equal(row().status, 'sent');

    // With one, the decline travels with its reason, as one entry, and reaches the sender.
    const done = page.take(await postForm(h, `/t/${received.id}/act`, page, { action: 'decline', comment: 'Not this week.' }));
    assert.equal(done.status, 303);
    const entry = fake.entriesOf(offer.task.uid).at(-1)!;
    assert.equal(entry.action?.type, 'decline');
    assert.equal(entry.message, 'Not this week.');
    assert.equal(entries(), before + 1);
    assert.equal(row().status, 'declined');
    recheck();
    await processBridge(h.s);
    assert.equal((await json(await h.api(gina.key, 'GET', `/v1/tasks/${created.id}`))).status, 'declined');
  });

  it('learns on the next sync what a task that came before asks a reason for', async () => {
    const { received } = await deliver({ title: 'Renew the certificate', executor: 'sender' });
    h.s.db.run(`UPDATE tasks SET message_required = NULL WHERE id = :id`, { id: received.id });
    assert.equal(reasonRequired(getTask(h.s, received.id)!, 'decline'), false);
    await syncAccount(h.s, full(hugo.id), true);
    assert.equal(reasonRequired(getTask(h.s, received.id)!, 'decline'), true);
  });

  it('declines in one click when the task asks for no reason', async () => {
    const { received, offer } = await deliver({ title: 'Water the plants' });
    assert.equal(offer.task['ework:execution'], undefined);
    const declined = await h.api(hugo.key, 'POST', `/v1/tasks/${received.id}/decline`);
    assert.equal(declined.status, 200);
    assert.equal((await json(declined)).status, 'declined');
    assert.equal(fake.entriesOf(offer.task.uid).at(-1)!.action?.type, 'decline');
  });

  it('applies each entry from the other side once, wherever the host lists it', async () => {
    const { created, received, offer } = await deliver({ title: 'Wire the queue', executor: 'sender' });
    const sent = async () => json(await h.api(gina.key, 'GET', `/v1/tasks/${created.id}`));
    await h.api(hugo.key, 'POST', `/v1/tasks/${received.id}/accept`);
    recheck();
    await processBridge(h.s);
    assert.equal((await sent()).status, 'accepted');
    await h.api(gina.key, 'POST', `/v1/tasks/${created.id}/comments`, { body: 'Starting tomorrow.' });
    recheck();
    await processBridge(h.s);

    // Hugo declines, and the host now lists his approval after the decline,
    // as the reference host did on 2026-11-06.
    await h.api(hugo.key, 'POST', `/v1/tasks/${received.id}/decline`, { comment: 'Not this week.' });
    fake.reorder(offer.task.uid, (list) => [
      ...list.filter((e) => e.action?.type !== 'accept'),
      ...list.filter((e) => e.action?.type === 'accept'),
    ]);
    recheck();
    await processBridge(h.s);
    const after = await sent();
    assert.equal(after.status, 'declined', 'the decline stands');
    assert.equal(after.events.filter((e: any) => e.type === 'accepted').length, 1, 'the approval is applied once');
    assert.equal(after.events.filter((e: any) => e.type === 'declined').length, 1);
  });

  it('keeps that promise for a task read before uids were kept', async () => {
    const { created, offer } = await deliver({ title: 'Move the backups' });
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    fake.addEntry(offer.task.uid, { action: 'accept', sentAt: yesterday });
    recheck();
    await processBridge(h.s);
    // What an older version left: the count, no uids, and the last read an
    // hour ago (the time it is read by, where the test helper would erase it).
    h.s.db.run(`DELETE FROM bridge_entries WHERE task_id = :id`, { id: created.id });
    h.s.db.run(`UPDATE tasks SET bridge_checked_at = :hourAgo WHERE id = :id`, {
      id: created.id,
      hourAgo: new Date(Date.now() - 3_600_000).toISOString(),
    });

    fake.addEntry(offer.task.uid, { action: 'decline', message: 'Not needed anymore.' });
    fake.reorder(offer.task.uid, (list) => [
      ...list.filter((e) => e.action?.type !== 'accept'),
      ...list.filter((e) => e.action?.type === 'accept'),
    ]);
    await processBridge(h.s);
    const sent = await json(await h.api(gina.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(sent.status, 'declined');
    assert.equal(sent.events.filter((e: any) => e.type === 'accepted').length, 1);
  });

  it('follows the order of the history, not of the list: the decline that answers an approval stays', async () => {
    const { created, offer } = await deliver({ title: 'Paint the fence' });
    fake.addEntry(offer.task.uid, { action: 'accept' });
    fake.addEntry(offer.task.uid, { action: 'decline', message: 'Changed my mind.' });
    // Both new, and listed with the decline first.
    fake.reorder(offer.task.uid, (list) => [
      ...list.filter((e) => e.action?.type !== 'accept'),
      ...list.filter((e) => e.action?.type === 'accept'),
    ]);
    recheck();
    await processBridge(h.s);
    const sent = await json(await h.api(gina.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(sent.status, 'declined');
    assert.deepEqual(
      sent.events.filter((e: any) => e.type === 'accepted' || e.type === 'declined').map((e: any) => e.type),
      ['accepted', 'declined'],
      'the approval first, then the decline that knew it',
    );
  });

  it('keeps as history an action that an action already applied knew, when it shows up late', async () => {
    const { created, offer } = await deliver({ title: 'Clear the gutter' });
    fake.addEntry(offer.task.uid, { action: 'decline', message: 'Not now.' });
    fake.addEntry(offer.task.uid, { action: 'accept' });
    // The host lists the new approval, and not yet the decline it answers.
    fake.reorder(offer.task.uid, (list) => list.filter((e) => e.action?.type !== 'decline'));
    recheck();
    await processBridge(h.s);
    const sent = async () => json(await h.api(gina.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal((await sent()).status, 'accepted');
    // Then the decline shows up, after the approval that knew it.
    fake.reorder(offer.task.uid, (list) => [
      ...list.filter((e) => e.action?.type !== 'decline'),
      ...list.filter((e) => e.action?.type === 'decline'),
    ]);
    recheck();
    await processBridge(h.s);
    const after = await sent();
    assert.equal(after.status, 'accepted', 'the late decline does not undo the approval that answered it');
    assert.equal(after.events.filter((e: any) => e.type === 'declined').length, 0);
    assert.ok(
      after.events.some((e: any) => e.type === 'commented' && e.body === 'Not now.'),
      'its reason is kept, as a comment',
    );
  });

  // On 2026-11-11 and 12 the person approved six tasks on the native app, joined
  // to the identity through custody. The copy here skipped every entry of its
  // own identity, so it stayed sent, refused the sender's completion and dropped
  // it: six tasks left accepted, with no way to confirm them.
  // These read and act on the tasks directly: the API allows 20 calls at once
  // per key, and this block already spends most of them delivering.
  const phone = () => ({ author: full(hugo.id).ework_did!, authorKey: 'dev-android-test' });
  const asGina = (): Actor => ({ accountId: gina.id, email: gina.email, kind: 'agent', via: 'test' });
  const asHugo = (): Actor => ({ accountId: hugo.id, email: hugo.email, kind: 'human', via: null });
  const statusOf = (id: string) => getTask(h.s, id)!.status;
  const saidOn = (id: string, body: string) => taskEvents(h.s, id).filter((e) => e.type === 'commented' && e.body === body).length;

  it('applies what the person does on a device of their own, so the completion that answers it lands', async () => {
    const { created, received, offer } = await deliver({ title: 'Patch the server', executor: 'sender' });
    fake.addEntry(offer.task.uid, { action: 'accept', ...phone() });
    recheck();
    await processBridge(h.s);
    assert.equal(statusOf(created.id), 'accepted');
    assert.equal(statusOf(received.id), 'accepted', 'the approval from the phone reaches the copy here');

    await act(h.s, asGina(), created.id, 'complete', 'Patched.');
    recheck();
    await processBridge(h.s);
    assert.equal(statusOf(received.id), 'awaiting_confirmation');

    fake.addEntry(offer.task.uid, { action: 'confirm', ...phone() });
    recheck();
    await processBridge(h.s);
    assert.equal(statusOf(received.id), 'completed', 'a confirmation from the phone closes the copy here');
    assert.equal(statusOf(created.id), 'completed');
  });

  it('tries a refused entry again once the task moves, and shows its message once', async () => {
    const { created, received, offer } = await deliver({ title: 'Renew the lease', executor: 'sender' });
    const said = () => saidOn(received.id, 'Signed for two years.');
    fake.addEntry(offer.task.uid, { action: 'accept', ...phone() });
    // Gina reads the approval and completes, before this copy reads anything.
    recheck();
    h.s.db.run(`UPDATE tasks SET bridge_checked_at = :now WHERE id = :id`, { id: received.id, now: new Date().toISOString() });
    await processBridge(h.s);
    await act(h.s, asGina(), created.id, 'complete', 'Signed for two years.');

    // The host lists the completion here, and not yet the approval it answers.
    fake.reorder(offer.task.uid, (list) => list.filter((e) => e.action?.type !== 'accept'));
    recheck();
    await processBridge(h.s);
    assert.equal(statusOf(received.id), 'sent', 'a completion cannot land on a task still sent');
    assert.equal(said(), 1, 'its message shows while it waits');

    // Nothing moved, so it is left alone.
    recheck();
    await processBridge(h.s);
    assert.equal(statusOf(received.id), 'sent');
    assert.equal(said(), 1);

    // The approval shows up: the task moves, and the completion lands.
    fake.reorder(offer.task.uid, (list) => list);
    recheck();
    await processBridge(h.s);
    assert.equal(statusOf(received.id), 'awaiting_confirmation');
    assert.equal(said(), 1, 'and its message is not repeated');
  });

  it('does not apply again what this app wrote for the person', async () => {
    const { received } = await deliver({ title: 'Book the venue', executor: 'sender' });
    await act(h.s, asHugo(), received.id, 'accept');
    await comment(h.s, asHugo(), received.id, 'Booked for Friday.');
    recheck();
    await processBridge(h.s);
    assert.equal(saidOn(received.id, 'Booked for Friday.'), 1);
    assert.equal(taskEvents(h.s, received.id).filter((e) => e.type === 'accepted').length, 1);
  });

  it('finds a parent by its uid when the copy its author hashed is not the one listed here', async () => {
    const { created, offer } = await deliver({ title: 'Sweep the porch' });
    fake.addEntry(offer.task.uid, { action: 'accept' });
    fake.addEntry(offer.task.uid, { action: 'decline', message: 'Rain all week.', afterHash: 'sha256:another-copy' });
    fake.reorder(offer.task.uid, (list) => [
      ...list.filter((e) => e.action?.type !== 'accept'),
      ...list.filter((e) => e.action?.type === 'accept'),
    ]);
    recheck();
    await processBridge(h.s);
    assert.equal(statusOf(created.id), 'declined');
    assert.deepEqual(
      taskEvents(h.s, created.id)
        .filter((e) => e.type === 'accepted' || e.type === 'declined')
        .map((e) => e.type),
      ['accepted', 'declined'],
      'the approval first, then the decline that knew it',
    );
  });

  it('sends a decision as an approval, and reads the option back', async () => {
    const { created, received, offer } = await deliver({ title: 'Choose the paint', executor: 'none' });
    const [approval] = offer.task['ework:payloads'];
    assert.equal(approval.type, 'ework.dev/payload/approval@1');
    assert.deepEqual(
      approval.data.options.map((o: any) => o.id),
      ['yes', 'no'],
    );
    assert.deepEqual(received.answer.options, ['yes', 'no']);

    await h.api(hugo.key, 'POST', `/v1/tasks/${received.id}/complete`, { option: 'no' });
    assert.deepEqual(fake.entriesOf(offer.task.uid).at(-1)!.action, { type: 'complete', optionId: 'no' });
    recheck();
    await processBridge(h.s);
    const sent = await json(await h.api(gina.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(sent.status, 'completed');
    assert.equal(sent.answer.given, 'no');
  });

  it('takes a plain completion, from a client that does not show approvals, as the first answer', async () => {
    const { created, offer } = await deliver({ title: 'Choose the tiles', executor: 'none' });
    fake.addEntry(offer.task.uid, { action: 'complete' });
    recheck();
    await processBridge(h.s);
    const sent = await json(await h.api(gina.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(sent.answer.given, 'yes');
  });
});
