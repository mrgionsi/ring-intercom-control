/**
 * Copy data from the SQLite database into Postgres.
 *
 *   node dist/scripts/migrate-sqlite-to-postgres.js [--from <sqlite file>] [--to <postgres url>] [--replace]
 *
 * Defaults: --from is DB_PATH, --to is DATABASE_URL (or the PG* env vars).
 * The SQLite file is only read. The backend's usual env (SESSION_SECRET, ...)
 * must be set, as when starting the server.
 */
import { config } from '../config.js';
import { migrateSqliteToPostgres } from '../migrateSqliteToPostgres.js';

function parseArgs(argv: string[]) {
  const args: { from?: string; to?: string; replace: boolean; help: boolean } = {
    replace: false,
    help: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--from') args.from = argv[++i];
    else if (arg === '--to') args.to = argv[++i];
    else if (arg === '--replace') args.replace = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function redact(url: string | undefined): string {
  if (!url) return 'PG* environment variables';
  return url.replace(/\/\/([^:/@]+):[^@]*@/, '//$1:***@');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Usage: migrate-sqlite-to-postgres [--from <sqlite file>] [--to <postgres url>] [--replace]'
    );
    return;
  }
  const sqliteFile = args.from ?? config.DB_PATH;
  const postgresUrl = args.to ?? config.DATABASE_URL;

  console.log(`Copying ${sqliteFile} -> ${redact(postgresUrl)}`);
  const result = await migrateSqliteToPostgres({
    sqliteFile,
    postgresUrl,
    replace: args.replace,
    onProgress: (message) => console.log(`  ${message}`)
  });
  const total = Object.values(result).reduce((a, b) => a + b, 0);
  console.log(`Done: ${total} rows copied. Set DB_CLIENT=postgres and restart the backend.`);
}

main().catch((error) => {
  console.error(`Migration failed: ${error instanceof Error ? error.message : String(error)}`);
  console.error('No data was written to Postgres, and the SQLite file was not changed.');
  process.exit(1);
});
