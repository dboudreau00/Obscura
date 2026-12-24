using System.Globalization;
using System.IO.Compression;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Obscura.Core;

namespace Obscura.Vectors;

/// <summary>
/// What the vectors cannot say: how this implementation behaves when something goes wrong.
///
/// Each check stands for a way in which files were lost, or could have been. Locks in the middle of a write,
/// two writers of one name, a sync tool's leftovers, a manifest that is gone. They run against real folders
/// where the folder is the point, and against a backend with hooks where the timing is.
/// </summary>
internal static class CoreTests
{
    private const string Password = "correct horse";
    private static readonly Argon2Profile Fast = new(64, 1, 1);

    private static Action<string, string, string> _check = null!;
    private static Action<string, bool> _true = null!;

    public static void Run(string vectorDir, Action<string, string, string> check, Action<string, bool> checkTrue)
    {
        _check = check;
        _true = checkTrue;

        Section("free names (spec 7.4)", () => FreeNames(vectorDir));
        Section("locking during an operation (spec 2)", Locking);
        Section("creating and reading manifests (spec 4.1)", Manifests);
        Section("changing keys (spec 4.1)", Keys);
        Section("passwords that were never normalised (spec 4.2)", OldPasswords);
        Section("written dates", Dates);
        Section("names already in use (spec 7.4)", TakenNames);
        Section("two writers, one folder", FolderRaces);
        Section("entries that cannot be read (spec 7.5)", Unreadable);
        Section("streaming", Streaming);
        Section("folder backend", Folders);
        Section("trash (spec 7.6)", TrashTests);
        Section("renaming and deleting folders", FolderChanges);
        Section("key backup and restore", KeyBackups);
        Section("waiting after wrong passwords", Throttling);
    }

    // ── helpers ──────────────────────────────────────────────────────────────

    private static void Section(string name, Action run)
    {
        Console.WriteLine($"\n{name}");
        try
        {
            run();
        }
        catch (Exception error)
        {
            // An exception nobody expected is a failed check, not the end of the run.
            _check($"{name}: runs to the end", "no exception", $"{error.GetType().Name}: {error.Message}\n{error.StackTrace}");
        }
    }

    /// <summary>The action fails with this type of error, and with <paramref name="saying"/> in its message if given.</summary>
    private static void Throws<T>(string name, Action action, string saying = "") where T : Exception
    {
        var thrown = "nothing";
        try
        {
            action();
        }
        catch (Exception error)
        {
            thrown = error is T && error.Message.Contains(saying) ? typeof(T).Name : $"{error.GetType().Name}: {error.Message}";
        }
        _check(name, typeof(T).Name, thrown);
    }

    private static byte[] Bytes(string text) => Enc.Utf8(text);

    private static string Read(Vault vault, string path) => Enc.FromUtf8(vault.ReadFile(path));

    private static string Names(Vault vault, string path = "") => string.Join(" | ", vault.List(path).Select(entry => entry.Name));

    private static Vault NewVault(IStorageBackend backend) => Vault.Create(backend, Password, Fast).Vault;

    private static Vault Reopen(IStorageBackend backend, string password = Password) =>
        Vault.UnlockWithPassword(backend, password) ?? throw new ObscuraException($"\"{password}\" does not open the vault");

    /// <summary>Every object and its content, to show that a refused operation changed nothing.</summary>
    private static string Snapshot(IStorageBackend backend) => string.Join('\n',
        backend.List("").Select(path => $"{path} {Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(backend.Get(path)))}"));

    private static string StoredName(Vault vault, string folder, string name) =>
        vault.List(folder).First(entry => entry.Name == name).StoredName;

    private static string ObjectOf(IStorageBackend backend, Vault vault, string folder, string name)
    {
        var stored = StoredName(vault, folder, name);
        return backend.List("d/").Single(path => path.EndsWith('/' + stored));
    }

    private static bool OpensWith(byte[] encKey, string vaultId, byte[] stored)
    {
        try
        {
            ObscuraCrypto.DecryptContent(encKey, vaultId, stored);
            return true;
        }
        catch (ObscuraException)
        {
            return false;
        }
    }

    // ── free names ───────────────────────────────────────────────────────────

    private static void FreeNames(string vectorDir)
    {
        var cases = JsonDocument.Parse(File.ReadAllText(Path.Combine(vectorDir, "freename.json"))).RootElement.GetProperty("cases");
        foreach (var entry in cases.EnumerateArray())
        {
            var wanted = entry.GetProperty("wanted").GetString()!;
            var taken = entry.GetProperty("taken").EnumerateArray().Select(name => name.GetString()!).ToHashSet();
            var label = wanted.Length > 24 ? wanted[..24] + "..." : wanted;
            _check($"free name for \"{label}\" with {taken.Count} taken",
                entry.GetProperty("free").GetString()!, ObscuraCrypto.FreeName(wanted, taken.Contains));

            // The property behind the cases: never a taken name, never one the vault would refuse.
            var sound = true;
            taken.Add(wanted);
            for (var i = 0; i < 12; i++)
            {
                var free = ObscuraCrypto.FreeName(wanted, taken.Contains);
                sound &= taken.Add(free) && Enc.Utf8(free).Length <= ObscuraCrypto.MaxNameBytes(false) && !free.Contains('\uFFFD');
            }
            _true($"twelve clashes in a row stay usable for \"{label}\"", sound);
        }
    }

    // ── locking ──────────────────────────────────────────────────────────────

    private static void Locking()
    {
        var memory = new MemoryBackend();
        var vault = NewVault(memory);
        vault.WriteFile("kept.txt", Bytes("kept"));
        var before = Snapshot(memory);
        vault.Lock();
        Throws<VaultLockedException>("write after lock", () => vault.WriteFile("late.txt", Bytes("x")));
        Throws<VaultLockedException>("make a folder after lock", () => vault.MkdirP("Late"));
        Throws<VaultLockedException>("list after lock", () => vault.List());
        Throws<VaultLockedException>("read after lock", () => vault.ReadFile("kept.txt"));
        Throws<VaultLockedException>("move after lock", () => vault.MoveFile("kept.txt", "moved.txt"));
        Throws<VaultLockedException>("trash after lock", () => Trash.Move(vault, "kept.txt"));
        Throws<VaultLockedException>("change the manifest after lock", () => vault.UpdateManifest(_ => { }));
        Throws<VaultLockedException>("export after lock", () => VaultExporter.Export(vault, new MemoryStream()));
        _true("a locked vault changed nothing in storage", Snapshot(memory) == before);

        // The dangerous moment: the lock lands while a file is being encrypted.
        using (var scratch = new ScratchFolder())
        {
            foreach (var (name, backend) in new (string, IStorageBackend)[] { ("memory", new MemoryBackend()), ("folder", new FileSystemBackend(scratch.Path)) })
            {
                var open = NewVault(backend);
                open.WriteFile("kept.txt", Bytes("kept"));
                before = Snapshot(backend);
                const int size = 700_000;
                Throws<VaultLockedException>($"lock during a write ({name})", () =>
                    open.WriteFile("late.bin", new PatternStream(size, at => { if (at > size / 2) open.Lock(); }), size));
                _true($"the interrupted write left nothing behind ({name})", Snapshot(backend) == before);
            }
            _true("and no temporary file", !scratch.Files("*.tmp").Any());
        }

        // The same for the objects that make up a folder. Under a zero key they would cut off all that is below.
        foreach (var suffix in new[] { ".obsd", ".dir" })
        {
            var hooked = new HookedBackend(new MemoryBackend());
            var second = NewVault(hooked);
            hooked.Before = (operation, path) => { if (operation == "put" && path.EndsWith(suffix)) second.Lock(); };
            Throws<VaultLockedException>($"lock while a folder is being made ({suffix})", () => second.MkdirP("Holiday"));
            var stored = hooked.Inner.List("d/").Where(path => OpensWith(new byte[32], second.VaultId, hooked.Inner.Get(path)));
            _check("no part of it is under a zero key", "", string.Join(", ", stored));
        }

        // Many writers, one lock, no luck involved in the result: whatever is stored opens with the real key.
        var zeros = new byte[ObscuraCrypto.SubkeyLength];
        var strays = 0;
        var unreported = 0;
        for (var round = 0; round < 40; round++)
        {
            var shared = new MemoryBackend();
            var racing = NewVault(shared);
            var stored = new System.Collections.Concurrent.ConcurrentBag<string>();
            Parallel.For(0, 9, new ParallelOptions { MaxDegreeOfParallelism = 9 }, i =>
            {
                if (i == 8)
                {
                    Thread.SpinWait(round * 2000);
                    racing.Lock();
                    return;
                }
                for (var n = 0; n < 20; n++)
                {
                    try
                    {
                        racing.WriteFile($"{i}-{n}.txt", Bytes("secret"));
                        stored.Add($"{i}-{n}.txt");
                    }
                    catch (VaultLockedException)
                    {
                        return;
                    }
                }
            });
            strays += shared.List("d/").Count(path => OpensWith(zeros, racing.VaultId, shared.Get(path)));
            var visible = Reopen(shared).List().Select(entry => entry.Name).ToHashSet();
            unreported += stored.Count(name => !visible.Contains(name));
        }
        _check("objects that open with a zero key after 40 races", "0", strays.ToString());
        _check("files reported stored and missing after 40 races", "0", unreported.ToString());

        // A lock while a folder is being listed. Without entries nothing else would notice.
        var listing = new HookedBackend(new MemoryBackend());
        var empty = NewVault(listing);
        listing.Before = (operation, _) => { if (operation == "list") empty.Lock(); };
        Throws<VaultLockedException>("lock during a listing", () => empty.List());

        // The export walks folders. When a zeroed key made them look empty it ended early and looked complete.
        var exported = new MemoryBackend();
        var leaving = NewVault(exported);
        for (var i = 0; i < 5; i++) leaving.WriteFile($"F{i}/file.txt", Bytes("x"));
        Throws<VaultLockedException>("lock during an export", () =>
            VaultExporter.Export(leaving, new MemoryStream(), onProgress: (_, done) => { if (done == 2) leaving.Lock(); }));
    }

