using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Obscura.Core;

/// <summary>
/// Getting data back out.
///
/// An encrypted vault whose only reader is the app that wrote it is a trap, not a safe. Two exports,
/// answering different questions:
///
/// - <see cref="Export"/> writes the <b>decrypted</b> contents to a ZIP: "I want my files back, in a
///   form anything can read". The answer to a bug, a dead machine, or this project being abandoned.
/// - <see cref="KeyBackup"/> writes the <b>manifest</b>: wrapped keys and the vault id, no plaintext.
///   The answer to the one failure that otherwise destroys a vault whose ciphertext is completely
///   intact: the manifest object going missing.
///
/// The counterpart of the TypeScript and Kotlin exporters. It does not have to agree with them
/// byte-for-byte the way the vault format does — a ZIP is a ZIP — but the <i>rules</i> are shared:
/// stored rather than deflated, trash excluded, and one unreadable file does not abandon the export.
/// </summary>
public static class VaultExporter
{
    /// <summary>Files up to this size are decrypted in one piece. Larger ones are read twice instead.</summary>
    private const int Buffered = 8 * 1024 * 1024;

    public sealed record Summary(int Files, int Directories, long Bytes, IReadOnlyList<Failure> Failures);

    /// <summary>
    /// Decrypt a whole vault into <paramref name="destination"/> as a ZIP.
    ///
    /// Failures are collected rather than thrown: an export is most often reached for when something
    /// is already wrong, and one unreadable file, folder or name must not cost the user the other nine hundred.
    /// Losing the vault itself halfway is different. A lock or a missing folder throws, because an archive that
    /// ends there opens cleanly and looks complete.
    ///
    /// <c>.obscura</c> is skipped. Exporting it would put the <i>trash</i>, files the user
    /// deliberately deleted, into an archive they are likely to hand to somebody else. That is a
    /// privacy bug, not a completeness win.
    /// </summary>
    public static Summary Export(
        Vault vault,
        Stream destination,
        string root = "",
        Action<string, int>? onProgress = null,
        CancellationToken cancel = default)
    {
        var files = 0;
        var directories = 0;
        var bytes = 0L;
        var failures = new List<Failure>();

        // `leaveOpen` because the caller owns the stream: a picker-provided stream closed twice
        // throws, and the export is the last place to introduce a new way to fail.
        using (var archive = new ZipArchive(destination, ZipArchiveMode.Create, leaveOpen: true))
        {
            void Walk(string path, bool top)
            {
                Vault.Listing listing;
                try
                {
                    listing = vault.ListDetailed(path);
                }
                catch (Exception error) when (!top && Trash.IsFileProblem(error))
                {
                    failures.Add(new Failure($"{path}/", error.Message));
                    return;
                }

                foreach (var name in listing.Unreadable)
                {
                    failures.Add(new Failure(path.Length == 0 ? name : $"{path}/{name}", "Its name could not be read."));
                }
                foreach (var entry in listing.Entries)
                {
                    cancel.ThrowIfCancellationRequested();
                    if (path.Length == 0 && entry.Name == Vault.InternalFolder) continue;
                    var child = path.Length == 0 ? entry.Name : $"{path}/{entry.Name}";

                    if (entry.IsDirectory)
                    {
                        directories++;
                        archive.CreateEntry($"{child}/", CompressionLevel.NoCompression);
                        Walk(child, top: false);
                        continue;
                    }

                    // Decrypted completely before the archive hears of it. An entry cannot be taken back, so a
                    // file that turns out damaged near its end would sit in the archive cut short, looking whole.
                    byte[]? data = null;
                    try
                    {
                        if (entry.Size <= Buffered) data = vault.ReadFile(child);
                        else vault.ReadTo(child, Stream.Null);
                    }
                    catch (Exception error) when (Trash.IsFileProblem(error))
                    {
                        failures.Add(new Failure(child, error.Message));
                        continue;
                    }

                    // No compression: encrypted media is already incompressible, so deflate would
                    // spend CPU to save nothing.
                    var zipEntry = archive.CreateEntry(child, CompressionLevel.NoCompression);
                    using (var stream = zipEntry.Open())
                    {
                        if (data is not null) stream.Write(data);
                        bytes += data?.Length ?? vault.ReadTo(child, stream);
                    }

                    files++;
                    onProgress?.Invoke(child, files);
                }
            }

            Walk(root, top: true);
        }

        return new Summary(files, directories, bytes, failures);
    }

    /// <summary>
    /// Argon2id cost for a sealed key backup: 512 MiB, deliberately painful.
    ///
    /// The whole answer to "rate limit the key file" is that you cannot. Once someone holds a copy
    /// they attack it offline at their hardware's speed, and no counter is in their way. The only
    /// lever is the cost of one guess, and a key backup, opened approximately never, can afford a
    /// cost the vault's interactive wrap cannot.
    ///
    /// Must match ARGON2_EXPORT in packages/crypto-core/src/types.ts. The cost is stored in the file, so a
    /// backup sealed more cheaply on a phone opens here all the same.
    /// </summary>
    public static readonly Argon2Profile ExportProfile = new(524288, 4, 1);

