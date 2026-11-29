// Runs before every test file (bunfig.toml). The afterEach invariant check joins in Task 7.
import { assertTestEnvironment } from './env-guard';

assertTestEnvironment(process.env);
