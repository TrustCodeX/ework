import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { clientIp } from '../api.ts';
import {
  consumeLink,
  createSession,
  destroySession,
  ensureAccount,
  findLink,
  safeNext,
  SESSION_MAX_AGE_S,
  startLogin,
  verifyLoginById,
} from '../auth.ts';
import { esc, html, raw, type Raw } from '../html.ts';
import { hasIdentity, mayCreateAddress, type IdentityColumns } from '../identity.ts';
import type { Services } from '../services.ts';
import { publicPage, viewOf, type View, type WebEnv } from './layout.ts';
import { back, form, LOGIN_COOKIE, secureCookies, SESSION_COOKIE } from './util.ts';

function codeSamples(v: View): Raw {
  const base = v.s.config.publicUrl;
  const curl = `curl -X POST ${base}/v1/tasks \\
  -H "Authorization: Bearer $EWORK_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "to": "maria@example.com",
    "title": "Pay the electricity bill",
    "due": "2026-11-10",
    "action": { "label": "Pay now", "url": "https://pay.example.com/inv_42" }
  }'`;
  const node = `const res = await fetch('${base}/v1/tasks', {
  method: 'POST',
  headers: {
    Authorization: \`Bearer \${process.env.EWORK_API_KEY}\`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    to: 'maria@example.com',
    title: 'Pay the electricity bill',
    due: '2026-11-10',
  }),
});

const task = await res.json(); // { id: 'tsk_...', status: 'sent', url: '...' }`;
  const python = `import os, requests

task = requests.post(
    "${base}/v1/tasks",
    headers={"Authorization": f"Bearer {os.environ['EWORK_API_KEY']}"},
    json={"to": "maria@example.com", "title": "Pay the electricity bill", "due": "2026-11-10"},
).json()

print(task["status"])  # "sent", then "accepted", then "completed"`;
  const mcp = `claude mcp add --transport http ework ${base}/mcp \\
  --header "Authorization: Bearer ew_your_key"

# Then just ask: "Send Maria a task to pay the electricity bill by
# Monday, and tell me when she has done it."`;
  const tabs: Array<[string, string, string]> = [
    ['curl', 'cURL', curl],
    ['node', 'Node.js', node],
    ['python', 'Python', python],
    ['mcp', 'MCP', mcp],
  ];
  return html`<div class="code-card" data-tabs>
  <div class="tabs" role="tablist">
    ${tabs.map(([id, label], i) => html`<button type="button" data-tab="${id}" class="${i === 0 ? 'active' : ''}">${label}</button>`)}
  </div>
  ${tabs.map(([id, , code], i) => html`<div class="code-panel copy-wrap" data-panel="${id}" ${i === 0 ? '' : raw('hidden')}>
    <pre><code>${code}</code></pre>
    <button type="button" class="button small copy" data-copy="${code}" data-copied="${v.t('common.copied')}">${v.t('common.copy')}</button>
  </div>`)}
</div>`;
}

function landing(v: View): string {
  const t = v.t;
  const body = html`
<section class="hero">
  <h1>${t('landing.title')}</h1>
  <p class="lead">${t('landing.lead')}</p>
  <form class="signup" method="post" action="/login">
    <label class="sr-only" for="hero-email">${t('login.email')}</label>
    <input id="hero-email" type="email" name="email" required autocomplete="email" placeholder="${t('landing.emailPlaceholder')}">
    <button class="button primary" type="submit">${t('landing.cta')}</button>
  </form>
</section>
${codeSamples(v)}
<section class="grid3">
  <div class="card"><div class="step-num">01</div><h3>${t('landing.step1.title')}</h3><p class="muted">${t('landing.step1.body')}</p></div>
  <div class="card"><div class="step-num">02</div><h3>${t('landing.step2.title')}</h3><p class="muted">${t('landing.step2.body')}</p></div>
  <div class="card"><div class="step-num">03</div><h3>${t('landing.step3.title')}</h3><p class="muted">${t('landing.step3.body')}</p></div>
</section>
<section class="split">
  <div class="card">
    <h2 style="margin-top:0">${t('landing.agents.title')}</h2>
    <ul class="ticks">
      <li>${t('landing.agents.mcp')}</li>
      <li>${t('landing.agents.human')}</li>
      <li>${t('landing.agents.wait')}</li>
      <li>${t('landing.agents.sandbox')} <code>accept@ework.test</code>, <code>complete@ework.test</code>, <code>decline@ework.test</code></li>
    </ul>
  </div>
  <div class="card">
    <h2 style="margin-top:0">${t('landing.people.title')}</h2>
    <p class="muted">${t('landing.people.body')}</p>
    <p><a class="button" href="/docs">${t('landing.read')}</a></p>
  </div>
</section>`;
  return publicPage(v, t('landing.title'), body);
}

