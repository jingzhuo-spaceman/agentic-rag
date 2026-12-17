import { createApplication } from './application.ts';

const port = Number(process.env.PORT ?? 8788);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT');

const app = await createApplication({ externalServices: true, serveWeb: true });
app.enableShutdownHooks();
try {
  await app.listen(port, '127.0.0.1');
  console.log(`Knowledge base: ${await app.getUrl()}`);
} catch (error) {
  await app.close();
  throw error;
}
