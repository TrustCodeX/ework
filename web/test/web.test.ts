import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { renderMarkdown } from '../src/markdown.ts';
import { COMMENT_MAX, taskEvents } from '../src/tasks.ts';
import { checkWebhookUrl, isPrivateAddress } from '../src/webhooks.ts';
import { codeFrom, form, harness, Jar, ORIGIN, postForm, signIn as signInAs, type Harness } from './helpers.ts';

let h: Harness;
before(() => {
  h = harness();
});
after(() => h.close());

const post = (path: string, jar: Jar, data: Record<string, string>, headers: Record<string, string> = {}) =>
  postForm(h, path, jar, data, headers);

const get = (path: string, jar: Jar, headers: Record<string, string> = {}) =>
  h.request(path, { headers: { cookie: jar.header(), ...headers }, redirect: 'manual' });

const signIn = (email: string) => signInAs(h, email);

describe('pages', () => {
  it('shows the landing page in the browser language', async () => {
    const en = await (await h.request('/')).text();
    assert.match(en, /Tasks that reach anyone\./);
    const pt = await (await h.request('/', { headers: { 'accept-language': 'pt-BR,pt;q=0.9,en;q=0.5' } })).text();
    assert.match(pt, /Tarefas que chegam em qualquer pessoa\./);
  });

  it('serves the docs and the agent-readable summary', async () => {
    assert.match(await (await h.request('/docs')).text(), /Test addresses/);
    const llms = await (await h.request('/llms.txt')).text();
    assert.match(llms, /POST \/v1\/tasks/);
    assert.match(llms, /wait_for_task/);
  });

  it('reports health and readiness', async () => {
    assert.equal((await h.request('/healthz')).status, 200);
    const ready = await (await h.request('/readyz')).json();
    assert.equal((ready as any).checks.database, true);
  });
});

describe('one public address', () => {
  it('sends an older name of the server to the same path at the public address', async () => {
    const aliased = harness({ aliasHosts: ['old.example'] });
    try {
      const res = await aliased.raw('http://old.example/t/tsk_1?view=done', { redirect: 'manual' });
      assert.equal(res.status, 308);
      assert.equal(res.headers.get('location'), `${ORIGIN}/t/tsk_1?view=done`);
      const posted = await aliased.raw('http://old.example/v1/tasks', { method: 'POST', redirect: 'manual' });
      assert.equal(posted.status, 308, 'a POST keeps its method through the redirect');
      assert.equal((await aliased.request('/healthz')).status, 200, 'the public address itself is served');
    } finally {
      aliased.close();
    }
  });
});

describe('sign in', () => {
  it('refuses a cross-site form post', async () => {
    const res = await h.request('/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' },
      body: form({ email: 'victim@example.com' }),
    });
    assert.equal(res.status, 403);
  });

  it('signs in with the code and rejects a wrong one', async () => {
    const jar = new Jar();
    jar.take(await post('/login', jar, { email: 'web@example.com', next: '/sent' }));
    await h.settle();
    const code = codeFrom(h.mailer.last('web@example.com')?.subject);
    const wrong = await post('/login/code', jar, { code: code === '000000' ? '111111' : '000000' });
    assert.equal(wrong.status, 422);
    const right = jar.take(await post('/login/code', jar, { code }));
    // Without an e-work address yet, sign in passes by the page that creates one.
    assert.equal(right.headers.get('location'), '/welcome?next=%2Fsent');
    const inbox = await get('/inbox', jar);
    assert.equal(inbox.status, 200);
    assert.match(await inbox.text(), /web@example\.com/);
  });

  it('signs in with the link only after a click, so scanners cannot use it', async () => {
    const jar = new Jar();
    jar.take(await post('/login', jar, { email: 'link@example.com' }));
    await h.settle();
    const link = h.mailer.last('link@example.com')!.text.match(/\/auth\/link\?t=([\w%-]+)/)!;
    const token = decodeURIComponent(link[1]);
    const page = await get(`/auth/link?t=${encodeURIComponent(token)}`, new Jar());
    assert.equal(page.status, 200);
    assert.match(await page.text(), /link@example\.com/);
    const fresh = new Jar();
    const signed = fresh.take(await post('/auth/link', fresh, { t: token }));
    assert.equal(signed.status, 303);
    assert.ok(fresh.has('ew_session'));
    const reuse = await post('/auth/link', new Jar(), { t: token });
    assert.equal(reuse.status, 410);
  });

  it('sends people to sign in and back to the task they opened', async () => {
    const res = await get('/t/tsk_whatever', new Jar());
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/login?next=%2Ft%2Ftsk_whatever');
  });
});

