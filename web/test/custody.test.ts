// Entering the e-work app with e-mail and code (custody, ADR-0035 in the e-work
// repository): this app keeps the root, checks a code sent to the account's
// e-mail, and adds the device's key to the identity document on a fake host
// that checks the root's signature and the `seq` as the reference host does.

import assert from 'node:assert/strict';
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { AppPlatform } from '../src/custody.ts';
import { EworkClient } from '../src/ework/client.ts';
import { canonical, deviceDigits, Keypair, nowRfc3339, stripProofs } from '../src/ework/crypto.ts';
import { createIdentity, fullAccount } from '../src/identity.ts';
import { startFakeEwork, type FakeHost } from './fake-ework.ts';
import { harness, postForm, signIn, sleep, type Harness } from './helpers.ts';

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

// Every request comes from a network of its own, unless a test is about that limit.
let networks = 0;
const nextIp = () => {
  networks++;
  return `10.0.${Math.floor(networks / 250)}.${(networks % 250) + 1}`;
};

/** An id as the e-work app makes one (`device_id` in impl/ework-client): `dev-ios-0192a3b4-5c6d7e8f`. */
const deviceId = (kind: AppPlatform) => `dev-${kind}-${randomBytes(4).toString('hex')}-${randomBytes(4).toString('hex')}`;

/** A device of the e-work app, phone or computer: its key is born there, and only the public half leaves. */
function phone(kind: AppPlatform = 'android') {
  const keypair = Keypair.generate();
  return { keypair, id: deviceId(kind), key: keypair.publicEd() };
}
type Phone = ReturnType<typeof phone>;

const post = (path: string, body: unknown, ip = nextIp()) =>
  h.request(path, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: JSON.stringify(body) });
const ask = (email: string, device: Pick<Phone, 'id' | 'key'>, ip?: string) =>
  post('/v1/custody/devices', { email, device: { id: device.id, key: device.key } }, ip);
const confirm = (email: string, key: string, code: string, ip?: string) => post('/v1/custody/devices/confirm', { email, key, code }, ip);

/** The code in the last e-mail to this address. */
async function codeFor(email: string): Promise<string> {
  await h.settle();
  const match = h.mailer.last(email)?.text.match(/^(\d{6})$/m);
  if (!match) throw new Error(`no code mailed to ${email}`);
  return match[1];
}

const wrongCode = (code: string) => (code === '000000' ? '000001' : '000000');

/** Someone with an e-work address created here, whose root this app keeps. */
async function person(name: string) {
  const account = h.account(`${name}.custody@example.com`);
  await createIdentity(h.s, fullAccount(h.s, account.id)!, name);
  const full = fullAccount(h.s, account.id)!;
  return { ...account, did: full.ework_did!, handle: full.ework_handle!, root: Keypair.fromSecretB64(full.ework_secret!) };
}

/** Asks for a code for this device, reads it in the e-mail and hands it back. */
async function enter(who: { email: string }, device: Pick<Phone, 'id' | 'key'>): Promise<Response> {
  assert.equal((await ask(who.email, device)).status, 202);
  return confirm(who.email, device.key, await codeFor(who.email));
}

/** The digits of a key, worked out here from the rule, apart from the app's own code. */
function digitsOf(key: string): string[] {
  const hex = createHash('sha256').update(key).digest('hex');
  return [0, 1, 2].map((i) => String(Number.parseInt(hex.slice(i * 4, i * 4 + 4), 16) % 10000).padStart(4, '0'));
}

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** Whether the root signed the document, checked as a verifier would. */
function signedByRoot(document: Record<string, any>, root: Keypair): boolean {
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, root.publicBytes]), format: 'der', type: 'spki' });
  return (
    document.proof?.by === root.did() &&
    verify(null, Buffer.from(canonical(stripProofs(document))), key, Buffer.from(document.proof.sig, 'base64'))
  );
}

/** The device's own client: its id and its key, and nothing of the root. */
function deviceClient(who: { handle: string; did: string }, device: Phone): EworkClient {
  const profile = { handle: who.handle, did: who.did, secret: '', device: device.id, device_secret: device.keypair.secretB64() };
  return new EworkClient({ ...profile, actor_class: 'human' }, h.s.discover);
}