    // ── manifests ────────────────────────────────────────────────────────────

    private static void Manifests()
    {
        var memory = new MemoryBackend();
        NewVault(memory).WriteFile("a.txt", Bytes("old vault"));
        var before = Snapshot(memory);
        Throws<VaultExistsException>("create over a vault", () => Vault.Create(memory, "another", Fast));
        _true("the old vault is untouched", Snapshot(memory) == before && Read(Reopen(memory), "a.txt") == "old vault");

        // "I could not look" is not "there is nothing".
        var failing = new HookedBackend(new MemoryBackend())
        {
            Before = (operation, path) => { if (operation == "stat" && path == VaultManifest.ManifestPath) throw new IOException("no answer"); },
        };
        Throws<IOException>("create when the check fails", () => Vault.Create(failing, Password, Fast));
        _check("and nothing is written", "", Snapshot(failing.Inner));

        var orphaned = new MemoryBackend();
        NewVault(orphaned).WriteFile("a.txt", Bytes("x"));
        orphaned.Delete(VaultManifest.ManifestPath);
        Throws<ManifestMissingException>("create over files whose manifest is missing", () => Vault.Create(orphaned, Password, Fast));

        // Creation that stops halfway leaves no vault behind: nobody has seen its recovery phrase.
        var full = new HookedBackend(new MemoryBackend())
        {
            Before = (operation, path) => { if (operation == "put" && path.EndsWith(".dir")) throw new IOException("disk full"); },
        };
        Throws<IOException>("create on a full disk", () => Vault.Create(full, Password, Fast));
        _check("leaves nothing", "", Snapshot(full.Inner));

        // Two creations at once: the second one is refused at the moment it would take the name.
        using (var scratch = new ScratchFolder())
        {
            var folder = new FileSystemBackend(scratch.Path);
            var late = new HookedBackend(folder)
            {
                Before = (operation, path) => { if (operation == "put" && !File.Exists(Path.Combine(scratch.Path, VaultManifest.ManifestPath))) NewVault(folder); },
            };
            Throws<VaultExistsException>("another device creates a vault in the same moment", () => Vault.Create(late, "mine", Fast));
            _true("and that vault still opens", Vault.UnlockWithPassword(folder, Password) is not null);
        }

        var text = Enc.FromUtf8(memory.Get(VaultManifest.ManifestPath));
        VaultState StateOf(string? manifest)
        {
            var backend = new MemoryBackend();
            foreach (var path in memory.List("d/")) backend.Put(path, memory.Get(path));
            if (manifest is not null) backend.Put(VaultManifest.ManifestPath, Bytes(manifest));
            return Vault.Inspect(backend).State;
        }

        _check("state: ready", "Ready", StateOf(text).ToString());
        _check("state: no manifest between the files", "ManifestMissing", StateOf(null).ToString());
        _check("state: empty folder", "None", Vault.Inspect(new MemoryBackend()).State.ToString());
        _check("state: version 2", "Newer", StateOf(text.Replace("\"version\": 1", "\"version\": 2")).ToString());
        _check("state: a later format", "Newer", StateOf(text.Replace("OBSCURA-1", "OBSCURA-2")).ToString());
        foreach (var (name, damaged) in new[]
        {
            ("empty file", ""),
            ("cut short", text[..(text.Length / 2)]),
            ("null", "null"),
            ("a list", "[]"),
            ("version as text", text.Replace("\"version\": 1", "\"version\": \"1\"")),
            ("version 0", text.Replace("\"version\": 1", "\"version\": 0")),
            ("the same key twice", text.Replace("\"version\": 1", "\"version\": 1, \"version\": 1")),
            ("chunk size 0", text.Replace("262144", "0")),
            ("chunk size as text", text.Replace("262144", "\"262144\"")),
            ("no keys", text.Replace("\"keyWraps\"", "\"keys\"")),
            ("a cost of four gigabytes", text.Replace("\"m\": 64", "\"m\": 4194304")),
            ("a cost as text", text.Replace("\"m\": 64", "\"m\": \"64\"")),
            ("another format", text.Replace("OBSCURA-1", "CRYPTOMATOR")),
        })
        {
            _check($"state: {name}", "Damaged", StateOf(damaged).ToString());
        }
        _check("262144.0 is the same number", "Ready", StateOf(text.Replace("262144", "262144.0")).ToString());
        _check("a byte order mark does no harm", "Ready", StateOf('\uFEFF' + text).ToString());

        // Whatever is done to the file, the answer is one of ours. An exception from the JSON library once
        // closed the app.
        var random = new Random(1);
        var foreign = new List<string>();
        for (var i = 0; i < 1500; i++)
        {
            var mutated = text.ToCharArray();
            for (var n = random.Next(1, 4); n > 0; n--) mutated[random.Next(mutated.Length)] = (char)random.Next(32, 127);
            var backend = new MemoryBackend();
            backend.Put(VaultManifest.ManifestPath, Bytes(new string(mutated)));
            try
            {
                Vault.Inspect(backend);
                // The changed cost may be anything up to the limit; the smallest ones are enough here.
                if (Vault.Inspect(backend).Manifest is { } parsed && parsed.KeyWraps.All(wrap => wrap.ArgonMemoryKiB <= 999 && wrap.ArgonIterations <= 9))
                {
                    Vault.UnlockWithPassword(backend, parsed, Password);
                }
            }
            catch (Exception error) when (error is not ObscuraException)
            {
                foreign.Add(error.GetType().Name);
            }
        }
        _check("1500 damaged manifests raise only our own errors", "", string.Join(", ", foreign.Distinct()));

        // One damaged wrap is not a wrong password, and does not close the other way in.
        var secret = new MemoryBackend();
        var created = Vault.Create(secret, Password, Fast);
        secret.Put(VaultManifest.ManifestPath, Bytes(Enc.FromUtf8(secret.Get(VaultManifest.ManifestPath)).Replace(
            created.Manifest.WrapOfType("password")!.KdfSalt, "!!not base64!!")));
        Throws<DamagedManifestException>("a damaged password key is not a wrong password", () => Vault.UnlockWithPassword(secret, Password));
        _true("the phrase still opens that vault",
            Vault.UnlockWithRecovery(secret, Vault.ReadManifest(secret), created.RecoverySecret) is not null);
        _true("a wrong password is just wrong", Vault.UnlockWithPassword(memory, "wrong") is null);
        secret.Put(VaultManifest.ManifestPath, Bytes(created.Manifest.RawJson.Replace("argon2id", "argon3")));
        Throws<NewerVersionException>("a key derived in an unknown way is not a wrong password", () => Vault.UnlockWithPassword(secret, Password));

        // Reserved bits in a file header are for a later version to use.
        var header = memory.List("d/").First(path => path.EndsWith(".obs"));
        var flagged = memory.Get(header);
        flagged[11] = 1;
        memory.Put(header, flagged);
        Throws<FormatException_>("a file with unknown header flags", () => Reopen(memory).ReadFile("a.txt"));

        Throws<FormatException_>("a path cannot climb out", () => Reopen(memory).WriteFile("../../x.txt", Bytes("x")));
        _check("and leaves no folder behind", "a.txt", Names(Reopen(memory)));
    }

    // ── keys ─────────────────────────────────────────────────────────────────

    private static string Opens(IStorageBackend backend, params string[] passwords) =>
        string.Join(' ', passwords.Select(password => Vault.UnlockWithPassword(backend, password) is null ? "no" : "yes"));

    private static string OpensWithSecret(IStorageBackend backend, params byte[][] secrets) =>
        string.Join(' ', secrets.Select(secret => Vault.UnlockWithRecovery(backend, Vault.ReadManifest(backend), secret) is null ? "no" : "yes"));

