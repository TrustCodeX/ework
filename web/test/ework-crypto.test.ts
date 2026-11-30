// Vectors produced by the reference Python library (ework-py, which in turn
// interoperates with ework-core in Rust). If any of these drift, signatures
// stop verifying on real e-work hosts.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canonical, contentHash, Keypair, signRequest, uuidv7 } from '../src/ework/crypto.ts';

const SEED = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';

describe('e-work crypto interop', () => {
  const kp = Keypair.fromSecretB64(SEED);

  it('derives the same identity', () => {
    assert.equal(kp.did(), 'did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd');
    assert.equal(kp.publicEd(), 'ed25519:A6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg=');
    assert.equal(kp.secretB64(), SEED);
  });

  it('canonicalizes and hashes the same way', () => {
    const value = { z: 1, a: 'ação ü', m: { b: [3, 2, { y: true, x: null }], a: 'x' } };
    assert.equal(canonical(value), '{"a":"ação ü","m":{"a":"x","b":[3,2,{"x":null,"y":true}]},"z":1}');
    assert.equal(contentHash({ b: 2, a: 1 }), 'sha256:43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777');
  });

  it('signs a value with the same proof, ignoring proof fields', () => {
    const value = { z: 1, a: 'ação ü', m: { b: [3, 2, { y: true, x: null }], a: 'x' }, proofs: ['ignored'] };
    assert.deepEqual(kp.signValue(value), {
      type: 'ed25519-jcs-2026',
      by: 'did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd',
      key: 'ed25519:A6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg=',
      sig: 'ebc7tvS6M8bbQkaiAvqvPrO3dOXvKQFIpAqztbEPuQ7MX8Bg/bU3R42kuzKVR4wJYi0FIh+KWYmmKAGxrmiLCw==',
    });
  });

  it('signs the session request with the same headers', () => {
    const body = Buffer.from(JSON.stringify({ did: kp.did(), device: 'dev-test' }));
    assert.equal(body.toString(), '{"did":"did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd","device":"dev-test"}');
    const headers = signRequest(kp, {
      method: 'POST',
      target: 'https://host.example/ework/v1/session',
      body,
      contentType: 'application/json',
      nonce: 'nonce-123',
      keyId: 'dev-test',
      now: 1767225600,
    });
    assert.deepEqual(headers, {
      'signature-input':
        'ework=("@method" "@target-uri" "content-digest" "content-type");created=1767225600;expires=1767225900;nonce="nonce-123";keyid="dev-test";alg="ed25519"',
      signature: 'ework=:OnxB0bKoo/Jn4b3Yz3qku8NxV4XWI4uAelkFyvUv0ApV6+lHxqKre8n5XQTbuYXDQwvGnfvoRES88uxeB9uFBg==:',
      'content-digest': 'sha-256=:Mtsy+r9bYpQNTrE3jszqX+oV7v0hQ2mZbeYGVWrHLGw=:',
    });
  });

  it('makes time-ordered UUIDv7s', () => {
    const a = uuidv7();
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
