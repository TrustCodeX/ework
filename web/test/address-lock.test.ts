// On a company's own site, only its people create an address there: the
// domain of the e-mail they sign in with decides, plus the single e-mails the
// site names (an agent, say). The lock is off by default, and ework.imake.codes
// runs without it, so there nothing changes: anyone who signs in picks an
// address. Signing in stays open on every site.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { AddressLock, Config } from '../src/config.ts';
import { Keypair } from '../src/ework/crypto.ts';
import { createIdentity, fullAccount, lockEndings, lockRule, mayCreateAddress } from '../src/identity.ts';
import { TaskError } from '../src/tasks.ts';
import { startFakeEwork, type FakeHost } from './fake-ework.ts';
import { codeFrom, harness, Jar, postForm, type Harness } from './helpers.ts';

const DOMAIN = 'company.example';
const LOCK: AddressLock = { domains: [DOMAIN], exceptions: ['agent@elsewhere.example'] };
const RULE_EN = 'Addresses @company.example are only for people who sign in with an e-mail ending in @company.example.';
const RULE_PT = 'Os endereços @company.example são só para quem entra com um e-mail terminado em @company.example.';

let fake: FakeHost;
/** As ework.imake.codes runs: no lock. */
let open: Harness;
/** A company's own site. */
let locked: Harness;

before(async () => {
  fake = await startFakeEwork(DOMAIN);
  const site = { discoveryOverrides: { [DOMAIN]: fake.base }, eworkAddressDomain: DOMAIN };
  open = harness(site);
  locked = harness({ ...site, addressLock: LOCK });
});

after(async () => {
  open.close();
  locked.close();
  await fake.close();
});

const json = async (res: Response) => (await res.json()) as Record<string, any>;
/** What the host has been asked so far: names checked, identities registered. */
const asked = () => ({ checks: fake.registration.checks, calls: fake.registration.calls });
const lockedOut = (error: unknown) => {
  assert.ok(error instanceof TaskError, String(error));
  assert.equal(error.reason, 'identity_locked');
  assert.equal(error.status, 403);
  assert.equal(error.message, RULE_EN);
  return true;
};

/** Signs in on the web with the e-mailed code, and says where sign in went next. */
async function enter(h: Harness, email: string, next?: string): Promise<{ jar: Jar; location: string | null }> {
  const jar = new Jar();
  jar.take(await postForm(h, '/login', jar, next ? { email, next } : { email }));
  await h.settle();
  const done = jar.take(await postForm(h, '/login/code', jar, { code: codeFrom(h.mailer.last(email)?.subject) }));
  assert.equal(done.status, 303);
  return { jar, location: done.headers.get('location') };
}

const page = async (h: Harness, jar: Jar, path: string) => {
  const res = await h.request(path, { headers: { cookie: jar.header() }, redirect: 'manual' });
  return { status: res.status, text: await res.text() };
};

describe('with the lock off, as on ework.imake.codes', () => {
  it('lets anyone who signs in choose an address, as before', async () => {
    assert.equal(open.s.config.addressLock, null);
    assert.ok(mayCreateAddress(open.s.config, 'outsider@elsewhere.example'));
    const { jar, location } = await enter(open, 'outsider@elsewhere.example', '/sent');
    assert.equal(location, '/welcome?next=%2Fsent', 'sign in passes by the page that creates an address');

    const welcome = await page(open, jar, '/welcome');
    assert.equal(welcome.status, 200);
    assert.match(welcome.text, /action="\/welcome"/);
    assert.doesNotMatch(welcome.text, /are only for/);
    assert.match((await page(open, jar, '/inbox')).text, /href="\/welcome"/, 'the inbox still offers to create one');
    assert.match((await page(open, jar, '/settings')).text, /href="\/welcome"/);

    const check = await json(await open.request('/welcome/check?name=outsider', { headers: { cookie: jar.header() } }));
    assert.deepEqual(check, { state: 'free', handle: 'outsider@company.example', message: 'outsider@company.example is free.' });
    const made = await postForm(open, '/welcome', jar, { name: 'outsider' });
    assert.equal(made.status, 303);
    const account = open.s.db.get<{ id: string }>(`SELECT id FROM accounts WHERE email = 'outsider@elsewhere.example'`)!;
    assert.equal(fullAccount(open.s, account.id)!.ework_handle, 'outsider@company.example');
  });

  it('says nothing about a lock in the docs', async () => {
    assert.doesNotMatch(await (await open.request('/docs')).text(), /are only for/);
    assert.doesNotMatch(await (await open.request('/llms.txt')).text(), /are only for/);
  });
});

