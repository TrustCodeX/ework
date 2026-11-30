// e-work protocol primitives, byte for byte the same as the reference
// implementation (ework-core in Rust, ework-py in Python): canonical JSON,
// Ed25519 identities as did:key, value proofs and request signatures
// (RFC 9421 as profiled by EW-RFC 0004 §1.1). test/ework-crypto.test.ts pins
// vectors produced by the Python library, so any drift fails the build.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto';

export const EWP_VERSION = '0.1';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function b58encode(data: Uint8Array): string {
  let n = 0n;
  for (const byte of data) n = n * 256n + BigInt(byte);
  let out = '';
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const byte of data) {
    if (byte !== 0) break;
    out = '1' + out;
  }
  return out;
}

/** Sorted keys, compact separators, raw UTF-8: the reference `canonical`. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
}

export function contentHash(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
}

export function stripProofs(value: Record<string, unknown>): Record<string, unknown> {
  const { proof: _proof, proofs: _proofs, ...rest } = value;
  return rest;
}

/** Seconds precision, `Z`: the reference `now_rfc3339`. */
export const nowRfc3339 = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

/** UUIDv7: time ordered, like the reference `new_uuid`. */
export function uuidv7(): string {
  const bytes = randomBytes(16);
  const ms = BigInt(Date.now());
  for (let i = 0; i < 6; i++) bytes[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export class Keypair {
  readonly privateKey: KeyObject;
  readonly publicBytes: Buffer;

  constructor(seed: Buffer) {
    if (seed.length !== 32) throw new Error('an Ed25519 seed has 32 bytes');
    this.privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
    const jwk = createPublicKey(this.privateKey).export({ format: 'jwk' });
    this.publicBytes = Buffer.from(String(jwk.x), 'base64url');
  }

  static fromSecretB64(secret: string): Keypair {
    return new Keypair(Buffer.from(secret, 'base64'));
  }

  static generate(): Keypair {
    const { privateKey } = generateKeyPairSync('ed25519');
    const jwk = privateKey.export({ format: 'jwk' });
    return new Keypair(Buffer.from(String(jwk.d), 'base64url'));
  }

  secretB64(): string {
    const jwk = this.privateKey.export({ format: 'jwk' });
    return Buffer.from(String(jwk.d), 'base64url').toString('base64');
  }

  /** did:key with the ed25519-pub multicodec (0xed 0x01), base58btc. */
  did(): string {
    return `did:key:z${b58encode(Buffer.concat([Buffer.from([0xed, 0x01]), this.publicBytes]))}`;
  }

  publicEd(): string {
    return `ed25519:${this.publicBytes.toString('base64')}`;
  }

  signBytes(message: Buffer | string): string {
    return sign(null, Buffer.isBuffer(message) ? message : Buffer.from(message), this.privateKey).toString('base64');
  }

  /** Proof over the canonical form of the value, without its proof fields. */
  signValue(value: Record<string, unknown>) {
    return {
      type: 'ed25519-jcs-2026',
      by: this.did(),
      key: this.publicEd(),
      sig: this.signBytes(canonical(stripProofs(value))),
    };
  }
}

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** The 32 bytes of an `ed25519:` public key in its one canonical spelling, or null. */
export function edKeyBytes(publicEd: unknown): Buffer | null {
  const match = typeof publicEd === 'string' ? /^ed25519:([A-Za-z0-9+/]{43}=)$/.exec(publicEd) : null;
  if (!match) return null;
  const raw = Buffer.from(match[1], 'base64');
  return raw.length === 32 && raw.toString('base64') === match[1] ? raw : null;
}

/** Whether `sig` signs the value without its proof fields, with this `ed25519:` key. */
export function verifyValue(value: Record<string, unknown>, sig: string, publicEd: string): boolean {
  const raw = edKeyBytes(publicEd);
  if (!raw) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(canonical(stripProofs(value))), key, Buffer.from(sig, 'base64'));
  } catch {
    return false;
  }
}

/**
 * The three groups of four digits that stand for a device key, for a person to
 * compare by eye on two screens, or on a screen and in an e-mail: SHA-256 of
 * the `ed25519:...` text in hexadecimal, and each group is four hex digits
 * modulo 10000. The same as `digits()` in impl/ework-client/src/pairing.rs,
 * which the e-work app shows (EW-RFC 0003 §5).
 */
export function deviceDigits(publicEd: string): [string, string, string] {
  const hex = createHash('sha256').update(publicEd).digest('hex');
  const group = (i: number) => String(Number.parseInt(hex.slice(i * 4, i * 4 + 4), 16) % 10000).padStart(4, '0');
  return [group(0), group(1), group(2)];
}

// ---------------------------------------------------------------- request signature

/** Covered components, in this order. Changing it is changing the protocol. */
const COMPONENTS = ['@method', '@target-uri', 'content-digest', 'content-type'] as const;
const WINDOW_SECONDS = 300;

export function contentDigest(body: Buffer): string {
  return `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
}

export function signRequest(
  keypair: Keypair,
  input: { method: string; target: string; body: Buffer; contentType: string; nonce: string; keyId: string; now?: number },
): Record<string, string> {
  const created = input.now ?? Math.floor(Date.now() / 1000);
  const digest = contentDigest(input.body);
  const list = COMPONENTS.map((c) => `"${c}"`).join(' ');
  const params = `(${list});created=${created};expires=${created + WINDOW_SECONDS};nonce="${input.nonce}";keyid="${input.keyId}";alg="ed25519"`;
  const values: Record<(typeof COMPONENTS)[number], string> = {
    '@method': input.method.toUpperCase(),
    '@target-uri': input.target,
    'content-digest': digest,
    'content-type': input.contentType,
  };
  const base = [...COMPONENTS.map((c) => `"${c}": ${values[c]}`), `"@signature-params": ${params}`].join('\n');
  return {
    'signature-input': `ework=${params}`,
    signature: `ework=:${keypair.signBytes(base)}:`,
    'content-digest': digest,
  };
}
