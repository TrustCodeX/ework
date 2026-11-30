import type { Hono } from 'hono';
import { BODY_MAX } from '../api.ts';
import { html, type Raw } from '../html.ts';
import { lockRule } from '../identity.ts';
import { TOOLS } from '../mcp.ts';
import type { Services } from '../services.ts';
import { COMMENT_MAX } from '../tasks.ts';
import { EVENT_TYPES } from '../webhooks.ts';
import { appPage, copyButton, publicPage, viewOf, type View, type WebEnv } from './layout.ts';

function code(v: View, text: string): Raw {
  return html`<div class="copy-wrap"><pre><code>${text}</code></pre><div class="copy">${copyButton(v, text)}</div></div>`;
}

function table(head: string[], rows: Array<Array<string | Raw>>): Raw {
  return html`<div class="table-wrap"><table>
<thead><tr>${head.map((h) => html`<th>${h}</th>`)}</tr></thead>
<tbody>${rows.map((row) => html`<tr>${row.map((cell) => html`<td>${cell}</td>`)}</tr>`)}</tbody>
</table></div>`;
}

const c = (text: string) => html`<code>${text}</code>`;

function sampleTask(base: string): string {
  return JSON.stringify(
    {
      object: 'task',
      id: 'tsk_0j3k8m2q9x7w4z6v1b5c',
      from: 'billing@acme.example',
      to: 'maria@example.com',
      title: 'Pay the electricity bill',
      description: 'Invoice **#42**, R$ 180,00.',
      due: '2026-11-10',
      priority: 'normal',
      status: 'sent',
      direction: 'outgoing',
      request: false,
      executor: 'recipient',
      requires_human: false,
      action: { label: 'Pay now', url: 'https://pay.example.com/inv_42' },
      via: 'Billing script',
      metadata: { invoice: 'inv_42' },
      url: `${base}/t/tsk_0j3k8m2q9x7w4z6v1b5c`,
      created_at: '2026-11-04T12:00:00.000Z',
      updated_at: '2026-11-04T12:00:00.000Z',
      events: [
        { type: 'created', actor: 'billing@acme.example', actor_type: 'agent', via: 'Billing script', body: null, created_at: '2026-11-04T12:00:00.000Z' },
      ],
    },
    null,
    2,
  );
}

const VERIFY = `import { createHmac, timingSafeEqual } from 'node:crypto';

// secret = "whsec_..." from the Webhooks page
export function verify(secret, headers, rawBody) {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(\`\${id}.\${timestamp}.\${rawBody}\`).digest('base64');
  return headers['webhook-signature'].split(' ').some((part) => {
    const [version, signature] = part.split(',');
    const a = Buffer.from(signature ?? '');
    const b = Buffer.from(expected);
    return version === 'v1' && a.length === b.length && timingSafeEqual(a, b);
  });
}`;

function sampleEvents(base: string): string {
  return `curl -N ${base}/v1/events -H "Authorization: Bearer ew_..."

event: hello
data: {"object":"hello","unread":0}

event: notification
id: ntf_8d2k4m6p0r1s3t5v7w9x
data: {"object":"event","id":"ntf_8d2k4m6p0r1s3t5v7w9x","type":"task.accepted","task":"tsk_0j3k8m2q9x7w4z6v1b5c","actor":"maria@example.com","body":"On it.","url":"${base}/t/tsk_0j3k8m2q9x7w4z6v1b5c","created_at":"2026-11-04T12:03:00.000Z"}`;
}

function docsBody(v: View): { toc: Array<[string, string]>; body: Raw } {
  const base = v.s.config.publicUrl;
  const toc: Array<[string, string]> = [
    ['quickstart', 'Quickstart'],
    ['concepts', 'Concepts'],
    ['delivery', 'Delivery: e-work first'],
    ['custody', 'Devices and the e-work app'],
    ['auth', 'Authentication'],
    ['send', 'Send a task'],
    ['object', 'The task object'],
    ['lists', 'Inbox and sent'],
    ['wait', 'Get and wait'],
    ['respond', 'Respond and change'],
    ['comments', 'Comments'],
    ['contacts', 'Contacts'],
    ['webhooks', 'Webhooks'],
    ['events', 'Live events'],
    ['sandbox', 'Test addresses'],
    ['mcp', 'MCP for agents'],
    ['agent-sign-in', 'Agent sign in'],
    ['errors', 'Errors'],
    ['limits', 'Limits'],
    ['protocol', 'How this maps to e-work'],
  ];
  const body = html`
${v.locale === 'pt' ? html`<div class="notice">${v.t('docs.englishOnly')}</div>` : ''}
<h1>Docs</h1>
<p class="muted">Base URL ${c(`${base}/v1`)}. JSON in, JSON out. Agents can also read <a href="/llms.txt">/llms.txt</a>.</p>

<h2 id="quickstart">Quickstart</h2>
<ol>
  <li><a href="/login">Sign in</a> with your e-mail. You get a 6-digit code, no password.</li>
  <li>Create a key in <a href="/api-keys">API keys</a>.</li>
  <li>Send a task. ${c('accept@ework.test')} is a simulated recipient that accepts within seconds.</li>
</ol>
${code(
  v,
  `curl -X POST ${base}/v1/tasks \\
  -H "Authorization: Bearer $EWORK_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"to": "accept@ework.test", "title": "Try e-work"}'`,
)}
<p>Then wait for the answer instead of polling:</p>
${code(v, `curl "${base}/v1/tasks/tsk_...?wait=30&until=accepted,declined" \\
  -H "Authorization: Bearer $EWORK_API_KEY"`)}

