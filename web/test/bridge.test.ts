import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { processBridge } from '../src/bridge.ts';
import { EworkClient, makeDiscovery } from '../src/ework/client.ts';
import { startFakeEwork, type FakeHost } from './fake-ework.ts';
import { harness, type Harness } from './helpers.ts';

let fake: FakeHost;
let h: Harness;

before(async () => {
  fake = await startFakeEwork('partner.example');
  const overrides = {
    'partner.example': fake.base,
    'bridge.example': fake.base,
    // A domain without e-work: a closed port answers at once.
    'plain.example': 'http://127.0.0.1:9',
  };
  const profile = await EworkClient.register('poc@bridge.example', makeDiscovery(overrides), { kind: 'org', actorClass: 'system' });
  h = harness({ bridgeProfile: profile, discoveryOverrides: overrides, bridgeName: 'e-work POC' });
});

after(async () => {
  h.close();
  await fake.close();
});

const json = async (res: Response) => (await res.json()) as Record<string, any>;
const recheck = () => h.s.db.run(`UPDATE tasks SET bridge_checked_at = NULL`);

describe('e-work bridge', () => {
  it('knocks first, delivers once allowed, and reads the answers back', async () => {
    const sender = h.account('alice.bridge@example.com');
    const created = await json(
      await h.api(sender.key, 'POST', '/v1/tasks', {
        to: 'Maria@Partner.example',
        title: 'Sign the lease',
        description: 'Second floor, by **Friday**.',
        due: '2026-11-10',
        action: { label: 'Open the lease', url: 'https://docs.example/lease' },
      }),
    );
    assert.equal(created.channel, 'ework');
    assert.equal(created.delivery.state, 'pending');
    await h.settle();
    assert.equal(h.mailer.sent.filter((m) => m.to === 'maria@partner.example').length, 0, 'no e-mail when e-work exists');

    await processBridge(h.s);
    assert.equal(fake.knocks.length, 1);
    assert.deepEqual(fake.knocks[0].to, ['maria@partner.example']);
    assert.equal(fake.knocks[0].from, 'poc@bridge.example');
    assert.equal(fake.knocks[0].body.name, 'e-work POC');
    assert.equal(fake.knocks[0].body.sample, 'Sign the lease');
    assert.match(fake.knocks[0].body.purpose, /alice\.bridge@example\.com/);
    let task = await json(await h.api(sender.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(task.delivery.state, 'awaiting_consent');
    assert.ok(task.events.some((e: any) => e.type === 'ework.knocked'));

    await processBridge(h.s);
    assert.equal(fake.knocks.length, 1, 'one knock per recipient, not one per pass');

    // At `full`, so what she directs at the sender reaches it (EW-RFC 0015 §5.1).
    fake.grant('maria@partner.example', 'full');
    await processBridge(h.s);
    assert.equal(fake.offers.size, 1);
    const [offer] = [...fake.offers.values()];
    assert.equal(offer.task.title, 'Sign the lease');
    assert.equal(offer.task.due, '2026-11-10T23:59:00');
    assert.equal(offer.task.timeZone, 'America/Sao_Paulo');
    assert.equal(offer.task['ework:dedupKey'], `ework-poc:${created.id}`);
    assert.match(offer.task.description, /\[Open the lease\]\(https:\/\/docs\.example\/lease\)/);
    assert.match(offer.task.description, /alice\.bridge@example\.com/);
    task = await json(await h.api(sender.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(task.delivery.state, 'delivered');

    fake.addEntry(offer.task.uid, { action: 'accept', message: 'Pode deixar.' });
    recheck();
    await processBridge(h.s);
    task = await json(await h.api(sender.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(task.status, 'accepted');
    const accepted = task.events.find((e: any) => e.type === 'accepted');
    assert.equal(accepted.actor, 'maria@partner.example');
    assert.equal(accepted.via, 'e-work');
    assert.ok(task.events.some((e: any) => e.type === 'commented' && e.body === 'Pode deixar.'));

    fake.addEntry(offer.task.uid, { message: 'Assinei a primeira via.', audience: 'relation' });
    // A personal note of hers never leaves her host, whatever the level.
    fake.addEntry(offer.task.uid, { message: 'Nota: guardar a segunda via.' });
    fake.addEntry(offer.task.uid, { action: 'complete', message: 'Feito.' });
    recheck();
    await processBridge(h.s);
    task = await json(await h.api(sender.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(task.status, 'completed');
    assert.equal(task.events.filter((e: any) => e.type === 'commented').length, 3);
    assert.ok(!task.events.some((e: any) => e.body?.startsWith('Nota:')), 'a personal note stays with her');

    recheck();
    await processBridge(h.s);
    task = await json(await h.api(sender.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(task.events.filter((e: any) => e.type === 'commented').length, 3, 'entries are applied once');
  });

  it('delivers straight away to someone who already allowed that sender', async () => {
    const alice = h.account('alice.bridge@example.com');
    const created = await json(await h.api(alice.key, 'POST', '/v1/tasks', { to: 'maria@partner.example', title: 'Water the plants' }));
    await processBridge(h.s);
    const task = await json(await h.api(alice.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(task.delivery.state, 'delivered');
    assert.equal(fake.knocks.length, 1, 'no second knock');
  });

  it('does not lend the permission of one sender to another sender of the same server', async () => {
    const offersBefore = fake.offers.size;
    const bob = h.account('bob.bridge@example.com');
    const created = await json(await h.api(bob.key, 'POST', '/v1/tasks', { to: 'maria@partner.example', title: 'Buy my course' }));
    await processBridge(h.s);
    const task = await json(await h.api(bob.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(task.delivery.state, 'other_sender');
    assert.equal(fake.offers.size, offersBefore, 'nothing offered under alice permission');
  });

  it('keeps e-mail for domains without e-work', async () => {
    const sender = h.account('carol.bridge@example.com');
    const created = await json(await h.api(sender.key, 'POST', '/v1/tasks', { to: 'joao@plain.example', title: 'Call me' }));
    assert.equal(created.channel, 'poc');
    await h.settle();
    assert.equal(h.mailer.sent.filter((m) => m.to === 'joao@plain.example').length, 1);
  });

  it('says so when the knock is refused', async () => {
    fake.refuseKnocksTo.add('ghost@partner.example');
    const sender = h.account('dave.bridge@example.com');
    const created = await json(await h.api(sender.key, 'POST', '/v1/tasks', { to: 'ghost@partner.example', title: 'Hello?' }));
    await processBridge(h.s);
    const task = await json(await h.api(sender.key, 'GET', `/v1/tasks/${created.id}`));
    assert.equal(task.delivery.state, 'failed');
    assert.match(task.delivery.error, /not-found/);
    assert.ok(task.events.some((e: any) => e.type === 'ework.failed'));
  });

  it('never shows a remote task in a local inbox of the same address', async () => {
    const maria = h.account('maria@partner.example');
    const inbox = await json(await h.api(maria.key, 'GET', '/v1/inbox?view=all'));
    assert.equal(inbox.data.length, 0);
  });
});
