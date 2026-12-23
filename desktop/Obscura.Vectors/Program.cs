using System.Text.Json;
using Obscura.Core;
using Obscura.Vectors;

// Cross-implementation vector check for the C# implementation.
//
// Loads the vectors produced by `npm run vectors -w @obscura/crypto-core` and asserts that this
// implementation reproduces them byte for byte. If this fails, a vault written on the desktop will
// not open on the phone or in the browser — a release blocker, not a warning.
//
// Two implementations agreeing proves they match each other. A third one, written from the
// specification rather than by porting either, is the closest available check that the specification
// is what both of them actually implement.

// `--emit-interop <dir>` writes a real vault to disk and exits.
//
// The vectors below prove this implementation reproduces the reference's output. They cannot prove
// the reverse direction — that something *this* implementation wrote is readable elsewhere — because
// the fixtures were all produced by the reference. So the interop check runs the other way: emit a
// vault here, open it with the TypeScript implementation, and read the files back.
if (args.Length >= 2 && args[0] == "--emit-interop")
{
    var target = args[1];
    Directory.CreateDirectory(target);
    var emitted = Vault.Create(new FileSystemBackend(target), "correct horse battery staple", new Argon2Profile(1024, 1, 1));
    emitted.Vault.WriteFile("notes.txt", Enc.Utf8("written by the C# desktop implementation"));
    emitted.Vault.MkdirP("Photos/2026");
    emitted.Vault.WriteFile("Photos/2026/pattern.bin", Enumerable.Range(0, 5000).Select(i => (byte)((i * 37 + 11) & 0xff)).ToArray());
    emitted.Vault.WriteFile("Photos/2026/写真.heic", Enc.Utf8("unicode filename, unicode content — 日本語"));

    // The phrase is deliberately not printed. It would be the one line in this repository that
    // writes recovery material to stdout, and the secret-scanner in tools/verify.ps1 is right to
    // refuse it — a guard with an exception carved out of it for "just the test tool" is how the
    // real one gets added later.
    //
    // Nothing is lost: the other implementations open this vault with the password, and that the
    // phrase agrees across all three is already pinned by vectors/mnemonic.json.
    // The fingerprint is derived here rather than inside the WriteLine. It is a non-secret check
    // value either way, but a logging call with a recovery secret syntactically inside it is the
    // shape the scanner looks for — and it is right to, so the call is written so that what it
    // prints is plainly a fingerprint and nothing else.
    var emittedFingerprint = RecoveryPhrase.Fingerprint(emitted.RecoverySecret);
    // A sealed key backup alongside it, at test cost. The interop check then proves the seal is a
    // cross-implementation format and not three separate ones that happen to share a name.
    File.WriteAllText(
        Path.Combine(target, "sealed-key-backup.json"),
        VaultExporter.SealedKeyBackup(emitted.Vault, passphrase: "seal me", profile: new Argon2Profile(1024, 1, 1)));

    Console.WriteLine($"emitted {emitted.Vault.VaultId} (check value {emittedFingerprint})");
    return 0;
}

// `--read-interop <dir>` closes the loop: open a folder another implementation has written into and
// read what it left. Together with `--emit-interop` this exercises both directions with a real vault
// on a real disk rather than with a fixture either side generated.
if (args.Length >= 2 && args[0] == "--read-interop")
{
    var vault = Vault.UnlockWithPassword(new FileSystemBackend(args[1]), "correct horse battery staple")
        ?? throw new ObscuraException("could not unlock the interop vault");
    Console.WriteLine($"unlocked        : {vault.VaultId}");
    Console.WriteLine($"Photos/2026     : {string.Join(", ", vault.List("Photos/2026").Select(e => e.Name))}");
    Console.WriteLine($"from TypeScript : {Enc.FromUtf8(vault.ReadFile("Photos/2026/from-typescript.txt"))}");
    Console.WriteLine($"from Kotlin     : {(vault.Exists("Photos/2026/from-kotlin.txt") ? Enc.FromUtf8(vault.ReadFile("Photos/2026/from-kotlin.txt")) : "(not written)")}");

    // The sealed backup, opened here. Whoever wrote it last — this implementation on the way out,
    // or another on the way through — the manifest must come back byte-identical.
    var sealedPath = Path.Combine(args[1], "sealed-key-backup.json");
    if (File.Exists(sealedPath))
    {
        var recovered = VaultExporter.OpenKeyBackup(File.ReadAllText(sealedPath), passphrase: "seal me");
        var manifest = VaultManifest.Parse(recovered);
        Console.WriteLine($"sealed backup   : opened, vault {manifest.VaultId}");
    }
    return 0;
}