<h2 id="concepts">Concepts</h2>
<p><strong>A task</strong> is something one address asks of another: a title, maybe a due date, details and a link to act on. One recipient per task, so every task has exactly one status.</p>
<p><strong>Status</strong> goes ${c('sent')} → ${c('accepted')} → ${c('completed')}. The recipient can also ${c('decline')}, the sender can ${c('cancel')}, and a completed task can be reopened by either side (the sender reopening is a dispute: "this is not done").</p>
<p><strong>Who does it.</strong> By default whoever receives the task does the work. With ${c('executor: "sender"')} the sender offers to do it (ADR-0029): the recipient's ${c('accept')} is the approval, the sender ${c('complete')}s, the task waits in ${c('awaiting_confirmation')}, and the recipient ${c('confirm')}s it or ${c('contest')}s it with a reason (EW-RFC 0014 §5). With ${c('executor: "none"')} there is no work at all, only an answer that closes the task: a ${c('decision')} (approve or decline) or a ${c('notice')} (seen).</p>
<p><strong>Consent comes first.</strong> The first task from someone new waits in the recipient's <em>Contact requests</em>. Accepting it allows the sender for good; blocking hides the sender and everything they send, and the sender is never told. Tasks from allowed senders go straight to the recipient's tasks (<em>For me</em> on the web, ${c('GET /v1/inbox')} here), and a trusted sender can be set to auto-accept.</p>
<p><strong>The board is private.</strong> On the web, the tasks asked of a person can also be seen as a board, with columns of their own. Each column belongs to one status, and a status can have several columns ("Doing" and "Waiting on others" can both be ${c('accepted')}). Moving a card between columns of the same status stays with that person: no event, no webhook, no e-mail, no e-work entry, and the API never shows columns. Moving it into another status is the action itself (accept, decline, complete, reopen), and that is all the other side ever sees. Like archiving in e-work (ADR-0019), a column is a local preference, never state.</p>
<p><strong>Agents are labeled.</strong> An API key acts as its account, and every task, answer and comment made with it carries ${c('via: <key name>')}. A task sent with ${c('requires_human: true')} can only be accepted, declined or completed by a person signed in on the web: an agent gets ${c('human_required')}.</p>
<p><strong>People need nothing installed.</strong> A task to an address that has no account arrives by e-mail with a link; signing in is a code sent to that same address.</p>

<h2 id="delivery">Your e-work address, and delivery</h2>
<p>When you sign in for the first time you choose an address, like ${c(`maria@${v.s.config.eworkAddressDomain}`)}. It is a real e-work identity on the host of ${c(v.s.config.eworkAddressDomain)}: any e-work app can send to it, and your tasks go out from it. This app keeps its keys and signs for you, with a ${c('human')} device for what you do on the web and an ${c('autonomous')} one for what your API keys and agents do, so e-work itself records which was which. The e-work app can join the same identity with a key of its own: see <a href="#custody">Devices and the e-work app</a>.${
  lockRule(v.s.config, 'en') ? ` ${lockRule(v.s.config, 'en')} Everyone else keeps using e-work with their e-mail.` : ''
}</p>
<p><strong>Receiving.</strong> Tasks sent to your address land in <em>For me</em> here, and a first contact shows up in <em>Contact requests</em> as a permission request you allow or ignore (ignoring is silent). Accepting, declining, completing and commenting go back to e-work as signed entries. When the sender's policy asks for a reason to decline (it lists the action in ${c('messageRequired')}, EW-RFC 0014 §3), declining needs a comment: the page asks for it, and the API answers 422 with ${c('field: "comment_required"')} without one, before anything reaches e-work.</p>
<p><strong>Sending.</strong> When the recipient's domain publishes ${c('/.well-known/ework')} (for example ${c('imake.codes')}, ${c('eworkprotocol.org')}, ${c('dainner.app')}), the task does not go by e-mail: it goes through the protocol, as EW-RFC 0010 §2 asks.</p>
<ol>
  <li>Your address sends a consent request, signed by your identity. It waits, silently, in the person's e-work requests, with the task title as a sample. (Without an address of your own, the gateway ${c(v.s.bridge?.client.handle ?? 'poc@eworkprotocol.org')} asks instead, naming you.)</li>
  <li>Once they allow it, their host creates an address for this relationship only, and the task is offered there, with a dedup key so a retry never duplicates it.</li>
  <li>What they do in their e-work (accept, decline, complete, messages) comes back here as status and activity, labeled ${c('via e-work')}. Your webhooks fire as usual.</li>
</ol>
<p>The task carries ${c('channel: "ework"')} and ${c('delivery: { network, domain, state, error }')}, where ${c('state')} is ${c('pending')}, ${c('awaiting_consent')}, ${c('delivering')}, ${c('delivered')} or ${c('failed')}. Everywhere else, tasks land here and the recipient gets an e-mail with a link.</p>
<p>Your comments and a cancellation travel as entries too. Under the gateway the protocol sees one issuer (EW-RFC 0010 §3), so a grant cannot tell its users apart; the gateway binds it to the sender named in the request, and anyone else gets ${c('state: "other_sender"')}. With your own address that question does not exist: the permission is yours.</p>

