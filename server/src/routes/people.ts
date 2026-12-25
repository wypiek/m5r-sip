import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import { normalizeDomain } from '../domain.ts';
import { UserError } from '../errors.ts';
import type { Hub } from '../hub.ts';
import type { Person } from '../protocol.ts';
import type { Store } from '../store.ts';

type Options = { store: Store; hub: Hub; me(req: FastifyRequest): string };

/** Clients shrink pictures before sending them. */
const MAX_PHOTO = 256 * 1024;
const MAX_NAME = 50;

/** What a picture really is, whatever it claims to be. */
function photoType(bytes: Buffer) {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'))) return 'image/png';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/** On one line, and without characters that hide or turn around what stands next to them. */
export const cleanName = (raw: string) =>
  [...raw.normalize('NFC').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, MAX_NAME).join('').trim();

/** Names and pictures. */
export function peopleRoutes(api: FastifyInstance, { store, hub, me }: Options) {
  const announce = (domain: string) => {
    hub.notifyChanged(domain);
    const person = store.person(domain);
    for (const other of store.acquaintances(domain)) hub.tell(other, { t: 'person', person });
  };

  api.get<{ Querystring: { domains?: string } }>('/api/people', async (req): Promise<Person[]> => {
    const domains = String(req.query.domains ?? '').split(',').slice(0, 100).map(normalizeDomain).filter((d) => d !== null);
    return domains.length ? store.people(me(req), domains) : [];
  });

  api.get<{ Params: { id: string } }>('/api/photos/:id', async (req, reply) => {
    const photo = store.photo(req.params.id);
    if (!photo) throw new UserError('That picture is gone.', 404);
    return reply.headers({ 'content-type': photo.type, 'content-security-policy': "default-src 'none'; sandbox", 'cache-control': 'private, max-age=31536000, immutable' }).send(Buffer.from(photo.bytes));
  });

  api.put<{ Body: { name?: unknown } | null }>('/api/me/name', async (req, reply) => {
    if (typeof req.body?.name !== 'string') throw new UserError('Missing name');
    store.setName(me(req), cleanName(req.body.name));
    announce(me(req));
    return reply.code(204).send();
  });

  // The body arrives as a stream, like every upload.
  api.put<{ Body: Readable }>('/api/me/photo', { bodyLimit: MAX_PHOTO, config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } }, async (req, reply) => {
    if (req.headers['content-type'] !== 'application/octet-stream') throw new UserError('Send the picture as application/octet-stream.', 415);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.body) {
      size += (chunk as Buffer).length;
      if (size > MAX_PHOTO) throw new UserError('That picture is too large.', 413);
      chunks.push(chunk as Buffer);
    }
    const bytes = Buffer.concat(chunks);
    const type = photoType(bytes);
    if (!type) throw new UserError('That is not a picture M5R can show.');
    store.setPhoto(me(req), { type, bytes });
    announce(me(req));
    return reply.code(204).send();
  });
  api.delete('/api/me/photo', async (req, reply) => {
    store.setPhoto(me(req), null);
    announce(me(req));
    return reply.code(204).send();
  });
}