function loginForm(v: View, next: string | null, error: string | null, email = ''): string {
  const t = v.t;
  return publicPage(
    v,
    t('login.title'),
    html`<div class="narrow card">
  <h1>${t('login.title')}</h1>
  <p class="muted">${t('login.lead')}</p>
  ${error ? html`<div class="flash error">${error}</div>` : ''}
  <form method="post" action="/login">
    <div class="field">
      <label for="email">${t('login.email')}</label>
      <input id="email" type="email" name="email" value="${email}" required autofocus autocomplete="email" placeholder="${t('landing.emailPlaceholder')}">
    </div>
    ${next ? html`<input type="hidden" name="next" value="${next}">` : ''}
    <button class="button primary block" type="submit">${t('login.send')}</button>
  </form>
</div>`,
  );
}

function codeForm(v: View, email: string, error: string | null): string {
  const t = v.t;
  return publicPage(
    v,
    t('login.checkTitle'),
    html`<div class="narrow card">
  <h1>${t('login.checkTitle')}</h1>
  <p class="muted">${raw(esc(t('login.checkLead', { email: '\u0000' })).replace('\u0000', `<strong>${esc(email)}</strong>`))}</p>
  ${error ? html`<div class="flash error">${error}</div>` : ''}
  <form method="post" action="/login/code">
    <div class="field">
      <label for="code">${t('login.code')}</label>
      <input id="code" class="code-input" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" maxlength="7" required autofocus data-autosubmit>
    </div>
    <button class="button primary block" type="submit">${t('login.verify')}</button>
  </form>
  <p class="hint" style="margin-top:16px">${t('login.spam')}</p>
  <div class="actions">
    <form method="post" action="/login/again"><button class="button small" type="submit">${t('login.again')}</button></form>
    <a class="button small ghost" href="/login">${t('login.otherEmail')}</a>
  </div>
</div>`,
  );
}

function loginRow(s: Services, id: string | undefined) {
  if (!id) return undefined;
  return s.db.get<{ id: string; email: string; next_path: string | null; consumed_at: string | null }>(
    `SELECT id, email, next_path, consumed_at FROM login_codes WHERE id = :id AND purpose = 'web'`,
    { id },
  );
}

