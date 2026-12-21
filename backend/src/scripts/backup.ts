/**
 * Write a backup of all app data.
 *
 *   node dist/scripts/backup.js [--out <file>]
 *
 * Without --out the backup goes to standard output, so it can be saved outside
 * a container. Messages go to standard error. The backend can keep running.
 */
import { writeFile } from 'fs/promises';

import { createBackup } from '../backup.js';
import { dbOptionsFromConfig } from '../db.js';

const USAGE = 'Usage: backup [--out <file>]   (default: standard output)';

async function main() {
  const [option, file, ...rest] = process.argv.slice(2);
  if (option === '--help' || option === '-h') {
    console.log(USAGE);
    return;
  }
  if (option !== undefined && (option !== '--out' || !file || rest.length > 0)) {
    throw new Error(USAGE);
  }
  if (!file && process.stdout.isTTY) {
    throw new Error(`Redirect the output to a file, or use --out. ${USAGE}`);
  }

  const { data, summary } = await createBackup(dbOptionsFromConfig());
  if (file) {
    // It holds password hashes: readable by the owner only. Never overwrite.
    await writeFile(file, data, { mode: 0o600, flag: 'wx' });
  } else {
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(data, (err) => (err ? reject(err) : resolve()));
    });
  }
  const rows = Object.values(summary.tables).reduce((a, b) => a + b, 0);
  console.error(
    `Backup complete: ${rows} rows, ${summary.instructionFiles} guest instruction files. ` +
      'Keep your MASTER_KEY too: Ring tokens cannot be restored without it.'
  );
}

main().catch((error) => {
  console.error(`Backup failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
