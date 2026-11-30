import { mkdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';

export type Params = Record<string, unknown>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  locale TEXT NOT NULL DEFAULT 'en',
  notify_email INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  user_agent TEXT
);

CREATE TABLE IF NOT EXISTS login_codes (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  link_hash TEXT,
  next_path TEXT,
  key_name TEXT,
  locale TEXT NOT NULL DEFAULT 'en',
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS login_codes_email ON login_codes(email, purpose, created_at);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  hint TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  permission TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  sender_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  sender_email TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  placement TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  due TEXT,
  priority TEXT NOT NULL DEFAULT 'normal',
  status TEXT NOT NULL,
  action_label TEXT,
  action_url TEXT,
  requires_human INTEGER NOT NULL DEFAULT 0,
  metadata TEXT,
  via TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  seen_at TEXT,
  channel TEXT NOT NULL DEFAULT 'poc',
  bridge_state TEXT,
  bridge_uid TEXT,
  bridge_alias TEXT,
  bridge_error TEXT,
  bridge_seen INTEGER NOT NULL DEFAULT 0,
  bridge_checked_at TEXT,
  -- Who does the work: recipient, sender (ADR-0029) or none (an answer closes it).
  executor TEXT NOT NULL DEFAULT 'recipient',
  answer_kind TEXT,
  answer TEXT,
  answer_options TEXT
);
CREATE INDEX IF NOT EXISTS tasks_recipient ON tasks(recipient_email, placement, status);
CREATE INDEX IF NOT EXISTS tasks_sender ON tasks(sender_id, created_at);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  actor_email TEXT,
  actor_kind TEXT NOT NULL,
  via TEXT,
  body TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_task ON events(task_id, created_at);

CREATE TABLE IF NOT EXISTS contacts (
  owner_email TEXT NOT NULL,
  sender_email TEXT NOT NULL,
  state TEXT NOT NULL,
  auto_accept INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_email, sender_email)
);

CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  events TEXT NOT NULL,
  secret TEXT NOT NULL,
  created_at TEXT NOT NULL,
  disabled_at TEXT
);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  response_status INTEGER,
  error TEXT,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS deliveries_webhook ON deliveries(webhook_id, created_at);

CREATE TABLE IF NOT EXISTS request_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  key_name TEXT,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS request_logs_account ON request_logs(account_id, id);

CREATE TABLE IF NOT EXISTS idempotency (
  account_id TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status INTEGER NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, key)
);

-- What the e-work bridge knows about each recipient handle it knocked on.
CREATE TABLE IF NOT EXISTS bridge_consents (
  handle TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  alias TEXT,
  knocked_at TEXT,
  -- The sender named in the consent request. The grant covers that person only.
  requested_by TEXT,
  updated_at TEXT NOT NULL
);

