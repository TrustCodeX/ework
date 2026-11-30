// Each site defines its own address domain: ework.imake.codes makes name@imake.codes.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig, siteDomain } from '../src/config.ts';

describe('the address domain of a site', () => {
  it('is the domain the site stands for', () => {
    assert.equal(siteDomain('https://ework.imake.codes'), 'imake.codes');
    assert.equal(siteDomain('https://poc.eworkprotocol.org'), 'eworkprotocol.org');
    assert.equal(siteDomain('https://dainner.app'), 'dainner.app');
    assert.equal(siteDomain('http://localhost:8080'), null);
    assert.equal(siteDomain('http://127.0.0.1:8080'), null);
  });

  it('comes from the site unless the site sets another one', () => {
    assert.equal(loadConfig({ PUBLIC_URL: 'https://ework.imake.codes' }).eworkAddressDomain, 'imake.codes');
    assert.equal(
      loadConfig({ PUBLIC_URL: 'https://ework.imake.codes', EWORK_ADDRESS_DOMAIN: 'Other.Example' }).eworkAddressDomain,
      'other.example',
    );
    assert.equal(loadConfig({ PUBLIC_URL: 'http://localhost:8080' }).eworkAddressDomain, 'eworkprotocol.org');
  });
});

describe('the address lock of a site', () => {
  it('is off unless the site turns it on, and off on ework.imake.codes', () => {
    // The environment the stack of ework.imake.codes runs with (arcane/karin/ework-poc in trustcode-platform).
    const imake = loadConfig({
      NODE_ENV: 'production',
      PUBLIC_URL: 'https://ework.imake.codes',
      ALIAS_HOSTS: 'poc.eworkprotocol.org',
      EWORK_ADDRESS_DOMAIN: 'imake.codes',
      MAIL_FROM: 'e-work <poc@eworkprotocol.org>',
    });
    assert.equal(imake.addressLock, null);
    assert.equal(loadConfig({}).addressLock, null);
    assert.equal(loadConfig({ ADDRESS_EMAIL_DOMAINS: ' , ', ADDRESS_EMAIL_EXCEPTIONS: '' }).addressLock, null);
  });

  it('reads domains and single e-mails in any case, with or without the @', () => {
    const config = loadConfig({
      PUBLIC_URL: 'https://ework.company.example',
      ADDRESS_EMAIL_DOMAINS: ' Company.Example, @other.example,company.example ',
      ADDRESS_EMAIL_EXCEPTIONS: 'Agent@Elsewhere.Example , ops@partner.example',
    });
    assert.deepEqual(config.addressLock, {
      domains: ['company.example', 'other.example'],
      exceptions: ['agent@elsewhere.example', 'ops@partner.example'],
    });
  });

  it('turns on with single e-mails alone, for a site that names only those', () => {
    assert.deepEqual(loadConfig({ ADDRESS_EMAIL_EXCEPTIONS: 'boss@anywhere.example' }).addressLock, {
      domains: [],
      exceptions: ['boss@anywhere.example'],
    });
  });

  it('refuses to start with what it cannot read, rather than bar the people it was meant to let in', () => {
    assert.throws(() => loadConfig({ ADDRESS_EMAIL_DOMAINS: 'agent@company.example' }), /ADDRESS_EMAIL_DOMAINS has agent@company\.example, an e-mail: single e-mails go in ADDRESS_EMAIL_EXCEPTIONS/);
    assert.throws(() => loadConfig({ ADDRESS_EMAIL_DOMAINS: 'company' }), /ADDRESS_EMAIL_DOMAINS has company, which is not a domain/);
    assert.throws(() => loadConfig({ ADDRESS_EMAIL_DOMAINS: 'company.example;other.example' }), /ADDRESS_EMAIL_DOMAINS has company\.example;other\.example/);
    assert.throws(() => loadConfig({ ADDRESS_EMAIL_EXCEPTIONS: 'agent' }), /ADDRESS_EMAIL_EXCEPTIONS has agent, which is not an e-mail/);
    assert.throws(() => loadConfig({ ADDRESS_EMAIL_EXCEPTIONS: '@company.example' }), /ADDRESS_EMAIL_EXCEPTIONS has @company\.example/);
  });
});
