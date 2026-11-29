// Runs before every test file (bunfig.toml): the environment guard, and the invariant check at the end of every test.
import { afterEach } from 'bun:test';
import { assertTestEnvironment } from './env-guard';
import { assertRegisteredWalletsConsistent } from './invariants';

assertTestEnvironment(process.env);
afterEach(assertRegisteredWalletsConsistent);