<h2 id="custody">Devices and the e-work app</h2>
<p>Your e-work identity is a set of keys (EW-RFC 0003). Its root says which devices act as you, in an identity document that the host of your address publishes. This server keeps the root, and two devices of its own: ${c('dev-web')}, class ${c('human')}, signs what you do on the website, and ${c('dev-agent')}, class ${c('autonomous')}, signs what your API keys and agents do. Keeping the root for you is custody, the case of ADR-0035.</p>
<p>The e-work app enters the same identity with your e-mail and a code, and keeps a key of its own: the key is born on the phone, tablet or computer, and only its public half leaves it. The code goes to the e-mail you sign in with, next to the three groups of digits the device shows. With the right code, this server adds the device's key to your identity document, with ${c('seq')} one higher and signed by the root, and publishes it on the host of your address, which takes only a document newer than the last one (EW-RFC 0003 §2). The device does not take this server's word for it: it waits until the host lists its key, as when one device approves another (EW-RFC 0003 §5).</p>
<p>Settings lists the devices of your identity as the host has them. A device the e-work app added has a Remove button: this server publishes the document without it, one ${c('seq')} higher again, and the host signs that device out at once. ${c('dev-web')} and ${c('dev-agent')} stay, since they are how this server acts for you.</p>
<p>The host of the address announces this service in the ${c('custody')} field of its discovery document. The field is not part of the protocol, and the host never calls the service. Two public endpoints, with no API key, since the code is the proof:</p>
${table(['Request', 'Body', 'Answer'], [
  [c('POST /v1/custody/devices'), c('{ "email", "device": { "id", "key" } }'), html`${c('202 { "expiresIn": 900 }')}, the same whether the address has an account or not.`],
  [c('POST /v1/custody/devices/confirm'), c('{ "email", "key", "code" }'), html`${c('200 { "did", "device" }')}: the identity the device joined, and its id.`],
])}
<p>${c('email')} is the e-mail you sign in with or your e-work address; the code always goes to the e-mail. ${c('id')} is ${c('dev-<platform>-...')}, where the platform is ${c('android')}, ${c('ios')}, ${c('macos')}, ${c('linux')} or ${c('windows')}, up to 64 lowercase letters, digits and hyphens, and ${c('key')} is ${c('ed25519:')} followed by the base64 of 32 bytes. Confirming names the key the code was asked for.</p>
${code(
  v,
  `curl -X POST ${base}/v1/custody/devices -H "Content-Type: application/json" \\
  -d '{"email": "maria@example.com", "device": {"id": "dev-android-0192a3b4-5c6d7e8f", "key": "ed25519:..."}}'
# => 202 { "expiresIn": 900 }

# Maria reads the code in her e-mail and types it on the device.

curl -X POST ${base}/v1/custody/devices/confirm -H "Content-Type: application/json" \\
  -d '{"email": "maria@example.com", "key": "ed25519:...", "code": "123456"}'
# => 200 { "did": "did:key:z6Mk...", "device": "dev-android-0192a3b4-5c6d7e8f" }`,
)}
${table(['HTTP', 'code', 'Meaning'], [
  ['422', c('code_invalid'), html`A wrong code. ${c('attemptsLeft')} says how many tries it still has, out of 5.`],
  ['410', c('code_expired'), 'No valid code for this key: it expired after 15 minutes, was used, ran out of tries, or was never asked for. Ask for a new one.'],
  ['409', c('device_taken'), 'The identity already has a device with this id or this key. The same device again, with a new code, is a repeat of a confirmation that worked, and answers 200.'],
  ['422', c('validation_error'), html`A malformed ${c('email')}, ${c('device.id')}, ${c('device.key')} or ${c('key')}; ${c('field')} says which.`],
  ['429', c('rate_limited'), html`Too many requests; see <a href="#limits">limits</a>. ${c('retryAfter')} and the ${c('Retry-After')} header say how many seconds to wait.`],
  ['502', c('ework_error'), 'The host of the address did not take the document. The code keeps working until it expires.'],
])}
<p>No answer depends on whether the address has an account here, as EW-RFC 0003 §7.4 asks of every public surface: an address with no account gets the same ${c('202')}, and confirming for it fails like a wrong code. Only whoever reads the e-mail learns which it was.</p>

<h2 id="auth">Authentication</h2>
<p>Send ${c('Authorization: Bearer ew_...')}. Keys are created in <a href="/api-keys">API keys</a> or by an agent through <a href="#agent-sign-in">agent sign in</a>, and are shown once.</p>
${table(['Permission', 'Can do'], [
  ['Full access', 'Everything in this reference, and every MCP tool.'],
  ['Sending only', html`${c('POST /v1/tasks')} and ${c('GET /v1/me')}. Good for a script that only emits tasks.`],
])}
<p>${c('GET /v1/me')} tells you which account and key you are using.</p>

