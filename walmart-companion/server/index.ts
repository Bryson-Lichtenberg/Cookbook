import { createApp } from './app.ts';
import { loadConfig } from './config.ts';

const config = loadConfig();
const server = createApp({ ...config, warmRecipeIndex: true });

server.on('error', (err: Error) => {
  console.error(err.message);
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  console.log(`listening on ${config.host}:${config.port} mealie ${config.mealieUrl}`);
});

let stopping = false;

function shutdown(): void {
  if (stopping) return;
  stopping = true;
  console.log('shutting down');
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => {
    process.exit(0);
  }, 10_000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
