import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

/** Applied in order, once each. Never edit one that has shipped: add another. */
export const MIGRATIONS = [
  `
  CREATE TABLE accounts (
    domain TEXT PRIMARY KEY,
    dns_token TEXT NOT NULL,
    call_policy TEXT NOT NULL DEFAULT 'anyone',
    created_at INTEGER NOT NULL,
    checked_at INTEGER NOT NULL,
    missing_since INTEGER
  ) STRICT;
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    domain TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX sessions_domain ON sessions(domain);
  CREATE TABLE claims (
    id TEXT PRIMARY KEY,
    secret_hash TEXT NOT NULL,
    domain TEXT NOT NULL,
    token TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE link_codes (
    code_hash TEXT PRIMARY KEY,
    domain TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE contacts (
    owner TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
    domain TEXT NOT NULL,
    name TEXT NOT NULL,
    PRIMARY KEY (owner, domain)
  ) STRICT;
  CREATE TABLE blocks (
    owner TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
    domain TEXT NOT NULL,
    PRIMARY KEY (owner, domain)
  ) STRICT;
  CREATE TABLE history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
    peer TEXT NOT NULL,
    direction TEXT NOT NULL,
    outcome TEXT NOT NULL,
    video INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    duration INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX history_owner ON history(owner, id);
  `,
  `
  -- One row per conversation. direct_key is both domains, sorted, so that two
  -- people can only ever have one chat between them.
  CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    direct_key TEXT UNIQUE,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE members (
    chat_id TEXT NOT NULL REFERENCES chats ON DELETE CASCADE,
    domain TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
    admin INTEGER NOT NULL DEFAULT 0,
    muted INTEGER NOT NULL DEFAULT 0,
    -- Only messages after this id are visible to this member.
    since INTEGER NOT NULL,
    last_read INTEGER NOT NULL,
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (chat_id, domain)
  ) STRICT;
  CREATE INDEX members_domain ON members(domain);
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL REFERENCES chats ON DELETE CASCADE,
    sender TEXT NOT NULL,
    -- NULL for something a person wrote; otherwise what happened, with the details in body.
    event TEXT,
    body TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    nonce TEXT,
    UNIQUE (sender, nonce)
  ) STRICT;
  CREATE INDEX messages_chat ON messages(chat_id, id);
  CREATE TABLE files (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    message_id INTEGER REFERENCES messages ON DELETE SET NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX files_message ON files(message_id);
  CREATE INDEX files_owner ON files(owner);

  -- People leave chats by many routes (leaving, being removed, their account
  -- going away), so tidying up afterwards lives here rather than in each of them.
  CREATE TRIGGER members_gone AFTER DELETE ON members BEGIN
    DELETE FROM chats WHERE id = OLD.chat_id AND NOT EXISTS (SELECT 1 FROM members WHERE chat_id = OLD.chat_id);
    UPDATE members SET admin = 1
      WHERE chat_id = OLD.chat_id AND OLD.admin = 1
        AND NOT EXISTS (SELECT 1 FROM members WHERE chat_id = OLD.chat_id AND admin = 1)
        AND domain = (SELECT domain FROM members WHERE chat_id = OLD.chat_id ORDER BY joined_at, domain LIMIT 1);
  END;
  `,
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE push_subscriptions (
    session_id TEXT PRIMARY KEY REFERENCES sessions ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL
  ) STRICT;
  CREATE TABLE invites (
    code TEXT PRIMARY KEY,
    note TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    used_by TEXT,
    used_at INTEGER
  ) STRICT;
  CREATE TABLE bans (domain TEXT PRIMARY KEY, created_at INTEGER NOT NULL) STRICT;
  ALTER TABLE claims ADD COLUMN invite TEXT;
  `,
  `
  ALTER TABLE accounts ADD COLUMN name TEXT NOT NULL DEFAULT '';
  CREATE TABLE photos (
    domain TEXT PRIMARY KEY REFERENCES accounts ON DELETE CASCADE,
    id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    bytes BLOB NOT NULL
  ) STRICT;
  -- Set for recordings: how many seconds.
  ALTER TABLE files ADD COLUMN seconds INTEGER;
  -- People who called support and still need an answer.
  CREATE TABLE support_requests (
    domain TEXT PRIMARY KEY REFERENCES accounts ON DELETE CASCADE,
    kind TEXT NOT NULL,
    at INTEGER NOT NULL
  ) STRICT;
  `,
];

/** Thin convenience layer over SQLite, shared by the stores. */
export class Database {
  readonly raw: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    const version = this.get<{ user_version: number }>('PRAGMA user_version')!.user_version;
    if (version > MIGRATIONS.length) throw new Error('This database was made by a newer version of M5R');
    for (let v = version; v < MIGRATIONS.length; v++) {
      this.tx(() => this.raw.exec(`${MIGRATIONS[v]}; PRAGMA user_version = ${v + 1};`));
    }
  }

  get<T>(sql: string, ...args: SQLInputValue[]) {
    return this.raw.prepare(sql).get(...args) as T | undefined;
  }
  all<T>(sql: string, ...args: SQLInputValue[]) {
    return this.raw.prepare(sql).all(...args) as T[];
  }
  /** Returns how many rows changed. */
  run(sql: string, ...args: SQLInputValue[]) {
    return Number(this.raw.prepare(sql).run(...args).changes);
  }
  tx<T>(fn: () => T): T {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.raw.exec('COMMIT');
      return out;
    } catch (err) {
      this.raw.exec('ROLLBACK');
      throw err;
    }
  }
  close() {
    this.raw.close();
  }
}
