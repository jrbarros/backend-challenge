// How the process stops. One handler for SIGTERM and SIGINT, written by us: never `enableShutdownHooks` of Nest, which sends the signal again and
// ends with 143. The stoppers run in order, one at a time (the consumer first, the pool last), the readiness goes down first so that nothing new
// is sent here, a second signal does nothing, and a watchdog exits with 1 when the grace is over, so a hung handler cannot keep the process up.
import { log } from "../shared/logger";

export interface Stopper {
  name: string;
  stop(): Promise<void>;
}

export function registerShutdown(o: {
  stoppers: Stopper[];
  graceMs: number;
  onStart?: () => void;
  exit?: (code: number) => void;
  signals?: NodeJS.Signals[];
}): { trigger(signal: string): Promise<void> } {
  const exit = o.exit ?? ((code: number) => process.exit(code));
  let running: Promise<void> | undefined;

  const trigger = (signal: string): Promise<void> =>
    (running ??= (async () => {
      log.info({ event: "shutdown_started", errorCode: signal });
      const watchdog = setTimeout(() => {
        log.error({ event: "shutdown_timeout" });
        exit(1);
      }, o.graceMs);
      let failed = false;
      o.onStart?.();
      for (const stopper of o.stoppers) {
        try {
          await stopper.stop();
        } catch (error) {
          failed = true;
          log.error({ event: "shutdown_step_failed", errorCode: stopper.name });
          void error; // the text of an error is not logged (it may carry what it was doing)
        }
      }
      clearTimeout(watchdog);
      exit(failed ? 1 : 0);
    })());

  // `on`, not `once`: after the first signal the handler must stay, or the second one finds none and kills the process with its default action
  for (const signal of o.signals ?? ["SIGTERM", "SIGINT"])
    process.on(signal, () => void trigger(signal));
  return { trigger };
}
