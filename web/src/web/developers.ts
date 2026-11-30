import type { Context, Hono } from 'hono';
import { createApiKey, listApiKeys, revokeApiKey } from '../auth.ts';
import { html, type Raw } from '../html.ts';
import { formatDateTime } from '../i18n.ts';
import { TOOLS } from '../mcp.ts';
import type { Services } from '../services.ts';
import {
  checkWebhookUrl,
  createWebhook,
  deleteWebhook,
  EVENT_TYPES,
  listWebhooks,
  parseEvents,
  recentDeliveries,
  sendTestEvent,
} from '../webhooks.ts';
import { ago, appPage, copyButton, viewOf, type View, type WebEnv } from './layout.ts';
import { back, form, signedIn } from './util.ts';

function keysPage(v: View, created: { key: string; name: string } | null): string {
  const t = v.t;
  const keys = listApiKeys(v.s, v.account!.id);
  const body = html`
<div class="page-head"><div><h1>${t('keys.title')}</h1><p class="muted">${t('keys.lead')}</p></div></div>
${
  created
    ? html`<div class="card"><strong>${created.name}</strong><p class="muted" style="margin:4px 0 0">${t('keys.created')}</p>
  <div class="secret"><code>${created.key}</code>${copyButton(v, created.key)}</div></div>`
    : ''
}
<form class="card" method="post" action="/api-keys">
  <div class="row-2">
    <div class="field">
      <label for="key-name">${t('keys.name')}</label>
      <input id="key-name" name="name" required maxlength="60" placeholder="${t('keys.namePlaceholder')}">
    </div>
    <div class="field">
      <label for="key-permission">${t('keys.permission')}</label>
      <select id="key-permission" name="permission">
        <option value="full">${t('keys.full')}</option>
        <option value="send">${t('keys.send')}</option>
      </select>
    </div>
  </div>
  <button class="button primary" type="submit">${t('keys.create')}</button>
</form>
<h2>${t('keys.title')}</h2>
${
  keys.length
    ? html`<div class="table-wrap"><table>
  <thead><tr><th>${t('keys.name')}</th><th>${t('keys.key')}</th><th>${t('keys.permission')}</th><th>${t('keys.lastUsed')}</th><th></th></tr></thead>
  <tbody>${keys.map(
    (k) => html`<tr>
    <td><strong>${k.name}</strong><div class="small muted">${t('keys.createdAt')} ${formatDateTime(v.locale, k.created_at, v.timeZone)}</div></td>
    <td class="mono">${k.hint}</td>
    <td>${k.permission === 'full' ? t('keys.full') : t('keys.send')}</td>
    <td class="small">${k.last_used_at ? ago(v, k.last_used_at) : t('common.never')}</td>
    <td style="text-align:right"><form method="post" action="/api-keys/${k.id}/revoke" data-confirm="${t('keys.confirmRevoke')}"><button class="button small danger" type="submit">${t('keys.revoke')}</button></form></td>
  </tr>`,
  )}</tbody></table></div>`
    : html`<div class="empty">${t('keys.empty')}</div>`
}`;
  return appPage(v, t('keys.title'), body);
}

