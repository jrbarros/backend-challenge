import { expect, test } from "bun:test";
import { FAULT_POINTS as FROM_THE_TESTS } from "../../test/support/fault-points";
import { FAULT_POINTS } from "./fault-points";

// The app cannot import test code, so the contract of TEST-DESIGN section 3 is written twice. This is the test that they stay the same.
test("the fault points of the app are the ones of the test suite", () => {
  expect([...FAULT_POINTS]).toEqual([...FROM_THE_TESTS]);
});