<h2 id="send">Send a task</h2>
<p>${c('POST /v1/tasks')}</p>
${table(['Field', 'Type', 'Notes'], [
  [c('to'), 'string, required', 'Any e-mail address. Your own address makes a note to self (born accepted).'],
  [c('title'), 'string, required', 'Up to 200 characters. Short and imperative works best.'],
  [c('description'), 'string', 'Up to 10,000 characters. Markdown subset: bold, italic, lists, links, inline and fenced code. HTML is shown as text, images never load.'],
  [
    c('due'),
    'string',
    html`A day (${c('2026-11-10')}) or an ISO 8601 date-time. Give the offset (${c('2026-11-06T17:00:00-03:00')}); without one, the time is read in your time zone, the one your browser last reported here, or ${c(v.s.config.timeZone)}. Returned in UTC.`,
  ],
  [c('priority'), 'string', html`${c('low')}, ${c('normal')} (default), ${c('high')}, ${c('urgent')}.`],
  [c('action'), 'object', html`${c('{ "label": "Pay now", "url": "https://..." }')}: a button for the recipient. https only, label up to 40.`],
  [c('requires_human'), 'boolean', 'Only a person on the web can accept, decline or complete it.'],
  [c('executor'), 'string', html`Who does the work: ${c('recipient')} (default), ${c('sender')} (you, once they approve; they confirm at the end) or ${c('none')} (only an answer). A note to self is always ${c('recipient')}.`],
  [c('answer'), 'string', html`Only with ${c('executor: "none"')}: ${c('decision')} (default, approve or decline) or ${c('notice')} (seen).`],
  [c('metadata'), 'object', 'Your own JSON, up to 4 KB. Returned to the sender only, never shown to the recipient.'],
])}
<p>Send ${c('Idempotency-Key: <your id>')} to make retries safe: the same key with the same body returns the first response for 24 hours (with ${c('Idempotent-Replayed: true')}); with a different body it is a ${c('409')}.</p>
${code(
  v,
  `curl -X POST ${base}/v1/tasks \\
  -H "Authorization: Bearer $EWORK_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: invoice-42" \\
  -d '{
    "to": "maria@example.com",
    "title": "Pay the electricity bill",
    "description": "Invoice **#42**, R$ 180,00.",
    "due": "2026-11-10",
    "action": { "label": "Pay now", "url": "https://pay.example.com/inv_42" },
    "metadata": { "invoice": "inv_42" }
  }'`,
)}

<h2 id="object">The task object</h2>
${code(v, sampleTask(base))}
${table(['Field', 'Meaning'], [
  [c('status'), html`${c('sent')}, ${c('accepted')}, ${c('awaiting_confirmation')}, ${c('declined')}, ${c('completed')}, ${c('canceled')}.`],
  [c('direction'), html`${c('outgoing')} (you sent it), ${c('incoming')} (you received it) or ${c('self')}.`],
  [c('request'), 'For the recipient: true while it waits in Requests, from a sender not yet allowed.'],
  [c('executor'), html`${c('recipient')}, ${c('sender')} or ${c('none')}: who does the work.`],
  [c('answer'), html`Only when ${c('executor')} is ${c('none')}: ${c('{ "kind": "decision" | "notice", "options": ["yes", "no"], "given": "yes" | null }')}. A task that came from e-work with its own options lists those.`],
  [c('via'), 'Name of the API key that created it, or null when a person did it on the web.'],
  [c('events'), html`The activity, oldest first: ${c('created')}, ${c('accepted')}, ${c('declined')}, ${c('completed')}, ${c('reopened')}, ${c('canceled')}, ${c('commented')}, and ${c('executed')}, ${c('confirmed')}, ${c('contested')} when the sender does the work, ${c('answered')} (with the option as ${c('body')}) when nobody does. ${c('actor_type')} is ${c('human')}, ${c('agent')} or ${c('system')}.`],
  [c('url'), 'The page where a person sees and answers it.'],
])}
<p>A sender whose recipient blocked them keeps seeing ${c('sent')}. That is deliberate: a block is not an answer.</p>

<h2 id="lists">Inbox and sent</h2>
${table(['Request', 'Lists', 'view'], [
  [c('GET /v1/inbox'), 'Tasks sent to you', html`${c('todo')} (default), ${c('requests')}, ${c('done')}, ${c('all')}`],
  [c('GET /v1/tasks'), 'Tasks you sent', html`${c('open')}, ${c('closed')}, ${c('all')} (default)`],
])}
<p>Both take ${c('limit')} (1 to 100, default 20) and ${c('cursor')}. Responses are ${c('{ "object": "list", "data": [...], "has_more": true, "next_cursor": "..." }')}, newest first; list items omit ${c('events')}.</p>

<h2 id="wait">Get and wait</h2>
<p>${c('GET /v1/tasks/{id}')} returns one task with its events. Add ${c('wait=<seconds>')} (up to 55) to hold the request until something happens:</p>
${table(['Parameter', 'Effect'], [
  [c('wait'), 'Seconds to wait. Without it the request returns at once.'],
  [c('until'), html`Comma separated statuses, for example ${c('accepted,declined')}. Returns as soon as the task is in one of them.`],
  [c('since'), html`An ${c('updated_at')} you already saw. Without ${c('until')}, returns as soon as the task changed after it (comments included).`],
])}
<p>On timeout you get the task as it is, with a ${c('200')}. Loop, or use <a href="#webhooks">webhooks</a> or <a href="#events">live events</a>.</p>