/** Runs `work` with console.warn kept in a list, for what the log says. */
async function warnings(work: () => Promise<void>): Promise<string[]> {
  const warn = console.warn;
  const lines: string[] = [];
  console.warn = (...args: unknown[]) => void lines.push(args.join(' '));
  try {
    await work();
  } finally {
    console.warn = warn;
  }
  return lines;
}

describe('entering the e-work app with e-mail and code', () => {
  it('answers the same whether the address has an account or not', async () => {
    const ana = await person('ana');
    const plain = h.account('plain.custody@example.com');
    const nobody = 'nobody.custody@example.com';
    const sent = h.mailer.sent.length;
    const [toNobody, toPlain, toAna] = [phone(), phone(), phone()];
    for (const [email, device] of [
      [nobody, toNobody],
      [plain.email, toPlain],
      [ana.email, toAna],
    ] as const) {
      const res = await ask(email, device);
      assert.equal(res.status, 202);
      assert.deepEqual(await json(res), { expiresIn: 900 });
    }
    await h.settle();
    const mails = h.mailer.sent.slice(sent);
    assert.deepEqual(mails.map((m) => m.to).sort(), [ana.email, plain.email].sort(), 'nothing goes to an address with no account');
    const explained = mails.find((m) => m.to === plain.email)!;
    assert.match(explained.text, /Your account has no e-work address yet/);
    assert.match(explained.text, /^http:\/\/poc\.test\/welcome$/m);
    assert.doesNotMatch(explained.text, /^\d{6}$/m, 'and no code: there is no identity for a device to enter');

    // Confirming answers the same too: a wrong code counts down alike everywhere.
    const bad = wrongCode(await codeFor(ana.email));
    const errors = [];
    for (const [email, device] of [
      [nobody, toNobody],
      [plain.email, toPlain],
      [ana.email, toAna],
    ] as const) {
      const res = await confirm(email, device.key, bad);
      assert.equal(res.status, 422);
      errors.push((await json(res)).error);
    }
    assert.deepEqual(errors[0], errors[2]);
    assert.deepEqual(errors[1], errors[2]);
    assert.equal(errors[2].code, 'code_invalid');
    assert.equal(errors[2].attemptsLeft, 4);

    // A device nobody asked a code for gets what a spent code gets.
    const never = phone().key;
    const gone = [await confirm(nobody, never, bad), await confirm(ana.email, never, bad)];
    assert.deepEqual(
      gone.map((res) => res.status),
      [410, 410],
    );
    assert.deepEqual((await json(gone[0])).error, (await json(gone[1])).error);
  });

  it('answers before the e-mail goes out', async () => {
    const bia = await person('bia');
    const send = h.mailer.send;
    h.mailer.send = async (mail) => {
      await sleep(800);
      return send.call(h.mailer, mail);
    };
    try {
      const started = performance.now();
      const res = await ask(bia.email, phone());
      assert.equal(res.status, 202);
      assert.ok(performance.now() - started < 400, 'the e-mail goes in the background, so an account does not make the answer slower');
    } finally {
      await h.settle();
      h.mailer.send = send;
    }
  });

  it('mails the code with the digits the device shows, what device it is, and a warning', async () => {
    const caio = await person('caio');
    const iphone = phone('ios');
    await ask(caio.email, iphone);
    await h.settle();
    const mail = h.mailer.last(caio.email)!;
    const digits = digitsOf(iphone.key).join(' ');
    assert.match(mail.text, new RegExp(`^${digits}$`, 'm'));
    assert.ok(mail.html.includes(digits));
    assert.match(mail.text, /to the e-work app as caio@partner\.example, on an iPhone or iPad\./);
    assert.match(mail.text, /Never give this code to anyone/);
    assert.match(mail.text, /It works for 15 minutes/);
    assert.match(mail.text, /http:\/\/poc\.test\/settings$/m);
    assert.match(mail.text, /^\d{6}$/m);
    assert.equal(mail.subject, 'Sign in to the e-work app as caio@partner.example');
    assert.doesNotMatch(mail.subject, /\d{6}/, 'the code is read next to the digits and the warning, not in a preview');

    // The rule of the reference client, on keys worked out apart (Python's hashlib).
    assert.deepEqual(deviceDigits('ed25519:AAAA'), ['2523', '0482', '2044']);
    assert.deepEqual(deviceDigits('ed25519:W6NXuUWAdjJNHeC6YlE/ADmt1nBOBViMyu+DH9MFd2k='), ['7791', '8762', '6976']);
    assert.deepEqual(deviceDigits(iphone.key), digitsOf(iphone.key));

    // In the person's language, and for an Android device.
    h.s.db.run(`UPDATE accounts SET locale = 'pt' WHERE id = :id`, { id: caio.id });
    await ask(caio.email, phone('android'));
    await h.settle();
    const pt = h.mailer.last(caio.email)!;
    assert.equal(pt.subject, 'Entrar no app do e-work como caio@partner.example');
    assert.match(pt.text, /em um aparelho Android\./);
    assert.match(pt.text, /Nunca passe este código a ninguém/);
  });

  it('takes a device of the desktop app, and names the computer in the e-mail and in Settings', async () => {
    const teo = await person('teo');
    const named: Array<[AppPlatform, RegExp]> = [
      ['macos', /, on a Mac\./],
      ['linux', /, on a Linux computer\./],
      ['windows', /, on a Windows computer\./],
    ];
    for (const [platform, inMail] of named) {
      assert.equal((await ask(teo.email, phone(platform))).status, 202, platform);
      await h.settle();
      assert.match(h.mailer.last(teo.email)!.text, inMail, platform);
    }
    h.s.db.run(`UPDATE accounts SET locale = 'pt' WHERE id = :id`, { id: teo.id });
    await ask(teo.email, phone('linux'));
    await h.settle();
    assert.match(h.mailer.last(teo.email)!.text, /, em um computador com Linux\./);

    // A computer enters like a phone, and Settings names it.
    const rui = await person('rui');
    const mac = phone('macos');
    assert.equal((await enter(rui, mac)).status, 200);
    assert.ok(fake.identity(rui.did)!.devices.some((d: Record<string, string>) => d.id === mac.id && d.key === mac.key));
    const jar = await signIn(h, rui.email);
    const html = await (await h.request('/settings', { headers: { cookie: jar.header() } })).text();
    assert.match(html, /<strong>Mac<\/strong>/);
    assert.ok(html.includes(mac.id));
  });

  it('counts wrong codes, refuses one that expired, and takes the right one once', async () => {
    const dani = await person('dani');
    const device = phone();
    await ask(dani.email, device);
    const code = await codeFor(dani.email);
    for (const left of [4, 3]) {
      const res = await confirm(dani.email, device.key, wrongCode(code));
      assert.equal(res.status, 422);
      const { error } = await json(res);
      assert.equal(error.code, 'code_invalid');
      assert.equal(error.attemptsLeft, left);
    }

    const late = phone();
    await ask(dani.email, late);
    const lateCode = await codeFor(dani.email);
    h.s.db.run(`UPDATE device_entries SET expires_at = :past WHERE device_key = :key`, { past: new Date(Date.now() - 1000).toISOString(), key: late.key });
    const expired = await confirm(dani.email, late.key, lateCode);
    assert.equal(expired.status, 410);
    assert.equal((await json(expired)).error.code, 'code_expired');

    // The right one, with a space, as copied from an e-mail.
    const ok = await confirm(dani.email, device.key, `${code.slice(0, 3)} ${code.slice(3)}`);
    assert.equal(ok.status, 200);
    assert.deepEqual(await json(ok), { did: dani.did, device: device.id });
    assert.equal((await confirm(dani.email, device.key, code)).status, 410, 'a code works once');
  });

  it('adds the device to the document on the host, one seq up, signed by the root', async () => {
    const eva = await person('eva');
    const before = structuredClone(fake.identity(eva.did)!);
    const device = phone();
    assert.equal((await enter(eva, device)).status, 200);
    const document = fake.identity(eva.did)!;
    assert.equal(document.seq, before.seq + 1);
    assert.deepEqual(document.devices.slice(0, -1), before.devices, 'the devices it had stay as they were');
    const added = document.devices.at(-1);
    assert.deepEqual(Object.keys(added).sort(), ['actorClass', 'addedAt', 'id', 'key']);
    assert.deepEqual([added.id, added.key, added.actorClass], [device.id, device.key, 'human']);
    assert.match(added.addedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.deepEqual([document.handles, document.hosts], [before.handles, before.hosts]);
    assert.ok(signedByRoot(document, eva.root), 'the proof is the root, over the document without it');

    // What the device reads on the host: the document with its key, found by the key.
    const byKey = await fetch(`${fake.base}/.well-known/ework/devices/${encodeURIComponent(device.key)}`);
    assert.deepEqual(await json(byKey), { id: eva.did, document });
    const byDid = await fetch(`${fake.base}/.well-known/ework/identities/${encodeURIComponent(eva.did)}`);
    assert.deepEqual(await json(byDid), { id: eva.did, seq: document.seq, document });
  });

  it('lets the device open its own session on the host, with its own key', async () => {
    const fabi = await person('fabi');
    const device = phone('ios');
    assert.equal((await enter(fabi, device)).status, 200);
    assert.ok(Array.isArray((await deviceClient(fabi, device).call('Task/get', {})).list));
    await assert.rejects(deviceClient(fabi, phone()).call('Task/get', {}), /invalid-signature/, 'a key that was not added opens nothing');
  });

  it('refuses a key or an id the identity already has, and takes the same device again as a repeat', async () => {
    const gabi = await person('gabi');
    const device = phone();
    assert.equal((await enter(gabi, device)).status, 200);
    const seq = fake.identity(gabi.did)!.seq;

    const sameKey = { id: deviceId('android'), key: device.key };
    const sameId = { id: device.id, key: phone().key };
    for (const twin of [sameKey, sameId]) {
      const res = await enter(gabi, twin);
      assert.equal(res.status, 409);
      assert.equal((await json(res)).error.code, 'device_taken');
    }
    // This app's own ids are not for the e-work app to ask for.
    const web = await ask(gabi.email, { id: 'dev-web', key: phone().key });
    assert.equal(web.status, 422);
    assert.equal((await json(web)).error.field, 'device.id');

    // The device that is in already, with a new code: a confirmation whose answer got lost.
    const repeat = await enter(gabi, device);
    assert.equal(repeat.status, 200);
    assert.deepEqual(await json(repeat), { did: gabi.did, device: device.id });
    assert.equal(fake.identity(gabi.did)!.seq, seq, 'nothing changed on the host');
  });

  it('limits requests per address and per network, and tries per code', async () => {
    // Per address: five an hour, and the sixth waits, for an address with no account too.
    const lone = 'limits.custody@example.com';
    for (let i = 0; i < 5; i++) assert.equal((await ask(lone, phone())).status, 202);
    const waited = await ask(lone, phone());
    assert.equal(waited.status, 429);
    const retry = Number(waited.headers.get('retry-after'));
    assert.ok(retry > 0 && retry <= 3600, `retry-after ${retry}`);
    const { error } = await json(waited);
    assert.equal(error.code, 'rate_limited');
    assert.equal(error.retryAfter, retry);

    // Per network: twenty an hour, whatever the address, and thirty tries to confirm.
    const crowded = '192.0.2.77';
    for (let i = 0; i < 20; i++) assert.equal((await ask(`n${i}.custody@example.com`, phone(), crowded)).status, 202);
    assert.equal((await ask('n20.custody@example.com', phone(), crowded)).status, 429);
    const busy = '192.0.2.78';
    for (let i = 0; i < 30; i++) assert.equal((await confirm(lone, phone().key, '123456', busy)).status, 410);
    assert.equal((await confirm(lone, phone().key, '123456', busy)).status, 429);

    // Per code: five tries, and after them not even the right code works.
    const hugo = await person('hugo');
    const device = phone();
    await ask(hugo.email, device);
    const code = await codeFor(hugo.email);
    const left = [];
    for (let i = 0; i < 5; i++) left.push((await json(await confirm(hugo.email, device.key, wrongCode(code)))).error.attemptsLeft);
    assert.deepEqual(left, [4, 3, 2, 1, 0]);
    assert.equal((await confirm(hugo.email, device.key, code)).status, 410);

    // These limits are their own: the address still signs in.
    assert.equal((await post('/v1/auth/email', { email: lone })).status, 202);
  });

  it('says which field is malformed, before counting anything', async () => {
    const good = phone();
    const email = 'fields.custody@example.com';
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ email: 'not an e-mail', device: { id: good.id, key: good.key } }, 'email'],
      [{ email, device: 'my phone' }, 'device'],
      [{ email, device: { id: `${good.id}-${'a'.repeat(40)}`, key: good.key } }, 'device.id'],
      [{ email, device: { id: 'dev-ios-ABCDEF01-23456789', key: good.key } }, 'device.id'],
      [{ email, device: { id: 'dev-agent', key: good.key } }, 'device.id'],
      [{ email, device: { id: good.id.replace('dev-android-', 'dev-fuchsia-'), key: good.key } }, 'device.id'],
      [{ email, device: { id: good.id, key: `ed25519:${randomBytes(31).toString('base64')}` } }, 'device.key'],
      [{ email, device: { id: good.id, key: good.key.replace('ed25519:', 'x25519:') } }, 'device.key'],
    ];
    const network = '192.0.2.90';
    for (const [body, field] of cases) {
      const res = await post('/v1/custody/devices', body, network);
      assert.equal(res.status, 422, field);
      assert.equal((await json(res)).error.field, field);
    }
    const confirmBad = await post('/v1/custody/devices/confirm', { email, key: 'ed25519:short', code: '123456' }, network);
    assert.equal((await json(confirmBad)).error.field, 'key');
    // None of them counted against the address.
    for (let i = 0; i < 5; i++) assert.equal((await ask(email, phone(), network)).status, 202);
  });

  it('takes the e-work address in place of the e-mail, and mails the code to the e-mail', async () => {
    const ines = await person('ines');
    const device = phone();
    const sent = h.mailer.sent.length;
    assert.equal((await ask(ines.handle, device)).status, 202);
    await h.settle();
    assert.deepEqual(
      h.mailer.sent.slice(sent).map((m) => m.to),
      [ines.email],
    );
    assert.equal((await confirm(ines.handle, device.key, await codeFor(ines.email))).status, 200);
  });

  it('keeps the code when the host does not take the document, and logs why', async () => {
    const joao = await person('joao');
    const device = phone();
    await ask(joao.email, device);
    const code = await codeFor(joao.email);
    fake.registration.failUpdates = true;
    const logged = await warnings(async () => {
      try {
        const res = await confirm(joao.email, device.key, code);
        assert.equal(res.status, 502);
        assert.equal((await json(res)).error.code, 'ework_error');
      } finally {
        fake.registration.failUpdates = false;
      }
    });
    assert.ok(
      logged.some((line) => line.includes('joao@partner.example') && line.includes('o banco não respondeu')),
      logged.join('\n'),
    );
    // Once the host takes documents again, the same code adds the device.
    assert.equal((await confirm(joao.email, device.key, code)).status, 200);
    assert.ok(fake.identity(joao.did)!.devices.some((d: Record<string, string>) => d.key === device.key));
  });
});

