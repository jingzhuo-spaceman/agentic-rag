import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { codexAnswer } from '../../src/integrations/models.ts';
import { openStore } from './store.ts';

const provider = process.env.LLM_PROVIDER ?? 'codex';
if (provider !== 'codex' && provider !== 'off') throw new Error('Use LLM_PROVIDER=codex or off');
const port = Number(process.env.PORT ?? 8787);
if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('Invalid PORT');

const store = openStore(process.env.DATA_DIR ?? '.data');
const app = createApp(store, provider === 'codex' ? codexAnswer : undefined);
const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, (info) => {
  console.log(`Local diagnostic API on http://127.0.0.1:${info.port}`);
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => server.close(() => store.close()));
}
