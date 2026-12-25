import type { FastifyInstance } from 'fastify';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { banner } from './banner.ts';
import { normalizeDomain } from './domain.ts';

const TAGLINE = 'Voice, video and messages between domain names';

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The HTML entry points, each with its own title and preview for chat apps and
 * social networks. `/@alice.com` is a link that people can share to be called.
 * It looks the same whether or not the domain is on M5R, so it gives nothing away.
 */
export function registerPages(app: FastifyInstance, webRoot: string, origin: string) {
  const { host } = new URL(origin);
  const file = join(webRoot, 'index.html');

  const page = (domain: string | null) => {
    const title = domain ? `Call ${domain}` : 'M5R';
    const description = domain ? `Call or message ${domain} on M5R.` : `${TAGLINE}. Your domain is your number.`;
    const image = `${origin}/banner${domain ? `/${domain}` : ''}.png`;
    const meta: [string, string, string][] = [
      ['name', 'description', description],
      ['property', 'og:type', 'website'],
      ['property', 'og:site_name', 'M5R'],
      ['property', 'og:title', title],
      ['property', 'og:description', description],
      ['property', 'og:url', `${origin}/${domain ? `@${domain}` : ''}`],
      ['property', 'og:image', image],
      ['property', 'og:image:type', 'image/png'],
      ['property', 'og:image:width', '1200'],
      ['property', 'og:image:height', '630'],
      ['property', 'og:image:alt', domain ? `${domain} on M5R` : `M5R: ${TAGLINE}`],
      ['name', 'twitter:card', 'summary_large_image'],
    ];
    const tags = meta.map(([kind, key, value]) => `<meta ${kind}="${key}" content="${escape(value)}" />`);
    return readFileSync(file, 'utf8').replace('<!-- preview -->', () => tags.join('\n    '));
  };

  const cache = 'public, max-age=86400';
  app.get('/banner.png', async (_req, reply) => reply.header('cache-control', cache).type('image/png').send(banner('Call a domain', TAGLINE)));
  app.get<{ Params: { file: string } }>('/banner/:file', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const domain = req.params.file.endsWith('.png') ? normalizeDomain(req.params.file.slice(0, -4)) : null;
    if (!domain) return reply.code(404).send();
    return reply.header('cache-control', cache).type('image/png').send(banner(domain, `Call or message me on ${host}`));
  });

  if (!existsSync(file)) return;
  const html = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' };
  for (const path of ['/', '/chats', '/chats/*', '/admin']) app.get(path, async (_req, reply) => reply.headers(html).send(page(null)));
  app.get<{ Params: { domain: string } }>('/@:domain', async (req, reply) => {
    const domain = normalizeDomain(req.params.domain);
    return domain ? reply.headers(html).send(page(domain)) : reply.redirect('/');
  });
}