export function registerPublic(app: Hono<WebEnv>, s: Services): void {
  const cookieOptions = () => ({ path: '/', httpOnly: true, sameSite: 'Lax' as const, secure: secureCookies(s) });

  const signIn = (c: Context<WebEnv>, email: string, locale: string, next: string | null) => {
    const account = ensureAccount(s, email, locale);
    const token = createSession(s, account.id, c.req.header('user-agent') ?? null);
    setCookie(c, SESSION_COOKIE, token, { ...cookieOptions(), maxAge: SESSION_MAX_AGE_S });
    deleteCookie(c, LOGIN_COOKIE, { path: '/' });
    const target = safeNext(next) ?? '/inbox';
    // Without an address yet, sign in passes by the page that creates one. Not
    // for an account the lock bars: it has no name to choose, and most often
    // came to answer a task sent to its e-mail.
    if (!hasIdentity(account as Partial<IdentityColumns>) && mayCreateAddress(s.config, account.email)) {
      return c.redirect(`/welcome?next=${encodeURIComponent(target)}`, 303);
    }
    return c.redirect(target, 303);
  };

  app.get('/', (c) => {
    if (c.get('account')) return c.redirect('/inbox', 303);
    return c.html(landing(viewOf(s, c)));
  });

  app.get('/login', (c) => {
    if (c.get('account')) return c.redirect(safeNext(c.req.query('next')) ?? '/inbox', 303);
    return c.html(loginForm(viewOf(s, c), safeNext(c.req.query('next')), null));
  });

  app.post('/login', async (c) => {
    const v = viewOf(s, c);
    const body = await form(c);
    const next = safeNext(body.next);
    const result = startLogin(s, { email: body.email, purpose: 'web', ip: clientIp(c), locale: v.locale, nextPath: next });
    if (!result.ok) {
      const message = v.t(result.error === 'rate_limited' ? 'login.rateLimited' : 'login.invalidEmail');
      return c.html(loginForm(v, next, message, body.email ?? ''), result.error === 'rate_limited' ? 429 : 422);
    }
    setCookie(c, LOGIN_COOKIE, result.id, { ...cookieOptions(), maxAge: 15 * 60 });
    return c.redirect('/login/code', 303);
  });

  app.get('/login/code', (c) => {
    const row = loginRow(s, getCookie(c, LOGIN_COOKIE));
    if (!row) return c.redirect('/login', 303);
    return c.html(codeForm(viewOf(s, c), row.email, null));
  });

  app.post('/login/code', async (c) => {
    const v = viewOf(s, c);
    const row = loginRow(s, getCookie(c, LOGIN_COOKIE));
    if (!row) return c.redirect('/login', 303);
    const body = await form(c);
    const result = verifyLoginById(s, row.id, body.code);
    if (!result.ok) {
      const key = { invalid_code: 'login.invalidCode', expired: 'login.expired', too_many_attempts: 'login.tooMany' }[result.error];
      return c.html(codeForm(v, row.email, v.t(key)), 422);
    }
    return signIn(c, result.email, result.locale, result.nextPath);
  });

  app.post('/login/again', (c) => {
    const v = viewOf(s, c);
    const row = loginRow(s, getCookie(c, LOGIN_COOKIE));
    if (!row) return c.redirect('/login', 303);
    const result = startLogin(s, { email: row.email, purpose: 'web', ip: clientIp(c), locale: v.locale, nextPath: row.next_path });
    if (!result.ok) return c.html(codeForm(v, row.email, v.t('login.rateLimited')), 429);
    setCookie(c, LOGIN_COOKIE, result.id, { ...cookieOptions(), maxAge: 15 * 60 });
    return back(s, c, '/login/code', 'ok', v.t('login.sentAgain'));
  });

  // E-mail scanners open links on their own, so the link only shows a button:
  // the POST it sends is what signs in.
  app.get('/auth/link', (c) => {
    const v = viewOf(s, c);
    const token = c.req.query('t') ?? '';
    const row = token ? findLink(s, token) : undefined;
    if (!row) return c.html(loginForm(v, null, v.t('login.linkInvalid')), 410);
    return c.html(
      publicPage(
        v,
        v.t('login.linkTitle'),
        html`<div class="narrow card">
  <h1>${v.t('login.linkTitle')}</h1>
  <p class="muted">${v.t('login.linkLead', { email: row.email })}</p>
  <form method="post" action="/auth/link">
    <input type="hidden" name="t" value="${token}">
    <button class="button primary block" type="submit" autofocus>${v.t('login.linkButton')}</button>
  </form>
</div>`,
      ),
    );
  });

  app.post('/auth/link', async (c) => {
    const v = viewOf(s, c);
    const body = await form(c);
    const row = body.t ? consumeLink(s, body.t) : undefined;
    if (!row) return c.html(loginForm(v, null, v.t('login.linkInvalid')), 410);
    return signIn(c, row.email, row.locale, row.next_path);
  });

  app.post('/logout', (c) => {
    destroySession(s, getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return back(s, c, '/', 'ok', c.get('t')('login.signedOut'));
  });
}
