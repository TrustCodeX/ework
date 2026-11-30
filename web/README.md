# e-work web client

The web client for the [e-work protocol](https://eworkprotocol.org). It runs in
Docker alongside a federated e-work host. Use your own domain and an SMTP
provider to sign users in with a code and let them create and use e-work addresses.

## The whole idea in one call

```bash
curl -X POST https://ework.example.com/v1/tasks \
  -H "Authorization: Bearer $EWORK_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"to": "maria@example.com", "title": "Pay the electricity bill", "due": "2026-11-10"}'
```

Maria gets an e-mail with one button. She signs in with a code (no password, no app), accepts,
and later marks it as done. The sender sees every step in the dashboard, on a webhook, or by
waiting on the task with long polling.

## Four surfaces, one model

| Surface | For | Where |
|---|---|---|
| Web app (English and Portuguese) | People: inbox, requests, sent, task page, contacts | `/` |
| REST API | Developers and scripts | `/v1`, documented at `/docs` |
| MCP server | AI agents (Claude Code, any MCP client) | `/mcp` |
| Plain-text reference | Agents that read docs | `/llms.txt` |

## What it keeps from the protocol, and what it hides

Kept, because it is what makes e-work different:

- **Consent before delivery.** The first task from someone new waits in Requests. Accept once and
  they are a contact; block them and they are gone, silently (the sender keeps seeing "sent").
- **Agents are labeled, and some things need a person.** Everything done with an API key shows
  `via <key name>`. A task with `requires_human` can only be answered by a person on the web.
- **History.** Every task has an activity log: who did what, and comments.
- **A real e-work address per person.** At first sign in each person picks `name@<site domain>`
  (on ework.imake.codes, `name@imake.codes`), created on the e-work host of that domain. Tasks to it arrive here; tasks from it go out through
  the protocol (consent request, grant, offer, answers back as signed entries). The POC keeps the
  keys, says so on screen, and signs with a `human` device for web actions and an `autonomous` one
  for agents. E-mail is only the fallback for domains without e-work, as EW-RFC 0010 §2 asks, and
  a gateway identity issues for people who have not picked an address yet.
- **On a company's own site, addresses are for its people.** With `ADDRESS_EMAIL_DOMAINS` set,
  only an account whose e-mail ends in one of those domains (or is one of the single e-mails in
  `ADDRESS_EMAIL_EXCEPTIONS`, an agent's for example) can create an address there. Otherwise
  anyone could sign in with any e-mail, take `finance@` and send tasks in the company's name.
  Signing in stays open, because that is how people answer the tasks e-mailed to them, and
  everyone else is told why there is no address for them. Off by default, as on
  ework.imake.codes.
- **Devices of your own.** The e-work app joins the same identity with the account's e-mail and a
  code, with a key born on the phone: this server keeps the root, adds the phone's key to the
  identity document and publishes it on the host (custody, ADR-0035 of e-work). Settings lists
  the devices and removes the ones the app added.

Hidden or left out on purpose: identity as keys with recovery words (sign in is an e-mail code),
end-to-end encryption (the server can read tasks here), federation (one host), compartments,
typed payloads, recurrence and escalation. The docs page has the full mapping to the RFCs and
ADRs, under "How this maps to e-work".

## Built for agents

- `claude mcp add --transport http ework https://ework.example.com/mcp --header "Authorization: Bearer ew_..."`
- Tools: `send_task`, `list_inbox`, `list_sent`, `get_task`, `update_task`, `comment_on_task`,
  `wait_for_task`, `whoami`.
- Test addresses that answer by themselves: `accept@ework.test`, `complete@ework.test`,
  `decline@ework.test`. Any other `@ework.test` address never answers.
- Agent sign in without a browser: `POST /v1/auth/email`, the person reads the code from their
  e-mail, `POST /v1/auth/verify` returns a key named after the agent.

## Run it

Node 24 or later. TypeScript runs as is (type stripping): there is no build step.

```bash
npm install
npm run dev        # http://localhost:8080, sign-in codes are printed in the terminal
npm run check      # typecheck + tests
```

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | HTTP port |
| `PUBLIC_URL` | `http://localhost:$PORT` | Origin used in links, e-mails and CSRF checks |
| `ALIAS_HOSTS` | none | Comma-separated older names of this server, redirected (308) to the same path at `PUBLIC_URL` |
| `DATA_DIR` | `./data` | Where the SQLite database lives |
| `SMTP_URL` | none | `smtps://user:pass@host:465`. Without it, e-mails go to stdout |
| `MAIL_FROM` | `e-work <poc@eworkprotocol.org>` | Must match the SMTP account |
| `NODE_ENV` | none | `production` turns off private webhook targets and requires SMTP for `/readyz` |
| `APP_VERSION` | `dev` | Shown in the MCP server info and logs |
| `SANDBOX_SCALE` | `1` | Speeds up the simulated recipients (tests use `0.02`) |
| `EWORK_BRIDGE_PROFILE` | none | Base64 JSON of the bridge identity (`handle`, `did`, `secret`, `device`, `device_secret`). Without it, every task stays here |
| `EWORK_BRIDGE_NAME` | `e-work` | Name shown in the gateway's consent request |
| `EWORK_ADDRESS_DOMAIN` | the site's own domain | Where people's own addresses are created. `ework.imake.codes` gives `imake.codes`; a local address gives `eworkprotocol.org` |
| `ADDRESS_EMAIL_DOMAINS` | none | Comma-separated e-mail domains (`company.example`, with or without the `@`) whose accounts may create an address. Set this or the next one and the lock is on: nobody else may. Exact domains only, no subdomains. Unset both, and anyone who signs in may |
| `ADDRESS_EMAIL_EXCEPTIONS` | none | Comma-separated single e-mails that may create an address too, outside those domains (an agent's, say). Alone, it gives addresses to these e-mails only. The log at start counts them and never lists them |
| `TIME_ZONE` | `America/Sao_Paulo` | IANA zone for times until a person's browser reports theirs, and for e-mails and API calls of someone who never opened the site |

## Run with Docker Compose

Follow the [Docker installation guide](https://eworkprotocol.org/docs/self-host/)
to configure a host, HTTPS, discovery and outbound mail. The `web` profile
runs the client from `docker.io/trustcodex/ework:web`.

The public `web` image and revision tags (`web-<commit SHA>`) are built from
this directory for Linux AMD64 and ARM64. Build a local copy from the
repository root with `docker build -t ework-web:dev web`.

## Layout

```
src/
  server.ts        process entry: worker, housekeeping, HTTP
  app.ts           routes: /v1, /mcp, web, static, health
  tasks.ts         the domain: tasks, consent, lifecycle, notifications, sandbox
  auth.ts          e-mail codes, sessions, API keys
  custody.ts       the e-work app joins an identity by e-mail and code (/v1/custody)
  api.ts           REST API
  mcp.ts           MCP server (Streamable HTTP, stateless)
  webhooks.ts      Standard Webhooks signing, delivery, SSRF guard
  bridge.ts        e-work first: knock, offer, entries back
  ework/           protocol client: canonical JSON, Ed25519, request signatures, RPC
  web/             server-rendered pages
  i18n.ts          English and Portuguese
test/              node:test suites, no network
```

## License

The web client is available under the [Apache License 2.0](LICENSE).