    private const string BackupFormat = "obscura-key-backup";

    private static byte[] BackupAad(string? vaultId) => Enc.Utf8($"obscura/v1/keybackup|{vaultId}");

    /// <summary>
    /// The manifest to back up: the one in storage, which another device may have changed since the unlock.
    /// When that one is missing or damaged the copy in memory is the best there is, and this is exactly the
    /// moment someone needs it.
    /// </summary>
    private static string ManifestText(Vault vault)
    {
        try
        {
            return vault.StoredManifest().RawJson;
        }
        catch (Exception error) when (error is ObscuraException or IOException or UnauthorizedAccessException)
        {
            return vault.Manifest.RawJson;
        }
    }

    private static string Write(Vault vault, int version, string field, JsonNode content, IEnumerable<string> readme) =>
        new JsonObject
        {
            ["format"] = BackupFormat,
            ["version"] = version,
            ["exportedAt"] = Vault.Timestamp(DateTimeOffset.UtcNow),
            ["vaultId"] = vault.VaultId,
            [field] = content,
            ["readme"] = new JsonArray(readme.Select(line => (JsonNode)line!).ToArray()),
        }.ToJsonString(Vault.Indented) + "\n";

    /// <summary>
    /// The vault manifest for offline storage, readable by anyone.
    ///
    /// What this contains is the wrapped master key: the same bytes already sitting in the storage
    /// folder. Not plaintext and not a key, but it <i>is</i> the ciphertext an offline
    /// password-guessing attack would run against, which is what the embedded readme says in as many
    /// words.
    ///
    /// The stored text is embedded, not a rewrite of the parsed record. The parser ignores fields it does not
    /// need, and a restored manifest without them looks fine right up to the moment it is needed.
    /// </summary>
    public static string KeyBackup(Vault vault) => Write(vault, 1, "manifest", JsonNode.Parse(ManifestText(vault))!,
    [
        ReadmePurpose,
        "It does NOT contain your files, your password, or your key in readable form. It contains " +
        "your master key encrypted under each of your unlock methods.",
        "It IS worth protecting: someone holding this file can try passwords against it offline, " +
        "as fast as their hardware allows, with no rate limit. Store it the way you would store the vault.",
        ReadmeUse,
    ]);

    /// <summary>
    /// Seal a key backup under a passphrase or the recovery secret.
    ///
    /// Mirrors <c>createKeyBackup</c> in the TypeScript implementation, AAD included, so a backup
    /// sealed on a phone opens on the desktop.
    /// </summary>
    public static string SealedKeyBackup(
        Vault vault, string? passphrase = null, byte[]? recoverySecret = null, Argon2Profile? profile = null)
    {
        var salt = ObscuraCrypto.RandomBytes(32);
        var nonce = ObscuraCrypto.RandomBytes(ObscuraCrypto.GcmNonceLength);

        string protection;
        string explanation;
        JsonObject kdf;
        byte[] key;
        if (recoverySecret is not null)
        {
            if (recoverySecret.Length != 32) throw new ObscuraException("a recovery secret is 32 bytes");
            protection = "phrase";
            explanation = "This copy is sealed with your recovery phrase. There is no password to guess, and without " +
                "the phrase nothing opens it.";
            key = ObscuraCrypto.HkdfSha256(recoverySecret, salt, "obscura/v1/keybackup");
            kdf = new JsonObject { ["alg"] = "hkdf-sha256", ["salt"] = Enc.ToB64U(salt) };
        }
        else if (passphrase is not null)
        {
            var cost = profile ?? ExportProfile;
            protection = "password";
            explanation = $"This copy is sealed with a passphrase. Opening it takes {Math.Max(1, cost.MemoryKiB / 1024)} MB of " +
                "memory and several seconds per attempt, which is what makes guessing it impractical rather than merely slow.";
            key = ObscuraCrypto.DeriveKekFromPassword(passphrase, salt, cost.MemoryKiB, cost.Iterations, cost.Parallelism);
            kdf = new JsonObject
            {
                ["alg"] = "argon2id",
                ["m"] = cost.MemoryKiB,
                ["t"] = cost.Iterations,
                ["p"] = cost.Parallelism,
                ["salt"] = Enc.ToB64U(salt),
            };
        }
        else
        {
            throw new ObscuraException("sealing needs a passphrase or a recovery secret");
        }

        byte[] ciphertext;
        try
        {
            ciphertext = ObscuraCrypto.AesGcmSeal(key, nonce, Enc.Utf8(ManifestText(vault)), BackupAad(vault.VaultId));
        }
        finally
        {
            CryptographicOperations.ZeroMemory(key);
        }

        return Write(vault, 2, "sealed", new JsonObject
        {
            ["protection"] = protection,
            ["kdf"] = kdf,
            ["nonce"] = Enc.ToB64U(nonce),
            ["ciphertext"] = Enc.ToB64U(ciphertext),
        },
        [
            ReadmePurpose,
            "It does NOT contain your files, your password, or your key in readable form.",
            explanation,
            ReadmeUse,
        ]);
    }

