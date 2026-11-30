// The suite of the outage specs: the app talks to Postgres and SQS through TCP proxies the spec can cut, with short waits (TEST-DESIGN section 7).
import { type SuiteOptions, useSuite } from "../concurrency/_setup";

export const CHAOS_TIMINGS = {
  STATEMENT_TIMEOUT_MS: "2000",
  HANDLER_TIMEOUT_MS: "3000",
  BREAKER_COOLDOWN_MIN_MS: "200",
  BREAKER_COOLDOWN_MAX_MS: "800",
  SQS_VISIBILITY_TIMEOUT_S: "5",
  RECOVERY_GRACE_MS: "3000",
};

// The app names its database connections, so a spec can kill the app's backends and leave its own alone (the pg driver reads PGAPPNAME).
export const APP_NAME = "wagering-app";

export const chaosOptions = (o: SuiteOptions = {}): SuiteOptions => ({
  ...o,
  proxies: true,
  env: { ...CHAOS_TIMINGS, PGAPPNAME: APP_NAME, ...o.env },
});
export const useChaosSuite = (o: SuiteOptions = {}) =>
  useSuite(chaosOptions(o));
