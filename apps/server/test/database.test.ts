/** The database file: upgrades, locks, a full disk, what stays in it after a deletion, and backups. */

import assert from "node:assert/strict";
import { createHash, randomBytes, scryptSync } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";

import { Database, migrate, normaliseBackupCode } from "../src/db.ts";
import { runScript, sampleWrap, spawnServer, stopProcesses } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "obscura-db-"));
after(async () => {
  await stopProcesses();
  rmSync(dir, { recursive: true, force: true });
});
let files = 0;
const newFile = () => join(dir, `${++files}.sqlite`);

const inFile = (file: string, text: string): boolean =>
  ["", "-wal"].some((suffix) => existsSync(file + suffix) && readFileSync(file + suffix).includes(text));
const versionOf = (db: DatabaseSync) => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;

const KEY = "a key from openssl rand -base64 32, or so";
const SECRET = randomBytes(20);
const OLD_CODE = "A1B2C-3D4E5";

/**
 * A database as version 0.5 left it. Written with its schema and its way of hashing, spelled out here and not
 * taken from the code under test, so that a change to either shows.
 */
function v05Database(): string {
  const file = newFile();
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON");
  db.exec(readFileSync(new URL("./schema-v0.5.sql", import.meta.url), "utf8"));
  const now = "2026-11-02T10:00:00.000Z";
  const user = (id: string, email: string) => {
    const salt = randomBytes(16).toString("hex");
    const hash = scryptSync("password", salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex");
    db.prepare("INSERT INTO users (id, email, account_password_hash, account_password_salt, created_at) VALUES (?, ?, ?, ?, ?)").run(id, email, hash, salt, now);
    db.prepare("INSERT INTO key_wraps (user_id, vault_id, wrap_id, payload, updated_at) VALUES (?, 'vlt_1', 'w', ?, ?)").run(id, JSON.stringify({ anything: `wrap of ${id}` }), now);
  };
  user("usr_old", "old@example.com");
  db.prepare("UPDATE users SET totp_secret = ?, totp_last_counter = 1 WHERE id = 'usr_old'").run(SECRET);
  db.prepare("INSERT INTO backup_codes (user_id, code_hash) VALUES ('usr_old', ?)").run(createHash("sha256").update(OLD_CODE).digest("hex"));
  db.prepare(
    `INSERT INTO sessions (id, user_id, access_hash, refresh_hash, refresh_family, mfa_verified, access_expires, refresh_expires, created_at)
     VALUES ('ses_old', 'usr_old', 'x', ?, 'fam_old', 1, 0, ?, ?)`,
  ).run(createHash("sha256").update("old refresh token").digest("hex"), Date.now() + 86_400_000, now);
  user("usr_gone", "deleted-long-ago@example.com");
  db.prepare("DELETE FROM users WHERE id = 'usr_gone'").run();
  db.close();
  assert.ok(inFile(file, "deleted-long-ago"), "version 0.5 left deleted accounts in the file");
  return file;
}

describe("a database from version 0.5", () => {
  it("opens with everything in it, and without what was deleted from it", async () => {
    const file = v05Database();
    const db = new Database(file);
    const user = db.findUserByEmail("old@example.com")!;
    const { verifyPassword } = await import("../src/db.ts");
    assert.equal(await verifyPassword("password", user.account_password_salt!, user.account_password_hash!), true);
    assert.deepEqual(db.totpSecretOf(user), SECRET);
    assert.deepEqual(db.listKeyWraps("usr_old", "vlt_1"), [{ anything: "wrap of usr_old" }]);
    assert.equal(db.consumeBackupCode("usr_old", OLD_CODE.toLowerCase().replace("-", "")), true);
    assert.equal(db.consumeBackupCode("usr_old", OLD_CODE), false);

    const session = db.findSessionByRefresh("old refresh token")!;
    assert.equal(session.id, "ses_old");
    const [listed] = db.listSessions("usr_old");
    assert.deepEqual([listed?.signedInAt, listed?.agent], ["2026-11-02T10:00:00.000Z", null]);
    db.close();
    assert.ok(!inFile(file, "deleted-long-ago") && !inFile(file, "wrap of usr_gone"), "one clean-up on the way");
  });

  it("is changed once, and stays readable for the version it came from", () => {
    const file = v05Database();
    new Database(file).close();
    const first = new DatabaseSync(file);
    const [version, columns] = [versionOf(first), first.prepare("SELECT sql FROM sqlite_master ORDER BY name").all()];
    first.close();
    new Database(file).close();
    const second = new DatabaseSync(file);
    assert.ok(version > 0);
    assert.equal(versionOf(second), version);
    assert.deepEqual(second.prepare("SELECT sql FROM sqlite_master ORDER BY name").all(), columns);
    // What 0.5 runs at start-up and at every sign-in.
    second.exec(readFileSync(new URL("./schema-v0.5.sql", import.meta.url), "utf8"));
    second.prepare(
      `INSERT INTO sessions (id, user_id, access_hash, refresh_hash, refresh_family, mfa_verified, device_id, access_expires, refresh_expires, created_at)
       VALUES ('s', 'usr_old', 'a', 'r', 'f', 1, NULL, 0, 0, 'now')`,
    ).run();
    second.close();
  });

  it("goes through each step once, also the ones that cannot be undone", () => {
    const db = new DatabaseSync(v05Database());
    const steps = [{ sql: "CREATE TABLE runs (x)" }, { sql: "INSERT INTO runs VALUES (1)" }, { sql: "INSERT INTO runs VALUES (2)", outsideTransaction: true }];
    migrate(db, steps);
    migrate(db, steps);
    assert.deepEqual(db.prepare("SELECT group_concat(x) AS all_runs FROM runs").get()?.all_runs, "1,2");
    db.close();
  });

  it("is as it was when a step fails half way", () => {
    const db = new DatabaseSync(v05Database());
    const steps = [{ sql: "CREATE TABLE one (x)" }, { sql: "CREATE TABLE two (x); ALTER TABLE nothing ADD COLUMN y" }];
    assert.throws(() => migrate(db, steps), /nothing/);
    const has = (name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name) !== undefined;
    assert.deepEqual([versionOf(db), has("one"), has("two")], [1, true, false]);
    migrate(db, [steps[0]!, { sql: "CREATE TABLE two (x)" }]);
    assert.deepEqual([versionOf(db), has("two")], [2, true]);
    assert.throws(() => migrate(db, [steps[0]!]), /written by a newer version of Obscura/);
    db.close();
  });
});

describe("what was deleted", () => {
  it("is gone from the files, for accounts and for wraps", async () => {
    const file = newFile();
    const db = new Database(file);
    const keep = (await db.createUser("keep@example.com", "x"))!;
    const gone = (await db.createUser("delete-me@example.com", "x"))!;
    db.putKeyWrap(gone.id, "vlt_1", "w", sampleWrap("w", { label: "GONE-WITH-THE-ACCOUNT" }));
    db.putKeyWrap(keep.id, "vlt_1", "a", sampleWrap("a", { label: "REVOKED-ALONE" }));
    db.putKeyWrap(keep.id, "vlt_1", "b", sampleWrap("b", { label: "REPLACED" }));
    db.putKeyWrap(keep.id, "vlt_2", "c", sampleWrap("c", { label: "FORGOTTEN" }));
    for (const text of ["delete-me@", "GONE-WITH", "REVOKED-ALONE", "REPLACED", "FORGOTTEN"]) assert.ok(inFile(file, text), text);
    db.deleteUser(gone.id);
    db.deleteKeyWrap(keep.id, "vlt_1", "a");
    db.replaceKeyWraps(keep.id, "vlt_1", [sampleWrap("d")]);
    db.forgetVault(keep.id, "vlt_2");
    for (const text of ["delete-me@", "GONE-WITH", "REVOKED-ALONE", "REPLACED", "FORGOTTEN"]) assert.ok(!inFile(file, text), text);
    assert.ok(inFile(file, "keep@example.com"));
    db.close();
  });
});

describe("the two-factor secret", () => {
  it("is sealed when there is a key, those from before included", () => {
    const file = v05Database();
    assert.ok(inFile(file, SECRET.toString("latin1")) || readFileSync(file).includes(SECRET));
    const db = new Database(file, KEY);
    assert.deepEqual(db.totpSecretOf(db.getUser("usr_old")), SECRET);
    const another = randomBytes(20);
    db.setTotpSecret("usr_old", another, 5);
    assert.deepEqual(db.totpSecretOf(db.getUser("usr_old")), another);
    db.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    assert.ok(!readFileSync(file).includes(another) && !readFileSync(file).includes(SECRET));

    const again = new Database(file, KEY);
    assert.deepEqual(again.totpSecretOf(again.getUser("usr_old")), another);
    again.close();
    assert.throws(() => new Database(file), /sealed, and OBSCURA_SECRET_KEY is not set/);
    assert.throws(() => new Database(file, `${KEY}!`), /not the key that sealed/);
  });

  it("does not open in another account's row", () => {
    const file = v05Database();
    const db = new Database(file, KEY);
    db.db.exec("INSERT INTO users (id, email, totp_secret, created_at) SELECT 'usr_thief', 'thief@example.com', totp_secret, created_at FROM users WHERE id = 'usr_old'");
    assert.throws(() => db.totpSecretOf(db.getUser("usr_thief")));
    db.close();
  });

  it("works without a key, as before", () => {
    const db = new Database(v05Database());
    assert.deepEqual(db.totpSecretOf(db.getUser("usr_old")), SECRET);
    db.close();
  });
});

describe("backup codes", () => {
  it("are brought into the form they were printed in", () => {
    for (const typed of ["A1B2C-3D4E5", "a1b2c3d4e5", " A1B2C 3D4E5 "]) assert.equal(normaliseBackupCode(typed), OLD_CODE);
    for (const typed of ["7KQM-0123-ABCD-WXYZ", "7kqmo123abcdwxyz", "7kqm olz3 abcd wxyz".replace("z", "2")]) {
      assert.equal(normaliseBackupCode(typed), "7KQM-0123-ABCD-WXYZ", typed);
    }
    assert.equal(normaliseBackupCode("---"), "");
  });
});

describe("starting up", () => {
  it("stops with a plain message when the settings contradict each other", async () => {
    const { port, exited, output } = await spawnServer({ OBSCURA_ORIGIN: "https://vault.example.com", OBSCURA_RP_ID: "localhost" });
    assert.equal(port, null);
    assert.equal(await exited, 1);
    assert.match(output(), /Obscura cannot start\. These settings do not work:/);
    assert.doesNotMatch(output(), /\n\s+at /, "no stack trace");
  });

  it("stops with a plain message when the database is not one, or from the future", async () => {
    const broken = newFile();
    writeFileSync(broken, "this is not a database, it is a sentence that goes on for a while".repeat(20));
    const future = v05Database();
    const db = new DatabaseSync(future);
    db.exec("PRAGMA user_version = 99");
    db.close();
    for (const [file, words] of [[broken, /The database did not open/], [future, /newer version of Obscura \(schema 99/]] as const) {
      const { exited, output } = await spawnServer({ OBSCURA_DB: file });
      assert.equal(await exited, 1);
      assert.match(output(), words);
      assert.doesNotMatch(output(), /\n\s+at /);
    }
  });
});

describe("a backup", () => {
  const runBackup = (source: string, target: string) => runScript(["src/backup.ts", target], { OBSCURA_DB: source });

  it("has the account from a second ago, taken from a running server", async () => {
    const file = v05Database();
    const { base } = await spawnServer({ OBSCURA_DB: file });
    const register = (email: string) =>
      fetch(`${base}/v1/auth/register`, { method: "POST", body: JSON.stringify({ email, password: "account-password-1" }) });
    assert.equal((await register("a-second-ago@example.com")).status, 200);

    // The way everybody would do it, and why there is a command for it.
    const copied = newFile();
    copyFileSync(file, copied);
    assert.ok(!readFileSync(copied).includes("a-second-ago"));

    const target = newFile();
    writeFileSync(target, "last night's backup");
    const { code, output } = await runBackup(file, target);
    assert.equal(code, 0, output);
    assert.match(output, /^Saved 2 accounts \(\d+ KB\) to /);
    assert.equal((await register("afterwards@example.com")).status, 200);
    if (process.platform !== "win32") assert.equal(statSync(target).mode & 0o777, 0o600);

    const restored = await spawnServer({ OBSCURA_DB: target });
    const login = await fetch(`${restored.base}/v1/auth/login`, {
      method: "POST",
      body: JSON.stringify({ email: "a-second-ago@example.com", password: "account-password-1" }),
    });
    assert.equal(login.status, 200);
  });

  it("never damages anything when it cannot be made", async () => {
    const file = v05Database();
    const target = newFile();
    writeFileSync(target, "last night's backup");
    const broken = newFile();
    writeFileSync(broken, "not a database".repeat(100));
    for (const [source, to, words] of [
      [join(dir, "missing.sqlite"), target, /There is no database at/],
      [broken, target, /No backup was made/],
      [file, file, /That is the database itself/],
      [file, join(dir, "no", "such", "folder.sqlite"), /There is no folder/],
    ] as const) {
      const { code, output } = await runBackup(source, to);
      assert.equal(code, 1, output);
      assert.match(output, words);
    }
    assert.equal(readFileSync(target, "utf8"), "last night's backup");
    const db = new Database(file);
    assert.ok(db.findUserByEmail("old@example.com"));
    db.close();
  });
});
