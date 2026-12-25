import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import type { Chats } from '../chats.ts';
import { UserError } from '../errors.ts';
import { isInline, type Files } from '../files.ts';
import type { Limiter } from '../limiter.ts';
import type { SendMessage } from '../protocol.ts';

type Options = { chats: Chats; files: Files; me(req: FastifyRequest): string; writes: Limiter };
type ById = { Params: { id: string } };

const text = (v: unknown, max = 5000) => (typeof v === 'string' && v.length <= max ? v : '');
const strings = (v: unknown, max: number) => (Array.isArray(v) ? v.slice(0, max).filter((s): s is string => typeof s === 'string') : []);

function parseSend(raw: unknown): SendMessage {
  const m = (raw ?? {}) as Record<string, unknown>;
  const to = (m.to ?? {}) as Record<string, unknown>;
  const nonce = text(m.nonce, 64);
  if (!nonce) throw new UserError('Missing nonce');
  // Too long is reported by the chat code, which knows the limit.
  const body = typeof m.body === 'string' ? m.body : '';
  return {
    to: typeof to.chatId === 'string' ? { chatId: to.chatId } : { domain: text(to.domain, 300) },
    body,
    files: strings(m.files, 100),
    nonce,
  };
}

export function chatRoutes(api: FastifyInstance, { chats, files, me, writes }: Options) {
  const limited = (req: FastifyRequest) => {
    if (!writes.take(me(req))) throw new UserError('You are sending too fast. Wait a few seconds.', 429);
    return me(req);
  };
  /** Wrap a change that has nothing to report back. */
  const change = <R extends { Params?: unknown; Body?: unknown }>(fn: (me: string, req: FastifyRequest<R>) => void) =>
    async (req: FastifyRequest<R>, reply: { code(n: number): { send(): unknown } }) => {
      fn(limited(req as FastifyRequest), req);
      return reply.code(204).send();
    };

  api.get('/api/chats', async (req) => chats.list(me(req)));
  api.post<{ Body: { name?: unknown; members?: unknown } | null }>('/api/chats', async (req) => ({
    id: chats.createGroup(limited(req), text(req.body?.name), strings(req.body?.members, 200)),
  }));
  api.patch<ById & { Body: { name?: unknown } | null }>('/api/chats/:id', change((who, req) => chats.rename(who, req.params.id, text(req.body?.name))));
  api.delete<ById>('/api/chats/:id', change((who, req) => chats.leave(who, req.params.id)));

  type Member = { Params: { id: string; domain: string } };
  api.put<Member>('/api/chats/:id/members/:domain', change((who, req) => chats.addMember(who, req.params.id, req.params.domain)));
  api.delete<Member>('/api/chats/:id/members/:domain', change((who, req) => chats.removeMember(who, req.params.id, req.params.domain)));

  api.put<ById & { Body: { muted?: unknown } | null }>('/api/chats/:id/muted', change((who, req) => chats.mute(who, req.params.id, req.body?.muted === true)));
  api.put<ById & { Body: { upTo?: unknown } | null }>('/api/chats/:id/read', async (req, reply) => {
    const upTo = req.body?.upTo;
    if (Number.isSafeInteger(upTo)) chats.markRead(me(req), req.params.id, upTo as number);
    return reply.code(204).send();
  });

  api.get<ById & { Querystring: { before?: string } }>('/api/chats/:id/messages', async (req) => {
    const before = Number(req.query.before);
    return chats.messages(me(req), req.params.id, Number.isSafeInteger(before) && before > 0 ? before : undefined);
  });
  api.post('/api/messages', async (req) => chats.send(limited(req), parseSend(req.body)));
  api.delete<ById>('/api/messages/:id', change((who, req) => chats.deleteMessage(who, Number(req.params.id) || 0)));

  // Uploads are piped to disk as they come in instead of being held in memory.
  api.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
  api.post<{ Querystring: { name?: string; type?: string }; Body: Readable }>('/api/files', { bodyLimit: files.maxBytes + 1 }, async (req) => {
    if (req.headers['content-type'] !== 'application/octet-stream') throw new UserError('Send the file as application/octet-stream.', 415);
    return files.save(limited(req), text(req.query.name), text(req.query.type), req.body);
  });
  api.get<ById>('/api/files/:id', async (req, reply) => {
    const file = chats.file(me(req), req.params.id);
    if (!file) throw new UserError('That file is gone.', 404);
    const inline = isInline(file.type);
    return reply
      .headers({
        // Files come from other people: never let one run as a page of ours.
        'content-security-policy': "default-src 'none'; sandbox",
        'content-type': inline ? file.type : 'application/octet-stream',
        'content-length': file.size,
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
        'cache-control': 'private, max-age=86400',
      })
      .send(files.read(file.id));
  });
}