var vectorDir = args.Length > 0
    ? args[0]
    : new[]
    {
        "../../packages/crypto-core/vectors",
        "../packages/crypto-core/vectors",
        "packages/crypto-core/vectors",
    }.FirstOrDefault(Directory.Exists)
      ?? throw new DirectoryNotFoundException(
          "vector directory not found; run `npm run vectors -w @obscura/crypto-core` first");

var passed = 0;
var failed = 0;

void Check(string name, string expected, string actual)
{
    if (expected == actual)
    {
        passed++;
        Console.WriteLine($"  PASS  {name}");
    }
    else
    {
        failed++;
        Console.WriteLine($"  FAIL  {name}");
        Console.WriteLine($"        expected: {expected}");
        Console.WriteLine($"        actual:   {actual}");
    }
}

void CheckTrue(string name, bool condition)
{
    if (condition)
    {
        passed++;
        Console.WriteLine($"  PASS  {name}");
    }
    else
    {
        failed++;
        Console.WriteLine($"  FAIL  {name}");
    }
}

JsonElement Load(string file) =>
    JsonDocument.Parse(File.ReadAllText(Path.Combine(vectorDir, file))).RootElement;

Console.WriteLine($"OBSCURA-1 cross-implementation vectors (C#) — {Path.GetFullPath(vectorDir)}\n");

// ── Key wrapping ─────────────────────────────────────────────────────────────
Console.WriteLine("keywrap.json");
var keywrap = Load("keywrap.json");
var masterKeyHex = keywrap.GetProperty("masterKeyHex").GetString()!;
var masterKey = new ObscuraCrypto.MasterKey(Enc.FromHex(masterKeyHex));
var vaultId = keywrap.GetProperty("vaultId").GetString()!;
var kdfSalt = Enc.FromHex(keywrap.GetProperty("saltHex").GetString()!);

foreach (var testCase in keywrap.GetProperty("cases").EnumerateArray())
{
    var name = testCase.GetProperty("name").GetString()!;
    var expected = testCase.GetProperty("kekHex").GetString()!;
    var actual = testCase.GetProperty("method").GetString() switch
    {
        "password" => Enc.ToHex(ObscuraCrypto.DeriveKekFromPassword(
            testCase.GetProperty("password").GetString()!,
            kdfSalt,
            testCase.GetProperty("params").GetProperty("m").GetInt32(),
            testCase.GetProperty("params").GetProperty("t").GetInt32(),
            testCase.GetProperty("params").GetProperty("p").GetInt32())),
        "recovery" => Enc.ToHex(ObscuraCrypto.DeriveKekFromRecovery(
            Enc.FromHex(testCase.GetProperty("secretHex").GetString()!), kdfSalt)),
        "passkey" => Enc.ToHex(ObscuraCrypto.DeriveKekFromPrf(
            Enc.FromHex(testCase.GetProperty("secretHex").GetString()!), kdfSalt)),
        _ => "unknown method",
    };
    Check(name, expected, actual);
}

var seal = keywrap.GetProperty("seal");
Check(
    "seal master key",
    seal.GetProperty("ciphertextHex").GetString()!,
    Enc.ToHex(ObscuraCrypto.SealMasterKey(
        Enc.FromHex(seal.GetProperty("kekHex").GetString()!),
        Enc.FromHex(seal.GetProperty("nonceHex").GetString()!),
        masterKey.Raw,
        vaultId,
        seal.GetProperty("wrapId").GetString()!,
        seal.GetProperty("wrapType").GetString()!)));

