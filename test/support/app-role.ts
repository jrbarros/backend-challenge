// The runtime role of the service (migration 0005): the app connects as this role, never as the owner, so a missing grant shows up in the tests
// and not in production. The password is the development default of the migration.
export const APP_ROLE = "wagering_app";
export const APP_ROLE_PASSWORD = "wagering_app";

// The same server and database, as the runtime role.
export function appUrl(url: string): string {
  const u = new URL(url);
  u.username = APP_ROLE;
  u.password = APP_ROLE_PASSWORD;
  return u.toString();
}