    /// <summary>What a key backup needs before it opens, so that the app can ask for the right thing.</summary>
    public enum Protection
    {
        None,
        Passphrase,
        RecoveryPhrase,
    }

    public static Protection ProtectionOf(string json) => ReadBackup(json, root =>
        root["sealed"] is not JsonObject node ? Protection.None
        : VaultManifest.Text(node["kdf"]?["alg"]) switch
        {
            "argon2id" => Protection.Passphrase,
            "hkdf-sha256" => Protection.RecoveryPhrase,
            _ => throw new ObscuraException("This key backup is sealed in a way this version does not know. Update Obscura."),
        });

    /// <summary>
    /// The manifest JSON in a key backup, sealed or not, checked like any other manifest.
    ///
    /// A wrong passphrase, a wrong phrase and a changed file all raise the same error. Telling them apart would
    /// hand an attacker a free oracle on a file they are already attacking offline.
    ///
    /// To put the result back use <see cref="Vault.RestoreWithPassword"/> or
    /// <see cref="Vault.RestoreWithRecovery"/>. They check that it fits the files it is meant for.
    /// </summary>
    public static string OpenKeyBackup(string json, string? passphrase = null, byte[]? recoverySecret = null)
    {
        var protection = ProtectionOf(json);
        return ReadBackup(json, root =>
        {
            var manifest = protection == Protection.None
                ? root["manifest"]?.ToJsonString(Vault.Indented) ?? throw new ObscuraException("This key backup is empty.")
                : Unseal(root, root["sealed"]!.AsObject(), protection, passphrase, recoverySecret);
            VaultManifest.Parse(manifest);
            return manifest;
        });
    }

    private static string Unseal(
        JsonObject root, JsonObject node, Protection protection, string? passphrase, byte[]? recoverySecret)
    {
        var kdf = node["kdf"]!.AsObject();
        var salt = Enc.FromB64U((string)kdf["salt"]!);
        byte[] key;
        if (protection == Protection.RecoveryPhrase)
        {
            if (recoverySecret is null) throw new ObscuraException("This key backup needs the recovery phrase it was sealed with.");
            key = ObscuraCrypto.HkdfSha256(recoverySecret, salt, "obscura/v1/keybackup");
        }
        else
        {
            if (passphrase is null) throw new ObscuraException("This key backup needs the passphrase it was sealed with.");
            // Cost comes from the file, not this build: a backup written at 512 MiB must open even if the
            // default changes later. Within bounds, though. A key backup is a file people are told to save, move
            // between machines, and open, which makes "whatever the file says" a way to hand someone a document
            // that kills the app opening it.
            var (m, t, p) = (VaultManifest.Int(kdf["m"]) ?? 0, VaultManifest.Int(kdf["t"]) ?? 0, VaultManifest.Int(kdf["p"]) ?? 0);
            VaultManifest.AssertArgon2Params(m, t, p, "This key backup");
            key = ObscuraCrypto.DeriveKekFromPassword(passphrase, salt, m, t, p);
        }

        try
        {
            return Enc.FromUtf8(ObscuraCrypto.AesGcmOpen(
                key,
                Enc.FromB64U((string)node["nonce"]!),
                Enc.FromB64U((string)node["ciphertext"]!),
                BackupAad(VaultManifest.Text(root["vaultId"]))));
        }
        catch (CryptographicException)
        {
            throw new ObscuraException(protection == Protection.Passphrase
                ? "That passphrase does not open this key backup, or the file was changed."
                : "That recovery phrase does not open this key backup, or the file was changed.");
        }
        finally
        {
            CryptographicOperations.ZeroMemory(key);
        }
    }

    private static T ReadBackup<T>(string json, Func<JsonObject, T> read)
    {
        try
        {
            if (JsonNode.Parse(json.TrimStart('\uFEFF')) is not JsonObject root || VaultManifest.Text(root["format"]) != BackupFormat)
            {
                throw new ObscuraException("This file is not an Obscura key backup.");
            }
            return read(root);
        }
        catch (JsonException)
        {
            throw new ObscuraException("This file is not an Obscura key backup.");
        }
        catch (Exception error) when (error is not (ObscuraException or OutOfMemoryException))
        {
            throw new ObscuraException("This key backup is damaged. Try another copy of it.", error);
        }
    }

    private const string ReadmePurpose =
        "This file restores access to an Obscura vault whose manifest (vault.obscura.json) has been lost or damaged. It is " +
        "useless without the encrypted files themselves, which live in your storage folder.";

    private const string ReadmeUse =
        "To use it: choose the storage folder in Obscura and restore this key backup. Obscura checks that it belongs to the " +
        "files in that folder, puts the manifest back, and opens the vault with your password or recovery phrase.";
}
