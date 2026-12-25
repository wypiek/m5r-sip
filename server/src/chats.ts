import { randomUUID } from 'node:crypto';
import type { Database } from './db.ts';
import { normalizeDomain } from './domain.ts';
import { UserError } from './errors.ts';
import {
  MAX_FILES_PER_MESSAGE, MAX_GROUP_SIZE, MAX_MESSAGE_LENGTH,
  type Chat, type ChatEvent, type FileInfo, type Member, type Message, type SendMessage, type ServerMessage,
} from './protocol.ts';
import type { Store } from './store.ts';

const PAGE = 50;
const MAX_CHATS = 1000;

type Row = { id: number; chatId: string; sender: string; event: ChatEvent | null; body: string; sentAt: number; deleted: number; nonce: string | null };
const COLUMNS = 'm.id, m.chat_id AS chatId, m.sender, m.event, m.body, m.sent_at AS sentAt, m.deleted, m.nonce';

export type ChatsOptions = {
  db: Database;
  store: Store;
  /** Send to every open device of a domain. */
  tell(domain: string, msg: ServerMessage): void;
  /** Someone should hear about this message even if they are not looking. */
  notify(domain: string, message: Message, chat: { kind: Chat['kind']; name: string }): void;
  /** The secretary's domain. It writes to staff, but nobody reads what is sent to it. */
  support?: string | null;
};

/**
 * Conversations between two people and in groups.
 *
 * Everything a member may see comes after their `since` mark. That is what
 * keeps earlier messages from someone who joins a group later, and from the
 * next owner of a domain.
 */
export class Chats {
  #db: Database;
  #o: ChatsOptions;

  constructor(o: ChatsOptions) {
    this.#db = o.db;
    this.#o = o;
  }

  // --- Reading -----------------------------------------------------------------

