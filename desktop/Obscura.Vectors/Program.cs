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

// `--emit-interop <dir>` and `--read-interop <dir>` are the first and the last leg of the live interop check
// (tools/interop.mjs): one vault folder that all three implementations write into and read from in turn. The
// vectors prove that this implementation reproduces what the reference wrote. They cannot prove that something
// written here is readable elsewhere, because the reference wrote all of them.
if (args.Length >= 2 && args[0] == "--emit-interop") return Interop.Emit(args[1]);
if (args.Length >= 2 && args[0] == "--read-interop") return Interop.Read(args[1]);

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
