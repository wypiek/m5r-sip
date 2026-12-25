import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { CallPolicy, Contact, Device, HistoryEntry } from './protocol.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const CLAIM_TTL = DAY;
export const LINK_TTL = 10 * MINUTE;
export const SESSION_TTL = 365 * DAY;
/** How long a DNS record may be missing before the domain is let go. */
export const RELEASE_AFTER = 3 * DAY;
const HISTORY_KEEP = 200;

const MIGRATIONS = [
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
];

export type Account = { domain: string; dnsToken: string; callPolicy: CallPolicy; missingSince: number | null };
export type Session = { id: string; domain: string };

const secret = () => randomBytes(32).toString('base64url');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

// No I, L, O, U, 0 or 1: these get read aloud and typed by hand.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

export class Store {
  #db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    const version = this.#get<{ user_version: number }>('PRAGMA user_version')!.user_version;
    for (let v = version; v < MIGRATIONS.length; v++) {
      this.#tx(() => this.#db.exec(`${MIGRATIONS[v]}; PRAGMA user_version = ${v + 1};`));
    }
  }

  close() {
    this.#db.close();
  }

  #get<T>(sql: string, ...args: SQLInputValue[]) {
    return this.#db.prepare(sql).get(...args) as T | undefined;
  }
  #all<T>(sql: string, ...args: SQLInputValue[]) {
    return this.#db.prepare(sql).all(...args) as T[];
  }
  #run(sql: string, ...args: SQLInputValue[]) {
    return Number(this.#db.prepare(sql).run(...args).changes);
  }
  #tx<T>(fn: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.#db.exec('COMMIT');
      return out;
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  // --- Claiming a domain ---------------------------------------------------

  createClaim(domain: string) {
    const claim = { id: randomUUID(), secret: secret(), token: randomBytes(16).toString('hex'), expiresAt: Date.now() + CLAIM_TTL };
    this.#run('INSERT INTO claims VALUES (?, ?, ?, ?, ?)', claim.id, hash(claim.secret), domain, claim.token, claim.expiresAt);
    return claim;
  }

  getClaim(id: string, claimSecret: string) {
    return this.#get<{ domain: string; token: string }>(
      'SELECT domain, token FROM claims WHERE id = ? AND secret_hash = ? AND expires_at > ?',
      id, hash(claimSecret), Date.now(),
    );
  }

  /**
   * The claim's record is in DNS, so whoever holds it controls the domain now.
   * That may be a new owner, so anything the previous account left behind
   * (devices, contacts, history) goes. Returns null if the claim was already used.
   */
  completeClaim(id: string, label: string) {
    return this.#tx(() => {
      const claim = this.#get<{ domain: string; token: string }>('DELETE FROM claims WHERE id = ? RETURNING domain, token', id);
      if (!claim) return null;
      const now = Date.now();
      this.#run('DELETE FROM accounts WHERE domain = ?', claim.domain);
      this.#run('INSERT INTO accounts (domain, dns_token, created_at, checked_at) VALUES (?, ?, ?, ?)', claim.domain, claim.token, now, now);
      return { domain: claim.domain, token: this.#createSession(claim.domain, label) };
    });
  }

  // --- Accounts --------------------------------------------------------------

  getAccount(domain: string) {
    return this.#get<Account>(
      'SELECT domain, dns_token AS dnsToken, call_policy AS callPolicy, missing_since AS missingSince FROM accounts WHERE domain = ?',
      domain,
    );
  }

  setCallPolicy(domain: string, policy: CallPolicy) {
    this.#run('UPDATE accounts SET call_policy = ? WHERE domain = ?', policy, domain);
  }

  deleteAccount(domain: string) {
    this.#run('DELETE FROM accounts WHERE domain = ?', domain);
  }

  accountsToRecheck(olderThan: number, limit: number) {
    return this.#all<{ domain: string; dnsToken: string }>(
      'SELECT domain, dns_token AS dnsToken FROM accounts WHERE checked_at < ? ORDER BY checked_at LIMIT ?', olderThan, limit,
    );
  }

  /**
   * Record the result of a re-check. Returns true if the domain was released.
   * `token` guards against the domain having been re-claimed while we looked.
   */
  recordCheck(domain: string, token: string, status: 'present' | 'absent' | 'unknown', now = Date.now()) {
    if (status === 'present') {
      this.#run('UPDATE accounts SET checked_at = ?, missing_since = NULL WHERE domain = ? AND dns_token = ?', now, domain, token);
      return false;
    }
    if (status === 'unknown') {
      this.#run('UPDATE accounts SET checked_at = ? WHERE domain = ? AND dns_token = ?', now, domain, token);
      return false;
    }
    this.#run(
      'UPDATE accounts SET checked_at = ?, missing_since = COALESCE(missing_since, ?) WHERE domain = ? AND dns_token = ?',
      now, now, domain, token,
    );
    return this.#run('DELETE FROM accounts WHERE domain = ? AND dns_token = ? AND missing_since <= ?', domain, token, now - RELEASE_AFTER) > 0;
  }

  // --- Sessions (one per device) ---------------------------------------------

  #createSession(domain: string, label: string) {
    const token = secret();
    const now = Date.now();
    this.#run('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)', randomUUID(), hash(token), domain, label, now, now);
    return token;
  }

  getSession(token: string): Session | undefined {
    const now = Date.now();
    const s = this.#get<Session & { lastSeen: number }>(
      'SELECT id, domain, last_seen AS lastSeen FROM sessions WHERE token_hash = ? AND last_seen > ?', hash(token), now - SESSION_TTL,
    );
    if (s && now - s.lastSeen > MINUTE) this.#run('UPDATE sessions SET last_seen = ? WHERE id = ?', now, s.id);
    return s && { id: s.id, domain: s.domain };
  }

  devices(domain: string, currentId: string): Device[] {
    return this.#all<Omit<Device, 'current'>>(
      'SELECT id, label, created_at AS createdAt, last_seen AS lastSeen FROM sessions WHERE domain = ? ORDER BY last_seen DESC', domain,
    ).map((d) => ({ ...d, current: d.id === currentId }));
  }

  deleteSession(domain: string, id: string) {
    return this.#run('DELETE FROM sessions WHERE domain = ? AND id = ?', domain, id) > 0;
  }

  createLinkCode(domain: string) {
    const code = Array.from({ length: 10 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
    const expiresAt = Date.now() + LINK_TTL;
    this.#tx(() => {
      this.#run('DELETE FROM link_codes WHERE domain = ?', domain);
      this.#run('INSERT INTO link_codes VALUES (?, ?, ?)', hash(code), domain, expiresAt);
    });
    return { code: `${code.slice(0, 5)}-${code.slice(5)}`, expiresAt };
  }

  redeemLinkCode(code: string, label: string) {
    return this.#tx(() => {
      const row = this.#get<{ domain: string }>(
        'DELETE FROM link_codes WHERE code_hash = ? AND expires_at > ? RETURNING domain', hash(normalizeCode(code)), Date.now(),
      );
      return row ? { domain: row.domain, token: this.#createSession(row.domain, label) } : null;
    });
  }

  // --- People ----------------------------------------------------------------

  contacts(owner: string) {
    return this.#all<Contact>('SELECT domain, name FROM contacts WHERE owner = ? ORDER BY name COLLATE NOCASE, domain', owner);
  }
  isContact(owner: string, domain: string) {
    return !!this.#get('SELECT 1 FROM contacts WHERE owner = ? AND domain = ?', owner, domain);
  }
  /** Returns false when the address book is full. */
  putContact(owner: string, domain: string, name: string) {
    const { n } = this.#get<{ n: number }>('SELECT COUNT(*) AS n FROM contacts WHERE owner = ? AND domain != ?', owner, domain)!;
    if (n >= 2000) return false;
    this.#run('INSERT INTO contacts VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET name = excluded.name', owner, domain, name);
    return true;
  }
  deleteContact(owner: string, domain: string) {
    this.#run('DELETE FROM contacts WHERE owner = ? AND domain = ?', owner, domain);
  }

  blocks(owner: string) {
    return this.#all<{ domain: string }>('SELECT domain FROM blocks WHERE owner = ? ORDER BY domain', owner).map((b) => b.domain);
  }
  isBlocked(owner: string, domain: string) {
    return !!this.#get('SELECT 1 FROM blocks WHERE owner = ? AND domain = ?', owner, domain);
  }
  putBlock(owner: string, domain: string) {
    const { n } = this.#get<{ n: number }>('SELECT COUNT(*) AS n FROM blocks WHERE owner = ? AND domain != ?', owner, domain)!;
    if (n >= 2000) return false;
    this.#run('INSERT OR IGNORE INTO blocks VALUES (?, ?)', owner, domain);
    return true;
  }
  deleteBlock(owner: string, domain: string) {
    this.#run('DELETE FROM blocks WHERE owner = ? AND domain = ?', owner, domain);
  }

  // --- History -----------------------------------------------------------------

  addHistory(owner: string, e: Omit<HistoryEntry, 'id'>) {
    // The account may have been deleted or released mid-call.
    if (!this.getAccount(owner)) return;
    this.#run(
      'INSERT INTO history (owner, peer, direction, outcome, video, started_at, duration) VALUES (?, ?, ?, ?, ?, ?, ?)',
      owner, e.peer, e.direction, e.outcome, e.video ? 1 : 0, e.startedAt, e.duration,
    );
    this.#run(
      'DELETE FROM history WHERE owner = ? AND id <= (SELECT id FROM history WHERE owner = ? ORDER BY id DESC LIMIT 1 OFFSET ?)',
      owner, owner, HISTORY_KEEP,
    );
  }
  history(owner: string) {
    return this.#all<Omit<HistoryEntry, 'video'> & { video: number }>(
      'SELECT id, peer, direction, outcome, video, started_at AS startedAt, duration FROM history WHERE owner = ? ORDER BY id DESC', owner,
    ).map((h): HistoryEntry => ({ ...h, video: !!h.video }));
  }
  clearHistory(owner: string) {
    this.#run('DELETE FROM history WHERE owner = ?', owner);
  }

  // --- Housekeeping --------------------------------------------------------------

  prune(now = Date.now()) {
    this.#run('DELETE FROM claims WHERE expires_at <= ?', now);
    this.#run('DELETE FROM link_codes WHERE expires_at <= ?', now);
    this.#run('DELETE FROM sessions WHERE last_seen <= ?', now - SESSION_TTL);
  }
}