describe('devices in Settings', () => {
  it('lists the devices as the host has them, and removes one the e-work app added', async () => {
    const lia = await person('lia');
    const device = phone();
    assert.equal((await enter(lia, device)).status, 200);
    const client = deviceClient(lia, device);
    await client.call('Task/get', {});

    const jar = await signIn(h, lia.email);
    const page = async () => (await h.request('/settings', { headers: { cookie: jar.header() } })).text();
    const html = await page();
    assert.match(html, /This website/);
    assert.match(html, /Your agents and API keys/);
    assert.match(html, /Android device/);
    assert.ok(html.includes(`Key ${digitsOf(device.key).join(' ')}`));
    assert.deepEqual(
      [...html.matchAll(/action="\/settings\/devices\/([^"]+)\/remove"/g)].map((m) => m[1]),
      [device.id],
      'only the device that came in by e-mail can go',
    );

    const seq = fake.identity(lia.did)!.seq;
    const removed = jar.take(await postForm(h, `/settings/devices/${device.id}/remove`, jar, {}));
    assert.equal(removed.status, 303);
    assert.equal(removed.headers.get('location'), '/settings');
    const document = fake.identity(lia.did)!;
    assert.equal(document.seq, seq + 1);
    assert.deepEqual(
      document.devices.map((d: Record<string, string>) => d.id),
      ['dev-web', 'dev-agent'],
    );
    assert.ok(signedByRoot(document, lia.root));
    const after = await page();
    assert.match(after, /Device removed\. It is signed out\./);
    assert.ok(!after.includes(device.id));

    // The host signed the device out, and it does not get back in.
    await assert.rejects(client.call('Task/get', {}), /invalid-signature/);

    // This website and the agents keep their keys.
    assert.equal(jar.take(await postForm(h, '/settings/devices/dev-web/remove', jar, {})).status, 303);
    assert.match(await page(), /This website and your agents keep their keys/);
    assert.equal(fake.identity(lia.did)!.seq, seq + 1);
  });

  it('trusts only a document the root signed', async () => {
    const mara = await person('mara');
    const jar = await signIn(h, mara.email);
    // The host serves a device the root never signed in.
    fake.identity(mara.did)!.devices.push({ id: 'dev-android-planted', key: phone().key, actorClass: 'human', addedAt: nowRfc3339() });
    const logged = await warnings(async () => {
      const html = await (await h.request('/settings', { headers: { cookie: jar.header() } })).text();
      assert.match(html, /The e-work host did not say which devices you have/);
      assert.ok(!html.includes('dev-android-planted'));
      assert.equal((await enter(mara, phone())).status, 502, 'and nothing is signed on top of it');
    });
    assert.ok(logged.some((line) => line.includes('did not sign')), logged.join('\n'));
  });
});

