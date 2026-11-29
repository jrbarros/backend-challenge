// The entry of an instance: read the configuration (and stop with a message if it is wrong), build the application, listen, and arrange how it
// stops. The roles it plays come from APP_ROLES; the health endpoints are always served.
import 'reflect-metadata';
import { ConfigError, loadConfig } from './config/config';
import { createApp } from './bootstrap/create-app';
import { registerShutdown } from './bootstrap/shutdown';
import { log } from './shared/logger';

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(process.env);
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exit(1);
}

const { app, services, start, close } = await createApp(config);
registerShutdown({
  graceMs: config.timings.shutdownGraceMs,
  onStart: () => services.health.drain(),
  stoppers: [
    {
      name: 'http',
      async stop() {
        (app.getHttpServer() as { closeIdleConnections?: () => void }).closeIdleConnections?.(); // a keep-alive connection must not hold the stop
        await close();
      },
    },
  ],
});
// the tests reach the instance on loopback; a container is reached on every interface
await app.listen(config.port, config.nodeEnv === 'test' ? '127.0.0.1' : '0.0.0.0');
start(); // the consumer begins after the port is open: an instance that is still starting does not take messages
log.info({ event: 'listening' });
