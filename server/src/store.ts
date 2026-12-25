import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { Database } from './db.ts';
import { UserError } from './errors.ts';
import type { AdminAccount, CallPolicy, Contact, Device, HistoryEntry, Invite, Person } from './protocol.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const CLAIM_TTL = DAY;
export const LINK_TTL = 10 * MINUTE;
export const SESSION_TTL = 365 * DAY;
/** How long a DNS record may be missing before the domain is let go. */
export const RELEASE_AFTER = 3 * DAY;
const HISTORY_KEEP = 200;


export type Account = { domain: string; name: string; dnsToken: string; callPolicy: CallPolicy; missingSince: number | null };
export type Session = { id: string; domain: string };

const secret = () => randomBytes(32).toString('base64url');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

// No I, L, O, U, 0 or 1: these get read aloud and typed by hand.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const randomCode = (length: number) => Array.from({ length }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

export class Store {
  #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  // --- Claiming a domain ---------------------------------------------------

  createClaim(domain: string, invite: string | null = null) {
    const claim = { id: randomUUID(), secret: secret(), token: randomBytes(16).toString('hex'), expiresAt: Date.now() + CLAIM_TTL };
    this.#db.run(
      'INSERT INTO claims (id, secret_hash, domain, token, expires_at, invite) VALUES (?, ?, ?, ?, ?, ?)',
      claim.id, hash(claim.secret), domain, claim.token, claim.expiresAt, invite,
    );
    return claim;
  }

  getClaim(id: string, claimSecret: string) {
    return this.#db.get<{ domain: string; token: string; invite: string | null }>(
      'SELECT domain, token, invite FROM claims WHERE id = ? AND secret_hash = ? AND expires_at > ?',
      id, hash(claimSecret), Date.now(),
    );
  }

  /**
   * The claim's record is in DNS, so whoever holds it controls the domain now.
   * That may be a new owner, so anything the previous account left behind
   * (devices, contacts, history) goes. Returns null if the claim was already used.
   */
  completeClaim(id: string, label: string, needsInvite = false) {
    return this.#db.tx(() => {
      const claim = this.#db.get<{ domain: string; token: string; invite: string | null }>('DELETE FROM claims WHERE id = ? RETURNING domain, token, invite', id);
      if (!claim) return null;
      const now = Date.now();
      if (needsInvite) {
        const ok = this.#db.run('UPDATE invites SET used_by = ?, used_at = ? WHERE code = ? AND used_by IS NULL', claim.domain, now, claim.invite);
        if (!ok) throw new UserError('That invite was used or withdrawn in the meantime. Ask for another one.', 403);
      }
      this.#db.run('DELETE FROM accounts WHERE domain = ?', claim.domain);
      this.#db.run('INSERT INTO accounts (domain, dns_token, created_at, checked_at) VALUES (?, ?, ?, ?)', claim.domain, claim.token, now, now);
      return { domain: claim.domain, token: this.#createSession(claim.domain, label) };
    });
  }

  // --- Accounts --------------------------------------------------------------

  getAccount(domain: string) {
    return this.#db.get<Account>(
      'SELECT domain, name, dns_token AS dnsToken, call_policy AS callPolicy, missing_since AS missingSince FROM accounts WHERE domain = ?',
      domain,
    );
  }

  setCallPolicy(domain: string, policy: CallPolicy) {
    this.#db.run('UPDATE accounts SET call_policy = ? WHERE domain = ?', policy, domain);
  }

  deleteAccount(domain: string) {
    this.#db.run('DELETE FROM accounts WHERE domain = ?', domain);
  }

  /**
   * The server's own domain, which nobody can sign in to. It is an account so
   * that it can take part in chats, and the missing DNS token is what marks it.
   */
  reserve(domain: string | null, name: string) {
    this.#db.tx(() => {
      this.#db.run("DELETE FROM accounts WHERE dns_token = '' AND domain IS NOT ?", domain);
      if (!domain) return;
      const now = Date.now();
      this.#db.run(
        `INSERT INTO accounts (domain, name, dns_token, created_at, checked_at) VALUES (?, ?, '', ?, ?)
         ON CONFLICT DO UPDATE SET name = excluded.name, dns_token = '', missing_since = NULL`, domain, name, now, now,
      );
      this.#db.run('DELETE FROM sessions WHERE domain = ?', domain);
    });
  }

  // --- How people present themselves -------------------------------------------

  /** `me` does not get to see people who blocked them. */
  people(me: string, domains: string[]): Person[] {
    return this.#db.all<Person>(
      `SELECT a.domain, a.name, p.id AS photo FROM accounts a LEFT JOIN photos p ON p.domain = a.domain
       WHERE a.domain IN (${domains.map(() => '?').join(',')}) AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.owner = a.domain AND b.domain = ?)`,
      ...domains, me,
    );
  }
  person(domain: string) {
    return this.people(domain, [domain])[0]!;
  }
  /** Who would like to hear that this person changed their name or picture. */
  acquaintances(domain: string) {
    return this.#db.all<{ domain: string }>(
      `SELECT owner AS domain FROM contacts WHERE domain = ?1
       UNION SELECT o.domain FROM members m JOIN members o ON o.chat_id = m.chat_id WHERE m.domain = ?1
       EXCEPT SELECT domain FROM blocks WHERE owner = ?1`, domain,
    ).map((d) => d.domain);
  }
  setName(domain: string, name: string) {
    this.#db.run('UPDATE accounts SET name = ? WHERE domain = ?', name, domain);
  }
  setPhoto(domain: string, photo: { type: string; bytes: Buffer } | null) {
    // A new id every time, so that browsers can keep a picture for good.
    if (photo) this.#db.run('INSERT OR REPLACE INTO photos VALUES (?, ?, ?, ?)', domain, randomUUID(), photo.type, photo.bytes);
    else this.#db.run('DELETE FROM photos WHERE domain = ?', domain);
  }
  photo(id: string) {
    return this.#db.get<{ type: string; bytes: Uint8Array }>('SELECT type, bytes FROM photos WHERE id = ?', id);
  }

  // --- People who called support and still need an answer ------------------------

  supportRequests() {
    return this.#db.all<{ domain: string; kind: 'missed' | 'voice'; at: number }>('SELECT domain, kind, at FROM support_requests ORDER BY at');
  }
  putSupportRequest(domain: string, kind: 'missed' | 'voice') {
    if (!this.getAccount(domain)) return;
    // Whoever left a message should not turn into someone who merely tried.
    this.#db.run(
      `INSERT INTO support_requests VALUES (?, ?, ?)
       ON CONFLICT DO UPDATE SET at = excluded.at, kind = CASE WHEN kind = 'voice' THEN kind ELSE excluded.kind END`, domain, kind, Date.now(),
    );
  }
  deleteSupportRequest(domain: string) {
    this.#db.run('DELETE FROM support_requests WHERE domain = ?', domain);
  }

  accountsToRecheck(olderThan: number, limit: number) {
    return this.#db.all<{ domain: string; dnsToken: string }>(
      "SELECT domain, dns_token AS dnsToken FROM accounts WHERE checked_at < ? AND dns_token != '' ORDER BY checked_at LIMIT ?", olderThan, limit,
    );
  }

  /**
   * Record the result of a re-check. Returns true if the domain was released.
   * `token` guards against the domain having been re-claimed while we looked.
   */
  recordCheck(domain: string, token: string, status: 'present' | 'absent' | 'unknown', now = Date.now()) {
    if (status === 'present') {
      this.#db.run('UPDATE accounts SET checked_at = ?, missing_since = NULL WHERE domain = ? AND dns_token = ?', now, domain, token);
      return false;
    }
    if (status === 'unknown') {
      this.#db.run('UPDATE accounts SET checked_at = ? WHERE domain = ? AND dns_token = ?', now, domain, token);
      return false;
    }
    this.#db.run(
      'UPDATE accounts SET checked_at = ?, missing_since = COALESCE(missing_since, ?) WHERE domain = ? AND dns_token = ?',
      now, now, domain, token,
    );
    return this.#db.run('DELETE FROM accounts WHERE domain = ? AND dns_token = ? AND missing_since <= ?', domain, token, now - RELEASE_AFTER) > 0;
  }

  // --- Sessions (one per device) ---------------------------------------------

  #createSession(domain: string, label: string) {
    const token = secret();
    const now = Date.now();
    this.#db.run('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)', randomUUID(), hash(token), domain, label, now, now);
    return token;
  }

  getSession(token: string): Session | undefined {
    const now = Date.now();
    const s = this.#db.get<Session & { lastSeen: number }>(
      'SELECT id, domain, last_seen AS lastSeen FROM sessions WHERE token_hash = ? AND last_seen > ?', hash(token), now - SESSION_TTL,
    );
    if (s && now - s.lastSeen > MINUTE) this.#db.run('UPDATE sessions SET last_seen = ? WHERE id = ?', now, s.id);
    return s && { id: s.id, domain: s.domain };
  }

  devices(domain: string, currentId: string): Device[] {
    return this.#db.all<Omit<Device, 'current'>>(
      'SELECT id, label, created_at AS createdAt, last_seen AS lastSeen FROM sessions WHERE domain = ? ORDER BY last_seen DESC', domain,
    ).map((d) => ({ ...d, current: d.id === currentId }));
  }

  deleteSession(domain: string, id: string) {
    return this.#db.run('DELETE FROM sessions WHERE domain = ? AND id = ?', domain, id) > 0;
  }

  createLinkCode(domain: string) {
    const code = randomCode(10);
    const expiresAt = Date.now() + LINK_TTL;
    this.#db.tx(() => {
      this.#db.run('DELETE FROM link_codes WHERE domain = ?', domain);
      this.#db.run('INSERT INTO link_codes VALUES (?, ?, ?)', hash(code), domain, expiresAt);
    });
    return { code: `${code.slice(0, 5)}-${code.slice(5)}`, expiresAt };
  }

  redeemLinkCode(code: string, label: string) {
    return this.#db.tx(() => {
      const row = this.#db.get<{ domain: string }>(
        'DELETE FROM link_codes WHERE code_hash = ? AND expires_at > ? RETURNING domain', hash(normalizeCode(code)), Date.now(),
      );
      return row ? { domain: row.domain, token: this.#createSession(row.domain, label) } : null;
    });
  }

  // --- People ----------------------------------------------------------------

  contacts(owner: string) {
    return this.#db.all<Contact>('SELECT domain, name FROM contacts WHERE owner = ? ORDER BY name COLLATE NOCASE, domain', owner);
  }
  isContact(owner: string, domain: string) {
    return !!this.#db.get('SELECT 1 FROM contacts WHERE owner = ? AND domain = ?', owner, domain);
  }
  contactName(owner: string, domain: string) {
    return this.#db.get<{ name: string }>('SELECT name FROM contacts WHERE owner = ? AND domain = ?', owner, domain)?.name ?? '';
  }
  /** Returns false when the address book is full. */
  putContact(owner: string, domain: string, name: string) {
    const { n } = this.#db.get<{ n: number }>('SELECT COUNT(*) AS n FROM contacts WHERE owner = ? AND domain != ?', owner, domain)!;
    if (n >= 2000) return false;
    this.#db.run('INSERT INTO contacts VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET name = excluded.name', owner, domain, name);
    return true;
  }
  deleteContact(owner: string, domain: string) {
    this.#db.run('DELETE FROM contacts WHERE owner = ? AND domain = ?', owner, domain);
  }

  blocks(owner: string) {
    return this.#db.all<{ domain: string }>('SELECT domain FROM blocks WHERE owner = ? ORDER BY domain', owner).map((b) => b.domain);
  }
  isBlocked(owner: string, domain: string) {
    return !!this.#db.get('SELECT 1 FROM blocks WHERE owner = ? AND domain = ?', owner, domain);
  }
  putBlock(owner: string, domain: string) {
    const { n } = this.#db.get<{ n: number }>('SELECT COUNT(*) AS n FROM blocks WHERE owner = ? AND domain != ?', owner, domain)!;
    if (n >= 2000) return false;
    this.#db.run('INSERT OR IGNORE INTO blocks VALUES (?, ?)', owner, domain);
    return true;
  }
  deleteBlock(owner: string, domain: string) {
    this.#db.run('DELETE FROM blocks WHERE owner = ? AND domain = ?', owner, domain);
  }

  // --- History -----------------------------------------------------------------

  addHistory(owner: string, e: Omit<HistoryEntry, 'id'>) {
    // The account may have been deleted or released mid-call.
    if (!this.getAccount(owner)) return;
    this.#db.run(
      'INSERT INTO history (owner, peer, direction, outcome, video, started_at, duration) VALUES (?, ?, ?, ?, ?, ?, ?)',
      owner, e.peer, e.direction, e.outcome, e.video ? 1 : 0, e.startedAt, e.duration,
    );
    this.#db.run(
      'DELETE FROM history WHERE owner = ? AND id <= (SELECT id FROM history WHERE owner = ? ORDER BY id DESC LIMIT 1 OFFSET ?)',
      owner, owner, HISTORY_KEEP,
    );
  }
  history(owner: string) {
    return this.#db.all<Omit<HistoryEntry, 'video'> & { video: number }>(
      'SELECT id, peer, direction, outcome, video, started_at AS startedAt, duration FROM history WHERE owner = ? ORDER BY id DESC', owner,
    ).map((h): HistoryEntry => ({ ...h, video: !!h.video }));
  }
  clearHistory(owner: string) {
    this.#db.run('DELETE FROM history WHERE owner = ?', owner);
  }

  // --- Running the place -----------------------------------------------------------

  getSetting(key: string) {
    return this.#db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)?.value;
  }
  setSetting(key: string, value: string) {
    this.#db.run('INSERT INTO settings VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value', key, value);
  }

  createInvite(note: string): Invite {
    const code = randomCode(12);
    const createdAt = Date.now();
    this.#db.run('INSERT INTO invites (code, note, created_at) VALUES (?, ?, ?)', code, note, createdAt);
    return { code, note, createdAt, usedBy: null };
  }
  invites() {
    return this.#db.all<Invite>('SELECT code, note, created_at AS createdAt, used_by AS usedBy FROM invites ORDER BY created_at DESC LIMIT 200');
  }
  deleteInvite(code: string) {
    this.#db.run('DELETE FROM invites WHERE code = ?', code);
  }
  /** The stored form of a code someone typed, if it can still be used. */
  findInvite(code: string) {
    return this.#db.get<{ code: string }>('SELECT code FROM invites WHERE code = ? AND used_by IS NULL', normalizeCode(code))?.code ?? null;
  }

  bans() {
    return this.#db.all<{ domain: string }>('SELECT domain FROM bans ORDER BY domain').map((b) => b.domain);
  }
  /** Banning a domain covers everything under it. */
  isBanned(domain: string) {
    const labels = domain.split('.');
    const names = labels.map((_, i) => labels.slice(i).join('.'));
    return !!this.#db.get(`SELECT 1 FROM bans WHERE domain IN (${names.map(() => '?').join(',')})`, ...names);
  }
  accountsUnder(domain: string) {
    // substr rather than LIKE, so that nothing in the name acts as a wildcard.
    return this.#db.all<{ domain: string }>(
      "SELECT domain FROM accounts WHERE domain = ? OR substr(domain, -length(?) - 1) = '.' || ?", domain, domain, domain,
    ).map((a) => a.domain);
  }
  ban(domain: string) {
    this.#db.tx(() => {
      this.#db.run('INSERT OR IGNORE INTO bans VALUES (?, ?)', domain, Date.now());
      for (const account of this.accountsUnder(domain)) this.deleteAccount(account);
    });
  }
  unban(domain: string) {
    this.#db.run('DELETE FROM bans WHERE domain = ?', domain);
  }

  accounts(): AdminAccount[] {
    return this.#db.all<AdminAccount>(
      `SELECT a.domain, a.created_at AS createdAt, COUNT(s.id) AS devices, MAX(s.last_seen) AS lastSeen
       FROM accounts a LEFT JOIN sessions s ON s.domain = a.domain WHERE a.dns_token != '' GROUP BY a.domain ORDER BY a.created_at DESC LIMIT 1000`,
    );
  }

  // --- Housekeeping --------------------------------------------------------------

  prune(now = Date.now()) {
    this.#db.run('DELETE FROM claims WHERE expires_at <= ?', now);
    this.#db.run('DELETE FROM link_codes WHERE expires_at <= ?', now);
    this.#db.run('DELETE FROM support_requests WHERE at <= ?', now - 30 * DAY);
    this.#db.run('DELETE FROM sessions WHERE last_seen <= ?', now - SESSION_TTL);
  }
}