    /// <summary>Someone who has nothing but the phrase opens the vault with it and needs a password again.</summary>
    private static void ForgottenPassword()
    {
        var memory = new MemoryBackend();
        var created = Vault.Create(memory, "forgotten", Fast);
        created.Vault.WriteFile("a.txt", Bytes("x"));
        var vault = Vault.UnlockWithRecovery(memory, Vault.ReadManifest(memory), created.RecoverySecret)!;

        var before = Snapshot(memory);
        Throws<WrongPhraseException>("reset the password with another phrase", () => Keyring.ResetPassword(vault, new byte[32], "new", Fast));
        _true("changed nothing", Snapshot(memory) == before);

        Keyring.ResetPassword(vault, created.RecoverySecret, "new", Fast);
        _check("reset it with the right one: forgotten, new", "no yes", Opens(memory, "forgotten", "new"));
        _check("and the phrase still opens it", "yes", OpensWithSecret(memory, created.RecoverySecret));
        _check("one password and one phrase remain", "password recovery", string.Join(' ', vault.Manifest.KeyWraps.Select(wrap => wrap.Type)));
        _true("the files still open", Read(Reopen(memory, "new"), "a.txt") == "x");

        var latest = ObscuraCrypto.RandomBytes(32);
        Keyring.SetRecoveryPhrase(Reopen(memory, "new"), latest);
        Throws<WrongPhraseException>("a phrase that was replaced on another device proves nothing", () => Keyring.ResetPassword(vault, created.RecoverySecret, "newer", Fast));
        Keyring.ResetPassword(vault, latest, "newer", Fast);
        _check("the one that counts does: new, newer", "no yes", Opens(memory, "new", "newer"));
    }

    private static void Keys()
    {
        var memory = new MemoryBackend();
        var created = Vault.Create(memory, "first", Fast);
        var vault = created.Vault;
        vault.WriteFile("a.txt", Bytes("x"));

        // Two changes in one session, both ways round. The second used to start from the manifest read at unlock.
        Keyring.ChangePassword(vault, "first", "second", Fast);
        var phrase = ObscuraCrypto.RandomBytes(32);
        Keyring.SetRecoveryPhrase(vault, phrase);
        _check("change the password, then the phrase: first, second", "no yes", Opens(memory, "first", "second"));
        _check("and the old phrase, the new phrase", "no yes", OpensWithSecret(memory, created.RecoverySecret, phrase));
        Keyring.ChangePassword(vault, "second", "third", Fast);
        _check("change the password again: second, third", "no yes", Opens(memory, "second", "third"));
        _check("and the phrase written down in between", "yes", OpensWithSecret(memory, phrase));
        _check("one password and one phrase remain", "password recovery", string.Join(' ', vault.Manifest.KeyWraps.Select(wrap => wrap.Type).Order()));
        _true("the files still open", Read(Reopen(memory, "third"), "a.txt") == "x");

        // Two sessions, as on two devices.
        var other = Reopen(memory, "third");
        Keyring.ChangePassword(vault, "third", "fourth", Fast);
        var latest = ObscuraCrypto.RandomBytes(32);
        Keyring.SetRecoveryPhrase(other, latest);
        _check("two devices change one thing each: password", "no yes", Opens(memory, "third", "fourth"));
        _check("and phrase", "no yes", OpensWithSecret(memory, phrase, latest));

        var before = Snapshot(memory);
        Throws<WrongPasswordException>("change with the wrong current password", () => Keyring.ChangePassword(vault, "third", "fifth", Fast));
        _true("changed nothing", Snapshot(memory) == before);

        ForgottenPassword();

        // Fields this build does not know belong to one that does.
        var json = JsonNode.Parse(memory.Get(VaultManifest.ManifestPath))!.AsObject();
        json["x-future"] = new JsonObject { ["keep"] = new JsonArray(1.5, "two", null) };
        json["keyWraps"]!.AsArray()[1]!["x-note"] = "mine";
        memory.Put(VaultManifest.ManifestPath, Bytes(json.ToJsonString()));
        Keyring.ChangePassword(vault, "fourth", "fifth", Fast);
        var after = Enc.FromUtf8(memory.Get(VaultManifest.ManifestPath));
        _true("unknown fields survive a password change",
            JsonNode.DeepEquals(JsonNode.Parse(after)!["x-future"], json["x-future"]) && after.Contains("\"x-note\": \"mine\""));

        // Never the last way in.
        var password = vault.Manifest.WrapOfType("password")!.Id;
        var recovery = vault.Manifest.WrapOfType("recovery")!.Id;
        Keyring.RemoveWrap(vault, recovery);
        _check("remove the phrase", "no", OpensWithSecretOrNone(memory, latest));
        Throws<ObscuraException>("remove the only way in", () => Keyring.RemoveWrap(vault, password), "only way into the vault");
        vault.UpdateManifest(manifest =>
        {
            var device = manifest["keyWraps"]![0]!.DeepClone();
            device["id"] = "wrp_device";
            device["type"] = "device";
            manifest["keyWraps"]!.AsArray().Add(device);
        });
        Throws<ObscuraException>("leave only a device key", () => Keyring.RemoveWrap(vault, password), "Only device keys");
        _check("after both refusals the password still opens it", "yes", Opens(memory, "fifth"));
        Keyring.RemoveWrap(vault, "wrp_device");
        Throws<NotFoundException>("remove one that is gone", () => Keyring.RemoveWrap(vault, "wrp_device"));

        // The folder was swapped for another vault's while this one was open.
        var foreign = new MemoryBackend();
        NewVault(foreign);
        memory.Put(VaultManifest.ManifestPath, foreign.Get(VaultManifest.ManifestPath));
        before = Snapshot(memory);
        Throws<ObscuraException>("a change never lands in another vault", () => Keyring.SetRecoveryPhrase(vault, latest));
        _true("which stays as it was", Snapshot(memory) == before);

        memory.Delete(VaultManifest.ManifestPath);
        Throws<ManifestMissingException>("nothing is written once the manifest is gone", () => vault.WriteFile("b.txt", Bytes("x")));
        Throws<ManifestMissingException>("and no manifest is invented", () => Keyring.SetRecoveryPhrase(vault, latest));
    }

    private static string OpensWithSecretOrNone(IStorageBackend backend, byte[] secret)
    {
        try
        {
            return OpensWithSecret(backend, secret);
        }
        catch (ObscuraException)
        {
            return "no";
        }
    }

    // ── old desktop passwords ────────────────────────────────────────────────

    /// <summary>A vault as a desktop build before 0.6 made it: the password wrap comes from the raw bytes.</summary>
    private static (MemoryBackend Backend, byte[] Secret) OldDesktopVault(string password)
    {
        var backend = new MemoryBackend();
        var created = Vault.Create(backend, password, Fast);
        created.Vault.WriteFile("a.txt", Bytes("x"));
        var wrap = created.Manifest.WrapOfType("password")!;
        var salt = Enc.FromB64U(wrap.KdfSalt);
        var nonce = Enc.FromB64U(wrap.Nonce);
        var raw = ObscuraCrypto.OpenMasterKey(
            ObscuraCrypto.DeriveKekFromPassword(password, salt, 64, 1, 1), nonce, Enc.FromB64U(wrap.Ciphertext), created.Vault.VaultId, wrap.Id, wrap.Type);
        var old = ObscuraCrypto.SealMasterKey(
            ObscuraCrypto.DeriveKekFromPasswordBytes(Bytes(password), salt, 64, 1, 1), nonce, raw, created.Vault.VaultId, wrap.Id, wrap.Type);
        backend.Put(VaultManifest.ManifestPath, Bytes(created.Manifest.RawJson.Replace(wrap.Ciphertext, Enc.ToB64U(old))));
        return (backend, created.RecoverySecret);
    }

    /// <summary>What every other client does: NFKC and nothing else.</summary>
    private static bool OpensElsewhere(IStorageBackend backend, string password)
    {
        var manifest = Vault.ReadManifest(backend);
        var wrap = manifest.WrapOfType("password")!;
        try
        {
            ObscuraCrypto.OpenMasterKey(
                ObscuraCrypto.DeriveKekFromPassword(password, Enc.FromB64U(wrap.KdfSalt), wrap.ArgonMemoryKiB, wrap.ArgonIterations, wrap.ArgonParallelism),
                Enc.FromB64U(wrap.Nonce), Enc.FromB64U(wrap.Ciphertext), manifest.VaultId, wrap.Id, wrap.Type);
            return true;
        }
        catch (IntegrityException)
        {
            return false;
        }
    }

