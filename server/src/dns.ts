import { Resolver } from 'node:dns/promises';
import { recordName, recordValue } from './domain.ts';

export type RecordStatus = 'present' | 'absent' | 'unknown';

/**
 * Looks for a domain's M5R record on several resolvers at once.
 *
 * One of them seeing it is enough: the others may still be caching the empty
 * answer from before the record was added. "absent" needs every resolver to
 * agree, so an outage can never cost someone their domain.
 */
export class DnsVerifier {
  #resolvers: Resolver[];

  constructor(servers: string[], timeout = 3000) {
    this.#resolvers = servers.map((server) => {
      const r = new Resolver({ timeout, tries: 2 });
      r.setServers([server]);
      return r;
    });
  }

  async check(domain: string, token: string): Promise<RecordStatus> {
    const expected = recordValue(token);
    const answers = await Promise.all(
      this.#resolvers.map(async (r): Promise<RecordStatus> => {
        try {
          const records = await r.resolveTxt(recordName(domain));
          return records.some((chunks) => chunks.join('').trim() === expected) ? 'present' : 'absent';
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          return code === 'ENOTFOUND' || code === 'ENODATA' ? 'absent' : 'unknown';
        }
      }),
    );
    if (answers.includes('present')) return 'present';
    return answers.every((a) => a === 'absent') ? 'absent' : 'unknown';
  }
}