describe('with the lock on, as on a company site', () => {
  it('gives an address to the people of the site, and to the single e-mails it names', async () => {
    const config = locked.s.config;
    for (const email of ['ana@company.example', 'Ana@Company.Example', 'agent@elsewhere.example', 'AGENT@Elsewhere.example']) {
      assert.ok(mayCreateAddress(config, email), email);
    }
    const ana = locked.account('ana@company.example');
    assert.equal(await createIdentity(locked.s, fullAccount(locked.s, ana.id)!, 'ana'), 'ana@company.example');
    const agent = locked.account('agent@elsewhere.example');
    assert.equal(await createIdentity(locked.s, fullAccount(locked.s, agent.id)!, 'agent'), 'agent@company.example');
  });

  it('refuses everyone else before the host is asked anything', async () => {
    const before = asked();
    // A domain counts only when it is the very one: no subdomain, no look-alike.
    for (const email of [
      'stranger@gmail.example',
      'ana@mail.company.example',
      'ana@notcompany.example',
      'ana@company.example.evil.example',
      'other@elsewhere.example',
    ]) {
      assert.equal(mayCreateAddress(locked.s.config, email), false, email);
      const account = locked.account(email);
      await assert.rejects(createIdentity(locked.s, fullAccount(locked.s, account.id)!, 'finance'), lockedOut);
      assert.equal(fullAccount(locked.s, account.id)!.ework_handle, null);
    }
    assert.deepEqual(asked(), before, 'neither a name check nor a registration');
  });

  it('signs in everyone, and sends a barred account straight on', async () => {
    assert.equal((await enter(locked, 'supplier@gmail.example', '/sent')).location, '/sent');
    assert.equal((await enter(locked, 'bia@company.example', '/sent')).location, '/welcome?next=%2Fsent');
  });

  it('tells a barred person why, in their language, and creates nothing', async () => {
    const before = asked();
    const { jar } = await enter(locked, 'stranger2@gmail.example');

    const welcome = await page(locked, jar, '/welcome?next=/sent');
    assert.equal(welcome.status, 200);
    assert.ok(welcome.text.includes(RULE_EN), 'why');
    assert.match(welcome.text, /You signed in as stranger2@gmail\.example\./);
    assert.match(welcome.text, /If you have an e-mail ending in @company\.example, sign out and sign in with it to choose your address\./);
    assert.match(welcome.text, /href="\/sent"[^>]*>Continue</, 'and the way on');
    assert.match(welcome.text, /action="\/logout"/);
    assert.doesNotMatch(welcome.text, /action="\/welcome"/, 'no form to choose a name');

    const check = await json(await locked.request('/welcome/check?name=finance', { headers: { cookie: jar.header() } }));
    assert.deepEqual(check, { state: 'locked', handle: null, message: RULE_EN }, 'not even whether finance@ is taken');

    const refused = await postForm(locked, '/welcome', jar, { name: 'finance', next: '/sent' });
    assert.equal(refused.status, 403);
    assert.ok((await refused.text()).includes(RULE_EN));
    const account = locked.s.db.get<{ id: string }>(`SELECT id FROM accounts WHERE email = 'stranger2@gmail.example'`)!;
    assert.equal(fullAccount(locked.s, account.id)!.ework_handle, null);
    assert.deepEqual(asked(), before, 'the host heard nothing of it');

    // Where the address would be offered, nothing offers it.
    assert.doesNotMatch((await page(locked, jar, '/inbox')).text, /href="\/welcome"/);
    const settings = await page(locked, jar, '/settings');
    assert.ok(settings.text.includes(RULE_EN));
    assert.doesNotMatch(settings.text, /href="\/welcome"/);

    // The same in Portuguese.
    assert.equal(jar.take(await locked.request('/inbox?lang=pt', { headers: { cookie: jar.header() }, redirect: 'manual' })).status, 303);
    const pt = await page(locked, jar, '/welcome');
    assert.ok(pt.text.includes(RULE_PT));
    assert.match(pt.text, /Você entrou como stranger2@gmail\.example\./);
    assert.match(pt.text, /Se você tem um e-mail terminado em @company\.example, saia e entre com ele para escolher o seu endereço\./);
    assert.ok((await page(locked, jar, '/settings')).text.includes(RULE_PT));
    const ptCheck = await json(await locked.request('/welcome/check?name=finance', { headers: { cookie: jar.header() } }));
    assert.equal(ptCheck.message, RULE_PT);
  });

  it('still offers the address to the people of the site', async () => {
    const { jar } = await enter(locked, 'carla@company.example');
    assert.match((await page(locked, jar, '/welcome')).text, /action="\/welcome"/);
    assert.match((await page(locked, jar, '/inbox')).text, /href="\/welcome"/);
    const made = await postForm(locked, '/welcome', jar, { name: 'carla' });
    assert.equal(made.status, 303);
  });

  it('says so in the e-mail when the e-work app asks to enter with a barred account', async () => {
    const ask = (email: string) => {
      const device = { id: `dev-android-${randomBytes(4).toString('hex')}-${randomBytes(4).toString('hex')}`, key: Keypair.generate().publicEd() };
      return locked.request('/v1/custody/devices', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.9.0.1' },
        body: JSON.stringify({ email, device }),
      });
    };
    locked.account('phone.user@gmail.example');
    locked.account('dora@company.example');
    for (const email of ['phone.user@gmail.example', 'dora@company.example']) {
      const res = await ask(email);
      assert.equal(res.status, 202, 'the same answer for every account');
      assert.deepEqual(await json(res), { expiresIn: 900 });
    }
    await locked.settle();

    const barred = locked.mailer.last('phone.user@gmail.example')!;
    assert.equal(barred.subject, 'Your e-work account has no address');
    assert.ok(barred.text.includes(RULE_EN));
    assert.doesNotMatch(barred.text, /\/welcome/, 'no way to an address it cannot have');
    assert.doesNotMatch(barred.text, /^\d{6}$/m);

    const allowed = locked.mailer.last('dora@company.example')!;
    assert.equal(allowed.subject, 'Your e-work account has no address yet');
    assert.match(allowed.text, /^http:\/\/poc\.test\/welcome$/m, 'someone of the site is sent to create it');
  });

  it('says it in the docs, for the people and agents that read them', async () => {
    const docs = await (await locked.request('/docs')).text();
    assert.ok(docs.includes(`${RULE_EN} Everyone else keeps using e-work with their e-mail.`));
    const llms = await (await locked.request('/llms.txt')).text();
    assert.ok(llms.includes(`${RULE_EN} Other accounts have none, and use e-work with their e-mail.`));
  });
});