    private static void OldPasswords()
    {
        const string typed = "caf\u00b2 \u00bd 1234";
        var (backend, secret) = OldDesktopVault(typed);
        _true("an old desktop vault does not open elsewhere", !OpensElsewhere(backend, typed));
        var vault = Reopen(backend, typed);
        _true("it opens here", Read(vault, "a.txt") == "x");
        _check("and its password is repaired at once", "Done", vault.PasswordFix.ToString());
        _true("so it opens elsewhere now", OpensElsewhere(backend, typed));
        _check("the next unlock has nothing to repair", "NotNeeded", Reopen(backend, typed).PasswordFix.ToString());
        _check("the recovery phrase was not touched", "yes", OpensWithSecret(backend, secret));
        _true("still one password", Vault.ReadManifest(backend).KeyWraps.Count(wrap => wrap.Type == "password") == 1);

        // A folder that cannot be written must not keep anyone out.
        (backend, _) = OldDesktopVault(typed);
        var readOnly = new HookedBackend(backend) { Before = (operation, _) => { if (operation == "put") throw new UnauthorizedAccessException("read-only"); } };
        var opened = Reopen(readOnly, typed);
        _check("read-only folder: open, repair failed", "Failed x", $"{opened.PasswordFix} {Read(opened, "a.txt")}");
        _check("the next unlock repairs it", "Done", Reopen(backend, typed).PasswordFix.ToString());

        (backend, secret) = OldDesktopVault(typed);
        _true("a wrong password is refused in both forms", Vault.UnlockWithPassword(backend, "caf\u00b2 \u00bd 12345") is null);
        var byPhrase = Vault.UnlockWithRecovery(backend, Vault.ReadManifest(backend), secret)!;
        Keyring.ChangePassword(byPhrase, typed, "plain", Fast);
        _check("the old form counts as the current password", "yes", Opens(backend, "plain"));

        _true("half a surrogate pair is a password like any other",
            ObscuraCrypto.NormalizedPassword("bad\ud800").AsSpan().SequenceEqual(Enc.FromHex("626164efbfbd")));
    }

    // ── dates ────────────────────────────────────────────────────────────────

    private static void Dates()
    {
        var iso = new Regex($"^{DateTime.UtcNow.Year}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{{3}}Z$");
        var previous = CultureInfo.CurrentCulture;
        try
        {
            foreach (var culture in new[] { "en-US", "de-DE", "fi-FI", "da-DK", "tr-TR", "th-TH", "ar-SA", "fa-IR" })
            {
                CultureInfo.CurrentCulture = new CultureInfo(culture);
                var backend = new MemoryBackend();
                var vault = NewVault(backend);
                vault.WriteFile("a.txt", Bytes("x"));
                Trash.Move(vault, "a.txt");
                var record = vault.List(".obscura/trash").Single(entry => entry.Name.EndsWith(".json")).Name;
                string[] dates =
                [
                    vault.Manifest.CreatedAt,
                    vault.Manifest.KeyWraps[0].CreatedAt!,
                    (string)JsonNode.Parse(VaultExporter.KeyBackup(vault))!["exportedAt"]!,
                    (string)JsonNode.Parse(vault.ReadFile($".obscura/trash/{record}"))!["deletedAt"]!,
                ];
                _check($"dates written under {culture}", "", string.Join(", ", dates.Where(date => !iso.IsMatch(date))));
            }
        }
        finally
        {
            CultureInfo.CurrentCulture = previous;
        }
    }

    // ── names already in use ─────────────────────────────────────────────────

    private static void TakenNames()
    {
        var memory = new MemoryBackend();
        var vault = NewVault(memory);
        _check("a new name is used as it is", "Camera/IMG_0001.jpg", vault.WriteFile("Camera/IMG_0001.jpg", Bytes("camera")));
        Throws<AlreadyExistsException>("the same name again", () => vault.WriteFile("Camera/IMG_0001.jpg", Bytes("chat")));
        var reads = 0;
        Throws<AlreadyExistsException>("refused before the new file is read", () => vault.WriteFile("Camera/IMG_0001.jpg", new PatternStream(9, _ => reads++), 9));
        _check("not a byte of it", "0", reads.ToString());
        _true("the first file is still there", Read(vault, "Camera/IMG_0001.jpg") == "camera");
        _check("keep both", "Camera/IMG_0001 (2).jpg", vault.WriteFile("Camera/IMG_0001.jpg", Bytes("chat"), IfExists.Rename));
        _check("both are there", "camera chat", $"{Read(vault, "Camera/IMG_0001.jpg")} {Read(vault, "Camera/IMG_0001 (2).jpg")}");
        vault.WriteFile("Camera/IMG_0001.jpg", Bytes("replaced"), IfExists.Replace);
        _true("replace when asked to", Read(vault, "Camera/IMG_0001.jpg") == "replaced");

        vault.WriteFile("a.txt", Bytes("a"));
        vault.WriteFile("b.txt", Bytes("b"));
        var before = Snapshot(memory);
        Throws<AlreadyExistsException>("move onto another file", () => vault.MoveFile("a.txt", "b.txt"));
        _true("changed nothing", Snapshot(memory) == before);
        _check("move beside it", "b (2).txt", vault.MoveFile("a.txt", "b.txt", IfExists.Rename));
        _check("both have their own content", "a b", $"{Read(vault, "b (2).txt")} {Read(vault, "b.txt")}");
        Throws<NotFoundException>("move a file that is not there", () => vault.MoveFile("a.txt", "c.txt"));
        _true("a move onto itself is no move", vault.MoveFile("b.txt", "/b.txt") == "b.txt" && Read(vault, "b.txt") == "b");

        using var scratch = new ScratchFolder();
        foreach (var (name, backend) in new (string, IStorageBackend)[] { ("memory", new MemoryBackend()), ("folder", new FileSystemBackend(scratch.Path)) })
        {
            var shared = NewVault(backend);
            var used = new System.Collections.Concurrent.ConcurrentBag<string>();
            Parallel.For(0, 24, i => used.Add(shared.WriteFile("Camera/IMG.jpg", Bytes($"photo {i}"), IfExists.Rename)));
            _check($"24 photos of one name at once ({name})", "24 24",
                $"{used.Distinct().Count()} {shared.List("Camera").Select(entry => Read(shared, $"Camera/{entry.Name}")).Distinct().Count()}");
        }

        // Another program, not this one, takes the name between the check and the end of the write.
        var folder = new FileSystemBackend(scratch.Path);
        var mine = Reopen(folder);
        var theirs = Reopen(folder);
        Throws<AlreadyExistsException>("another program takes the name first", () =>
            mine.WriteFile("report.txt", new PatternStream(10, at => { if (at == 0 && !theirs.Exists("report.txt")) theirs.WriteFile("report.txt", Bytes("theirs")); }), 10));
        _check("its file is kept", "theirs", Read(mine, "report.txt"));
    }

    // ── folder races ─────────────────────────────────────────────────────────

    private static void FolderRaces()
    {
        using var scratch = new ScratchFolder();
        foreach (var (name, backend, rounds) in new (string, IStorageBackend, int)[]
        {
            ("memory", new MemoryBackend(), 20), ("folder", new FileSystemBackend(scratch.Path), 20), ("network", new SlowBackend(), 5),
        })
        {
            var vault = NewVault(backend);
            void Together(Action<int> act)
            {
                var gathered = new Barrier(8);
                Task.WaitAll(Enumerable.Range(0, 8).Select(i => Task.Factory.StartNew(() =>
                {
                    gathered.SignalAndWait();
                    act(i);
                }, TaskCreationOptions.LongRunning)).ToArray());
            }

            var missing = 0;
            var ids = 0;
            for (var round = 0; round < rounds; round++)
            {
                Together(i => vault.WriteFile($"New {round}/2026/{i}.jpg", Bytes("x")));
                missing += 8 - vault.List($"New {round}/2026").Count;
                var made = new System.Collections.Concurrent.ConcurrentBag<string>();
                Together(_ => made.Add(vault.MkdirP($"Made {round}/2026")));
                ids += made.Append(vault.MkdirP($"Made {round}/2026")).Distinct().Count();
            }
            _check($"files lost by 8 writers of {rounds} new folders ({name})", "0", missing.ToString());
            _check($"ids for {rounds} folders that 8 threads made ({name})", $"{rounds}", ids.ToString());
        }

        // Two devices. The other one makes the folder after this one looked and before it wrote.
        foreach (var moment in new[] { "get", "put" })
        {
            var store = new MemoryBackend();
            NewVault(store);
            var hooked = new HookedBackend(store);
            var web = Reopen(hooked);
            var phone = Reopen(store);
            var acted = false;
            var looks = 0;
            hooked.Before = (operation, path) =>
            {
                if (acted || operation != moment || !path.EndsWith(".obsd") || (moment == "get" && ++looks < 2)) return;
                acted = true;
                phone.WriteFile("Trip/phone.jpg", Bytes("phone"));
            };
            web.WriteFile("Trip/web.jpg", Bytes("web"));
            _check($"two devices make one folder ({moment})", "phone.jpg | web.jpg", Names(web, "Trip"));
        }
    }

    // ── unreadable entries ───────────────────────────────────────────────────

