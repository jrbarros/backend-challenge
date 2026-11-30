// The entry of an instance: read the configuration (and stop with a message if it is wrong), build the application, listen, and arrange how it
// stops. The roles it plays come from APP_ROLES; the health endpoints are always served.
import "reflect-metadata";
import { ConfigError, loadConfig } from "./config/config";
import { createApp } from "./bootstrap/create-app";
import { registerShutdown } from "./bootstrap/shutdown";
import { log } from "./shared/logger";

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(process.env);
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exit(1);
}

let created: Awaited<ReturnType<typeof createApp>>;
try {
  created = await createApp(config);
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : error); // what is wrong with the setup, said once, and not a stack
  process.exit(1);
}
const { app, services, start, stoppers } = created;
// readiness goes down first, so that nothing new is sent here; then the consumer, the HTTP server and the database, one after the other
registerShutdown({
  graceMs: config.timings.shutdownGraceMs,
  onStart: () => services.health.drain(),
  stoppers,
});
// the tests reach the instance on loopback; a container is reached on every interface
await app.listen(
  config.port,
  config.nodeEnv === "test" ? "127.0.0.1" : "0.0.0.0",
);
start(); // the consumer begins after the port is open: an instance that is still starting does not take messages
log.info({ event: "listening" });
