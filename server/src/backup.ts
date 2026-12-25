import { mkdirSync, readdirSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { backup } from 'node:sqlite';
import type { Database } from './db.ts';

const KEEP = 7;
const NAME = /^m5r-\d{4}-\d\d-\d\d\.db$/;

/** One copy of the database per day, for the last week. Attachments are not included. */
export async function dailyBackup(db: Database, dir: string, now = new Date()) {
  mkdirSync(dir, { recursive: true });
  const name = `m5r-${now.toISOString().slice(0, 10)}.db`;
  const existing = readdirSync(dir).filter((f) => NAME.test(f));
  if (existing.includes(name)) return;
  // Under another name until it is complete, so a file that looks like a backup is one.
  const partial = join(dir, `${name}.partial`);
  await rm(partial, { force: true });
  await backup(db.raw, partial);
  await rename(partial, join(dir, name));
  for (const old of [...existing, name].sort().slice(0, -KEEP)) await rm(join(dir, old));
}