<h2 id="respond">Respond and change</h2>
<p>${c('POST /v1/tasks/{id}/{action}')} with an optional ${c('{ "comment": "..." }')}.</p>
${table(['Action', 'Who', 'From', 'To'], [
  [c('accept'), 'recipient', 'sent, declined', 'accepted'],
  [c('decline'), 'recipient, with a comment when the task asks for one', 'sent, accepted', 'declined'],
  [c('complete'), 'recipient', 'sent, accepted', 'completed'],
  [c('reopen'), 'either side', 'completed', 'accepted'],
  [c('cancel'), 'sender', 'sent, accepted', 'canceled'],
])}
<p>When the sender does the work (${c('executor: "sender"')}), ${c('accept')} is the recipient's approval and the rest changes:</p>
${table(['Action', 'Who', 'From', 'To'], [
  [c('complete'), 'sender', 'accepted', 'awaiting_confirmation'],
  [c('confirm'), 'recipient', 'awaiting_confirmation', 'completed'],
  [c('contest'), 'recipient, with a comment', 'awaiting_confirmation', 'accepted'],
  [c('cancel'), 'sender', 'sent, accepted, awaiting_confirmation', 'canceled'],
])}
<p>When nobody does (${c('executor: "none"')}), the recipient answers with ${c('complete')} and ${c('{ "option": "yes" }')} or ${c('"no"')} (${c('"ack"')} for a notice), and the task is ${c('completed')} with ${c('answer.given')} set. Without ${c('option')} the first one counts.</p>
<p>Accepting or completing a request also allows its sender. Repeating an action that already happened returns the task unchanged.</p>

<h2 id="comments">Comments</h2>
<p>${c('POST /v1/tasks/{id}/comments')} with ${c('{ "body": "..." }')}, up to ${COMMENT_MAX.toLocaleString('en-US')} characters, a line break counting as one. Both sides see comments, and the other side gets ${c('task.commented')}. The comment that can go with an action, such as the reason for a contest, is cut at the same length.</p>
<p>Over e-work, the sender's comments always reach the recipient. The recipient's reach the sender when their relationship includes comments: this app grants every relationship the ${c('full')} level of EW-RFC 0007 §6, and sends each comment directed at the sender (EW-RFC 0015 §5.1). On a relationship at a lower level, such as one accepted here before 2026-11-05, a comment stays with whoever wrote it, through the API too. A note that goes with an action, such as the one on a completion, still travels with it. The task page says who will read a comment before it is written, and offers to raise the relationship.</p>

<h2 id="contacts">Contacts</h2>
<p>${c('GET /v1/contacts')} lists who may send to you. ${c('POST /v1/contacts')} with ${c('{ "email": "...", "state": "allowed" | "blocked" | "none", "auto_accept": true }')} changes it. Allowing a sender moves their waiting requests into the inbox; blocking hides them.</p>
<p>A first contact over e-work is different: it carries no task, only a request to send you tasks, and the task is offered after you grant it. ${c('GET /v1/requests')} lists the ones waiting (${c('{ "object": "ework_request", "id", "from", "name", "purpose", "sample", "state", "created_at" }')}, where ${c('sample')} is the title of the task that asked), and ${c('GET /v1/me')} counts them in ${c('inbox.ework_requests')}. ${c('POST /v1/requests/{id}/allow')} grants it, signed by the device of your API keys, so the protocol records that an agent granted it; ${c('POST /v1/requests/{id}/ignore')} drops it here without telling the sender, as on the Contact requests page.</p>

<h2 id="webhooks">Webhooks</h2>
<p>Add endpoints in <a href="/webhooks">Webhooks</a> or with ${c('POST /v1/webhooks')} ${c('{ "url": "https://...", "events": ["task.completed"] }')} (omit ${c('events')} for all). ${c('GET /v1/webhooks')} lists them and ${c('DELETE /v1/webhooks/{id}')} removes one. The signing secret comes back once on creation and is always visible on the Webhooks page.</p>
${table(['Event', 'Sent to', 'When'], [
  [c('task.received'), 'recipient', 'A task arrived (inbox or requests). Not sent for blocked senders.'],
  [c('task.accepted'), 'sender', 'The recipient accepted, by hand or automatically.'],
  [c('task.declined'), 'sender', 'The recipient declined.'],
  [c('task.completed'), 'sender', 'The recipient marked it as done.'],
  [c('task.reopened'), 'the other side', 'Someone reopened a completed task.'],
  [c('task.canceled'), 'recipient', 'The sender canceled.'],
  [c('task.commented'), 'the other side', 'A new comment.'],
  [c('task.executed'), 'recipient', 'The sender did the work and waits for confirmation.'],
  [c('task.confirmed'), 'sender', 'The recipient confirmed the work: the task is completed.'],
  [c('task.contested'), 'sender', 'The recipient sent the work back, with a reason in the events.'],
])}
<p>An answer to a task nobody does fires ${c('task.completed')}, with the chosen option in ${c('answer.given')}.</p>
<p>Each delivery is a ${c('POST')} with a JSON body ${c('{ "type", "timestamp", "data" }')}, where ${c('data')} is the task as the receiving account sees it, and three headers in the <a href="https://www.standardwebhooks.com">Standard Webhooks</a> format: ${c('webhook-id')}, ${c('webhook-timestamp')} and ${c('webhook-signature')}. Any 2xx counts as delivered; otherwise we retry after 10 s, 1 min, 5 min and 30 min. Endpoints must be public https URLs.</p>
${code(v, VERIFY)}

