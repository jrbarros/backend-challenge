// Stands in for the app's migrator (`bun <script> up`, DATABASE_URL in the env): it records the NODE_ENV it saw. PROBE_FAIL makes it fail.
import { Client } from 'pg';

const [command] = process.argv.slice(2);
if (command !== 'up') {
  console.error(`unknown command ${command}`);
  process.exit(2);
}
if (process.env.PROBE_FAIL) {
  console.error('migration failed on purpose');
  process.exit(1);
}
const client = new Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
await client.query('create table migrated (node_env text)');
await client.query('insert into migrated values ($1)', [process.env.NODE_ENV]);
await client.end();
