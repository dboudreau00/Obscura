using System.Text.Json;
using Obscura.Core;

namespace Obscura.Vectors;

/// <summary>
/// The whole-vault fixture.
///
/// The primitive vectors prove this implementation agrees on every cipher. They do not prove it
/// agrees on the thing that actually breaks: how files, directories, markers, and the manifest fit
/// together into a vault. A mismatch there is silent — the desktop writes a vault the phone cannot
/// list — and it only surfaces after somebody has trusted it with their files.
///
/// So this loads a complete, byte-fixed vault produced by the TypeScript reference, unlocks it with
/// the password, and asserts the same tree, the same file contents, and the same ranged reads. Then
/// it writes into that vault and reads the result back, because an implementation that can only
/// *read* the reference's output has proved half of what matters.
/// </summary>
internal static class VaultFixture
{
    public static int Run(string vectorDir, Action<string, string, string> check, Action<string, bool> checkTrue)
    {
        var failedBefore = 0;
        var json = JsonDocument.Parse(File.ReadAllText(Path.Combine(vectorDir, "vault.json"))).RootElement;

        // Rebuild the fixture's storage exactly as recorded, then open it like any other vault.
        var backend = new MemoryBackend();
        foreach (var entry in json.GetProperty("objects").EnumerateObject())
        {
            backend.Put(entry.Name, Enc.FromHex(entry.Value.GetString()!));
        }

        var password = json.GetProperty("password").GetString()!;
        var vault = Vault.UnlockWithPassword(backend, password);
        checkTrue("fixture vault unlocks with the password", vault is not null);
        if (vault is null) return 1;

        check("vault id", json.GetProperty("vaultId").GetString()!, vault.VaultId);
        check("chunk size", json.GetProperty("chunkSize").GetInt32().ToString(), vault.ChunkSize.ToString());

        var expected = json.GetProperty("expected");

        // ── the tree ─────────────────────────────────────────────────────────
        foreach (var listing in expected.GetProperty("listings").EnumerateObject())
        {
            var path = listing.Name;
            var wanted = listing.Value.EnumerateArray()
                .Select(e => $"{e.GetProperty("name").GetString()}:{e.GetProperty("kind").GetString()}")
                .ToList();
            var actual = vault.List(path)
                .Select(e => $"{e.Name}:{(e.IsDirectory ? "directory" : "file")}")
                .ToList();
            check(
                $"listing \"{(path.Length == 0 ? "/" : path)}\"",
                string.Join(", ", wanted),
                string.Join(", ", actual));
        }

        // ── file contents ────────────────────────────────────────────────────
        foreach (var file in expected.GetProperty("files").EnumerateObject())
        {
            check($"read {file.Name}", file.Value.GetString()!, Enc.ToHex(vault.ReadFile(file.Name)));
        }

        // ── ranged reads ─────────────────────────────────────────────────────
        //
        // The seek path. Getting the chunk arithmetic subtly wrong still returns plausible bytes for
        // offset zero, which is exactly why it is checked at offsets that cross a chunk boundary.
        foreach (var range in expected.GetProperty("ranges").EnumerateArray())
        {
            var path = range.GetProperty("path").GetString()!;
            var start = range.GetProperty("start").GetInt64();
            var length = range.GetProperty("length").GetInt64();
            check(
                $"range {path} [{start}, +{length}]",
                range.GetProperty("hex").GetString()!,
                Enc.ToHex(vault.ReadRange(path, start, length)));
        }

        // ── writing into the reference's vault ───────────────────────────────
        //
        // Reading the reference's output proves this implementation can consume it. Writing into it
        // and reading back proves the reverse direction, which is the one that strands a user's
        // files if it is wrong.
        var payload = Enc.Utf8("written by the C# implementation");
        vault.WriteFile("Photos/2019/desktop-note.txt", payload);
        checkTrue("write then read back", vault.ReadFile("Photos/2019/desktop-note.txt").SequenceEqual(payload));

        var listedAfterWrite = vault.List("Photos/2019").Select(e => e.Name).ToList();
        checkTrue("new file appears in the listing", listedAfterWrite.Contains("desktop-note.txt"));
        checkTrue(
            "listing stays in code-point order after a write",
            listedAfterWrite.SequenceEqual(listedAfterWrite.Order(StringComparer.Ordinal)));

        vault.MkdirP("Photos/2020/holiday");
        checkTrue("nested mkdir is visible", vault.List("Photos/2020").Any(e => e is { Name: "holiday", IsDirectory: true }));

        // A vault created here must open here — the desktop's own round trip, at test cost.
        var fresh = new MemoryBackend();
        var created = Vault.Create(fresh, "a different password", new Argon2Profile(1024, 1, 1));
        created.Vault.WriteFile("hello.txt", Enc.Utf8("round trip"));
        created.Vault.Lock();

        var reopened = Vault.UnlockWithPassword(fresh, "a different password");
        checkTrue("a C#-created vault reopens", reopened is not null);
        checkTrue("and reads its files", reopened!.ReadFile("hello.txt").SequenceEqual(Enc.Utf8("round trip")));
        checkTrue("and refuses the wrong password", Vault.UnlockWithPassword(fresh, "wrong") is null);

        // The recovery path, end to end: phrase → secret → wrap → master key.
        var phrase = RecoveryPhrase.Encode(created.RecoverySecret);
        var viaPhrase = Vault.UnlockWithRecovery(fresh, Vault.ReadManifest(fresh), RecoveryPhrase.Decode(phrase));
        checkTrue("the recovery phrase opens a C#-created vault", viaPhrase is not null);
        checkTrue("and reads its files", viaPhrase!.ReadFile("hello.txt").SequenceEqual(Enc.Utf8("round trip")));

        return failedBefore;
    }
}
