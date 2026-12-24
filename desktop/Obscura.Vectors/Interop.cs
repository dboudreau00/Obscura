using Obscura.Core;

namespace Obscura.Vectors;

/// <summary>
/// The C# legs of the live interop check.
///
/// Four legs share one folder: C# makes the vault, TypeScript and Kotlin each read what is there, write, and change
/// the password, and C# reads everything back. After the first leg the script that runs them drops in a copy of one
/// object under the name a sync tool gives a conflict, so every leg after it also has to cope with that.
/// </summary>
internal static class Interop
{
    private const string FirstPassword = "correct horse battery staple";

    /// <summary>What Kotlin set with a decomposed ö, typed the way a Windows keyboard sends it.</summary>
    private const string LastPassword = "Gr\u00f6\u00dfe 7";

    private const long StreamSize = 3_000_000;
    private static readonly Argon2Profile TestCost = new(1024, 1, 1);

    private static int _failed;

    private static void Check(string name, string expected, string actual)
    {
        if (expected == actual)
        {
            Console.WriteLine($"  PASS  {name}");
            return;
        }
        _failed++;
        Console.WriteLine($"  FAIL  {name}\n        expected: {expected}\n        actual:   {actual}");
    }

    private static byte[] Pattern() => Enumerable.Range(0, 5000).Select(i => (byte)((i * 37 + 11) & 0xff)).ToArray();

    public static int Emit(string folder)
    {
        Directory.CreateDirectory(folder);
        var created = Vault.Create(new FileSystemBackend(folder), FirstPassword, TestCost);
        var vault = created.Vault;
        vault.WriteFile("notes.txt", Enc.Utf8("written by the C# desktop implementation"));
        vault.MkdirP("Photos/2026");
        vault.WriteFile("Photos/2026/pattern.bin", Pattern());
        vault.WriteFile("Photos/2026/写真.heic", Enc.Utf8("unicode filename, unicode content — 日本語"));

        vault.WriteFile("Trash me/csharp.txt", Enc.Utf8("trashed by csharp"));
        Trash.Move(vault, "Trash me/csharp.txt");
        vault.WriteFile("clash.txt", Enc.Utf8("one"));
        vault.WriteFile("Big/stream.bin", new PatternStream(StreamSize), StreamSize);

        // A sealed key backup alongside it, at test cost. The interop check then proves the seal is a
        // cross-implementation format and not three separate ones that happen to share a name.
        File.WriteAllText(
            Path.Combine(folder, "sealed-key-backup.json"),
            VaultExporter.SealedKeyBackup(vault, passphrase: "seal me", profile: TestCost));

        // The phrase is deliberately not printed. Nothing is lost: the other implementations open this vault with
        // the password, and that the phrase agrees across all three is pinned by vectors/mnemonic.json. The
        // fingerprint is a check value, made outside the logging call so that the call plainly prints that alone.
        var fingerprint = RecoveryPhrase.Fingerprint(created.RecoverySecret);
        Console.WriteLine($"emitted {vault.VaultId} (check value {fingerprint})");
        return 0;
    }

    public static int Read(string folder)
    {
        var vault = Vault.UnlockWithPassword(new FileSystemBackend(folder), LastPassword)
            ?? throw new ObscuraException("could not unlock the interop vault with the password the Kotlin leg set");
        Console.WriteLine($"  PASS  unlocked {vault.VaultId} with the password typed in composed form");

        var trashed = Trash.List(vault);
        Check("the trash holds what Kotlin put there", "Trash me/kotlin.txt", string.Join(" | ", trashed.Select(item => item.OriginalPath)));
        foreach (var item in trashed) Check("restored from the trash", item.OriginalPath!, Trash.Restore(vault, item.Id));

        foreach (var (path, text) in new[]
        {
            ("notes.txt", "written by the C# desktop implementation"),
            ("Photos/2026/写真.heic", "unicode filename, unicode content — 日本語"),
            ("Photos/2026/from-typescript.txt", "written by the TypeScript reference"),
            ("Photos/2026/from-kotlin.txt", "round trip"),
            ("Trash me/csharp.txt", "trashed by csharp"),
            ("Trash me/typescript.txt", "trashed by typescript"),
            ("Trash me/kotlin.txt", "trashed by kotlin"),
            ("clash.txt", "one"),
            ("clash (2).txt", "two"),
            ("clash (3).txt", "three"),
        })
        {
            Check(path, text, vault.Exists(path) ? Enc.FromUtf8(vault.ReadFile(path)) : "(missing)");
        }
        Check("Photos/2026/pattern.bin", Enc.ToHex(Pattern()), Enc.ToHex(vault.ReadFile("Photos/2026/pattern.bin")));
        var sink = new PatternSink();
        vault.ReadTo("Big/stream.bin", sink);
        Check("Big/stream.bin, streamed", $"{StreamSize} True", $"{sink.Written} {sink.Matches}");
        Check("entries that cannot be read", "1", Unreadable(vault, "").ToString());

        // Whoever sealed it last, the manifest must come back whole and for this vault.
        foreach (var name in new[] { "sealed-key-backup.json", "sealed-by-kotlin.json" })
        {
            var manifest = VaultManifest.Parse(VaultExporter.OpenKeyBackup(File.ReadAllText(Path.Combine(folder, name)), passphrase: "seal me"));
            Check($"{name} opens", vault.VaultId, manifest.VaultId);
        }
        return _failed == 0 ? 0 : 1;
    }

    /// <summary>Unreadable entries in every folder, the trash included.</summary>
    private static int Unreadable(Vault vault, string folder)
    {
        var listing = vault.ListDetailed(folder);
        return listing.Unreadable.Count + listing.Entries.Where(entry => entry.IsDirectory)
            .Sum(entry => Unreadable(vault, folder.Length == 0 ? entry.Name : $"{folder}/{entry.Name}"));
    }
}
