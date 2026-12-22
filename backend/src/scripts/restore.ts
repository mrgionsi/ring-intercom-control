/**
 * Restore a backup made by backup.js. Stop the backend first.
 *
 *   node dist/scripts/restore.js [--from <file>] [--replace] [--ignore-master-key]
 *
 * Without --from the backup is read from standard input.
 */
import { readFile } from 'fs/promises';
import path from 'path';
import { buffer } from 'stream/consumers';

import { restoreBackup } from '../backup.js';
import { config } from '../config.js';
import { dbOptionsFromConfig } from '../db.js';

const USAGE =
  'Usage: restore [--from <file>] [--replace] [--ignore-master-key]   (default: standard input)';

async function main() {
  let from: string | undefined;
  let replace = false;
  let ignoreMasterKey = false;
  const argv = process.argv.slice(2);
  while (argv.length > 0) {
    const arg = argv.shift();
    if (arg === '--from' && argv.length > 0) from = argv.shift();
    else if (arg === '--replace') replace = true;
    else if (arg === '--ignore-master-key') ignoreMasterKey = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      return;
    } else throw new Error(USAGE);
  }
  if (!from && process.stdin.isTTY) throw new Error(USAGE);

  const summary = await restoreBackup({
    data: from ? await readFile(from) : await buffer(process.stdin),
    database: dbOptionsFromConfig(),
    sessionDbFile:
      config.DB_CLIENT === 'sqlite'
        ? path.join(path.dirname(path.resolve(config.DB_PATH)), config.SESSION_DB_FILE)
        : undefined,
    replace,
    ignoreMasterKey
  });
  for (const [table, rows] of Object.entries(summary.tables)) console.log(`  ${table}: ${rows} rows`);
  console.log(`  guest instruction files: ${summary.instructionFiles}`);
  console.log('Restore complete. Start the backend; everyone has to log in again.');
}

main().catch((error) => {
  console.error(`Restore failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