describe('the fake host, like the reference one', () => {
  it('replaces an identity document only with a higher seq, and takes the same one again', async () => {
    const root = Keypair.generate();
    const signed = (seq: number, devices: Array<Record<string, string>>) => {
      const document: Record<string, unknown> = {
        id: root.did(),
        seq,
        handles: ['olga@partner.example'],
        hosts: [],
        devices,
        recoveryKeys: [],
        previousKeys: [],
        updatedAt: nowRfc3339(),
      };
      document.proof = root.signValue(document);
      return document;
    };
    const device = (id: string) => ({ id, key: Keypair.generate().publicEd(), actorClass: 'human', addedAt: '2026-11-06T00:00:00Z' });
    const register = async (document: Record<string, unknown>) => {
      const res = await fetch(`${fake.base}/ework/v1/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ document, kind: 'person' }),
      });
      return { status: res.status, body: await json(res) };
    };
    const [a, b] = [device('dev-a'), device('dev-b')];
    const first = signed(1, [a]);
    const calls = fake.registration.calls;
    assert.equal((await register(first)).status, 200);
    assert.equal((await register(first)).status, 200, 'the exact same document again passes');
    const sameSeq = await register(signed(1, [a, b]));
    assert.equal(sameSeq.status, 400);
    assert.equal(sameSeq.body.message, 'o documento traz seq 1, e o último aceito tem 1: só um documento mais novo substitui o anterior');
    assert.equal((await register(signed(2, [a, b]))).status, 200);
    assert.equal((await register(first)).status, 400, 'an older document, signed and all, does not bring the old state back');
    assert.equal(fake.registration.calls, calls + 1, 'only the new identity spent a registration');

    // The proof is checked against the key of the did, and two devices cannot share an id.
    const forged = stripProofs(signed(3, [a]));
    forged.proof = { ...Keypair.generate().signValue(forged), by: root.did() };
    assert.equal((await register(forged)).body.message, `assinatura inválida para ${root.did()}`);
    assert.equal((await register(signed(3, [a, { ...b, id: 'dev-a' }]))).body.message, 'documento com dois dispositivos de id dev-a');

    const byDid = await json(await fetch(`${fake.base}/.well-known/ework/identities/${encodeURIComponent(root.did())}`));
    assert.equal(byDid.seq, 2);
    assert.equal((await json(await fetch(`${fake.base}/.well-known/ework/devices/${encodeURIComponent(b.key)}`))).id, root.did());
    assert.equal((await fetch(`${fake.base}/.well-known/ework/devices/${encodeURIComponent(phone().key)}`)).status, 404);
    assert.equal((await fetch(`${fake.base}/.well-known/ework/identities/${encodeURIComponent(Keypair.generate().did())}`)).status, 404);
  });
});