-- What each issuer (the gateway or a person's own identity) knows about each
-- handle it knocked on. Replaces bridge_consents, which only knew the gateway.
CREATE TABLE IF NOT EXISTS ework_consents (
  issuer TEXT NOT NULL,
  handle TEXT NOT NULL,
  state TEXT NOT NULL,
  alias TEXT,
  knocked_at TEXT,
  requested_by TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (issuer, handle)
);

-- Consent requests waiting in a person's e-work quarantine, mirrored here.
CREATE TABLE IF NOT EXISTS ework_requests (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  name TEXT,
  purpose TEXT,
  sample TEXT,
  created TEXT NOT NULL,
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- A person's board. Each column subdivides one official status and belongs to
-- that person alone: nobody else sees it, and moving a card between columns of
-- the same status tells nobody. A NULL name shows the status's own name.
CREATE TABLE IF NOT EXISTS board_columns (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  name TEXT,
  position INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS board_columns_account ON board_columns(account_id, status, position);

-- Which column a card sits in. Holds only while the column's status is still
-- the task's status; otherwise the card shows in the first column of its status.
CREATE TABLE IF NOT EXISTS board_cards (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  column_id TEXT NOT NULL REFERENCES board_columns(id) ON DELETE CASCADE,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, task_id)
);

-- The notification center: what happened to a person's tasks. A row is born
-- where the app tells that account about a change (the webhook moments) and
-- when a consent request reaches them over e-work. Read when seen.
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  actor TEXT,
  body TEXT,
  created_at TEXT NOT NULL,
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS notifications_account ON notifications(account_id, created_at);
CREATE INDEX IF NOT EXISTS notifications_unread ON notifications(account_id, read_at);

-- Requests to add a device to an identity whose root this app keeps (custody,
-- ADR-0035 of e-work): the device's id and public key, and the code e-mailed to
-- the account. Found again by the address it was asked for and the key. A
-- request for an address with no identity here keeps a row too, with no
-- account and a code nobody has, so that confirming answers the same whether
-- the account exists or not (EW-RFC 0003 §7.4).
CREATE TABLE IF NOT EXISTS device_entries (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  device_key TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS device_entries_lookup ON device_entries(email, device_key, created_at);

CREATE TABLE IF NOT EXISTS emails (
  id TEXT PRIMARY KEY,
  to_email TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT,
  status TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS emails_to ON emails(to_email, kind, created_at);

-- The e-work entries a task's copy here already took, by uid. A place in the
-- host's list is not an identity: the reference host orders that list by a
-- counter of each identity, and an entry applied a second time turned a decline
-- back into an accept. refused_status is the task's status when the entry
-- was refused (a complete that arrives while the task is still sent): the entry
-- is tried again once the task has moved, and the column goes back to NULL
-- when it is taken.
CREATE TABLE IF NOT EXISTS bridge_entries (
  task_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  refused_status TEXT,
  PRIMARY KEY (task_id, uid)
);
`;

function bind(params: Params): Record<string, SQLInputValue> {
  const out: Record<string, SQLInputValue> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) out[key] = null;
    else if (typeof value === 'boolean') out[key] = value ? 1 : 0;
    else out[key] = value as SQLInputValue;
  }
  return out;
}

export class Db {
  readonly sqlite: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(file.replace(/\/[^/]*$/, '') || '.', { recursive: true });
    this.sqlite = new DatabaseSync(file);
    this.sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.sqlite.exec(SCHEMA);
    this.migrate();
  }

  /** Columns added after the first deploy. CREATE TABLE IF NOT EXISTS does not add them. */
  private migrate(): void {
    const columns = new Set(
      (this.sqlite.prepare(`PRAGMA table_info(tasks)`).all() as Array<{ name: string }>).map((c) => c.name),
    );
    const added: Array<[string, string]> = [
      ['channel', `TEXT NOT NULL DEFAULT 'poc'`],
      ['bridge_state', 'TEXT'],
      ['bridge_uid', 'TEXT'],
      ['bridge_alias', 'TEXT'],
      ['bridge_error', 'TEXT'],
      ['bridge_seen', 'INTEGER NOT NULL DEFAULT 0'],
      ['bridge_checked_at', 'TEXT'],
      ['executor', `TEXT NOT NULL DEFAULT 'recipient'`],
      ['answer_kind', 'TEXT'],
      ['answer', 'TEXT'],
      ['answer_options', 'TEXT'],
    ];
    for (const [name, type] of added) {
      if (!columns.has(name)) this.sqlite.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
    }
    this.sqlite.exec(`CREATE INDEX IF NOT EXISTS tasks_bridge ON tasks(channel, bridge_state)`);
    const consentColumns = new Set(
      (this.sqlite.prepare(`PRAGMA table_info(bridge_consents)`).all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!consentColumns.has('requested_by')) this.sqlite.exec(`ALTER TABLE bridge_consents ADD COLUMN requested_by TEXT`);
    const entryColumns = new Set(
      (this.sqlite.prepare(`PRAGMA table_info(bridge_entries)`).all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!entryColumns.has('refused_status')) this.sqlite.exec(`ALTER TABLE bridge_entries ADD COLUMN refused_status TEXT`);
    if (!columns.has('bridge_issuer')) this.sqlite.exec(`ALTER TABLE tasks ADD COLUMN bridge_issuer TEXT`);
    // On a task that came in: the relationship it came by, and the status level
    // in force for it (EW-RFC 0007 §6), which decides whether a comment reaches
    // the sender (EW-RFC 0015 §5.1).
    if (!columns.has('bridge_consent')) this.sqlite.exec(`ALTER TABLE tasks ADD COLUMN bridge_consent TEXT`);
    if (!columns.has('bridge_level')) this.sqlite.exec(`ALTER TABLE tasks ADD COLUMN bridge_level TEXT`);
    // On a task that came in: the actions its policy asks a written reason for
    // (`messageRequired`, EW-RFC 0014 §3), as a JSON list. The person's host
    // refuses those actions without one, so the page asks before sending.
    if (!columns.has('message_required')) this.sqlite.exec(`ALTER TABLE tasks ADD COLUMN message_required TEXT`);
    // Each account can own an e-work identity: address, keys and devices.
    const accountColumns = new Set(
      (this.sqlite.prepare(`PRAGMA table_info(accounts)`).all() as Array<{ name: string }>).map((c) => c.name),
    );
    for (const name of ['ework_handle', 'ework_did', 'ework_secret', 'ework_web_secret', 'ework_agent_secret', 'ework_created_at']) {
      if (!accountColumns.has(name)) this.sqlite.exec(`ALTER TABLE accounts ADD COLUMN ${name} TEXT`);
    }
    // The IANA time zone the person's browser last reported (see src/time.ts).
    if (!accountColumns.has('time_zone')) this.sqlite.exec(`ALTER TABLE accounts ADD COLUMN time_zone TEXT`);
    this.sqlite.exec(`CREATE UNIQUE INDEX IF NOT EXISTS accounts_ework_handle ON accounts(ework_handle) WHERE ework_handle IS NOT NULL`);
    this.sqlite.exec(`CREATE INDEX IF NOT EXISTS tasks_ework_uid ON tasks(bridge_uid)`);
    // The gateway's consents move to the issuer-keyed table; the issuer is filled in at start.
    this.sqlite.exec(
      `INSERT OR IGNORE INTO ework_consents (issuer, handle, state, alias, knocked_at, requested_by, updated_at)
       SELECT '', handle, state, alias, knocked_at, requested_by, updated_at FROM bridge_consents`,
    );
    this.sqlite.exec(`DELETE FROM bridge_consents`);
  }

  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.sqlite.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  get<T>(sql: string, params: Params = {}): T | undefined {
    return this.statement(sql).get(bind(params)) as T | undefined;
  }

  all<T>(sql: string, params: Params = {}): T[] {
    return this.statement(sql).all(bind(params)) as T[];
  }

  run(sql: string, params: Params = {}): number {
    return Number(this.statement(sql).run(bind(params)).changes);
  }

  tx<T>(fn: () => T): T {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.sqlite.exec('COMMIT');
      return result;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }

  ping(): boolean {
    return this.get<{ ok: number }>('SELECT 1 AS ok')?.ok === 1;
  }

  close(): void {
    this.sqlite.close();
  }
}
