import { loadConfig } from './config.js';
import { openDatabase, migrate } from './database.js';
import { Store } from './store.js';
import { createApp } from './app.js';

let database, app;
try {
  const config = loadConfig();
  database = await openDatabase(config.databaseUrl);
  await migrate(database);
  app = await createApp({ store: new Store(database), config });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(config.port, '0.0.0.0', resolve);
  });
  console.info(`WebMC Node.js service listening on port ${app.server.address().port} (${database.dialect})`);
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.info('Shutting down WebMC');
    const deadline = setTimeout(() => process.exit(1), 18_000);
    deadline.unref();
    try { await app.close(); await database.close(); } catch (error) { console.error('Shutdown failed:', error.code ?? error.name); process.exitCode = 1; }
    finally { clearTimeout(deadline); }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
} catch (error) {
  console.error('WebMC startup failed:', error.code ?? error.message);
  if (app?.server.listening) await app.close().catch(() => {});
  await database?.close().catch(() => {});
  process.exitCode = 1;
}
