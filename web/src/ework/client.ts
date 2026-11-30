// A small e-work protocol client, enough for an issuer: discovery, identity
// registration, the device session, batched RPC, knocking (consent request),
// listing consents, offering tasks and reading their entries back. It mirrors
// the reference Python client (impl/ework-py in the e-work repository).

import { contentHash, EWP_VERSION, Keypair, nowRfc3339, signRequest, uuidv7 } from './crypto.ts';
import { timed } from './timing.ts';

export interface Discovery {
  ewp?: string;
  clientApi: string;
  addressDomain?: string;
  web?: string;
  [key: string]: unknown;
}

export type Discover = (domain: string) => Promise<Discovery | null>;

export interface BridgeProfile {
  handle: string;
  did: string;
  /** Root identity key, base64 seed. Signs envelopes such as knocks. */
  secret: string;
  device: string;
  /** Device key, base64 seed. Opens sessions and signs entries. */
  device_secret: string;
  /** The device's declared class (EW-RFC 0014 §1). Entries carry it. */
  actor_class?: 'human' | 'assisted' | 'autonomous' | 'system';
}

export class EworkError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export function baseUrl(domain: string): string {
  return domain.startsWith('localhost') || domain.startsWith('127.0.0.1') ? `http://${domain}` : `https://${domain}`;
}

/**
 * Discovery with a small cache (EW-RFC 0001 §3). `overrides` maps a domain to
 * a base URL, which tests use to point at a fake host.
 */
export function makeDiscovery(overrides: Record<string, string> = {}): Discover {
  const cache = new Map<string, { value: Discovery | null; until: number }>();
  return async (domain) => {
    const key = domain.toLowerCase();
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return hit.value;
    let value: Discovery | null = null;
    try {
      const res = await fetch(`${overrides[key] ?? baseUrl(key)}/.well-known/ework`, {
        signal: AbortSignal.timeout(6_000),
        redirect: 'error',
        headers: { accept: 'application/json' },
      });
      if (res.ok) {
        const doc = (await res.json()) as Discovery;
        if (doc && typeof doc.clientApi === 'string' && doc.clientApi.startsWith('http')) value = doc;
      }
    } catch {
      value = null;
    }
    // A host that exists is stable; a missing one may come up later.
    cache.set(key, { value, until: Date.now() + (value ? 86_400_000 : 600_000) });
    return value;
  };
}

type RpcResult = Record<string, any>;

export class EworkClient {
  readonly profile: BridgeProfile;
  private readonly discover: Discover;
  private token: string | null = null;
  private apiUrl: string | null = null;

  constructor(profile: BridgeProfile, discover: Discover) {
    this.profile = profile;
    this.discover = discover;
  }

  get handle(): string {
    return this.profile.handle;
  }

  get did(): string {
    return this.profile.did;
  }

  /**
   * Adds an entry to a task (EW-RFC 0015): a message, an action or both,
   * chained to the last entry this identity can see and signed by the device.
   *
   * `action` is a type (`accept`) or a whole action object (`{ type: 'complete', optionId: 'yes' }`).
   * `audience` says who a comment is for while the relationship has no group
   * (EW-RFC 0015 §5.1): `relation` directs it at the issuer, and the host only
   * lets it out at the `full` level; without it, a comment from whoever
   * received the task is a personal note. It goes in the call, not in the
   * signed entry, as a group would.
   */
  async addEntry(
    task: string,
    message: string,
    action?: string | Record<string, unknown>,
    audience?: 'personal' | 'relation',
  ): Promise<RpcResult> {
    const previous = ((await this.call('Entry/list', { task })).list ?? []) as RpcResult[];
    const last = previous.at(-1);
    const after = last
      ? [{ entry: last.uid, hash: contentHash(Object.fromEntries(Object.entries(last).filter(([key]) => !key.startsWith('_')))) }]
      : [];
    const entry: Record<string, unknown> = {
      '@type': 'Entry',
      uid: uuidv7(),
      task,
      author: this.profile.did,
      authorKey: this.profile.device,
      actorClass: this.profile.actor_class ?? 'human',
      message,
      after,
      sentAt: nowRfc3339(),
    };
    if (action) entry.action = typeof action === 'string' ? { type: action } : action;
    entry.proof = Keypair.fromSecretB64(this.profile.device_secret).signValue(entry);
    return this.call('Entry/add', audience ? { entry, audience } : { entry });
  }

  async api(): Promise<string> {
    if (this.apiUrl) return this.apiUrl;
    const domain = this.profile.handle.slice(this.profile.handle.lastIndexOf('@') + 1);
    const doc = await timed('discovery', () => this.discover(domain));
    if (!doc) throw new EworkError('no-discovery', `${domain} does not publish /.well-known/ework`);
    this.apiUrl = doc.clientApi.replace(/\/+$/, '');
    return this.apiUrl;
  }

