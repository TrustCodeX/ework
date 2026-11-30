import type { Context, Next } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { sessionAccount } from '../auth.ts';
import { detectLocale, isLocale, translator } from '../i18n.ts';
import type { Services } from '../services.ts';
import type { Actor } from '../tasks.ts';
import { isTimeZone } from '../time.ts';
import type { Flash, WebEnv } from './layout.ts';

export const SESSION_COOKIE = 'ew_session';
export const LOGIN_COOKIE = 'ew_login';

export function secureCookies(s: Services): boolean {
  return s.config.publicUrl.startsWith('https://');
}

export function setFlash(s: Services, c: Context, kind: Flash['kind'], message: string): void {
  setCookie(c, 'flash', Buffer.from(JSON.stringify({ kind, message })).toString('base64url'), {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: secureCookies(s),
    maxAge: 60,
  });
}

export function back(s: Services, c: Context, path: string, kind?: Flash['kind'], message?: string): Response {
  if (kind && message) setFlash(s, c, kind, message);
  return c.redirect(path, 303);
}

/** Session, language and flash for every page. `?lang=` switches language and sticks. */
export function webContext(s: Services) {
  return async (c: Context<WebEnv>, next: Next) => {
    const account = sessionAccount(s, getCookie(c, SESSION_COOKIE));
    const requested = c.req.query('lang');
    if (isLocale(requested)) {
      setCookie(c, 'lang', requested, { path: '/', sameSite: 'Lax', secure: secureCookies(s), maxAge: 365 * 86_400 });
      if (account && account.locale !== requested) {
        s.db.run(`UPDATE accounts SET locale = :locale WHERE id = :id`, { id: account.id, locale: requested });
      }
      const url = new URL(c.req.url);
      url.searchParams.delete('lang');
      return c.redirect(url.pathname + url.search, 303);
    }
    const cookieLang = getCookie(c, 'lang');
    const locale = isLocale(cookieLang)
      ? cookieLang
      : account && isLocale(account.locale)
        ? account.locale
        : detectLocale(c.req.header('accept-language'));
    let flash: Flash | null = null;
    const rawFlash = getCookie(c, 'flash');
    if (rawFlash) {
      try {
        const parsed = JSON.parse(Buffer.from(rawFlash, 'base64url').toString());
        if ((parsed.kind === 'ok' || parsed.kind === 'error') && typeof parsed.message === 'string') flash = parsed;
      } catch {
        // ignore a mangled cookie
      }
      deleteCookie(c, 'flash', { path: '/' });
    }
    // The time zone, from the `tz` cookie the page script sets with what the
    // browser reports. It sticks to the account, like the language, so e-mails
    // and the API read times the way this person does.
    const cookieZone = getCookie(c, 'tz');
    if (account && isTimeZone(cookieZone) && account.time_zone !== cookieZone) {
      s.db.run(`UPDATE accounts SET time_zone = :zone WHERE id = :id`, { id: account.id, zone: cookieZone });
      account.time_zone = cookieZone;
    }
    const timeZone = isTimeZone(cookieZone) ? cookieZone : isTimeZone(account?.time_zone) ? account.time_zone : s.config.timeZone;
    c.set('account', account);
    c.set('locale', locale);
    c.set('t', translator(locale));
    c.set('flash', flash);
    c.set('timeZone', timeZone);
    c.header('x-frame-options', 'DENY');
    c.header('referrer-policy', 'same-origin');
    c.header('x-content-type-options', 'nosniff');
    await next();
  };
}

/** Pages behind sign in. Sends people to the login form and brings them back. */
export function signedIn() {
  return async (c: Context<WebEnv>, next: Next) => {
    if (!c.get('account')) {
      const target = c.req.path + (new URL(c.req.url).search || '');
      return c.redirect(`/login?next=${encodeURIComponent(target)}`, 303);
    }
    await next();
  };
}

export function humanActor(c: Context<WebEnv>): Actor {
  const account = c.get('account')!;
  return { accountId: account.id, email: account.email, kind: 'human', via: null };
}

export async function form(c: Context): Promise<Record<string, string>> {
  const body = await c.req.parseBody({ all: true });
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(body)) {
    const first = Array.isArray(value) ? value[0] : value;
    out[key] = typeof first === 'string' ? first : '';
  }
  return out;
}

export async function formAll(c: Context, key: string): Promise<string[]> {
  const body = await c.req.parseBody({ all: true });
  const value = body[key];
  const list = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return list.filter((v): v is string => typeof v === 'string');
}