function webhooksPage(v: View, error: string | null): string {
  const t = v.t;
  const hooks = listWebhooks(v.s, v.account!.id);
  const body = html`
<div class="page-head"><div><h1>${t('hooks.title')}</h1><p class="muted">${t('hooks.lead')} <a href="/docs#webhooks">${t('nav.docs')}</a></p></div></div>
${error ? html`<div class="flash error">${error}</div>` : ''}
<form class="card" method="post" action="/webhooks">
  <div class="field">
    <label for="hook-url">${t('hooks.url')}</label>
    <input id="hook-url" type="url" name="url" required placeholder="https://example.com/ework/webhook">
  </div>
  <div class="field">
    <label>${t('hooks.events')}</label>
    <label class="check"><input type="checkbox" name="events" value="*" checked> <span>${t('hooks.all')}</span></label>
    ${EVENT_TYPES.map((e) => html`<label class="check"><input type="checkbox" name="events" value="${e}"> <span class="mono">${e}</span></label>`)}
  </div>
  <button class="button primary" type="submit">${t('hooks.add')}</button>
</form>
${
  hooks.length
    ? hooks.map((hook) => {
        const deliveries = recentDeliveries(v.s, hook.id);
        return html`<div class="card">
  <div class="task-head">
    <div style="min-width:0"><strong class="mono" style="overflow-wrap:anywhere">${hook.url}</strong>
      <div class="small muted">${parseEvents(hook).join(', ')}</div></div>
    <div class="actions" style="margin:0">
      <form method="post" action="/webhooks/${hook.id}/test"><button class="button small" type="submit">${t('hooks.test')}</button></form>
      <form method="post" action="/webhooks/${hook.id}/delete" data-confirm="${t('hooks.confirmRemove')}"><button class="button small danger" type="submit">${t('hooks.remove')}</button></form>
    </div>
  </div>
  <details class="more" style="margin:14px 0">
    <summary>${t('hooks.secret')}</summary>
    <div class="secret" style="margin:0"><code>${hook.secret}</code>${copyButton(v, hook.secret)}</div>
  </details>
  <h3>${t('hooks.deliveries')}</h3>
  ${
    deliveries.length
      ? html`<div class="table-wrap"><table>
    <thead><tr><th>${t('hooks.event')}</th><th>${t('logs.status')}</th><th>${t('hooks.response')}</th><th>${t('hooks.attempts')}</th><th>${t('logs.when')}</th></tr></thead>
    <tbody>${deliveries.map(
      (d) => html`<tr>
      <td class="mono">${d.event_type}</td>
      <td>${t(`hooks.state.${d.status}`)}</td>
      <td class="mono small">${d.response_status ? html`<span class="status-${String(d.response_status)[0]}xx">${d.response_status}</span>` : ''} ${d.error && d.status !== 'delivered' ? d.error : ''}</td>
      <td>${d.attempts}</td>
      <td class="small">${ago(v, d.created_at)}</td>
    </tr>`,
    )}</tbody></table></div>`
      : html`<p class="muted small">${t('hooks.noDeliveries')}</p>`
  }
</div>`;
      })
    : html`<div class="empty">${t('hooks.empty')}</div>`
}`;
  return appPage(v, t('hooks.title'), body);
}

function logsPage(v: View): string {
  const t = v.t;
  const rows = v.s.db.all<{ key_name: string | null; method: string; path: string; status: number; duration_ms: number; created_at: string }>(
    `SELECT * FROM request_logs WHERE account_id = :account ORDER BY id DESC LIMIT 100`,
    { account: v.account!.id },
  );
  const body = html`
<div class="page-head"><div><h1>${t('logs.title')}</h1><p class="muted">${t('logs.lead')}</p></div></div>
${
  rows.length
    ? html`<div class="table-wrap"><table>
  <thead><tr><th>${t('logs.request')}</th><th>${t('logs.status')}</th><th>${t('logs.key')}</th><th>${t('logs.duration')}</th><th>${t('logs.when')}</th></tr></thead>
  <tbody>${rows.map(
    (r) => html`<tr>
    <td class="mono"><strong>${r.method}</strong> ${r.path}</td>
    <td class="mono status-${String(r.status)[0]}xx">${r.status}</td>
    <td>${r.key_name ?? ''}</td>
    <td class="mono small">${r.duration_ms} ms</td>
    <td class="small nowrap">${ago(v, r.created_at)}</td>
  </tr>`,
  )}</tbody></table></div>`
    : html`<div class="empty">${t('logs.empty')}</div>`
}`;
  return appPage(v, t('logs.title'), body);
}

function snippet(v: View, code: string): Raw {
  return html`<div class="copy-wrap"><pre><code>${code}</code></pre><div class="copy">${copyButton(v, code)}</div></div>`;
}