describe('tasks on the web', () => {
  it('sends, accepts and completes, with escaping everywhere', async () => {
    const alice = await signIn('alice.web@example.com');
    const bob = await signIn('bob.web@example.com');
    const created = await post('/new', alice, {
      to: 'bob.web@example.com',
      title: '<script>alert(1)</script> Pay rent',
      description: 'Use **PIX**. <img src=x onerror=alert(1)> [bank](https://bank.example)',
      due: '2026-11-10',
      priority: 'high',
    });
    assert.equal(created.status, 303);
    const id = created.headers.get('location')!.split('/').pop()!;

    const old = await get('/inbox?view=requests', bob);
    assert.equal(old.headers.get('location'), '/requests', 'old links to the requests view still land there');
    const requests = await (await get('/requests', bob)).text();
    assert.ok(requests.includes('&lt;script&gt;alert(1)&lt;/script&gt; Pay rent'));
    assert.ok(!requests.includes('<script>alert(1)'));

    const page = await (await get(`/t/${id}`, bob)).text();
    assert.ok(page.includes('<strong>PIX</strong>'));
    assert.ok(page.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(page.includes('href="https://bank.example" target="_blank" rel="noopener noreferrer nofollow"'));

    const accepted = await post(`/t/${id}/act`, bob, { action: 'accept' });
    assert.equal(accepted.status, 303);
    const done = await post(`/t/${id}/act`, bob, { action: 'complete' });
    assert.equal(done.status, 303);
    const sent = await (await get('/sent?view=closed', alice)).text();
    assert.ok(sent.includes(id));
  });

  it('takes a comment pages long, counting a line break as the browser does', async () => {
    const alice = await signIn('long.alice@example.com');
    await signIn('long.bob@example.com');
    const created = await post('/new', alice, { to: 'long.bob@example.com', title: 'Read the report' });
    const id = created.headers.get('location')!.split('/').pop()!;
    const page = await (await get(`/t/${id}`, alice)).text();
    assert.ok(page.includes(`maxlength="${COMMENT_MAX}"`), 'the box stops where the server would refuse');
    const comments = () => taskEvents(h.s, id).filter((e) => e.type === 'commented');

    // As typed: exactly the limit, with three-byte characters. The browser
    // counted each line break as one and sends it as CRLF.
    const typed = 'Revisão ✓\n'.repeat(6553) + 'enfim.';
    assert.equal(typed.length, COMMENT_MAX);
    const sent = alice.take(await post(`/t/${id}/comment`, alice, { body: typed.replaceAll('\n', '\r\n') }));
    assert.equal(sent.status, 303);
    assert.equal(comments().at(-1)?.body, typed, 'kept whole, line breaks as LF');

    // Past the limit, the reason says so, with the numbers read as a Portuguese reader reads them.
    alice.take(await get(`/t/${id}?lang=pt`, alice));
    alice.take(await post(`/t/${id}/comment`, alice, { body: `${typed}!` }));
    const refused = await (await get(`/t/${id}`, alice)).text();
    assert.ok(refused.includes('Um comentário cabe até 65.536 caracteres, e este tem 65.537.'));
    alice.take(await post(`/t/${id}/comment`, alice, { body: ' \r\n\u0000 ' }));
    assert.ok((await (await get(`/t/${id}`, alice)).text()).includes('Escreva alguma coisa antes.'));
    assert.equal(comments().length, 1, 'nothing else was added');
  });

  it('shows a due time in the reader time zone, and remembers it on the account', async () => {
    const boss = h.account('zone.boss@example.com');
    const reader = await signIn('zone.reader@example.com');
    const send = async (due: string) =>
      (await (await h.api(boss.key, 'POST', '/v1/tasks', { to: 'zone.reader@example.com', title: `Rename at ${due}`, due })).json()) as {
        id: string;
        due: string;
      };
    const exact = await send('2026-11-06T17:00:00-03:00');
    assert.equal(exact.due, '2026-11-06T20:00:00.000Z');
    // Without an offset, the sender's local time: the site's zone, as their browser never said.
    assert.equal((await send('2026-11-06T17:00')).due, '2026-11-06T20:00:00.000Z');

    reader.take(await get('/inbox?lang=pt', reader));
    const page = async (zone?: string) =>
      (await get(`/t/${exact.id}`, reader, zone ? { cookie: `${reader.header()}; tz=${zone}` } : {})).text();
    // Before the browser says where it is: the site's zone, not the server's UTC.
    const first = await page();
    assert.match(first, /17:00/);
    assert.ok(!first.includes('20:00'), 'not UTC');
    // The page script reports the zone; the page follows it, and so does the account.
    assert.match(await page('Asia/Tokyo'), /7 de nov\.?,? 05:00/);
    const stored = h.s.db.get<{ time_zone: string }>(`SELECT time_zone FROM accounts WHERE email = 'zone.reader@example.com'`);
    assert.equal(stored?.time_zone, 'Asia/Tokyo');
    assert.match(await page(), /05:00/, 'remembered without the cookie');
    assert.match(await page('Not/AZone'), /05:00/, 'a name that is not a zone changes nothing');
  });

  it('lets a person answer a task that needs a person', async () => {
    const boss = h.account('boss.web@example.com');
    const person = await signIn('person.web@example.com');
    const res = await h.api(boss.key, 'POST', '/v1/tasks', { to: 'person.web@example.com', title: 'Approve', requires_human: true });
    const task = (await res.json()) as { id: string };
    const act = await post(`/t/${task.id}/act`, person, { action: 'accept' });
    assert.equal(act.status, 303);
    const after = (await (await h.api(boss.key, 'GET', `/v1/tasks/${task.id}`)).json()) as { status: string };
    assert.equal(after.status, 'accepted');
  });

  it('shows a new API key once', async () => {
    const jar = await signIn('keys.web@example.com');
    const res = await post('/api-keys', jar, { name: 'CI', permission: 'send' });
    const page = await res.text();
    const key = page.match(/ew_[0-9a-z]{40}/)![0];
    const list = await (await get('/api-keys', jar)).text();
    assert.ok(!list.includes(key));
    assert.ok(list.includes(key.slice(0, 7)));
  });

  it('switches language and keeps it', async () => {
    const jar = await signIn('lang.web@example.com');
    const switched = jar.take(await get('/inbox?lang=pt', jar));
    assert.equal(switched.status, 303);
    const page = await (await get('/inbox', jar)).text();
    assert.match(page, /Tarefas para mim/);
    assert.match(page, />Pedidos de contato</);
  });
});

describe('safety helpers', () => {
  it('knows private addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.10', '100.115.28.50', '169.254.169.254', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
    for (const ip of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
  });

  it('refuses webhook targets that are not public https', () => {
    assert.equal(checkWebhookUrl('http://example.com/hook', false), null);
    assert.equal(checkWebhookUrl('https://localhost/hook', false), null);
    assert.equal(checkWebhookUrl('https://10.0.0.5/hook', false), null);
    assert.equal(checkWebhookUrl('https://user:pass@example.com/hook', false), null);
    assert.equal(checkWebhookUrl('https://example.com/hook', false), 'https://example.com/hook');
  });

  it('renders a closed Markdown subset and nothing else', () => {
    const out = renderMarkdown('# Title\n\n- one\n- **two**\n\n`<b>` and <i>x</i>\n\n```\n<script>\n```');
    assert.ok(out.includes('<ul><li>one</li><li><strong>two</strong></li></ul>'));
    assert.ok(out.includes('<code>&lt;b&gt;</code>'));
    assert.ok(out.includes('&lt;i&gt;x&lt;/i&gt;'));
    assert.ok(out.includes('<pre><code>&lt;script&gt;</code></pre>'));
    assert.ok(!renderMarkdown('[x](javascript:alert(1))').includes('href'));
    assert.ok(renderMarkdown('see https://a.example/a_b_c.').includes('href="https://a.example/a_b_c"'));
  });
});
