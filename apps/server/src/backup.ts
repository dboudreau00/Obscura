/**
 * Save a copy of the database, while the server is running or not:
 *
 *   node apps/server/src/backup.ts <file>
 *
 * Copying the database file does not do this. The latest changes are in a second file next to it, and a copy
 * of the first one alone can be missing accounts, or everything.
 *
 * An existing file is replaced, but only by a complete copy that has been opened and checked, so this can run
 * from a scheduler with the same name every night.
 */

import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";

async function save(source: string, target: string): Promise<string> {
  if (!existsSync(source)) throw new Error(`There is no database at ${source}. OBSCURA_DB says where it is.`);
  if (!existsSync(dirname(target))) throw new Error(`There is no folder ${dirname(target)}.`);
  if (["", "-wal", "-shm"].some((suffix) => resolve(source + suffix) === target)) {
    throw new Error("That is the database itself. Give the backup another name.");
  }

  const partial = `${target}.partial`;
  rmSync(partial, { force: true });
  try {
    const live = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
    try {
      await backup(live, partial);
    } finally {
      live.close();
    }

    const copy = new DatabaseSync(partial, { readOnly: true });
    let accounts: number;
    try {
      const [result] = Object.values(copy.prepare("PRAGMA integrity_check").get() ?? {});
      if (result !== "ok") throw new Error(`The copy is damaged: ${String(result)}`);
      accounts = (copy.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
    } finally {
      copy.close();
    }
    renameSync(partial, target);
    return `Saved ${accounts} ${accounts === 1 ? "account" : "accounts"} (${Math.ceil(statSync(target).size / 1024)} KB) to ${target}`;
  } finally {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(partial + suffix, { force: true });
  }
}

const target = process.argv[2];
if (!target) {
  console.error("Usage: node apps/server/src/backup.ts <file>");
  process.exit(2);
}
// It holds what the database holds: addresses, password hashes and wrapped keys.
process.umask(0o077);
try {
  console.log(await save(process.env.OBSCURA_DB ?? "", resolve(target)));
} catch (error) {
  console.error(`No backup was made. ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
