import { createApp } from '../src/app.ts';
import { createApiKey, ensureAccount } from '../src/auth.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { Db } from '../src/db.ts';
import { MemoryMailer } from '../src/mail.ts';
import { createServices, settle, type Services } from '../src/services.ts';
import { startWebhookWorker } from '../src/webhooks.ts';

export const ORIGIN = 'http://poc.test';

export interface Harness {
  s: Services;
  mailer: MemoryMailer;
  request(path: string, init?: RequestInit): Promise<Response>;
  /** A request to any URL, for what depends on the host name. */
  raw(url: string, init?: RequestInit): Promise<Response>;
  api(key: string, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response>;
  account(email: string, permission?: 'full' | 'send'): { email: string; key: string; id: string };
  settle(): Promise<void>;
  close(): void;
}

export function harness(
  options: Partial<Pick<Config, 'bridgeProfile' | 'discoveryOverrides' | 'bridgeName' | 'eworkAddressDomain' | 'aliasHosts' | 'addressLock'>> = {},
): Harness {
  const config: Config = {
    ...loadConfig({ PUBLIC_URL: ORIGIN, NODE_ENV: 'test', SANDBOX_SCALE: '0.02' }),
    dataDir: ':memory:',
    ...options,
  };
  const mailer = new MemoryMailer();
  const s = createServices(config, { db: new Db(':memory:'), mailer });
  const stop = startWebhookWorker(s);
  const app = createApp(s);
  const request = async (path: string, init?: RequestInit) => app.request(`${ORIGIN}${path}`, init);
  return {
    s,
    mailer,
    request,
    raw: async (url, init) => app.request(url, init),
    api: (key, method, path, body, headers = {}) =>
      request(path, {
        method,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    account(email, permission = 'full') {
      const account = ensureAccount(s, email, 'en');
      const { key } = createApiKey(s, account.id, `${email.split('@')[0]} bot`, permission);
      return { email, key, id: account.id };
    },
    settle: () => settle(s),
    close() {
      stop();
      for (const timer of s.timers) clearTimeout(timer);
      s.db.close();
    },
  };
}

/** A tiny cookie jar for the web flows. */
export class Jar {
  private readonly cookies = new Map<string, string>();
  take(response: Response): Response {
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const index = pair.indexOf('=');
      const name = pair.slice(0, index);
      const value = pair.slice(index + 1);
      if (!value || /max-age=0/i.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }
  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  has(name: string): boolean {
    return this.cookies.has(name);
  }
}

export function form(data: Record<string, string>): string {
  return new URLSearchParams(data).toString();
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function codeFrom(subject: string | undefined): string {
  const match = subject?.match(/(\d{6})/);
  if (!match) throw new Error(`no code in ${subject}`);
  return match[1];
}

/** A same-origin form post from the browser, with the jar's cookies. */
export function postForm(h: Harness, path: string, jar: Jar, data: Record<string, string>, headers: Record<string, string> = {}) {
  return h.request(path, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', cookie: jar.header(), ...headers },
    body: form(data),
    redirect: 'manual',
  });
}

/** Signs in on the web with the e-mailed code and returns the cookies. */
export async function signIn(h: Harness, email: string): Promise<Jar> {
  const jar = new Jar();
  const start = jar.take(await postForm(h, '/login', jar, { email }));
  if (start.status !== 303 || start.headers.get('location') !== '/login/code') throw new Error(`sign in did not start: ${start.status}`);
  await h.settle();
  const code = codeFrom(h.mailer.last(email)?.subject);
  const done = jar.take(await postForm(h, '/login/code', jar, { code }));
  if (done.status !== 303 || !jar.has('ew_session')) throw new Error(`sign in did not finish: ${done.status}`);
  return jar;
}
