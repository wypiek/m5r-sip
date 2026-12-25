import { join } from 'node:path';
import { normalizeDomain } from './domain.ts';

export type Config = {
  port: number;
  host: string;
  /** Where browsers load M5R from, e.g. https://m5r.example. Used for origin checks. */
  publicOrigin: string;
  /** Holds the database, attachments and backups. */
  dataDir: string;
  webRoot: string;
  dnsServers: string[];
  turnUrls: string[];
  turnSecret: string;
  /** These accounts can use the admin page. */
  adminDomains: string[];
  fileMaxMb: number;
  /** Per account. */
  fileQuotaMb: number;
};

function positive(name: string, raw: string | undefined, fallback: number) {
  const n = raw ? Number(raw) : fallback;
  if (!(n > 0)) throw new Error(`${name} must be a positive number`);
  return n;
}

export function loadConfig(env = process.env): Config {
  const publicOrigin = new URL(env.PUBLIC_ORIGIN ?? 'http://localhost:29828').origin;
  const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const turnUrls = list(env.TURN_URLS);
  const turnSecret = env.TURN_SECRET ?? '';
  if (turnUrls.length && turnSecret.length < 32) throw new Error('TURN_SECRET must be at least 32 characters');
  return {
    port: Number(env.PORT ?? 29828),
    host: env.HOST ?? '127.0.0.1',
    publicOrigin,
    dataDir: env.DATA_DIR ?? 'data',
    webRoot: env.WEB_ROOT ?? join(import.meta.dirname, '../../web/dist'),
    dnsServers: list(env.DNS_SERVERS ?? '1.1.1.1,8.8.8.8,9.9.9.9'),
    turnUrls,
    turnSecret,
    adminDomains: list(env.ADMIN_DOMAINS).map((d) => {
      const domain = normalizeDomain(d);
      if (!domain) throw new Error(`ADMIN_DOMAINS: "${d}" is not a domain`);
      return domain;
    }),
    fileMaxMb: positive('FILE_MAX_MB', env.FILE_MAX_MB, 25),
    fileQuotaMb: positive('FILE_QUOTA_MB', env.FILE_QUOTA_MB, 1000),
  };
}
