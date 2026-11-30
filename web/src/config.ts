import type { BridgeProfile } from './ework/client.ts';
import { isTimeZone } from './time.ts';

// Runtime configuration. Everything comes from the environment, with defaults
// that make `npm run dev` work on a laptop with zero setup.

/**
 * Who may create an address on a company's own site: accounts whose e-mail
 * ends in one of `domains`, and the single e-mails in `exceptions` (an agent,
 * say). Everything is lowercase, domains without the `@`.
 */
export interface AddressLock {
  domains: string[];
  exceptions: string[];
}

export interface Config {
  port: number;
  /** Public origin, no trailing slash. Links in e-mails and docs use it. */
  publicUrl: string;
  /** Other names this server answers on, sent to the same path at `publicUrl`. */
  aliasHosts: string[];
  /** Directory for the SQLite database. A volume in production. */
  dataDir: string;
  /** smtp:// or smtps:// URL. Without it, e-mails are printed to stdout. */
  smtpUrl: string | null;
  mailFrom: string;
  production: boolean;
  /** Webhooks may target private addresses (localhost). Never in production. */
  allowPrivateWebhooks: boolean;
  /** Reserved domain for simulated recipients (RFC 2606 `.test`). */
  sandboxDomain: string;
  /** Multiplies the simulated recipients' delays. Tests run them fast. */
  sandboxScale: number;
  version: string;
  /** Organization identity the e-work bridge issues from. Null turns the bridge off. */
  bridgeProfile: BridgeProfile | null;
  /** Name shown to people in the consent request. */
  bridgeName: string;
  /** Domain to base URL, for tests that point discovery at a fake host. */
  discoveryOverrides: Record<string, string>;
  /** Where people's own e-work addresses are created: name@this-domain. */
  eworkAddressDomain: string;
  /**
   * Null, the default: anyone who signs in may create an address, as on
   * ework.imake.codes. Set, only the accounts it names may (`mayCreateAddress`
   * in identity.ts). Signing in stays open either way.
   */
  addressLock: AddressLock | null;
  /**
   * The IANA time zone times are read in until a person's browser says theirs,
   * and the one e-mails and the API use for someone who never opened the site.
   */
  timeZone: string;
}

/**
 * The domain a site stands for: ework.imake.codes is the e-work of imake.codes,
 * so its people are name@imake.codes. Null for a local or numeric address,
 * which stands for no domain.
 */
export function siteDomain(publicUrl: string): string | null {
  const host = new URL(publicUrl).hostname.toLowerCase();
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('[')) return null;
  const labels = host.split('.');
  return labels.length > 2 ? labels.slice(1).join('.') : host;
}

function parseProfile(raw: string | undefined): BridgeProfile | null {
  if (!raw?.trim()) return null;
  const parsed = JSON.parse(Buffer.from(raw.trim(), 'base64').toString('utf8')) as BridgeProfile;
  for (const key of ['handle', 'did', 'secret', 'device', 'device_secret'] as const) {
    if (typeof parsed[key] !== 'string' || !parsed[key]) throw new Error(`EWORK_BRIDGE_PROFILE lacks ${key}`);
  }
  return parsed;
}

const DOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

const listOf = (raw: string | undefined) =>
  (raw ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

/**
 * `ADDRESS_EMAIL_DOMAINS` and `ADDRESS_EMAIL_EXCEPTIONS`, comma-separated. Either
 * one turns the lock on, so a site that names only single e-mails gives
 * addresses to those alone. What cannot be read stops the start: a typo that
 * the lock ignored would bar the people it was meant to let in.
 */
function parseAddressLock(env: NodeJS.ProcessEnv): AddressLock | null {
  const domains = listOf(env.ADDRESS_EMAIL_DOMAINS).map((domain) => domain.replace(/^@/, ''));
  const exceptions = listOf(env.ADDRESS_EMAIL_EXCEPTIONS);
  for (const domain of domains) {
    if (domain.includes('@')) {
      throw new Error(`ADDRESS_EMAIL_DOMAINS has ${domain}, an e-mail: single e-mails go in ADDRESS_EMAIL_EXCEPTIONS`);
    }
    if (!DOMAIN.test(domain)) throw new Error(`ADDRESS_EMAIL_DOMAINS has ${domain}, which is not a domain`);
  }
  for (const email of exceptions) {
    const at = email.lastIndexOf('@');
    if (at < 1 || !DOMAIN.test(email.slice(at + 1))) throw new Error(`ADDRESS_EMAIL_EXCEPTIONS has ${email}, which is not an e-mail`);
  }
  return domains.length || exceptions.length ? { domains: [...new Set(domains)], exceptions: [...new Set(exceptions)] } : null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT ?? 8080);
  const production = env.NODE_ENV === 'production';
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, '');
  return {
    port,
    publicUrl,
    aliasHosts: (env.ALIAS_HOSTS ?? '')
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
    dataDir: env.DATA_DIR ?? './data',
    smtpUrl: env.SMTP_URL?.trim() || null,
    mailFrom: env.MAIL_FROM?.trim() || 'e-work <poc@eworkprotocol.org>',
    production,
    allowPrivateWebhooks: !production && env.ALLOW_PRIVATE_WEBHOOKS !== '0',
    sandboxDomain: 'ework.test',
    sandboxScale: Number(env.SANDBOX_SCALE ?? 1) || 1,
    version: env.APP_VERSION ?? 'dev',
    bridgeProfile: parseProfile(env.EWORK_BRIDGE_PROFILE),
    bridgeName: env.EWORK_BRIDGE_NAME?.trim() || 'e-work',
    discoveryOverrides: {},
    // Each site defines its own address domain. Unset, it is the site's own
    // domain; only a local address falls back to the protocol's domain.
    eworkAddressDomain: env.EWORK_ADDRESS_DOMAIN?.trim().toLowerCase() || siteDomain(publicUrl) || 'eworkprotocol.org',
    addressLock: parseAddressLock(env),
    // The bridge already offered tasks in this zone before it was a setting.
    timeZone: isTimeZone(env.TIME_ZONE?.trim()) ? env.TIME_ZONE!.trim() : 'America/Sao_Paulo',
  };
}
