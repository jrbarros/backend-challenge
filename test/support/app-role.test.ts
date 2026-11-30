import { expect, test } from "bun:test";
import { APP_ROLE, appUrl } from "./app-role";

test("appUrl swaps the credentials and keeps the server and the database", () => {
  const u = new URL(
    appUrl(
      "postgres://postgres:postgres@127.0.0.1:55432/wagering_test_ab12cd34",
    ),
  );
  expect([u.username, u.password, u.hostname, u.port, u.pathname]).toEqual([
    APP_ROLE,
    APP_ROLE,
    "127.0.0.1",
    "55432",
    "/wagering_test_ab12cd34",
  ]);
});