    private static void Unreadable()
    {
        using var scratch = new ScratchFolder();
        var backend = new FileSystemBackend(scratch.Path);
        var vault = NewVault(backend);
        vault.WriteFile("ab.txt", Bytes("a"));
        vault.WriteFile("Sub/b.txt", Bytes("b"));
        vault.WriteFile("Broken/c.txt", Bytes("c"));

        // Names as the sync tools write them, and one that decodes to the same bytes as the real one: with 22
        // bytes in it the last character has four bits to spare.
        var original = ObjectOf(backend, vault, "", "ab.txt");
        var stem = original[..^".obs".Length];
        const string alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        var twin = stem[..^1] + alphabet[alphabet.IndexOf(stem[^1]) + 1];
        string[] copies = [$"{stem} (1).obs", $"{stem} (PC's conflicted copy 2026-12-23).obs", $"{stem}-DESKTOP-AB12.obs", $"{twin}.obs"];
        foreach (var copy in copies) backend.Put(copy, backend.Get(original));
        var pointer = ObjectOf(backend, vault, "", "Sub");
        backend.Put($"{pointer[..^".obsd".Length]} (1).obsd", backend.Get(pointer));

        var listing = vault.ListDetailed();
        _check("the folder still lists", "Broken | Sub | ab.txt", string.Join(" | ", listing.Entries.Select(entry => entry.Name)));
        _check("and says how many it could not read", "5", listing.Unreadable.Count.ToString());
        _true("by their stored names", copies.All(copy => listing.Unreadable.Contains(Path.GetFileName(copy))));

        // A damaged pointer, a damaged file, and a large file that goes bad at its very end.
        var broken = ObjectOf(backend, vault, "", "Broken");
        var bytes = backend.Get(broken);
        bytes[^1] ^= 1;
        backend.Put(broken, bytes);
        vault.WriteFile("bad.txt", Bytes("bad"));
        vault.WriteFile("large.bin", new PatternStream(9_000_000), 9_000_000);
        vault.WriteFile("good.bin", new PatternStream(9_000_000), 9_000_000);
        foreach (var name in new[] { "bad.txt", "large.bin" })
        {
            var damaged = ObjectOf(backend, vault, "", name);
            bytes = backend.Get(damaged);
            bytes[^1] ^= 1;
            backend.Put(damaged, bytes);
        }
        var output = new MemoryStream();
        var summary = VaultExporter.Export(vault, output);
        using var archive = new ZipArchive(output, ZipArchiveMode.Read);
        _check("the export holds what can be read", "Broken/ | Sub/ | Sub/b.txt | ab.txt | good.bin",
            string.Join(" | ", archive.Entries.Select(entry => entry.FullName).Order(StringComparer.Ordinal)));
        _check("and names what it left out", "8", summary.Failures.Count.ToString());
        Throws<IntegrityException>("a damaged folder says which one it is", () => vault.List("Broken"), "Broken");
        _true("the folder, the file and the large one among them",
            new[] { "Broken/", "bad.txt", "large.bin" }.All(path => summary.Failures.Any(failure => failure.Path == path)));
        _check("bytes counted", $"{1 + 1 + 9_000_000}", summary.Bytes.ToString());
        using (var entry = archive.GetEntry("good.bin")!.Open())
        {
            var sink = new PatternSink();
            entry.CopyTo(sink);
            _true("a large file is whole in the archive", sink is { Matches: true, Written: 9_000_000 });
        }

        using var cancel = new CancellationTokenSource();
        Throws<OperationCanceledException>("an export can be cancelled", () =>
            VaultExporter.Export(vault, new MemoryStream(), onProgress: (_, _) => cancel.Cancel(), cancel: cancel.Token));
        Throws<IOException>("a full disk ends the export instead of skipping every file", () =>
            VaultExporter.Export(vault, new PatternSink(_ => throw new IOException("disk full"))));
        Throws<IntegrityException>("a damaged file is an error when read", () => vault.ReadFile("bad.txt"));
        Throws<IntegrityException>("and when streamed", () => vault.ReadTo("large.bin", Stream.Null));
    }

    // ── streaming ────────────────────────────────────────────────────────────

    private static void Streaming()
    {
        using var scratch = new ScratchFolder();
        var backend = new FileSystemBackend(scratch.Path);
        var vault = NewVault(backend);
        const int chunk = ObscuraCrypto.DefaultChunkSize;
        foreach (var size in new long[] { 0, 1, chunk - 1, chunk, chunk + 1, 3 * chunk + 5, 20 * chunk })
        {
            vault.WriteFile($"{size}.bin", new PatternStream(size), size);
            var sink = new PatternSink();
            var read = vault.ReadTo($"{size}.bin", sink);
            var whole = vault.ReadFile($"{size}.bin");
            var listed = vault.List().Single(entry => entry.Name == $"{size}.bin").Size;
            _true($"{size} bytes out and in",
                sink.Matches && sink.Written == size && read == size && whole.Length == size && listed == size
                && vault.SizeOf($"{size}.bin") == size && Enumerable.Range(0, whole.Length).All(i => whole[i] == PatternStream.At(i)));
        }

        vault.WriteFile("state.json", Bytes("before"));
        var before = Snapshot(backend);
        Throws<SourceChangedException>("a source that ends early", () => vault.WriteFile("short.bin", new PatternStream(600_000), 700_000));
        Throws<SourceChangedException>("a source that runs long", () => vault.WriteFile("long.bin", new PatternStream(700_001), 700_000));
        Throws<SourceChangedException>("one that is longer than nothing", () => vault.WriteFile("empty.bin", new PatternStream(1), 0));
        Throws<IOException>("a source that fails", () => vault.WriteFile("fails.bin", new PatternStream(700_000, at => { if (at > 0) throw new IOException("unplugged"); }), 700_000));
        Throws<SourceChangedException>("and when replacing", () => vault.WriteFile("state.json", new PatternStream(5), 6, IfExists.Replace));
        _true("none of them stored anything", Snapshot(backend) == before && !scratch.Files("*.tmp").Any());

        // Memory must not follow the size of the file.
        const long large = 200_000_000;
        GC.Collect();
        var baseline = GC.GetTotalMemory(forceFullCollection: true);
        var peak = 0L;
        void Watch(long at) => peak = Math.Max(peak, GC.GetTotalMemory(forceFullCollection: false) - baseline);
        vault.WriteFile("video.mp4", new PatternStream(large, Watch), large);
        _true($"a 200 MB write stays under 32 MB of memory (used {peak / 1_000_000} MB)", peak < 32_000_000);
        peak = 0;
        var video = new PatternSink(Watch);
        vault.ReadTo("video.mp4", video);
        _true($"and so does reading it (used {peak / 1_000_000} MB)", video.Matches && video.Written == large && peak < 32_000_000);

        var middle = vault.ReadRange("video.mp4", chunk - 3, 10);
        _true("a range across two chunks", Enumerable.Range(0, 10).All(i => middle[i] == PatternStream.At(chunk - 3 + i)));
        _check("a range past the end is empty", "0 0 3",
            $"{vault.ReadRange("1.bin", 300_000, 5).Length} {vault.ReadRange("0.bin", 0, 5).Length} {vault.ReadRange("video.mp4", large - 3, 50).Length}");
        _true("sizes that no plaintext gives", ObscuraCrypto.PlaintextSizeOf(107, chunk) is null
            && ObscuraCrypto.PlaintextSizeOf(ObscuraCrypto.CiphertextSizeOf(chunk) + 8, chunk) is null);
    }

    // ── folder backend ───────────────────────────────────────────────────────

