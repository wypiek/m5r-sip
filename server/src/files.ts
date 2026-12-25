import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, readdirSync } from 'node:fs';
import { copyFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Database } from './db.ts';
import { UserError } from './errors.ts';
import type { FileInfo } from './protocol.ts';

const MB = 1024 * 1024;
const ABANDONED_AFTER = 24 * 3600_000;
const MAX_WAITING = 50;

/** Pictures a browser can show without being able to run anything. Everything else is a download. */
const SHOWN_INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
const PLAYED_INLINE = new Set(['audio/webm', 'audio/mp4', 'audio/ogg']);
export const isInline = (type: string) => SHOWN_INLINE.has(type) || PLAYED_INLINE.has(type);

/** Attachments: bytes on disk, everything else in the database. */
export class Files {
  #db: Database;
  #dir: string;
  readonly maxBytes: number;
  #quota: number;

  constructor(db: Database, dir: string, maxMb: number, quotaMb: number) {
    this.#db = db;
    this.#dir = dir;
    this.maxBytes = maxMb * MB;
    this.#quota = quotaMb * MB;
    mkdirSync(dir, { recursive: true });
    // Uploads that were cut off by a crash or restart.
    const known = new Set(db.all<{ id: string }>('SELECT id FROM files').map((f) => f.id));
    for (const name of readdirSync(dir)) if (!known.has(name)) void rm(join(dir, name), { force: true });
  }

  /** Store an upload. It belongs to nobody but its owner until a message uses it. `seconds` makes it a voice message. */
  async save(owner: string, rawName: string, rawType: string, body: Readable, seconds: number | null = null): Promise<FileInfo> {
    const { used, waiting } = this.#db.get<{ used: number; waiting: number }>(
      'SELECT COALESCE(SUM(size), 0) AS used, COALESCE(SUM(message_id IS NULL), 0) AS waiting FROM files WHERE owner = ?', owner,
    )!;
    if (waiting >= MAX_WAITING) throw new UserError('Too many files waiting to be sent. Try again later.', 429);
    const room = Math.min(this.maxBytes, this.#quota - used);
    let size = 0;
    const tooBig = () => room < this.maxBytes
      ? new UserError('Your file storage is full. Delete some messages with files in them.', 413)
      : new UserError(`Files can be up to ${this.maxBytes / MB} MB.`, 413);
    if (room <= 0) throw tooBig();

    const id = randomUUID();
    const path = join(this.#dir, id);
    const meter = new Transform({
      transform(chunk: Buffer, _enc, done) {
        size += chunk.length;
        if (size > room) done(tooBig());
        else done(null, chunk);
      },
    });
    try {
      await pipeline(body, meter, createWriteStream(path, { flags: 'wx' }));
      if (!size) throw new UserError('That file is empty.');
    } catch (err) {
      await rm(path, { force: true });
      throw err;
    }
    const name = rawName.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069/\\]/g, '').trim().slice(0, 150) || 'file';
    const type = /^[a-z]+\/[a-z0-9.+-]{1,80}$/.test(rawType) ? rawType : 'application/octet-stream';
    this.#db.run('INSERT INTO files (id, owner, name, type, size, created_at, seconds) VALUES (?, ?, ?, ?, ?, ?, ?)', id, owner, name, type, size, Date.now(), seconds);
    return { id, name, type, size, seconds };
  }

  /** `range` includes both ends. */
  read(id: string, range?: { start: number; end: number }) {
    return createReadStream(join(this.#dir, id), range);
  }

  /** A recording that is not part of a message yet. */
  recording(owner: string, id: string) {
    return this.#db.get<FileInfo>(
      'SELECT id, name, type, size, seconds FROM files WHERE id = ? AND owner = ? AND message_id IS NULL AND seconds IS NOT NULL', id, owner,
    );
  }

  /** The same again, for another message. */
  async copy({ id, name, type, size, seconds }: FileInfo, owner: string) {
    const copy = randomUUID();
    await copyFile(join(this.#dir, id), join(this.#dir, copy));
    this.#db.run('INSERT INTO files (id, owner, name, type, size, created_at, seconds) VALUES (?, ?, ?, ?, ?, ?, ?)', copy, owner, name, type, size, Date.now(), seconds);
    return copy;
  }

  /** Remove files whose message is gone, or that were never sent. */
  async prune(now = Date.now()) {
    const old = this.#db.all<{ id: string }>('SELECT id FROM files WHERE message_id IS NULL AND created_at < ?', now - ABANDONED_AFTER);
    for (const { id } of old) {
      await rm(join(this.#dir, id), { force: true });
      this.#db.run('DELETE FROM files WHERE id = ? AND message_id IS NULL', id);
    }
  }
}
