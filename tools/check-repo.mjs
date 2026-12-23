/**
 * Rules about the repository itself that no compiler checks. Each one is here because it was broken
 * once and nothing noticed.
 *
 *   node tools/check-repo.mjs            all rules
 *   node tools/check-repo.mjs v0.6.0     and the version is the one in this tag
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
const read = (file) => readFileSync(join(repo, file), "utf8");
const problems = [];

// Tracked files and new ones not yet added, so the rules also hold before the first `git add`.
const files = [...new Set(git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0"))].filter(Boolean);
const sources = files.filter((file) => /\.(ts|tsx|kt|cs)$/.test(file) && /^(packages|apps|android|desktop)\//.test(file));

// 1. One version everywhere. A tag that disagrees with what the app reports helps nobody.
const version = JSON.parse(read("package.json")).version;
const claims = files
  .filter((file) => file.endsWith("package.json"))
  .map((file) => [file, JSON.parse(read(file)).version]);
claims.push(["android/app/build.gradle.kts", /versionName\s*=\s*"([^"]+)"/.exec(read("android/app/build.gradle.kts"))?.[1]]);
claims.push(["desktop/Directory.Build.props", /<Version>([^<]+)<\/Version>/.exec(read("desktop/Directory.Build.props"))?.[1]]);
for (const [file, found] of claims) {
  if (found !== version) problems.push(`${file}: version is ${found ?? "missing"}, package.json says ${version}`);
}
const tag = process.argv[2];
if (tag && tag !== `v${version}`) problems.push(`the tag is ${tag}, the version is ${version}`);

// 2. No key material in a logging call. Blunt on purpose: if it fires on prose, reword the prose.
const logging = /(console\.(log|warn|error|info|debug)|println|Console\.(Error\.)?WriteLine|Log\.[dviwe])\([^)]*(masterKey|encKey|macKey|fileKey|\bkek\b|password|recoverySecret|prfOutput)/i;
for (const file of sources) {
  if (/\/(test|e2e)\/|Obscura\.(Vectors|UiTests)\//.test(file)) continue;
  read(file).split("\n").forEach((line, index) => {
    if (logging.test(line)) problems.push(`${file}:${index + 1}: possible key material in a logging call`);
  });
}

// 3. Scripts that Linux runs need the executable bit and LF endings. Windows hides both.
for (const line of git("ls-files", "-s", "--", "android/gradlew").trim().split("\n")) {
  if (!line.startsWith("100755")) problems.push("android/gradlew: lost its executable bit (git update-index --chmod=+x android/gradlew)");
}
if (git("cat-file", "-p", ":android/gradlew").includes("\r\n")) problems.push("android/gradlew: has CRLF line endings");

// 4. Nothing Google in the shared Android sources. Anything Play-specific belongs in src/play.
for (const file of sources.filter((path) => path.startsWith("android/app/src/main/"))) {
  if (/^import (com\.google\.android\.gms|androidx\.credentials)/m.test(read(file))) problems.push(`${file}: imports a Google library in src/main`);
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`version ${version}, ${files.length} files, all repository rules hold`);
