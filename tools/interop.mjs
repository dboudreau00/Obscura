/**
 * The live interop check: one vault folder, written and read by all three implementations in turn.
 *
 *   C#          creates the vault
 *   TypeScript  reads it, writes into it, changes the password
 *   Kotlin      reads both, writes into it, changes the password again
 *   C#          reads everything back
 *
 * A copy named the way sync tools name a conflict is dropped in after the first leg. Every leg after
 * that has to list the folder it sits in and carry on.
 *
 * Needs `npm ci`, a built desktop/Obscura.Vectors and a JDK. Used by verify.ps1 and by CI.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "obscura-interop-"));
const vault = join(work, "vault");
const windows = process.platform === "win32";

function leg(name, command, args, cwd = repo) {
  console.log(`\n--- ${name}`);
  // A .bat file only starts through a shell on Windows, and a shell splits unquoted paths.
  const batch = windows && command.endsWith(".bat");
  const quoted = (value) => (batch ? `"${value}"` : value);
  const { status, error } = spawnSync(quoted(command), args.map(quoted), { cwd, stdio: "inherit", shell: batch });
  if (error) throw error;
  if (status !== 0) throw new Error(`${name} failed with exit code ${status}`);
}

/** The object that holds a user's file is the only kind ending in `.obs`. */
function firstObject(folder) {
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".obs")) return join(entry.parentPath, entry.name);
  }
  throw new Error("the first leg stored no files");
}

const csharp = (mode) => ["run", "--no-build", "--project", "desktop/Obscura.Vectors", "--", mode, vault];

try {
  leg("C# creates the vault", "dotnet", csharp("--emit-interop"));
  const original = firstObject(vault);
  copyFileSync(original, original.replace(/\.obs$/, " (1).obs"));
  leg("TypeScript", process.execPath, ["packages/crypto-core/scripts/interop-leg.ts", vault]);
  leg("Kotlin", join(repo, "android", windows ? "gradlew.bat" : "gradlew"),
    [":core-crypto:interop", `-Pdir=${vault}`, "--console=plain", "-q"], join(repo, "android"));
  leg("C# reads it all back", "dotnet", csharp("--read-interop"));
  console.log("\nall three implementations read and wrote the same vault");
} finally {
  rmSync(work, { recursive: true, force: true });
}
