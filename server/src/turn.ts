import { createHmac } from 'node:crypto';
import type { Config } from './config.ts';
import type { IceServer } from './protocol.ts';

const TTL = 12 * 3600;

/** Short-lived TURN credentials (coturn's `use-auth-secret` scheme), handed out per call. */
export function iceServers(cfg: Pick<Config, 'turnUrls' | 'turnSecret'>, callId: string): IceServer[] {
  if (!cfg.turnUrls.length) return [];
  const username = `${Math.floor(Date.now() / 1000) + TTL}:${callId}`;
  const credential = createHmac('sha1', cfg.turnSecret).update(username).digest('base64');
  return [{ urls: cfg.turnUrls, username, credential }];
}
