import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';

const cfg = loadConfig();
const { app } = await buildApp(cfg, { logger: true });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    app.close().then(() => process.exit(0), () => process.exit(1));
  });
}

await app.listen({ port: cfg.port, host: cfg.host });
