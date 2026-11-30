import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

// Crockford base32, lowercase. 32 symbols, so a random byte modulo 32 has no bias.
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

export function randomString(length: number): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += ALPHABET[bytes[i] % 32];
  return out;
}

/** Prefixed, sortable-enough public identifier: `tsk_8f3k2m9q1x7w4z6v0b5c`. */
export const newId = (prefix: string): string => `${prefix}_${randomString(20)}`;

/** Secret for cookies and magic links. Only its hash is stored. */
export const newSecretToken = (): string => randomBytes(32).toString('base64url');

export const newApiKey = (): string => `ew_${randomString(40)}`;

/** Standard Webhooks secret format: `whsec_` + base64 key. */
export const newWebhookSecret = (): string => `whsec_${randomBytes(24).toString('base64')}`;

/** Six digits, zero padded, uniform. */
export const newCode = (): string => String(randomInt(0, 1_000_000)).padStart(6, '0');

export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

export function hmacBase64(key: Buffer, data: string): string {
  return createHmac('sha256', key).update(data).digest('base64');
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export const nowIso = (): string => new Date().toISOString();

export const isoIn = (ms: number): string => new Date(Date.now() + ms).toISOString();