    private static void Folders()
    {
        using var scratch = new ScratchFolder();
        var backend = new FileSystemBackend(scratch.Path);
        _check("a missing object", "null", backend.Stat("d/AA/x.obs")?.ToString() ?? "null");
        var failures = 0;
        Parallel.For(0, 200, i =>
        {
            try
            {
                backend.Put("d/AA/same.obs", new byte[1000 + i]);
            }
            catch (IOException)
            {
                Interlocked.Increment(ref failures);
            }
        });
        _check("200 writers of one object, writes that failed", "0", failures.ToString());

        backend.Put("d/AA/deep/one.obs", Bytes("1"));
        backend.Put("top.json", Bytes("2"));
        File.WriteAllText(Path.Combine(scratch.Path, "d", "AA", ".tmp-0011.tmp"), "half");
        File.WriteAllText(Path.Combine(scratch.Path, "d", "AA", "old.obs.tmp"), "half");
        _check("the whole store, at any depth and without unfinished files", "d/AA/deep/one.obs | d/AA/same.obs | top.json", string.Join(" | ", backend.List("")));
        _check("one folder", "d/AA/deep/one.obs", string.Join(" | ", backend.List("d/AA/deep/")));
        _check("the start of a name", "d/AA/same.obs", string.Join(" | ", backend.List("d/AA/sa")));
        _check("a folder that is not there", "", string.Join(" | ", backend.List("d/ZZ/")));
        Throws<ObscuraException>("an object path cannot leave the folder", () => backend.Put("../escaped.obs", []));
        Throws<AlreadyExistsException>("a move does not replace", () => backend.Move("top.json", "d/AA/same.obs"));
        backend.Move("top.json", "e/moved.json");
        _check("a move into a new folder", "2", Enc.FromUtf8(backend.Get("e/moved.json")));
        backend.Delete("d/QQ/never.obs");
        Throws<NotFoundException>("reading what is not there", () => backend.Get("d/AA/never.obs"));

        // What a program that was ended left behind goes, and nothing that is in use or belongs to someone else.
        string Leave(string name, int hoursAgo)
        {
            var file = Path.Combine(scratch.Path, "d", "AA", name);
            File.WriteAllText(file, "half of a video");
            File.SetLastWriteTimeUtc(file, DateTime.UtcNow.AddHours(-hoursAgo));
            return file;
        }
        var (left, busy2, foreign) = (Leave(".tmp-0123456789abcdef.tmp", 30), Leave(".tmp-fedcba9876543210.tmp", 1), Leave("~syncthing~a.obs.tmp", 30));
        var kept = string.Join(" | ", backend.List(""));
        backend.RemoveUnfinished(DateTime.UtcNow.AddDays(-1));
        _check("cleaning up after a program that was ended", "False True True", $"{File.Exists(left)} {File.Exists(busy2)} {File.Exists(foreign)}");
        _check("takes no object", kept, string.Join(" | ", backend.List("")));
        File.Delete(busy2);
        File.Delete(foreign);

        // Fifteen terabytes do not fit, and that shows before the first byte is written.
        const long Huge = 15_000_000_000_000;
        var read = 0L;
        var full = NewVault(backend);
        Throws<ObscuraException>("no room for a file", () => full.WriteFile("huge.bin", new PatternStream(Huge, at => read = at), Huge), "Free up space");
        _check("nothing of it was read", "0", read.ToString());
        _true("nothing of it is left", !Directory.EnumerateFiles(scratch.Path, "*.tmp", SearchOption.AllDirectories).Any(file => !file.EndsWith("0011.tmp") && !file.EndsWith("old.obs.tmp")));
        full.WriteFile("huge.bin", Bytes("small after all"));
        _check("its name is free again", "small after all", Read(full, "huge.bin"));
        Directory.Delete(Path.Combine(scratch.Path, "d", "AA"), recursive: true);
        backend.Put("d/AA/same.obs", Bytes("same"));
        backend.Put("d/AA/deep/one.obs", Bytes("1"));

        // The root of a drive ends in a separator, and no other folder does.
        var root = Path.GetPathRoot(Path.GetFullPath(scratch.Path))!;
        _check($"a vault can live at {root}", "null", new FileSystemBackend(root).Stat("vault-that-is-not-there.json")?.ToString() ?? "null");
        var inside = Path.GetRelativePath(root, scratch.Path).Replace('\\', '/');
        _check("and finds its objects there", "1", Enc.FromUtf8(new FileSystemBackend(root).Get($"{inside}/d/AA/deep/one.obs")));

        if (OperatingSystem.IsWindows())
        {
            // Sync tools and scanners hold a file for a moment. That must not fail a write.
            var busy = Path.Combine(scratch.Path, "d", "AA", "same.obs");
            var holder = new FileStream(busy, FileMode.Open, FileAccess.Read, FileShare.Read);
            var release = Task.Run(async () => { await Task.Delay(150); await holder.DisposeAsync(); });
            backend.Put("d/AA/same.obs", Bytes("after the scanner"));
            release.Wait();
            _check("a file that is busy for a moment is replaced all the same", "after the scanner", Enc.FromUtf8(backend.Get("d/AA/same.obs")));
        }

        // The vault folder disappears while the vault is open.
        var home = Path.Combine(scratch.Path, "home");
        var away = Path.Combine(scratch.Path, "away");
        var vault = NewVault(new FileSystemBackend(home, create: true));
        vault.WriteFile("Photos/a.jpg", Bytes("a"));
        Directory.Move(home, away);
        Throws<StorageGoneException>("listing a vault whose folder has gone", () => vault.List());
        Throws<StorageGoneException>("opening a folder in it", () => vault.List("Photos"));
        Throws<StorageGoneException>("writing to it", () => vault.WriteFile("new.txt", Bytes("x")));
        Throws<StorageGoneException>("trashing from it", () => Trash.Move(vault, "Photos/a.jpg"));
        Throws<StorageGoneException>("exporting it", () => VaultExporter.Export(vault, new MemoryStream()));
        Throws<StorageGoneException>("asking whether a file is there", () => vault.Exists("Photos/a.jpg"));
        Throws<StorageGoneException>("opening it again", () => new FileSystemBackend(home));
        var bare = (IStorageBackend)vault.Backend;
        foreach (var (name, use) in new (string, Action)[]
        {
            ("put", () => bare.Put("d/x.obs", Bytes("x"))), ("get", () => bare.Get("d/x.obs")), ("list", () => bare.List("d/")),
            ("list everything", () => bare.List("")), ("stat", () => bare.Stat("d/x.obs")), ("delete", () => bare.Delete("d/x.obs")),
            ("move", () => bare.Move("d/x.obs", "d/y.obs")),
        })
        {
            Throws<StorageGoneException>($"the folder has gone: {name}", use);
        }
        _true("the folder is not made again", !Directory.Exists(home));
        Directory.Move(away, home);
        _check("put back, everything is as before", "a.jpg", Names(vault, "Photos"));

        // Or it is still there and empty, as when a network share is no longer mounted.
        Directory.Move(home, away);
        Directory.CreateDirectory(home);
        Throws<ManifestMissingException>("writing into an emptied folder", () => vault.WriteFile("new.txt", Bytes("x")));
        Throws<ManifestMissingException>("listing an emptied folder", () => vault.List());
        _true("nothing was written there", !Directory.EnumerateFileSystemEntries(home).Any());
    }

    // ── trash ────────────────────────────────────────────────────────────────

    private const string TrashFolder = ".obscura/trash";

    private static string InTrash(Vault vault) => string.Join(" | ", Trash.List(vault).Select(item => item.OriginalPath ?? "?"));