function agentsPage(v: View, created: { key: string; name: string } | null): string {
  const t = v.t;
  const base = v.s.config.publicUrl;
  const key = created?.key ?? 'ew_your_key';
  const name = (created?.name ?? 'ework').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'ework';
  const claude = `claude mcp add --transport http ${name === 'claude-code' ? 'ework' : name} ${base}/mcp \\
  --header "Authorization: Bearer ${key}"`;
  const generic = JSON.stringify(
    { mcpServers: { ework: { type: 'http', url: `${base}/mcp`, headers: { Authorization: `Bearer ${key}` } } } },
    null,
    2,
  );
  const rest = `export EWORK_API_KEY=${key}

curl ${base}/v1/me -H "Authorization: Bearer $EWORK_API_KEY"`;
  const body = html`
<div class="page-head"><div><h1>${t('agents.title')}</h1><p class="muted">${t('agents.lead')}</p></div></div>
<form class="card inline-form" method="post" action="/agents">
  <label class="sr-only" for="agent-name">${t('agents.agentName')}</label>
  <input id="agent-name" name="name" required maxlength="60" value="${created?.name ?? 'Claude Code'}">
  <button class="button primary" type="submit">${t('agents.create')}</button>
</form>
<div class="notice" style="margin-top:16px">${created ? t('agents.keyNote') : t('agents.placeholderNote')}</div>
<h2>${t('agents.claudeCode')}</h2>
${snippet(v, claude)}
<h2>${t('agents.otherClients')}</h2>
${snippet(v, generic)}
<h2>${t('agents.rest')}</h2>
${snippet(v, rest)}
<h2>${t('agents.tools')}</h2>
<div class="table-wrap"><table><tbody>${TOOLS.map(
    (tool) => html`<tr><td class="mono nowrap"><strong>${tool.name}</strong></td><td class="small">${tool.description}</td></tr>`,
  )}</tbody></table></div>
<p class="muted small" style="margin-top:14px">${t('agents.limits')}</p>`;
  return appPage(v, t('agents.title'), body);
}

export function registerDevelopers(app: Hono<WebEnv>, s: Services): void {
  const guard = signedIn();
  for (const path of ['/api-keys', '/api-keys/*', '/webhooks', '/webhooks/*', '/logs', '/agents']) app.use(path, guard);

  app.get('/api-keys', (c) => c.html(keysPage(viewOf(s, c), null)));

  // The new key is rendered in the response itself, never stored in a cookie.
  app.post('/api-keys', async (c) => {
    const body = await form(c);
    const permission = body.permission === 'send' ? 'send' : 'full';
    const { key, row } = createApiKey(s, c.get('account')!.id, body.name || 'API key', permission);
    return c.html(keysPage(viewOf(s, c), { key, name: row.name }), 201);
  });

  app.post('/api-keys/:id/revoke', (c) => {
    revokeApiKey(s, c.get('account')!.id, c.req.param('id'));
    return back(s, c, '/api-keys', 'ok', c.get('t')('keys.revoked'));
  });

  app.get('/webhooks', (c) => c.html(webhooksPage(viewOf(s, c), null)));

  app.post('/webhooks', async (c: Context<WebEnv>) => {
    const v = viewOf(s, c);
    const body = await c.req.parseBody({ all: true });
    const url = typeof body.url === 'string' ? checkWebhookUrl(body.url, s.config.allowPrivateWebhooks) : null;
    if (!url) return c.html(webhooksPage(v, v.t('hooks.invalid')), 422);
    const raw = body.events;
    const events = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).filter((e): e is string => typeof e === 'string');
    if (listWebhooks(s, v.account!.id).length >= 10) return c.html(webhooksPage(v, v.t('error.rate_limited')), 422);
    createWebhook(s, v.account!.id, url, events.length ? events : ['*']);
    return back(s, c, '/webhooks', 'ok', v.t('hooks.added'));
  });

  app.post('/webhooks/:id/delete', (c) => {
    deleteWebhook(s, c.get('account')!.id, c.req.param('id'));
    return back(s, c, '/webhooks', 'ok', c.get('t')('hooks.removed'));
  });

  app.post('/webhooks/:id/test', (c) => {
    sendTestEvent(s, c.get('account')!.id, c.req.param('id'));
    return back(s, c, '/webhooks', 'ok', c.get('t')('hooks.tested'));
  });

  app.get('/logs', (c) => c.html(logsPage(viewOf(s, c))));

  app.get('/agents', (c) => c.html(agentsPage(viewOf(s, c), null)));

  app.post('/agents', async (c) => {
    const body = await form(c);
    const { key, row } = createApiKey(s, c.get('account')!.id, body.name || 'Agent', 'full');
    return c.html(agentsPage(viewOf(s, c), { key, name: row.name }), 201);
  });
}
