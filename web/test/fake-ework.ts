// A fake e-work host for tests. It implements just what an issuer touches
// (discovery, register, session, Consent/knock, Consent/list, Offer/send,
// Entry/list) and VERIFIES every signature the way the protocol requires, so a
// test that passes here means the bridge signs what a real host would accept.
// It also keeps what each side sees apart, as the reference host does: what
// the recipient writes reaches the issuer only as far as the status level lets.
// For custody (ADR-0035), it replaces an identity document only with a higher
// `seq`, signs out a device that left it, and serves the two public documents
// a device reads: by `did`, and by the key of a device.

import { createPublicKey, randomBytes, verify } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { canonical, contentDigest, contentHash, stripProofs } from '../src/ework/crypto.ts';

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function publicKey(ed: string) {
  const raw = Buffer.from(ed.replace(/^ed25519:/, ''), 'base64');
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: 'der', type: 'spki' });
}

function verifyValue(value: Record<string, unknown>, proof: { key: string; sig: string }): boolean {
  return verify(null, Buffer.from(canonical(stripProofs(value))), publicKey(proof.key), Buffer.from(proof.sig, 'base64'));
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/**
 * The key a `did:key` stands for (multicodec 0xed 0x01, base58btc), as
 * `decode_did_key` reads it: the reference host checks a document's proof
 * against this key, whatever the proof's own `key` field says.
 */
function rootKeyOf(did: unknown): string | null {
  const match = typeof did === 'string' ? /^did:key:z([1-9A-HJ-NP-Za-km-z]+)$/.exec(did) : null;
  if (!match) return null;
  let n = 0n;
  for (const char of match[1]) n = n * 58n + BigInt(B58.indexOf(char));
  const bytes: number[] = [];
  for (; n > 0n; n /= 256n) bytes.unshift(Number(n % 256n));
  const raw = Buffer.from(bytes);
  return raw.length === 34 && raw[0] === 0xed && raw[1] === 0x01 ? `ed25519:${raw.subarray(2).toString('base64')}` : null;
}

// What the issuer of a task gets of what its recipient writes, as the reference
// host decides it (`add_entry` and `status_efetivo` in impl/ework-host): the
// lower of the relationship's level and the task's (EW-RFC 0007 §6), and a
// comment only when declared for the relationship at `full` (EW-RFC 0015 §5.1).
const LEVELS = ['none', 'receipt', 'milestones', 'full'];
const rank = (level: unknown) => (LEVELS.indexOf(String(level)) < 0 ? 1 : LEVELS.indexOf(String(level)));
const effective = (relation: unknown, task: unknown) =>
  LEVELS[Math.min(rank(relation ?? 'receipt'), typeof task === 'string' ? rank(task) : LEVELS.length - 1)];
const MILESTONES = ['accept', 'decline', 'complete', 'fail', 'cancel', 'confirm', 'contest'];
function reachesIssuer(level: string, action: string | undefined, audience: unknown): boolean {
  if (!action) return audience === 'relation' && level === 'full';
  if (action === 'harden') return true;
  if (level === 'receipt') return action === 'accept' || action === 'decline';
  if (level === 'milestones') return MILESTONES.includes(action);
  return level === 'full';
}

export interface FakeEntry {
  uid: string;
  task: string;
  author: string;
  /** The device that signed it, when the test says (EW-RFC 0015 §2). */
  authorKey?: string;
  actorClass: string;
  message: string;
  action?: { type: string };
  sentAt: string;
  /** What its author knew when writing, by uid and by hash (EW-RFC 0015 §1 and §6). */
  after?: Array<{ entry: string; hash: string }>;
}

export interface FakeHost {
  base: string;
  /** Tasks in each identity's box, by handle. */
  boxes: Map<string, Array<Record<string, any>>>;
  entriesOf(uid: string): FakeEntry[];
  knocks: Array<{ from: string; to: string[]; body: Record<string, any> }>;
  offers: Map<string, { to: string; task: Record<string, any> }>;
  refuseKnocksTo: Set<string>;
  /**
   * How registration behaves, to reproduce what the reference host answers.
   * `calls` counts new identities, the only ones that spend the hourly limit;
   * `updates` counts documents of identities that exist, and `failUpdates`
   * makes the host fail on them. `checks` counts the questions whether a name
   * is free.
   */
  registration: { calls: number; checks: number; checkEndpoint: boolean; overRate: boolean; updates: number; failUpdates: boolean };
  /** The identity document the host holds now, by `did`. */
  identity(did: string): Record<string, any> | undefined;
  /** Someone outside this host grants the gateway, at a status level (the reference host's default is `milestones`). */
  grant(handle: string, statusPolicy?: string): string;
  /**
   * That someone writes on the task. Only what the level lets out reaches the issuer.
   * With `author` and `authorKey`, an identity of this host writes from a device
   * of its own outside this app, as the native app joined through custody does.
   * `afterHash` is the hash its author took of the entry before: the reference
   * host shows each side its own copy of an entry, so the copy the author
   * hashed need not be the reader's.
   */
  addEntry(
    uid: string,
    input: {
      action?: string;
      message?: string;
      actorClass?: string;
      audience?: 'personal' | 'relation';
      sentAt?: string;
      author?: string;
      authorKey?: string;
      afterHash?: string;
    },
  ): void;
  /**
   * Lists a task's entries in another order from now on. The reference host
   * orders them by a counter of each identity and prefers the reader's own
   * copy, so an old entry can come back further down the list.
   */
  reorder(uid: string, order: (list: FakeEntry[]) => FakeEntry[]): void;
  close(): Promise<void>;
}

interface FakeConsent {
  uid: string;
  issuerDid: string;
  /** The recipient's address, and their identity when it lives on this host. */
  handle: string;
  grantorDid?: string;
  state: string;
  alias: string;
  statusPolicy: string;
}

export async function startFakeEwork(addressDomain: string): Promise<FakeHost> {
  const app = new Hono();
  const identities = new Map<string, Record<string, any>>();
  const nonces = new Set<string>();
  /** Open sessions: whose, and which device opened them. */
  const tokens = new Map<string, { did: string; device: string }>();
  const byHandle = new Map<string, string>();
  const quarantine = new Map<string, Array<Record<string, any>>>();
  const boxes = new Map<string, Array<Record<string, any>>>();
  const taskParties = new Map<string, { issuerDid: string; recipientDid: string }>();
  const knocks: FakeHost['knocks'] = [];
  const consents: FakeConsent[] = [];
  const offers: FakeHost['offers'] = new Map();
  // One history per task, and the entries its issuer does not get: the
  // reference host keeps a copy per side, and this is the same view.
  const entries = new Map<string, FakeEntry[]>();
  const hiddenFromIssuer = new Set<string>();
  const taskIssuer = new Map<string, string>();
  const taskConsent = new Map<string, FakeConsent>();
  const levelOf = (uid: string) => effective(taskConsent.get(uid)?.statusPolicy, offers.get(uid)?.task['ework:statusSharing']);
  const orders = new Map<string, (list: FakeEntry[]) => FakeEntry[]>();
  const view = (uid: string, did: string) =>
    (orders.get(uid) ?? ((list: FakeEntry[]) => list))(entries.get(uid) ?? []).filter(
      (e) => taskIssuer.get(uid) !== did || !hiddenFromIssuer.has(e.uid),
    );
  // When each entry arrived, which Entry/list adds as `_recebidoEm`.
  const receivedAt = new Map<string, string>();
  // What Entry/list answers, as the reference host builds it (`entries_of` and
  // `entries_with_hash` in impl/ework-host/src/api.rs): `_recebidoEm` is added
  // first and `_hash` is computed after, over the entry with it. That hash is
  // not the one clients chain on in `after`, which leaves out what a host adds.
  const listed = (e: FakeEntry) => {
    const item: Record<string, unknown> = { ...e, _recebidoEm: receivedAt.get(e.uid) ?? e.sentAt };
    return { ...item, _hash: contentHash(item) };
  };
  const refuseKnocksTo = new Set<string>();
  const registration = { calls: 0, checks: 0, checkEndpoint: true, overRate: false, updates: 0, failUpdates: false };
  let base = '';
  const notFound = { error: 'unknown-recipient', message: 'não encontrado' };

  app.get('/.well-known/ework', (c) => c.json({ ewp: '0.1', clientApi: `${base}/ework/v1`, addressDomain }));

  // The two public identity documents of the reference host (`identity_document`
  // and `device_document` in impl/ework-host/src/api.rs): by `did`, for whoever
  // already knows it, and by the key of a device, for the device waiting to be
  // added, which does not know the `did` yet.
  app.get('/.well-known/ework/identities/:did', (c) => {
    const did = c.req.param('did');
    const document = identities.get(did);
    return document ? c.json({ id: did, seq: document.seq ?? 1, document }) : c.json(notFound, 404);
  });

  app.get('/.well-known/ework/devices/:key', (c) => {
    const key = c.req.param('key');
    for (const [did, document] of identities) {
      if (document.devices?.some((d: Record<string, string>) => d.key === key)) return c.json({ id: did, document });
    }
    return c.json(notFound, 404);
  });

  // The reference host's answers, word for word: free or taken and nothing
  // else, and every refused registration as HTTP 400 `malformed` with a sentence.
  app.get('/ework/v1/signup/check/:name', (c) => {
    registration.checks++;
    if (!registration.checkEndpoint) return c.json({ error: 'not-found' }, 404);
    const name = c.req.param('name');
    const handle = `${name.toLowerCase()}@${addressDomain}`;
    const valid = name.length >= 3 && name.length <= 32 && /^[A-Za-z0-9._-]+$/.test(name);
    return c.json({ handle, available: valid && !byHandle.has(handle), valid });
  });

  // As the reference host's `register` answers since e-work#368: the document
  // is read and checked first, because the sign-up limit depends on what it
  // is. A new identity spends it; a document of one that exists, re-signed by
  // its root, does not, and replaces the last one only with a higher `seq`
  // (EW-RFC 0003 §2). The exact same document again is a send that worked
  // coming back, and passes. A device that left the document is signed out.
  app.post('/ework/v1/register', async (c) => {
    const { document } = (await c.req.json()) as { document: Record<string, any> };
    const malformed = (message: string) => c.json({ error: 'malformed', message, retryable: false }, 400);
    // `IdentityDocument::verify`, in its order and words.
    if (!document?.proof) return malformed('documento sem prova');
    if (document.proof.by !== document.id) return malformed('documento assinado por chave que não é a raiz declarada');
    const ids = (document.devices ?? []).map((d: Record<string, string>) => d.id);
    const twice = ids.find((id: string, i: number) => ids.indexOf(id) !== i);
    if (twice) return malformed(`documento com dois dispositivos de id ${twice}`);
    const root = rootKeyOf(document.id);
    if (!root || !verifyValue(document, { key: root, sig: String(document.proof.sig) })) {
      return malformed(`assinatura inválida para ${document.proof.by}`);
    }
    const handle = String(document.handles?.[0] ?? '').toLowerCase();
    const previous = identities.get(document.id);
    if (previous) {
      registration.updates++;
      if (registration.failUpdates) return c.json({ error: 'server-error', message: 'o banco não respondeu', retryable: true }, 500);
      const repeated = canonical(document) === canonical(previous);
      if (document.seq <= previous.seq && !repeated) {
        return malformed(
          `o documento traz seq ${document.seq}, e o último aceito tem ${previous.seq}: só um documento mais novo substitui o anterior`,
        );
      }
      if (byHandle.has(handle) && byHandle.get(handle) !== document.id) return malformed(`o endereço ${handle} já pertence a outra identidade`);
      identities.set(document.id, document);
      // `revogar_sessoes_de_quem_saiu`: by device id, as the reference host does.
      for (const [token, session] of tokens) {
        if (session.did === document.id && !ids.includes(session.device)) tokens.delete(token);
      }
      return c.json({ ok: true, handle, did: document.id });
    }
    registration.calls++;
    if (registration.overRate) {
      return c.json(
        { error: 'over-rate', message: 'limite de taxa atingido; tente de novo em 1500s', retryable: true, retryAfter: 1500 },
        429,
      );
    }
    if (byHandle.has(handle)) return malformed(`o endereço ${handle} já pertence a outra identidade`);
    identities.set(document.id, document);
    byHandle.set(handle, document.id);
    return c.json({ ok: true, handle, did: document.id });
  });

  app.post('/ework/v1/session/challenge', (c) => {
    const nonce = randomBytes(12).toString('hex');
    nonces.add(nonce);
    return c.json({ nonce, now: Math.floor(Date.now() / 1000) });
  });

  app.post('/ework/v1/session', async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    const { did, device } = JSON.parse(raw.toString()) as { did: string; device: string };
    const key = identities.get(did)?.devices?.find((d: Record<string, string>) => d.id === device)?.key;
    const params = (c.req.header('signature-input') ?? '').replace(/^ework=/, '');
    const nonce = /nonce="([^"]+)"/.exec(params)?.[1] ?? '';
    const signature = /^ework=:(.+):$/.exec(c.req.header('signature') ?? '')?.[1] ?? '';
    const digest = c.req.header('content-digest') ?? '';
    const signed = [
      `"@method": POST`,
      `"@target-uri": ${base}/ework/v1/session`,
      `"content-digest": ${digest}`,
      `"content-type": ${c.req.header('content-type')}`,
      `"@signature-params": ${params}`,
    ].join('\n');
    const ok =
      key &&
      nonces.delete(nonce) &&
      digest === contentDigest(raw) &&
      params.includes(`keyid="${device}"`) &&
      verify(null, Buffer.from(signed), publicKey(key), Buffer.from(signature, 'base64'));
    if (!ok) return c.json({ error: 'invalid-signature', message: 'session' }, 401);
    const token = randomBytes(16).toString('hex');
    tokens.set(token, { did, device });
    return c.json({ token });
  });

  app.post('/ework/v1/rpc', async (c) => {
    const did = tokens.get((c.req.header('authorization') ?? '').replace(/^Bearer /, ''))?.did;
    if (!did) return c.json({ error: 'unauthorized' }, 401);
    const { calls } = (await c.req.json()) as { calls: Array<[string, Record<string, any>, string]> };
    const handle = (method: string, args: Record<string, any>): Record<string, any> => {
      if (method === 'Consent/knock') {
        const envelope = args.envelope as Record<string, any>;
        const proof = envelope.proofs?.[0];
        if (!proof || proof.by !== did || !verifyValue(envelope, proof)) return { error: 'invalid-signature', message: 'knock' };
        if (envelope.type !== 'consent.request') return { error: 'malformed', message: 'type' };
        if (refuseKnocksTo.has(envelope.to[0])) return { error: 'not-found', message: 'no such address' };
        knocks.push({ from: envelope.from, to: envelope.to, body: envelope.body });
        const target = byHandle.get(String(envelope.to[0]).toLowerCase());
        if (target) {
          const list = quarantine.get(target) ?? [];
          list.push({ id: randomBytes(6).toString('hex'), issuer: envelope.from, created: new Date().toISOString(), request: envelope });
          quarantine.set(target, list);
        }
        return { sent: true, response: { queued: 'quarantine' } };
      }
      if (method === 'Quarantine/list') return { list: quarantine.get(did) ?? [] };
      if (method === 'Consent/grant') {
        const list = quarantine.get(did) ?? [];
        const item = list.find((q) => q.id === args.id);
        if (!item) return { error: 'not-found', message: 'no such request' };
        quarantine.set(did, list.filter((q) => q !== item));
        const issuerDid = byHandle.get(String(item.issuer).toLowerCase())!;
        const handle = String(identities.get(did)!.handles[0]).toLowerCase();
        const alias = `k${randomBytes(4).toString('hex')}@${addressDomain}`;
        const statusPolicy = typeof args.statusPolicy === 'string' ? args.statusPolicy : 'milestones';
        consents.push({ uid: randomBytes(6).toString('hex'), issuerDid, handle, grantorDid: did, state: 'granted', alias, statusPolicy });
        return { consent: { state: 'granted', alias, statusPolicy }, alias };
      }
      if (method === 'Consent/list') {
        // Both sides of each relationship, as the reference host lists them:
        // `issuer` for the one who sends, `recipient` for the one who granted.
        const handleOf = (x: string) => String(identities.get(x)?.handles?.[0] ?? '').toLowerCase();
        return {
          list: consents.flatMap((x) => [
            ...(x.issuerDid === did
              ? [{ uid: x.uid, state: x.state, alias: x.alias, issuer: x.handle, statusPolicy: x.statusPolicy, role: 'issuer' }]
              : []),
            ...(x.grantorDid === did
              ? [{ uid: x.uid, state: x.state, alias: x.alias, issuer: handleOf(x.issuerDid), statusPolicy: x.statusPolicy, role: 'recipient' }]
              : []),
          ]),
        };
      }
      if (method === 'Consent/revise') {
        // Revising belongs to whoever granted (EW-RFC 0007 §4.1), and the level has no ceiling.
        const consent = consents.find((x) => x.uid === args.uid && x.grantorDid === did && x.state === 'granted');
        if (!consent) return { error: 'unauthorized', message: 'só quem concedeu revê o combinado' };
        if (args.statusPolicy !== undefined) {
          if (!LEVELS.includes(args.statusPolicy)) return { error: 'server-error', message: `nível de status desconhecido: ${args.statusPolicy}` };
          consent.statusPolicy = args.statusPolicy;
        }
        return { consent: { uid: consent.uid, state: consent.state, alias: consent.alias, statusPolicy: consent.statusPolicy } };
      }
      if (method === 'Offer/send') {
        if (!consents.some((x) => x.issuerDid === did && x.alias === args.to && x.state === 'granted')) {
          return { error: 'no-consent', message: 'that address did not grant you' };
        }
        offers.set(args.task.uid, { to: args.to, task: args.task });
        if (!entries.has(args.task.uid)) entries.set(args.task.uid, []);
        const consent = consents.find((x) => x.alias === args.to)!;
        taskIssuer.set(args.task.uid, did);
        taskConsent.set(args.task.uid, consent);
        const recipientDid = byHandle.get(consent.handle);
        if (recipientDid) {
          const box = boxes.get(consent.handle) ?? [];
          const issuerHandle = String(identities.get(did)!.handles[0]);
          box.push({ ...args.task, 'ework:origin': { issuer: issuerHandle, offeredAt: new Date().toISOString() } });
          boxes.set(consent.handle, box);
          taskParties.set(args.task.uid, { issuerDid: did, recipientDid });
        }
        return { sent: true, to: args.to, response: { queued: 'inbox', task: args.task.uid } };
      }
      if (method === 'Task/get') {
        const handle = String(identities.get(did)!.handles[0]).toLowerCase();
        return { list: boxes.get(handle) ?? [] };
      }
      if (method === 'Entry/add') {
        const entry = args.entry as Record<string, any>;
        const parties = taskParties.get(entry.task);
        if (!parties || (parties.issuerDid !== did && parties.recipientDid !== did)) return { error: 'not-found', message: 'task' };
        const device = identities.get(did)?.devices?.find((d: Record<string, string>) => d.id === entry.authorKey);
        if (entry.author !== did || !device || device.actorClass !== entry.actorClass) return { error: 'forbidden', message: 'author or class' };
        if (entry.proof?.key !== device.key || !verifyValue(entry, entry.proof)) return { error: 'invalid-signature', message: 'entry' };
        // The audience of a comment, while there is no group (EW-RFC 0015 §5.1).
        const audience = args.audience ?? null;
        if (audience !== null && audience !== 'personal' && audience !== 'relation') {
          return { error: 'server-error', message: `público desconhecido: ${JSON.stringify(audience)}` };
        }
        const fromRecipient = parties.recipientDid === did && parties.issuerDid !== did;
        const level = levelOf(entry.task);
        if (fromRecipient && !entry.action && audience === 'relation' && level !== 'full') {
          return { error: 'server-error', message: `esta relação conta a quem mandou só até \`${level}\`, e comentário só sai em \`full\`` };
        }
        // The writer's host refuses an action the task's policy wants a reason
        // for (EW-RFC 0014 §3, `*` for every action), in the reference host's
        // own words (`impl/ework-host/src/api.rs`). That host composes the
        // published policy with the writer's private one; nobody here has one.
        const required = offers.get(entry.task)?.task?.['ework:execution']?.messageRequired;
        const type = entry.action?.type;
        if (type && Array.isArray(required) && (required.includes('*') || required.includes(type)) && !String(entry.message ?? '').trim()) {
          return { error: 'server-error', message: `a política desta tarefa exige justificativa para a ação '${type}'` };
        }
        // Each side chains on what it can see.
        const last = view(entry.task, did).at(-1);
        const expected = last ? contentHash(Object.fromEntries(Object.entries(last).filter(([k]) => !k.startsWith('_')))) : null;
        if ((expected ?? null) !== (entry.after?.[0]?.hash ?? null)) return { error: 'chain', message: 'entry does not follow the last one' };
        const list = entries.get(entry.task) ?? [];
        list.push(entry as FakeEntry);
        entries.set(entry.task, list);
        receivedAt.set(entry.uid, new Date().toISOString());
        if (fromRecipient && !reachesIssuer(level, entry.action?.type, audience)) hiddenFromIssuer.add(entry.uid);
        return { created: entry };
      }
      if (method === 'Entry/list') return { list: view(args.task, did).map(listed) };
      return { error: 'unknown-method', message: method };
    };
    return c.json({ responses: calls.map(([method, args, id]) => [method, handle(method, args), id]) });
  });

  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    base,
    boxes,
    entriesOf: (uid) => entries.get(uid) ?? [],
    knocks,
    offers,
    refuseKnocksTo,
    registration,
    identity: (did) => identities.get(did),
    grant(handle, statusPolicy = 'milestones') {
      const issuerDid = [...identities.keys()][0];
      const alias = `k${randomBytes(4).toString('hex')}@${addressDomain}`;
      consents.push({ uid: randomBytes(6).toString('hex'), issuerDid, handle, state: 'granted', alias, statusPolicy });
      return alias;
    },
    addEntry(uid, input) {
      // Their host refuses a comment for the relationship below `full`, as this one does.
      const level = levelOf(uid);
      if (!input.action && input.audience === 'relation' && level !== 'full') {
        throw new Error(`the relationship is at ${level}: a comment for it would be refused`);
      }
      // It chains on the last entry, as a client does (EW-RFC 0015 §6).
      const last = entries.get(uid)!.at(-1);
      const entry: FakeEntry = {
        uid: randomBytes(8).toString('hex'),
        task: uid,
        author: input.author ?? 'did:key:zRecipient',
        ...(input.authorKey ? { authorKey: input.authorKey } : {}),
        actorClass: input.actorClass ?? 'human',
        message: input.message ?? '',
        ...(input.action ? { action: { type: input.action } } : {}),
        sentAt: input.sentAt ?? new Date().toISOString(),
        ...(last
          ? {
              after: [
                {
                  entry: last.uid,
                  hash: input.afterHash ?? contentHash(Object.fromEntries(Object.entries(last).filter(([k]) => !k.startsWith('_')))),
                },
              ],
            }
          : {}),
      };
      receivedAt.set(entry.uid, new Date().toISOString());
      entries.get(uid)!.push(entry);
      if (!reachesIssuer(level, input.action, input.audience)) hiddenFromIssuer.add(entry.uid);
    },
    reorder(uid, order) {
      orders.set(uid, order);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