    private static void TrashTests()
    {
        var memory = new MemoryBackend();
        var vault = NewVault(memory);
        _check("a new vault has an empty trash", "", InTrash(vault));
        vault.WriteFile("Photos/a.jpg", Bytes("photo a"));
        var item = Trash.Move(vault, "/Photos/a.jpg");
        _true("the file is gone from its folder", !vault.Exists("Photos/a.jpg") && vault.List("Photos").Count == 0);
        _check("and in the trash", "Photos/a.jpg 7", $"{InTrash(vault)} {Trash.List(vault)[0].Size}");

        // The record is a contract with the other clients: names, types and place.
        _true("its id is trs_ and 16 characters", Regex.IsMatch(item.Id, "^trs_[A-Za-z0-9_-]{16}$"));
        _check("two objects per item", $"{item.Id} | {item.Id}.json", Names(vault, TrashFolder));
        var record = JsonDocument.Parse(vault.ReadFile($"{TrashFolder}/{item.Id}.json")).RootElement;
        _check("the record's fields", "version id originalPath size deletedAt", string.Join(' ', record.EnumerateObject().Select(field => field.Name)));
        _check("the record's values", $"1 {item.Id} Photos/a.jpg 7",
            $"{record.GetProperty("version").GetInt32()} {record.GetProperty("id").GetString()} {record.GetProperty("originalPath").GetString()} {record.GetProperty("size").GetInt64()}");

        _check("restore", "Photos/a.jpg", Trash.Restore(vault, item.Id));
        _check("brings back the content and empties the trash", "photo a ", $"{Read(vault, "Photos/a.jpg")} {Names(vault, TrashFolder)}");
        Throws<NotFoundException>("restore it twice", () => Trash.Restore(vault, item.Id));
        Throws<NotFoundException>("trash what is not there", () => Trash.Move(vault, "nope.txt"));
        _check("leaves no record", "", Names(vault, TrashFolder));
        Throws<ObscuraException>("trash the trash", () => Trash.Move(vault, $"{TrashFolder}/x"));

        // Two versions of one name. Restoring the second used to destroy the first.
        vault.WriteFile("Doc/v.txt", Bytes("one"));
        var one = Trash.Move(vault, "Doc/v.txt");
        vault.WriteFile("Doc/v.txt", Bytes("two"));
        var two = Trash.Move(vault, "Doc/v.txt");
        vault.WriteFile("Doc/v.txt", Bytes("three"));
        _check("restored next to a newer file", "Doc/v (2).txt Doc/v (3).txt", $"{Trash.Restore(vault, one.Id)} {Trash.Restore(vault, two.Id)}");
        _check("all three are there", "three one two", string.Join(' ', new[] { "Doc/v.txt", "Doc/v (2).txt", "Doc/v (3).txt" }.Select(path => Read(vault, path))));

        // Twenty deletes at once. A shared index kept a handful of them.
        for (var i = 0; i < 20; i++) vault.WriteFile($"Many/{i:D2}.txt", Bytes($"{i}"));
        Parallel.For(0, 20, i => Trash.Move(vault, $"Many/{i:D2}.txt"));
        _check("twenty deletes at once are all listed", "20", Trash.List(vault).Count(entry => entry.OriginalPath!.StartsWith("Many/")).ToString());
        _check("newest first", "True", (Trash.List(vault).Select(entry => entry.DeletedAt).SequenceEqual(Trash.List(vault).Select(entry => entry.DeletedAt).OrderDescending())).ToString());
        _check("emptied without a failure", "0", Trash.Empty(vault).Count.ToString());
        _check("and empty", "", Names(vault, TrashFolder));

        // Half a delete, from either side.
        vault.WriteFile($"{TrashFolder}/trs_onlyrecord.json", Bytes("{\"version\":1,\"id\":\"trs_onlyrecord\",\"originalPath\":\"a.txt\",\"size\":1,\"deletedAt\":\"2026-12-23T15:04:05.000Z\"}"));
        vault.WriteFile($"{TrashFolder}/trs_onlyfile", Bytes("orphan"));
        vault.WriteFile($"{TrashFolder}/trs_badrecord", Bytes("orphan 2"));
        vault.WriteFile($"{TrashFolder}/trs_badrecord.json", Bytes("{ not json"));
        _check("a record without a file is ignored, a file without a record is not", "trs_badrecord ? 8 | trs_onlyfile ? 6",
            string.Join(" | ", Trash.List(vault).Select(entry => $"{entry.Id} {entry.OriginalPath ?? "?"} {entry.Size}")));
        _check("such a file comes back under Recovered", "Recovered/trs_onlyfile", Trash.Restore(vault, "trs_onlyfile"));

        // What version 0.5 left behind.
        vault.WriteFile($"{TrashFolder}/trs_old1", Bytes("old 1"));
        vault.WriteFile($"{TrashFolder}/trs_old2", Bytes("old 2"));
        vault.WriteFile($"{TrashFolder}/index.json", Bytes("{\"version\":1,\"entries\":[" +
            "{\"id\":\"trs_old1\",\"originalPath\":\"Old/1.txt\",\"size\":5,\"deletedAt\":\"2026-08-01T10:00:00.000Z\"}," +
            "{\"id\":\"trs_old2\",\"originalPath\":\"Old/2.txt\",\"size\":5,\"deletedAt\":\"2026-08-02T10:00:00.000Z\"}," +
            "{\"id\":\"trs_gone\",\"originalPath\":\"Old/3.txt\",\"size\":5,\"deletedAt\":\"2026-08-03T10:00:00.000Z\"}, 7]}"));
        var index = vault.ReadFile($"{TrashFolder}/index.json");
        vault.WriteFile("new.txt", Bytes("new"));
        Trash.Move(vault, "new.txt");
        _check("the old index is merged with the records", "new.txt | Old/2.txt | Old/1.txt | ?", InTrash(vault));
        _check("restore from the old index", "Old/2.txt", Trash.Restore(vault, "trs_old2"));
        Trash.Purge(vault, "trs_old1");
        _check("its entries without a file are ignored", "new.txt | ?", InTrash(vault));
        _true("and it is never written", vault.ReadFile($"{TrashFolder}/index.json").AsSpan().SequenceEqual(index));

        // A record is written by whoever holds the key, which need not be this code.
        foreach (var (id, path) in new[] { ("trs_h1", "../../up.txt"), ("trs_h2", ".obscura/trash/index.json"), ("trs_h3", "a\\\\b.txt"), ("trs_h4", "") })
        {
            vault.WriteFile($"{TrashFolder}/{id}", Bytes("x"));
            vault.WriteFile($"{TrashFolder}/{id}.json", Bytes($"{{\"version\":1,\"id\":\"{id}\",\"originalPath\":\"{path}\",\"size\":1,\"deletedAt\":\"2026-12-23T15:04:05.000Z\"}}"));
            _check($"a record that points to \"{path}\"", $"Recovered/{id}", Trash.Restore(vault, id));
        }

        // Storage trouble must not look like an empty trash, nor lose anything.
        var hooked = new HookedBackend(new MemoryBackend());
        var fragile = NewVault(hooked);
        foreach (var name in new[] { "x.txt", "y.txt", "z.txt" }) fragile.WriteFile(name, Bytes(name));
        var x = Trash.Move(fragile, "x.txt");
        var y = Trash.Move(fragile, "y.txt");
        hooked.Before = (operation, _) => { if (operation == "list") throw new IOException("503"); };
        Throws<IOException>("a storage error while listing the trash", () => Trash.List(fragile));
        var recordObject = ObjectOf(hooked.Inner, Reopen(hooked.Inner), TrashFolder, $"{x.Id}.json");
        hooked.Before = (operation, path) => { if (operation == "get" && path == recordObject) throw new IOException("503"); };
        Throws<IOException>("and while reading a single record", () => Trash.List(fragile));
        hooked.Before = (operation, _) => { if (operation == "move") throw new IOException("503"); };
        Throws<IOException>("a delete that fails", () => Trash.Move(fragile, "z.txt"));
        hooked.Before = null;
        _check("leaves the file in place and no trace in the trash", "z.txt 4", $"{string.Join(" | ", fragile.List().Where(entry => !entry.IsDirectory).Select(entry => entry.Name))} {fragile.List(TrashFolder).Count}");
        var stubborn = ObjectOf(hooked, fragile, TrashFolder, x.Id);
        hooked.Before = (operation, path) => { if (operation == "delete" && path == stubborn) throw new UnauthorizedAccessException("in use"); };
        Throws<UnauthorizedAccessException>("a purge that fails", () => Trash.Purge(fragile, x.Id));
        _check("emptying reports it", "x.txt", string.Join(" | ", Trash.Empty(fragile).Select(failure => failure.Path)));
        hooked.Before = null;
        _check("and it is still listed under its name", "x.txt", InTrash(fragile));
        _true("the others are gone", !fragile.Exists($"{TrashFolder}/{y.Id}"));

        // A damaged file must be possible to get rid of.
        var bad = ObjectOf(hooked, fragile, "", "z.txt");
        hooked.Put(bad, hooked.Get(bad)[..50]);
        _check("a damaged file can go to the trash", "z.txt", Trash.Move(fragile, "z.txt").OriginalPath!);
        _check("a listing has no size for it", "z.txt | x.txt", InTrash(fragile));
    }

    // ── folders ──────────────────────────────────────────────────────────────

    private static void FolderChanges()
    {
        var memory = new MemoryBackend();
        var hooked = new HookedBackend(memory);
        var vault = NewVault(hooked);
        vault.WriteFile("Trip/2026/a.jpg", Bytes("a"));
        vault.WriteFile("Trip/b.txt", Bytes("b"));
        vault.MkdirP("Trip/Empty");
        vault.MkdirP("Other");
        var objects = memory.List("").Count;

        vault.RenameFolder("Trip", "Holiday");
        _check("renamed", "Holiday | Other", Names(vault));
        _check("with everything in it", "2026 | Empty | b.txt a", $"{Names(vault, "Holiday")} {Read(vault, "Holiday/2026/a.jpg")}");
        _check("and no object more or less", objects.ToString(), memory.List("").Count.ToString());
        vault.RenameFolder("Holiday/2026", "Other/2026");
        _check("moved to another folder", "a", Read(vault, "Other/2026/a.jpg"));
        vault.RenameFolder("Other/2026", "Holiday/2026");

        var before = Snapshot(memory);
        Throws<AlreadyExistsException>("rename onto another folder", () => vault.RenameFolder("Holiday", "Other"));
        Throws<ObscuraException>("move a folder into itself", () => vault.RenameFolder("Holiday", "Holiday/2026/Holiday"));
        Throws<NotFoundException>("rename a folder that is not there", () => vault.RenameFolder("Nope", "Nope 2"));
        Throws<ObscuraException>("rename the internal folder", () => vault.RenameFolder(".obscura", "mine"));
        Throws<ObscuraException>("rename the top", () => vault.RenameFolder("", "mine"));
        hooked.Before = (operation, _) => { if (operation == "delete") { hooked.Before = null; throw new IOException("in use"); } };
        Throws<IOException>("the old name cannot be removed", () => vault.RenameFolder("Holiday", "Trip"));
        hooked.Before = null;
        _true("none of these changed anything", Snapshot(memory) == before);

        // Deleting a folder: its files go to the trash one by one, and come back to where they were.
        var progress = 0;
        var result = Trash.MoveFolder(vault, "Holiday", count => progress = count);
        _check("deleted folder", "Other 2 0 2", $"{string.Join(" | ", vault.List().Where(entry => entry.Name != ".obscura").Select(entry => entry.Name))} {result.Items.Count} {result.Failures.Count} {progress}");
        _check("its files are in the trash", "Holiday/2026/a.jpg | Holiday/b.txt", string.Join(" | ", Trash.List(vault).Select(item => item.OriginalPath).Order(StringComparer.Ordinal)));
        // Root and Other: a pointer and a marker each below the root, plus the root's marker and the trash.
        _check("its pointers and markers are gone", "3", memory.List("d/").Count(path => path.EndsWith(".obsd")).ToString());
        _check("no marker is left without a folder", "4", memory.List("d/").Count(path => path.EndsWith("/.dir")).ToString());
        foreach (var item in result.Items) Trash.Restore(vault, item.Id);
        _check("restored with their folders", "a b", $"{Read(vault, "Holiday/2026/a.jpg")} {Read(vault, "Holiday/b.txt")}");

        // What cannot be read cannot be moved, and a folder with something left in it stays.
        var conflict = ObjectOf(hooked, vault, "Holiday/2026", "a.jpg");
        memory.Put(conflict[..^".obs".Length] + " (1).obs", memory.Get(conflict));
        result = Trash.MoveFolder(vault, "Holiday");
        _check("a folder with an unreadable entry stays", "2026 1 Its name could not be read.", $"{Names(vault, "Holiday")} {result.Failures.Count} {result.Failures[0].Reason}");
        _check("its readable files are in the trash", "2", result.Items.Count.ToString());

        // A file on its way into a folder that is being deleted.
        vault.MkdirP("Inbox");
        Trash.FolderResult? during = null;
        vault.WriteFile("Inbox/late.txt", new PatternStream(5, at => { if (at == 0) during ??= Trash.MoveFolder(vault, "Inbox"); }), 5);
        _check("a folder that a file is being written to stays", "1 late.txt", $"{during!.Failures.Count} {Names(vault, "Inbox")}");
        // The same from another device: it adds a file after this one found the folder empty.
        var phone = Reopen(memory);
        vault.MkdirP("Shared");
        hooked.Before = (operation, path) => { if (operation == "delete" && path.EndsWith(".obsd")) { hooked.Before = null; phone.WriteFile("Shared/phone.jpg", Bytes("p")); } };
        result = Trash.MoveFolder(vault, "Shared");
        _check("a file added at the last moment is not cut off", "1 phone.jpg", $"{result.Failures.Count} {Names(vault, "Shared")}");
    }