describe('the sentence of the lock', () => {
  const site = (lock: AddressLock | null): Config => ({ ...locked.s.config, addressLock: lock });

  it('lists several domains as the reader says them', () => {
    const config = site({ domains: ['company.example', 'other.example'], exceptions: [] });
    assert.equal(lockEndings(config, 'en'), '@company.example or @other.example');
    assert.equal(
      lockRule(config, 'en'),
      'Addresses @company.example are only for people who sign in with an e-mail ending in @company.example or @other.example.',
    );
    assert.equal(
      lockRule(config, 'pt'),
      'Os endereços @company.example são só para quem entra com um e-mail terminado em @company.example ou @other.example.',
    );
  });

  it('names no domain when the site lets in single e-mails alone', () => {
    const config = site({ domains: [], exceptions: ['boss@anywhere.example'] });
    assert.ok(mayCreateAddress(config, 'boss@anywhere.example'));
    assert.equal(mayCreateAddress(config, 'ana@company.example'), false, 'not even the address domain itself');
    assert.equal(lockEndings(config, 'en'), null);
    assert.equal(lockRule(config, 'en'), 'Addresses @company.example are only for the accounts this site allows.');
    assert.equal(lockRule(config, 'pt'), 'Os endereços @company.example são só para as contas que este site autoriza.');
  });

  it('is not there when anyone may create an address', () => {
    assert.equal(lockRule(site(null), 'en'), null);
    assert.equal(lockEndings(site(null), 'pt'), null);
  });
});