Check(
    "open master key",
    masterKeyHex,
    Enc.ToHex(ObscuraCrypto.OpenMasterKey(
        Enc.FromHex(seal.GetProperty("kekHex").GetString()!),
        Enc.FromHex(seal.GetProperty("nonceHex").GetString()!),
        Enc.FromHex(seal.GetProperty("ciphertextHex").GetString()!),
        vaultId,
        seal.GetProperty("wrapId").GetString()!,
        seal.GetProperty("wrapType").GetString()!)));

// ── Content encryption ───────────────────────────────────────────────────────
Console.WriteLine("\ncontent.json");
var content = Load("content.json");
var contentKey = new ObscuraCrypto.MasterKey(Enc.FromHex(content.GetProperty("masterKeyHex").GetString()!));
var contentVaultId = content.GetProperty("vaultId").GetString()!;
var chunkSize = content.GetProperty("chunkSize").GetInt32();
var fixedValues = content.GetProperty("fixed");
var fileKey = Enc.FromHex(fixedValues.GetProperty("fileKeyHex").GetString()!);
var nonceSeed = Enc.FromHex(fixedValues.GetProperty("nonceSeedHex").GetString()!);
var headerNonce = Enc.FromHex(fixedValues.GetProperty("headerNonceHex").GetString()!);

foreach (var testCase in content.GetProperty("cases").EnumerateArray())
{
    var name = testCase.GetProperty("name").GetString()!;
    var plaintext = Enc.FromHex(testCase.GetProperty("plaintextHex").GetString()!);
    Check(
        $"encrypt: {name}",
        testCase.GetProperty("ciphertextHex").GetString()!,
        Enc.ToHex(ObscuraCrypto.EncryptContent(
            contentKey.EncKey, contentVaultId, plaintext, chunkSize, fileKey, nonceSeed, headerNonce)));
    Check(
        $"decrypt: {name}",
        testCase.GetProperty("plaintextHex").GetString()!,
        Enc.ToHex(ObscuraCrypto.DecryptContent(
            contentKey.EncKey, contentVaultId, Enc.FromHex(testCase.GetProperty("ciphertextHex").GetString()!))));
}

// Tampering must be detected, not silently produce wrong plaintext.
var sample = Enc.FromHex(content.GetProperty("cases")[5].GetProperty("ciphertextHex").GetString()!);
var tampered = (byte[])sample.Clone();
tampered[^1] ^= 1;
CheckTrue("tampered ciphertext is rejected", Throws(() =>
    ObscuraCrypto.DecryptContent(contentKey.EncKey, contentVaultId, tampered)));
CheckTrue("truncated ciphertext is rejected", Throws(() =>
    ObscuraCrypto.DecryptContent(contentKey.EncKey, contentVaultId, sample[..^20])));

// ── Filenames ────────────────────────────────────────────────────────────────
Console.WriteLine("\nfilename.json");
var filename = Load("filename.json");
var nameKey = new ObscuraCrypto.MasterKey(Enc.FromHex(filename.GetProperty("masterKeyHex").GetString()!));
foreach (var testCase in filename.GetProperty("cases").EnumerateArray())
{
    var dirId = testCase.GetProperty("dirId").GetString()!;
    var name = testCase.GetProperty("name").GetString()!;
    var isDirectory = testCase.GetProperty("kind").GetString() == "directory";
    var stored = testCase.GetProperty("storedName").GetString()!;
    Check($"encrypt name: \"{name}\" in \"{dirId}\"", stored,
        ObscuraCrypto.EncryptName(nameKey, dirId, name, isDirectory));
    Check($"decrypt name: \"{name}\"", name, ObscuraCrypto.DecryptName(nameKey, dirId, stored));
}