  /** Challenge and response with the device key (EW-RFC 0004 §1). */
  async openSession(): Promise<void> {
    const api = await this.api();
    const challenge = (await timed('session challenge', async () =>
      (await fetch(`${api}/session/challenge`, { method: 'POST', signal: AbortSignal.timeout(15_000) })).json(),
    )) as {
      nonce: string;
      now?: number;
    };
    const target = `${api}/session`;
    const body = Buffer.from(JSON.stringify({ did: this.profile.did, device: this.profile.device }));
    const headers = signRequest(Keypair.fromSecretB64(this.profile.device_secret), {
      method: 'POST',
      target,
      body,
      contentType: 'application/json',
      nonce: challenge.nonce,
      keyId: this.profile.device,
      now: challenge.now,
    });
    const res = await timed('session open', () =>
      fetch(target, {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/json', ...headers },
        signal: AbortSignal.timeout(15_000),
      }),
    );
    const out = (await res.json()) as { token?: string; error?: string; message?: string };
    if (!out.token) throw new EworkError(out.error ?? 'session', out.message ?? `HTTP ${res.status}`);
    this.token = out.token;
  }

  /** Batched calls (EW-RFC 0004 §2). Item errors come back as `{error, message}`, not thrown. */
  async rpc(calls: Array<[string, Record<string, unknown>]>): Promise<RpcResult[]> {
    const api = await this.api();
    const payload = JSON.stringify({ calls: calls.map(([method, args], i) => [method, args, String(i)]) });
    const send = async () =>
      fetch(`${api}/rpc`, {
        method: 'POST',
        body: payload,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token ?? ''}` },
        signal: AbortSignal.timeout(30_000),
      });
    const label = `rpc ${calls.map(([method]) => method).join(',')}`;
    if (!this.token) await this.openSession();
    let res = await timed(label, send);
    if (res.status === 401) {
      await this.openSession();
      res = await timed(label, send);
    }
    if (!res.ok) throw new EworkError('http', `RPC answered HTTP ${res.status}`);
    const body = (await res.json()) as { responses: Array<[string, RpcResult, string]> };
    return body.responses.map((r) => r[1]);
  }

  async call(method: string, args: Record<string, unknown>): Promise<RpcResult> {
    const [result] = await this.rpc([[method, args]]);
    if (result && typeof result === 'object' && 'error' in result) {
      throw new EworkError(String(result.error), String(result.message ?? ''));
    }
    return result;
  }

  /** Consent request, the only envelope accepted without a prior relationship (EW-RFC 0007). */
  async knock(
    to: string,
    input: { name: string; purpose: string; sample?: string; maxUrgency?: string },
  ): Promise<RpcResult> {
    const body: Record<string, unknown> = {
      name: input.name,
      purpose: input.purpose,
      // Empty lists do not restrict their axis; zero is no monthly limit.
      scope: { purposes: [], payloadTypes: [], maxPerMonth: 0, maxUrgency: input.maxUrgency ?? 'high', recurringSeries: false },
    };
    if (input.sample) body.sample = input.sample;
    const envelope: Record<string, unknown> = {
      ewp: EWP_VERSION,
      id: uuidv7(),
      type: 'consent.request',
      from: this.profile.handle,
      to: [to],
      sentAt: nowRfc3339(),
      body,
    };
    envelope.proofs = [Keypair.fromSecretB64(this.profile.secret).signValue(envelope)];
    const [result] = await this.rpc([['Consent/knock', { envelope }]]);
    return result;
  }

  async consents(): Promise<RpcResult[]> {
    return ((await this.call('Consent/list', {})).list ?? []) as RpcResult[];
  }

  async offer(alias: string, task: Record<string, unknown>): Promise<RpcResult> {
    const [result] = await this.rpc([['Offer/send', { to: alias, task }]]);
    return result;
  }

  /** Entries of several tasks in one round trip. Missing or refused ones come back empty. */
  async entriesOf(uids: string[]): Promise<Map<string, RpcResult[]>> {
    const out = new Map<string, RpcResult[]>();
    if (uids.length === 0) return out;
    const results = await this.rpc(uids.map((uid) => ['Entry/list', { task: uid }]));
    uids.forEach((uid, i) => {
      const list = results[i]?.list;
      out.set(uid, Array.isArray(list) ? (list as RpcResult[]) : []);
    });
    return out;
  }

  /** Creates an identity on the handle's host (EW-RFC 0003), the way `Client.init` does. */
  static async register(
    handle: string,
    discover: Discover,
    options: { kind: 'org' | 'person'; actorClass: 'human' | 'assisted' | 'autonomous' | 'system' },
  ): Promise<BridgeProfile> {
    const domain = handle.slice(handle.lastIndexOf('@') + 1);
    const doc = await discover(domain);
    if (!doc) throw new EworkError('no-discovery', `${domain} does not publish /.well-known/ework`);
    const api = doc.clientApi.replace(/\/+$/, '');
    const identity = Keypair.generate();
    const device = Keypair.generate();
    const deviceId = `dev-${uuidv7().slice(-8)}`;
    const document: Record<string, unknown> = {
      id: identity.did(),
      seq: 1,
      handles: [handle],
      hosts: [{ handle, clientApi: api }],
      devices: [{ id: deviceId, key: device.publicEd(), actorClass: options.actorClass, addedAt: nowRfc3339() }],
      recoveryKeys: [],
      previousKeys: [],
      updatedAt: nowRfc3339(),
    };
    document.proof = identity.signValue(document);
    const res = await fetch(`${api}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ document, kind: options.kind }),
      signal: AbortSignal.timeout(30_000),
    });
    const out = (await res.json()) as Record<string, unknown>;
    if ('error' in out) throw new EworkError(String(out.error), String(out.message ?? ''));
    return { handle, did: identity.did(), secret: identity.secretB64(), device: deviceId, device_secret: device.secretB64() };
  }
}
