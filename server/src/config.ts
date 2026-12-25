import { join } from 'node:path';

export type Config = {
  port: number;
  host: string;
  /** Where browsers load M5R from, e.g. https://m5r.example. Used for origin checks. */
  publicOrigin: string;
  dbPath: string;
  webRoot: string;
  dnsServers: string[];
  turnUrls: string[];
  turnSecret: string;
};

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
    dbPath: join(env.DATA_DIR ?? 'data', 'm5r.db'),
    webRoot: env.WEB_ROOT ?? join(import.meta.dirname, '../../web/dist'),
    dnsServers: list(env.DNS_SERVERS ?? '1.1.1.1,8.8.8.8,9.9.9.9'),
    turnUrls,
    turnSecret,
  };
}