// ── Directory hashing ────────────────────────────────────────────────────────
Console.WriteLine("\ndirhash.json");
var dirhash = Load("dirhash.json");
var macKey = Enc.FromHex(dirhash.GetProperty("macKeyHex").GetString()!);
foreach (var testCase in dirhash.GetProperty("cases").EnumerateArray())
{
    var dirId = testCase.GetProperty("dirId").GetString()!;
    Check($"dir path: \"{dirId}\"", testCase.GetProperty("path").GetString()!,
        ObscuraCrypto.DirectoryPath(macKey, dirId));
}

// ── Recovery phrase ──────────────────────────────────────────────────────────
Console.WriteLine("\nmnemonic.json");
var mnemonic = Load("mnemonic.json");
Check("wordlist digest", mnemonic.GetProperty("wordlistSha256").GetString()!, RecoveryPhrase.SourceSha256);
CheckTrue("wordlist has 2048 words", RecoveryPhrase.Words.Count == 2048);
var phraseSalt = Enc.FromHex(mnemonic.GetProperty("saltHex").GetString()!);

foreach (var testCase in mnemonic.GetProperty("cases").EnumerateArray())
{
    var secretHex = testCase.GetProperty("secretHex").GetString()!;
    var secret = Enc.FromHex(secretHex);
    var label = secretHex[..12];
    Check($"phrase encode: {label}…", testCase.GetProperty("phrase").GetString()!, RecoveryPhrase.Encode(secret));
    Check($"phrase decode: {label}…", secretHex, Enc.ToHex(RecoveryPhrase.Decode(testCase.GetProperty("phrase").GetString()!)));
    Check($"phrase fingerprint: {label}…", testCase.GetProperty("fingerprint").GetString()!, RecoveryPhrase.Fingerprint(secret));
    Check($"phrase recovery KEK: {label}…", testCase.GetProperty("recoveryKekHex").GetString()!,
        Enc.ToHex(ObscuraCrypto.DeriveKekFromRecovery(RecoveryPhrase.Decode(testCase.GetProperty("phrase").GetString()!), phraseSalt)));
}

foreach (var testCase in mnemonic.GetProperty("tolerated").EnumerateArray())
{
    var name = testCase.GetProperty("name").GetString()!;
    string actual;
    try { actual = Enc.ToHex(RecoveryPhrase.Decode(testCase.GetProperty("input").GetString()!)); }
    catch (Exception error) { actual = $"threw: {error.Message}"; }
    Check($"phrase tolerates {name}", testCase.GetProperty("secretHex").GetString()!, actual);
}

foreach (var testCase in mnemonic.GetProperty("rejected").EnumerateArray())
{
    var name = testCase.GetProperty("name").GetString()!;
    string reason;
    try
    {
        RecoveryPhrase.Decode(testCase.GetProperty("input").GetString()!);
        reason = "accepted";
    }
    catch (PhraseException error) { reason = error.Reason.ToString().ToLowerInvariant(); }
    catch { reason = "wrong type"; }
    Check($"phrase rejects {name}", testCase.GetProperty("reason").GetString()!, reason);
}

// ── A whole vault ────────────────────────────────────────────────────────────
//
// The vectors above prove the primitives agree. They do not prove this implementation agrees on the
// thing that actually breaks: how files, directories, markers, and the manifest fit together. A
// mismatch there is silent — the desktop writes a vault the phone cannot list.
Console.WriteLine("\nvault.json");
failed += VaultFixture.Run(vectorDir, Check, CheckTrue);

// ── Behaviour ────────────────────────────────────────────────────────────────
CoreTests.Run(vectorDir, Check, CheckTrue);

Console.WriteLine();
Console.WriteLine(new string('=', 60));
Console.WriteLine($"passed: {passed}   failed: {failed}");

if (failed > 0)
{
    Console.WriteLine("\nFAILED. Either the C# implementation disagrees with the reference, and a vault written on the");
    Console.WriteLine("desktop would not open on the phone, or it can lose a file. Do not ship.");
    return 1;
}

Console.WriteLine("C# agrees with the TypeScript reference on every vector, and every behaviour check holds.");
return 0;

static bool Throws(Action action)
{
    try
    {
        action();
        return false;
    }
    catch
    {
        return true;
    }
}