  list(me: string): Chat[] {
    const rows = this.#db.all<{ id: string; kind: Chat['kind']; name: string; directKey: string | null; muted: number; since: number; lastRead: number }>(
      `SELECT c.id, c.kind, c.name, c.direct_key AS directKey, m.muted, m.since, m.last_read AS lastRead
       FROM members m JOIN chats c ON c.id = m.chat_id WHERE m.domain = ?`, me,
    );
    return rows
      .map((c): Chat => {
        const last = this.#db.get<Row>(
          `SELECT ${COLUMNS} FROM messages m WHERE m.chat_id = ? AND m.id > ? ORDER BY m.id DESC LIMIT 1`, c.id, c.since,
        );
        const { unread } = this.#db.get<{ unread: number }>(
          `SELECT COUNT(*) AS unread FROM (SELECT 1 FROM messages
           WHERE chat_id = ? AND id > ? AND sender != ? AND deleted = 0 AND event IS NULL LIMIT 100)`,
          c.id, Math.max(c.since, c.lastRead), me,
        )!;
        return {
          id: c.id,
          kind: c.kind,
          name: c.name,
          peer: c.directKey?.split(' ').find((d) => d !== me) ?? null,
          members: this.#members(c.id),
          muted: !!c.muted,
          last: last ? this.#withFiles([last])[0]! : null,
          unread,
        };
      })
      // A direct chat you deleted stays out of sight until someone writes in it again.
      .filter((c) => c.kind === 'group' || c.last)
      .sort((a, b) => (b.last?.id ?? 0) - (a.last?.id ?? 0));
  }

  /** One page, oldest first. `before` is the id of the oldest message already loaded. */
  messages(me: string, chatId: string, before = Number.MAX_SAFE_INTEGER) {
    const { since } = this.#membership(me, chatId);
    const rows = this.#db.all<Row>(
      `SELECT ${COLUMNS} FROM messages m WHERE m.chat_id = ? AND m.id > ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`,
      chatId, since, before, PAGE + 1,
    );
    const more = rows.length > PAGE;
    return { messages: this.#withFiles(rows.slice(0, PAGE).reverse()), more };
  }

  /** The file, if it was sent in a message this person can see. */
  file(me: string, fileId: string) {
    return this.#db.get<FileInfo>(
      `SELECT f.id, f.name, f.type, f.size, f.seconds FROM files f
       JOIN messages m ON m.id = f.message_id
       JOIN members me ON me.chat_id = m.chat_id AND me.domain = ? AND m.id > me.since
       WHERE f.id = ?`, me, fileId,
    );
  }

  // --- Writing -------------------------------------------------------------------

  send(me: string, { to, body, files, nonce }: SendMessage): Message {
    const text = body.trim();
    if (!text && !files.length) throw new UserError('Write something first.');
    if (text.length > MAX_MESSAGE_LENGTH) throw new UserError(`That message is too long. The limit is ${MAX_MESSAGE_LENGTH} characters.`);
    if (files.length > MAX_FILES_PER_MESSAGE) throw new UserError(`You can attach up to ${MAX_FILES_PER_MESSAGE} files.`);

    const again = this.#db.get<Row>(`SELECT ${COLUMNS} FROM messages m WHERE m.sender = ? AND m.nonce = ?`, me, nonce);
    if (again) return this.#withFiles([again])[0]!;

    const { message, introduced } = this.#db.tx(() => {
      const { chatId, introduced } = 'chatId' in to ? this.#existing(me, to.chatId) : this.#direct(me, to.domain);
      const row = this.#insert(chatId, me, null, text, nonce);
      for (const id of files) {
        const ok = this.#db.run('UPDATE files SET message_id = ? WHERE id = ? AND owner = ? AND message_id IS NULL', row.id, id, me);
        if (!ok) throw new UserError('One of the files is gone. Attach it again.');
      }
      // Writing in a chat means you have seen it.
      this.#db.run('UPDATE members SET last_read = ? WHERE chat_id = ? AND domain = ?', row.id, chatId, me);
      return { message: this.#withFiles([row])[0]!, introduced };
    });
    if (introduced) this.#tellMembers(message.chatId, { t: 'chats' });
    this.#publish(message);
    return message;
  }

  /** Written by the server itself, so nobody's rules about who may write apply. The files must belong to `from`. */
  post(from: string, to: string, body: string, files: string[]) {
    const message = this.#db.tx(() => {
      const { chatId } = this.#between(from, to);
      const row = this.#insert(chatId, from, null, body);
      for (const id of files) this.#db.run('UPDATE files SET message_id = ? WHERE id = ? AND owner = ? AND message_id IS NULL', row.id, id, from);
      return this.#withFiles([row])[0]!;
    });
    this.#tellMembers(message.chatId, { t: 'chats' });
    this.#publish(message);
  }

  /** Take back one of your own messages, for everyone. */
  deleteMessage(me: string, id: number) {
    const row = this.#db.tx(() => {
      const found = this.#db.get<Row>(
        `SELECT ${COLUMNS} FROM messages m JOIN members me ON me.chat_id = m.chat_id AND me.domain = m.sender AND m.id > me.since
         WHERE m.id = ? AND m.sender = ? AND m.event IS NULL`, id, me,
      );
      if (!found) throw new UserError('That message is not yours to delete.', 404);
      this.#db.run("UPDATE messages SET deleted = 1, body = '' WHERE id = ?", id);
      // Without an owner they stop counting towards the quota, and the next clean-up removes them.
      this.#db.run("UPDATE files SET message_id = NULL, owner = '', created_at = 0 WHERE message_id = ?", id);
      return { ...found, deleted: 1, body: '' };
    });
    this.#tellMembers(row.chatId, { t: 'message', message: this.#withFiles([row])[0]! });
  }

  markRead(me: string, chatId: string, upTo: number) {
    const changed = this.#db.run(
      `UPDATE members SET last_read = MIN(?, (SELECT COALESCE(MAX(id), 0) FROM messages WHERE chat_id = ?))
       WHERE chat_id = ? AND domain = ? AND last_read < ?`, upTo, chatId, chatId, me, upTo,
    );
    if (changed) this.#o.tell(me, { t: 'chats' });
  }

  mute(me: string, chatId: string, muted: boolean) {
    this.#membership(me, chatId);
    this.#db.run('UPDATE members SET muted = ? WHERE chat_id = ? AND domain = ?', muted ? 1 : 0, chatId, me);
    this.#o.tell(me, { t: 'chats' });
  }

  // --- Groups ----------------------------------------------------------------------

  createGroup(me: string, rawName: string, rawMembers: string[]): string {
    const name = this.#groupName(rawName);
    const others = this.#invitees(me, rawMembers);
    if (!others.length) throw new UserError('Add at least one other person.');
    if (others.length + 1 > MAX_GROUP_SIZE) throw new UserError(`A group can have up to ${MAX_GROUP_SIZE} people.`);
    this.#checkRoom(me);

    const id = randomUUID();
    const message = this.#db.tx(() => {
      this.#db.run("INSERT INTO chats (id, kind, name, created_at) VALUES (?, 'group', ?, ?)", id, name, Date.now());
      this.#join(id, me, 0, true);
      for (const domain of others) this.#join(id, domain, 0);
      return this.#insert(id, me, 'created', name);
    });
    this.#tellMembers(id, { t: 'chats' });
    this.#publish(this.#withFiles([message])[0]!);
    return id;
  }

  rename(me: string, chatId: string, rawName: string) {
    this.#asAdmin(me, chatId);
    const name = this.#groupName(rawName);
    this.#db.run('UPDATE chats SET name = ? WHERE id = ?', name, chatId);
    this.#announce(chatId, me, 'renamed', name);
  }

  addMember(me: string, chatId: string, rawDomain: string) {
    this.#asAdmin(me, chatId);
    const [domain] = this.#invitees(me, [rawDomain]);
    if (!domain) throw new UserError('That is you.');
    const members = this.#members(chatId);
    if (members.some((m) => m.domain === domain)) throw new UserError(`${domain} is already in this group.`);
    if (members.length >= MAX_GROUP_SIZE) throw new UserError(`A group can have up to ${MAX_GROUP_SIZE} people.`);
    this.#db.run('DELETE FROM members WHERE chat_id = ? AND domain = ?', chatId, domain);
    this.#join(chatId, domain, this.#lastId());
    this.#announce(chatId, me, 'added', domain);
  }

  removeMember(me: string, chatId: string, domain: string) {
    if (domain === me) return this.leave(me, chatId);
    this.#asAdmin(me, chatId);
    if (!this.#db.run('DELETE FROM members WHERE chat_id = ? AND domain = ?', chatId, domain)) return;
    this.#o.tell(domain, { t: 'chats' });
    this.#announce(chatId, me, 'removed', domain);
  }

  /** Leave a group, or delete a direct chat from your own list. */
  leave(me: string, chatId: string) {
    const { kind } = this.#membership(me, chatId);
    if (kind === 'direct') {
      // Only your own copy goes. If the other person writes again, the chat comes back from there.
      this.#db.run('UPDATE members SET since = ?, last_read = ? WHERE chat_id = ? AND domain = ?', this.#lastId(), this.#lastId(), chatId, me);
      this.#o.tell(me, { t: 'chats' });
      return;
    }
    this.#db.run('DELETE FROM members WHERE chat_id = ? AND domain = ?', chatId, me);
    this.#o.tell(me, { t: 'chats' });
    if (this.#members(chatId).length) this.#announce(chatId, me, 'left', '');
  }

  // --- Helpers ----------------------------------------------------------------------

  #membership(me: string, chatId: string) {
    const row = this.#db.get<{ kind: Chat['kind']; admin: number; since: number; directKey: string | null }>(
      `SELECT c.kind, m.admin, m.since, c.direct_key AS directKey FROM members m JOIN chats c ON c.id = m.chat_id
       WHERE m.domain = ? AND m.chat_id = ?`, me, chatId,
    );
    if (!row) throw new UserError('You are not in that chat.', 404);
    return row;
  }

  #asAdmin(me: string, chatId: string) {
    const { kind, admin } = this.#membership(me, chatId);
    if (kind !== 'group') throw new UserError('That only works in groups.');
    if (!admin) throw new UserError('Only an admin of the group can do that.', 403);
  }

  #existing(me: string, chatId: string) {
    const { directKey } = this.#membership(me, chatId);
    // Also re-adds the other person if their account was made anew.
    if (directKey) return this.#direct(me, directKey.split(' ').find((d) => d !== me)!);
    return { chatId, introduced: false };
  }

  /** Throws, with the reason, unless `me` may write to them. Returns the domain. */
  checkWritable(me: string, rawDomain: string) {
    const domain = normalizeDomain(rawDomain);
    if (!domain) throw new UserError('That is not a domain.');
    if (domain === me) throw new UserError('That is your own domain.');
    if (domain === this.#o.support) throw new UserError(`${domain} only takes calls. Call it to talk to someone or to leave a voice message.`, 403);
    if (!this.#o.store.getAccount(domain)) throw new UserError(`${domain} is not on M5R yet.`, 404);

    const key = [me, domain].sort().join(' ');
    const found = this.#db.get<{ id: string }>('SELECT id FROM chats WHERE direct_key = ?', key);
    if (!this.#reachable(domain, me) && !(found && this.#hasWritten(found.id, domain))) {
      throw new UserError(`${domain} is not taking messages from you.`, 403);
    }
    if (this.#o.store.isBlocked(me, domain)) throw new UserError(`You blocked ${domain}. Unblock them to write to them.`);

    return domain;
  }

  /** The chat between two people, if they may write to each other. */
  #direct(me: string, rawDomain: string) {
    return this.#between(me, this.checkWritable(me, rawDomain));
  }

  /** Makes or repairs the chat between two people as needed. */
  #between(me: string, domain: string) {
    const key = [me, domain].sort().join(' ');
    const found = this.#db.get<{ id: string }>('SELECT id FROM chats WHERE direct_key = ?', key);
    const chatId = found?.id ?? randomUUID();
    if (!found) {
      if (me !== this.#o.support) this.#checkRoom(me);
      this.#db.run("INSERT INTO chats (id, kind, direct_key, created_at) VALUES (?, 'direct', ?, ?)", chatId, key, Date.now());
    }
    const present = new Set(this.#members(chatId).map((m) => m.domain));
    for (const who of [me, domain]) {
      if (present.has(who)) continue;
      // Gone from a chat that used to have them: the account was released, taken over or deleted since.
      if (found) this.#insert(chatId, who, 'new-owner', '');
      this.#join(chatId, who, this.#lastId());
    }
    return { chatId, introduced: present.size < 2 };
  }

  /** Has this person, and not an earlier owner of the domain, taken part in the chat? */
  #hasWritten(chatId: string, domain: string) {
    return !!this.#db.get(
      `SELECT 1 FROM messages m JOIN members me ON me.chat_id = m.chat_id AND me.domain = m.sender AND m.id > me.since
       WHERE m.chat_id = ? AND m.sender = ? AND m.event IS NULL`, chatId, domain,
    ) && !this.#o.store.isBlocked(domain, this.#peerOf(chatId, domain));
  }

  #peerOf(chatId: string, domain: string) {
    const { directKey } = this.#db.get<{ directKey: string }>('SELECT direct_key AS directKey FROM chats WHERE id = ?', chatId)!;
    return directKey.split(' ').find((d) => d !== domain)!;
  }

  /** May `from` write to `to`, or put them in a group? Same rules as for calls. */
  #reachable(to: string, from: string) {
    const account = this.#o.store.getAccount(to);
    if (!account || to === this.#o.support || this.#o.store.isBlocked(to, from)) return false;
    return account.callPolicy === 'anyone' || this.#o.store.isContact(to, from);
  }

  #invitees(me: string, raw: string[]) {
    const domains = new Set<string>();
    for (const r of raw) {
      const domain = normalizeDomain(r);
      if (!domain) throw new UserError(`"${String(r).slice(0, 60)}" is not a domain.`);
      if (domain === me) continue;
      if (!this.#o.store.getAccount(domain)) throw new UserError(`${domain} is not on M5R yet.`, 404);
      if (!this.#reachable(domain, me)) throw new UserError(`${domain} can't be added by you.`, 403);
      domains.add(domain);
    }
    return [...domains];
  }

  #groupName(raw: string) {
    const name = raw.trim().replace(/\s+/g, ' ').slice(0, 80);
    if (!name) throw new UserError('Give the group a name.');
    return name;
  }

  #checkRoom(me: string) {
    const { n } = this.#db.get<{ n: number }>('SELECT COUNT(*) AS n FROM members WHERE domain = ?', me)!;
    if (n >= MAX_CHATS) throw new UserError('You are in too many chats. Leave a few first.');
  }

  #lastId() {
    return this.#db.get<{ id: number }>('SELECT COALESCE(MAX(id), 0) AS id FROM messages')!.id;
  }

  #members(chatId: string): Member[] {
    return this.#db.all<{ domain: string; admin: number }>(
      'SELECT domain, admin FROM members WHERE chat_id = ? ORDER BY joined_at, domain', chatId,
    ).map((m) => ({ domain: m.domain, admin: !!m.admin }));
  }

  #join(chatId: string, domain: string, since: number, admin = false) {
    this.#db.run(
      'INSERT INTO members (chat_id, domain, admin, since, last_read, joined_at) VALUES (?, ?, ?, ?, ?, ?)',
      chatId, domain, admin ? 1 : 0, since, since, Date.now(),
    );
  }

  #insert(chatId: string, sender: string, event: ChatEvent | null, body: string, nonce: string | null = null): Row {
    const sentAt = Date.now();
    const { id } = this.#db.get<{ id: number }>(
      'INSERT INTO messages (chat_id, sender, event, body, sent_at, nonce) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
      chatId, sender, event, body, sentAt, nonce,
    )!;
    return { id, chatId, sender, event, body, sentAt, deleted: 0, nonce };
  }

  #withFiles(rows: Row[]): Message[] {
    if (!rows.length) return [];
    const marks = rows.map(() => '?').join(',');
    const files = this.#db.all<FileInfo & { messageId: number }>(
      `SELECT id, name, type, size, seconds, message_id AS messageId FROM files WHERE message_id IN (${marks}) ORDER BY created_at, rowid`,
      ...rows.map((r) => r.id),
    );
    return rows.map((r) => ({
      ...r,
      deleted: !!r.deleted,
      files: files.filter((f) => f.messageId === r.id).map(({ messageId: _, ...f }) => f),
    }));
  }

  #tellMembers(chatId: string, msg: ServerMessage) {
    for (const { domain } of this.#members(chatId)) this.#o.tell(domain, msg);
  }

  #announce(chatId: string, actor: string, event: ChatEvent, body: string) {
    const message = this.#withFiles([this.#insert(chatId, actor, event, body)])[0]!;
    this.#tellMembers(chatId, { t: 'chats' });
    this.#publish(message);
  }

  /** Show a message everywhere, and alert the people it is news to. */
  #publish(message: Message) {
    const { chatId } = message;
    this.#tellMembers(chatId, { t: 'message', message });
    const chat = this.#db.get<{ kind: Chat['kind']; name: string }>('SELECT kind, name FROM chats WHERE id = ?', chatId)!;
    const quiet = message.event !== null && message.event !== 'created' && message.event !== 'added';
    if (quiet) return;
    for (const { domain, muted } of this.#db.all<{ domain: string; muted: number }>('SELECT domain, muted FROM members WHERE chat_id = ?', chatId)) {
      if (domain === message.sender || muted) continue;
      if (message.event === 'added' && message.body !== domain) continue;
      this.#o.notify(domain, message, chat);
    }
  }
}
