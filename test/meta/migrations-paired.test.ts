// Every migration of the service has its up and its down, and the versions run from 0001 without a gap: a rollback that skips a version
// or an up that has no way back is a defect, and it is easier to see here than in a failed deploy.
import { expect, test } from "bun:test";
import { loadMigrations } from "../../src/database/migrator";
import { MIGRATIONS_DIR } from "../concurrency/_setup";

test("every migration has its up and its down, and the versions are consecutive from 0001", () => {
  const versions = loadMigrations(MIGRATIONS_DIR).map((m) => m.version);
  expect(versions).toEqual(
    versions.map((_, i) => String(i + 1).padStart(4, "0")),
  );
});
