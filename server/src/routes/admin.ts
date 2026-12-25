import type { FastifyInstance, FastifyRequest } from 'fastify';
import { normalizeDomain } from '../domain.ts';
import { UserError } from '../errors.ts';
import type { Hub } from '../hub.ts';
import type { AdminInfo } from '../protocol.ts';
import type { Store } from '../store.ts';

type Options = { store: Store; hub: Hub; adminDomains: string[]; me(req: FastifyRequest): string };
type ByDomain = { Params: { domain: string } };

export const isInviteOnly = (store: Store) => store.getSetting('inviteOnly') === '1';

/** Shows who is registered, never who they talk to or what they say. */
export function adminRoutes(api: FastifyInstance, { store, hub, adminDomains, me }: Options) {
  api.addHook('preHandler', async (req) => {
    if (!adminDomains.includes(me(req))) throw new UserError('Only for admins.', 403);
  });

  api.get('/api/admin', async (): Promise<AdminInfo> => ({
    inviteOnly: isInviteOnly(store),
    invites: store.invites(),
    bans: store.bans(),
    accounts: store.accounts(),
  }));

  api.patch<{ Body: { inviteOnly?: unknown } | null }>('/api/admin', async (req, reply) => {
    if (typeof req.body?.inviteOnly !== 'boolean') throw new UserError('Unknown setting');
    store.setSetting('inviteOnly', req.body.inviteOnly ? '1' : '0');
    return reply.code(204).send();
  });

  api.post<{ Body: { note?: unknown } | null }>('/api/admin/invites', async (req) => {
    const note = req.body?.note;
    return store.createInvite(typeof note === 'string' ? note.trim().slice(0, 80) : '');
  });
  api.delete<{ Params: { code: string } }>('/api/admin/invites/:code', async (req, reply) => {
    store.deleteInvite(req.params.code);
    return reply.code(204).send();
  });

  api.put<ByDomain>('/api/admin/bans/:domain', async (req, reply) => {
    const domain = normalizeDomain(req.params.domain);
    if (!domain) throw new UserError('That is not a domain.');
    const admin = adminDomains.find((a) => a === domain || a.endsWith(`.${domain}`));
    if (admin) throw new UserError(`That would ban ${admin}, which is an admin.`);
    const affected = store.accountsUnder(domain);
    for (const account of affected) hub.kick(account);
    store.ban(domain);
    return reply.code(204).send();
  });
  api.delete<ByDomain>('/api/admin/bans/:domain', async (req, reply) => {
    store.unban(req.params.domain);
    return reply.code(204).send();
  });
}