    // ── key backup ───────────────────────────────────────────────────────────

    private static void KeyBackups()
    {
        var memory = new MemoryBackend();
        var created = Vault.Create(memory, Password, Fast);
        var vault = created.Vault;
        vault.WriteFile("a.txt", Bytes("precious"));
        var plain = VaultExporter.KeyBackup(vault);
        var byPassphrase = VaultExporter.SealedKeyBackup(vault, passphrase: "seal \u00bd", profile: Fast);
        var byPhrase = VaultExporter.SealedKeyBackup(vault, recoverySecret: created.RecoverySecret);
        _check("each says what it needs", "None Passphrase RecoveryPhrase",
            $"{VaultExporter.ProtectionOf(plain)} {VaultExporter.ProtectionOf(byPassphrase)} {VaultExporter.ProtectionOf(byPhrase)}");

        MemoryBackend Without(string? manifest)
        {
            var copy = new MemoryBackend();
            foreach (var path in memory.List("d/")) copy.Put(path, memory.Get(path));
            if (manifest is not null) copy.Put(VaultManifest.ManifestPath, Bytes(manifest));
            return copy;
        }

        foreach (var (name, manifest) in new[]
        {
            ("unsealed", VaultExporter.OpenKeyBackup(plain)),
            ("sealed with a passphrase", VaultExporter.OpenKeyBackup(byPassphrase, passphrase: "seal \u00bd")),
            ("sealed with the phrase", VaultExporter.OpenKeyBackup(byPhrase, recoverySecret: created.RecoverySecret)),
        })
        {
            var lost = Without(null);
            _true($"{name}: a wrong password restores nothing", Vault.RestoreWithPassword(lost, manifest, "wrong") is null && lost.Stat(VaultManifest.ManifestPath) is null);
            var restored = Vault.RestoreWithPassword(lost, manifest, Password);
            _check($"{name}: restored and open", "precious", Read(restored!, "a.txt"));
            _check($"{name}: and it opens the ordinary way again", "precious", Read(Reopen(lost), "a.txt"));
        }
        var viaPhrase = Without("{ damaged");
        _check("a damaged manifest is replaced, by phrase", "precious",
            Read(Vault.RestoreWithRecovery(viaPhrase, VaultExporter.OpenKeyBackup(plain), created.RecoverySecret)!, "a.txt"));

        // Never someone else's manifest, never one nobody can open, never over a newer one.
        var other = new MemoryBackend();
        NewVault(other).WriteFile("b.txt", Bytes("b"));
        var theirs = VaultExporter.OpenKeyBackup(VaultExporter.KeyBackup(Reopen(other)));
        var both = Without(Enc.FromUtf8(memory.Get(VaultManifest.ManifestPath)));
        foreach (var path in other.List("d/")) both.Put(path, other.Get(path));
        foreach (var (name, target) in new[]
        {
            ("another vault that works, with files of both", both),
            ("a different vault's files", Without(null)),
            ("a different vault that works", Without(Enc.FromUtf8(memory.Get(VaultManifest.ManifestPath)))),
            ("a folder without any files", new MemoryBackend()),
        })
        {
            var before = Snapshot(target);
            Throws<ObscuraException>($"restore onto {name}", () => Vault.RestoreWithPassword(target, theirs, Password));
            _true("changed nothing", Snapshot(target) == before);
        }
        Throws<NewerVersionException>("restore over a newer version's manifest", () => Vault.RestoreWithPassword(
            Without(Enc.FromUtf8(memory.Get(VaultManifest.ManifestPath)).Replace("\"version\": 1", "\"version\": 2")), VaultExporter.OpenKeyBackup(plain), Password));

        Throws<ObscuraException>("a wrong passphrase", () => VaultExporter.OpenKeyBackup(byPassphrase, passphrase: "nope"));
        Throws<ObscuraException>("no passphrase", () => VaultExporter.OpenKeyBackup(byPassphrase));
        Throws<ObscuraException>("not a key backup", () => VaultExporter.OpenKeyBackup("{\"format\":\"other\"}"));
        Throws<ObscuraException>("not even JSON", () => VaultExporter.OpenKeyBackup("PK\u0003\u0004"));
        Throws<ObscuraException>("a cost that would exhaust the memory", () => VaultExporter.OpenKeyBackup(byPassphrase.Replace("\"m\": 64", "\"m\": 4194304"), passphrase: "seal \u00bd"));
        Throws<ObscuraException>("a damaged salt", () => VaultExporter.OpenKeyBackup(Regex.Replace(byPassphrase, "\"salt\": \"[^\"]+\"", "\"salt\": \"!!\""), passphrase: "seal \u00bd"));

        // What people did with the old instructions: save the backup under the manifest's name.
        var misplaced = Without(plain);
        _check("a backup saved over the manifest is recognised", "Damaged True",
            $"{Vault.Inspect(misplaced).State} {Vault.Inspect(misplaced).Problem!.Message.Contains("key backup was saved under this name")}");

        // The backup follows a change made on another device, and still works when the manifest is lost.
        Keyring.ChangePassword(Reopen(memory), Password, "new one", Fast);
        var target2 = Without(null);
        _true("a backup taken after a change elsewhere has the new password",
            Vault.RestoreWithPassword(target2, VaultExporter.OpenKeyBackup(VaultExporter.KeyBackup(vault)), "new one") is not null);
        memory.Delete(VaultManifest.ManifestPath);
        _true("with the manifest already lost, an open vault can still make one",
            Vault.RestoreWithPassword(memory, VaultExporter.OpenKeyBackup(VaultExporter.KeyBackup(vault)), Password) is not null);

        foreach (var (name, text) in new[] { ("unsealed", plain), ("passphrase", byPassphrase), ("phrase", byPhrase) })
        {
            var readme = string.Join(' ', JsonNode.Parse(text)!["readme"]!.AsArray().Select(line => (string)line!));
            _true($"the text in the file says how to restore it ({name})", readme.Contains("restore this key backup") && !readme.Contains('\u2014'));
        }
    }

    // ── throttle ─────────────────────────────────────────────────────────────

    private sealed class HandClock : TimeProvider
    {
        public TimeSpan Now { get; set; } = TimeSpan.FromHours(1);
        public override long TimestampFrequency => TimeSpan.TicksPerSecond;
        public override long GetTimestamp() => Now.Ticks;
    }

    private static void Throttling()
    {
        var clock = new HandClock();
        var throttle = new UnlockThrottle(clock);
        var delays = new List<double>();
        for (var i = 0; i < 12; i++)
        {
            throttle.RecordFailure();
            delays.Add(throttle.Remaining.TotalSeconds);
        }
        _check("three free, then doubling to a minute", "0 0 0 1 2 4 8 16 32 60 60 60", string.Join(' ', delays));
        clock.Now += TimeSpan.FromSeconds(45);
        _check("the wait runs down", "15", throttle.Remaining.TotalSeconds.ToString(CultureInfo.InvariantCulture));
        clock.Now += TimeSpan.FromSeconds(45);
        _check("and ends", "0", throttle.Remaining.TotalSeconds.ToString(CultureInfo.InvariantCulture));
        throttle.RecordFailure();
        throttle.RecordSuccess();
        throttle.RecordFailure();
        _check("the right password starts it over", "0", throttle.Remaining.TotalSeconds.ToString(CultureInfo.InvariantCulture));
    }
}