<h2 id="events">Live events</h2>
<p>${c('GET /v1/events')} holds a <a href="https://html.spec.whatwg.org/multipage/server-sent-events.html">Server-Sent Events</a> stream open, with the same Bearer key: what webhooks deliver, for an agent with no public URL to receive them. It opens with ${c('event: hello')} and the number of unread notifications, then sends one ${c('event: notification')} for each change on your tasks, as it happens. A comment line every 25 s keeps proxies from closing a quiet stream.</p>
${code(v, sampleEvents(base))}
${table(['Type', 'When'], [
  [html`${c('task.received')}, ${c('task.accepted')} and the rest`, 'The same moments as the webhooks above, to the same side.'],
  [c('task.request'), 'A task from someone new, waiting in your contact requests. What they do with it afterwards stays quiet until you allow them.'],
  [c('task.answered'), html`An answer to a task nobody does, in place of ${c('task.completed')}. ${c('body')} is the option.`],
  [c('contact.request'), html`Someone asks, over e-work, to send you tasks. ${c('task')} is ${c('null')}: the first task comes once you allow them.`],
])}
<p>The event ${c('id')} is the notification id. Nothing is replayed on reconnect: list the inbox or read the task for what happened while you were away. Blocked senders never produce one. On the web the same notifications fill the bell, for 90 days.</p>

<h2 id="sandbox">Test addresses</h2>
<p>Addresses at the reserved ${c('ework.test')} domain are simulated recipients. No e-mail goes out, and your webhooks fire exactly as with a person.</p>
${table(['Address', 'Behavior'], [
  [c('accept@ework.test'), 'Accepts after about 1.5 s.'],
  [c('complete@ework.test'), 'Accepts, then completes about 4 s later with a comment.'],
  [c('decline@ework.test'), 'Declines after about 1.5 s, with a comment.'],
  [c('anything-else@ework.test'), 'Never answers. Useful to test timeouts and cancel.'],
])}

<h2 id="mcp">MCP for agents</h2>
<p>An MCP server lives at ${c(`${base}/mcp`)} (Streamable HTTP, stateless JSON responses). Authenticate with the same API key. In Claude Code:</p>
${code(v, `claude mcp add --transport http ework ${base}/mcp \\
  --header "Authorization: Bearer ew_your_key"`)}
<p>Any client that takes a JSON config:</p>
${code(v, JSON.stringify({ mcpServers: { ework: { type: 'http', url: `${base}/mcp`, headers: { Authorization: 'Bearer ew_your_key' } } } }, null, 2))}
${table(['Tool', 'What it does'], TOOLS.map((tool) => [html`<span class="mono"><strong>${tool.name}</strong></span>`, tool.description]))}
<p><a href="/agents">Connect an agent</a> creates a key and fills these snippets in for you.</p>

<h2 id="agent-sign-in">Agent sign in</h2>
<p>An agent with no browser can get its own key with the person's help: it asks for a code, the person reads it from their e-mail, and the agent trades it for a key named after itself.</p>
${code(v, `curl -X POST ${base}/v1/auth/email -H "Content-Type: application/json" \\
  -d '{"email": "maria@example.com", "agent_name": "Maria assistant"}'

# Maria reads the 6-digit code in her e-mail and tells the agent.

curl -X POST ${base}/v1/auth/verify -H "Content-Type: application/json" \\
  -d '{"email": "maria@example.com", "code": "123456"}'
# => { "object": "api_key", "key": "ew_...", "name": "Maria assistant", ... }`)}
<p>The e-mail says an agent asked to connect, with the name it gave. Codes expire in 15 minutes and allow 5 attempts.</p>

<h2 id="errors">Errors</h2>
${code(v, JSON.stringify({ error: { code: 'validation_error', message: '`to` must be a valid e-mail address.', field: 'to', docs: `${base}/docs#errors` } }, null, 2))}
${table(['HTTP', 'code', 'Meaning'], [
  ['400', c('invalid_json'), 'The body is not a JSON object.'],
  ['401', c('unauthorized'), 'Missing, invalid or revoked key.'],
  ['403', c('insufficient_permission'), 'A sending-only key tried something else.'],
  ['403', c('forbidden'), 'Your side of the task cannot do that (a sender accepting, for example).'],
  ['403', c('human_required'), 'The task needs a person. Give them the task URL.'],
  ['404', c('not_found'), 'No such task, or not yours to see.'],
  ['409', c('invalid_state'), 'Not possible from the current status.'],
  ['409', c('idempotency_conflict'), 'Idempotency-Key reused with another body.'],
  ['413', c('payload_too_large'), `The body is over ${BODY_MAX / 1024} KB.`],
  ['422', c('validation_error'), html`A field is wrong; ${c('field')} says which.`],
  ['429', c('rate_limited'), 'Too fast or too much; see limits.'],
  ['500', c('internal_error'), 'Our fault.'],
  ['502', c('ework_error'), 'The e-work host did not take an action, a comment or a document. The reason goes to our logs; try again in a moment.'],
])}

<h2 id="limits">Limits</h2>
${table(['What', 'Limit'], [
  ['Requests per key', '10 per second, bursts of 20. Headers: RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset.'],
  ['Tasks per account', '500 per day.'],
  ['New recipients', '30 per day. Tasks to people who already allowed you do not count.'],
  ['E-mail to a stranger', 'At most one per sender per day, however many tasks they send.'],
  ['Sign-in codes', '5 per address per hour.'],
  ['Device codes', '5 per address and 20 per network each hour, 30 confirmations per network each hour, 5 tries per code.'],
  ['Webhook endpoints', '10 per account.'],
])}

<h2 id="protocol">How this maps to e-work</h2>
<p>This app is the <a href="https://eworkprotocol.org">e-work protocol</a> with the machinery out of sight. What you see here, and what it stands for in the protocol:</p>
${table(['Here', 'In the protocol'], [
  ['Your e-mail address', 'A handle: a readable alias over keys that belong to the person (EW-RFC 0003, ADR-0003, ADR-0009).'],
  ['Requests, allow, block', 'Consent before delivery (ADR-0006, EW-RFC 0007); a block is silent and leaves no oracle (ADR-0008, ADR-0020).'],
  [html`${c('via')} and "Needs a person"`, 'Autonomous actors are declared as such, and human approval is something only a person can give (ADR-0012, EW-RFC 0014).'],
  ['Activity', 'Entries as the unit of history (ADR-0014, EW-RFC 0015).'],
  ['Webhooks and e-mail', 'Bridges for issuers and for people outside the network (ADR-0007, EW-RFC 0010).'],
  ['Delivery to e-work domains', 'An issuer gateway with an organization identity: consent request, grant, offer to the relationship address (EW-RFC 0007, EW-RFC 0010 §3).'],
  ['Description', 'Limited, closed Markdown (ADR-0030).'],
  ['Reopen by the sender', 'The executor is not the one who confirms (ADR-0029).'],
  [
    'Devices in Settings, and the e-work app',
    'The identity document: devices signed in by the root, replaced only by a higher seq (EW-RFC 0003 §2, §5). This server holds the root under custody and adds a device after a code by e-mail (ADR-0035).',
  ],
])}
<p><strong>Left out on purpose</strong>, so the shape of the product could be judged on its own: end-to-end encryption (this server can read your tasks; in the protocol it cannot), keys in your hands (this server keeps the root and signs for you, so it could act without you; only a device that joins with the e-work app keeps a key of its own, and the root stays here even then), typed payloads, recurrence, escalation, compartments, and identity as keys with recovery. Do not put anything sensitive in this demo.</p>`;
  return { toc, body };
}

function llms(s: Services): string {
  const base = s.config.publicUrl;
  return `# e-work

> Send tasks to any e-mail address, track their status, and wait for people to answer. REST API and MCP server. Base URL: ${base}/v1

## Auth
- Header: \`Authorization: Bearer ew_...\`. Keys: ${base}/api-keys, or agent sign in below.
- \`GET /v1/me\`: who am I.

## Send
\`POST /v1/tasks\` JSON: \`to\` (e-mail, required), \`title\` (required, <=200), \`description\` (markdown subset), \`due\` (YYYY-MM-DD or ISO date-time; give the offset, or it is read in your time zone, by default ${s.config.timeZone}; returned in UTC), \`priority\` (low|normal|high|urgent), \`action\` ({label, url https}), \`requires_human\` (bool: only a person on the web can answer), \`executor\` (recipient|sender|none: who does the work; default recipient), \`answer\` (decision|notice, only with executor none), \`metadata\` (object, sender only). Optional header \`Idempotency-Key\`. Returns 201 with the task.

## Task
Fields: id, from, to, title, description, due, priority, status (sent|accepted|awaiting_confirmation|declined|completed|canceled), direction (outgoing|incoming|self), request (bool), executor, answer ({kind, options, given}, only with executor none), requires_human, action, via (API key name or null), url, created_at, updated_at, events[] (type, actor, actor_type human|agent|system, via, body, created_at).

## Who does it
- recipient (default): they accept, do it, complete it.
- sender: you do it once they approve. Their accept is the approval; you complete, the task goes to awaiting_confirmation, and they confirm (completed) or contest with a comment (back to accepted). Webhooks task.executed, task.confirmed, task.contested.
- none: no work, only an answer that closes the task. They complete with option yes|no (decision) or ack (notice); the task is completed with answer.given set.

## Read and wait
- \`GET /v1/inbox?view=todo|requests|done|all\`, \`GET /v1/tasks?view=open|closed|all\` (sent). \`limit\`, \`cursor\`.
- \`GET /v1/tasks/{id}?wait=30&until=accepted,declined,completed\`: long poll up to 55 s.

## Change
- \`POST /v1/tasks/{id}/accept|decline|complete|reopen|cancel|confirm|contest\` body \`{"comment"?, "option"?}\`. Recipient: accept, decline (comment required when the task from e-work asks for a reason, else 422 comment_required), complete, and confirm or contest (comment required) work the sender did. Sender: cancel, and complete when executor is sender. Either: reopen a completed task. \`option\` answers a task with executor none.
- \`POST /v1/tasks/{id}/comments\` body \`{"body"}\`, up to ${COMMENT_MAX} characters.
- \`human_required\` (403): the task needs a person; share its url.

## Your e-work address and delivery
Each account can have its own e-work address (name@${s.config.eworkAddressDomain}), chosen at first sign in; GET /v1/me returns it as ework_address.${
    lockRule(s.config, 'en') ? ` ${lockRule(s.config, 'en')} Other accounts have none, and use e-work with their e-mail.` : ''
  } Tasks sent to it arrive in GET /v1/inbox; first contacts appear as permission requests on the web and in GET /v1/requests. If the recipient's domain publishes /.well-known/ework, a task goes out through e-work from your address (consent request, then an offer to the relationship address), or from the gateway when you have none. Answers come back as status and activity (via "e-work"), and your actions and comments go back as signed entries. On a task that came in, a comment reaches the sender only when the relationship includes comments (level full, which this app grants); otherwise it stays with you. The task then has channel "ework" and, for the sender, delivery {network, domain, state: pending|awaiting_consent|delivering|delivered|failed|other_sender, error}. Other domains get the task here plus an e-mail.

## Devices (custody, for the e-work app)
This server keeps the root of each person's e-work identity, and its two devices: dev-web (class human, the website) and dev-agent (class autonomous, API keys and agents). The e-work app joins the identity with a key born on the device, and no API key: \`POST /v1/custody/devices\` {"email" (sign-in e-mail or e-work address), "device": {"id": "dev-android-...|dev-ios-...|dev-macos-...|dev-linux-...|dev-windows-...", "key": "ed25519:<base64 of 32 bytes>"}} answers 202 {"expiresIn": 900} whether the address has an account or not, and e-mails the account a code next to the three groups of digits of the key. \`POST /v1/custody/devices/confirm\` {"email", "key", "code"} answers 200 {"did", "device"} once the key is in the identity document on the host, one seq up and signed by the root; the device then checks the host for its key. Errors: 422 code_invalid (attemptsLeft), 410 code_expired, 409 device_taken, 429 rate_limited (retryAfter, Retry-After), 502 ework_error. Settings on the web lists the devices and removes the ones the app added; the host signs a removed device out.

## Board (web only)
On the web, each person can sort the tasks asked of them into columns of their own. Every column belongs to one status. Moving between columns of one status is private: nothing reaches the API, webhooks or e-work. Moving into another status is the matching action (accept, decline, complete, reopen) and reaches everyone as usual.

## Consent
The first task from a new sender waits in the recipient's contact requests until accepted. Blocked senders are silently dropped and keep seeing "sent". \`GET/POST /v1/contacts\` {email, state: allowed|blocked|none, auto_accept}. A first contact over e-work carries no task: \`GET /v1/requests\` lists them ({object: "ework_request", id, from, name, purpose, sample, state, created_at}; sample = the title of the task that asked; /v1/me counts them in inbox.ework_requests), \`POST /v1/requests/{id}/allow\` grants it (signed by the API keys' autonomous device) and the task is offered next, \`POST /v1/requests/{id}/ignore\` drops it silently.

## Webhooks
\`POST /v1/webhooks\` {url (public https), events[]}. Events: ${EVENT_TYPES.join(', ')}. Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature v1 HMAC-SHA256 with the whsec_ secret).

## Live events (SSE)
\`GET /v1/events\` with the Bearer key: a Server-Sent Events stream, for agents without a public URL. First \`event: hello\` data {object: "hello", unread}. Then one \`event: notification\` (id = notification id) per change on your tasks, at the same moments as the webhooks, data {object: "event", id, type, task, actor, body, url, created_at}. Types: the webhook events, plus task.request (a task from someone new, in contact requests), task.answered (an answer to a task with executor none, body = option) and contact.request (someone asks over e-work to send you tasks, task null). A ping comment every 25 s. No replay on reconnect: re-read the inbox.

## Test addresses
accept@ework.test (accepts), complete@ework.test (accepts then completes), decline@ework.test (declines), any other @ework.test (never answers). No e-mail is sent.

## MCP
Streamable HTTP at ${base}/mcp with the same Bearer key. Tools: ${TOOLS.map((t) => t.name).join(', ')}.
Claude Code: \`claude mcp add --transport http ework ${base}/mcp --header "Authorization: Bearer ew_..."\`

## Agent sign in (no browser)
1. \`POST /v1/auth/email\` {"email", "agent_name"}: e-mails a 6-digit code to the person.
2. Ask the person for the code.
3. \`POST /v1/auth/verify\` {"email", "code"}: returns {"key": "ew_..."} named after the agent.

## Errors
\`{"error": {"code", "message", "field"?, "docs"}}\`. Codes: invalid_json, unauthorized, insufficient_permission, forbidden, human_required, not_found, invalid_state, idempotency_conflict, payload_too_large, validation_error, rate_limited, internal_error, ework_error (502: the e-work host did not take it).

## Notes
Built on the e-work protocol (https://eworkprotocol.org). No end-to-end encryption yet: do not send anything sensitive.
`;
}

export function registerDocs(app: Hono<WebEnv>, s: Services): void {
  app.get('/docs', (c) => {
    const v = viewOf(s, c);
    const { toc, body } = docsBody(v);
    const page = html`<div class="docs">
  <nav class="docs-toc" aria-label="On this page">${toc.map(([id, label]) => html`<a href="#${id}">${label}</a>`)}</nav>
  <article class="docs-body">${body}</article>
</div>`;
    return c.html(v.account ? appPage(v, 'Docs', page) : publicPage(v, 'Docs', page));
  });

  app.get('/llms.txt', (c) => c.text(llms(s), 200, { 'content-type': 'text/plain; charset=utf-8' }));
}
