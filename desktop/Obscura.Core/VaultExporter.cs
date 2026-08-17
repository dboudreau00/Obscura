using System.IO.Compression;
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
///   intact — the manifest object going missing.
///
/// The counterpart of the TypeScript and Kotlin exporters. It does not have to agree with them
/// byte-for-byte the way the vault format does — a ZIP is a ZIP — but the <i>rules</i> are shared:
/// stored rather than deflated, trash excluded, and one unreadable file does not abandon the export.
/// </summary>
public static class VaultExporter
{
    /// <summary>Vault bookkeeping. Never exported — see <see cref="Export"/>.</summary>
    private const string InternalDir = ".obscura";

    public sealed record Failure(string Path, string Reason);

    public sealed record Summary(int Files, int Directories, long Bytes, IReadOnlyList<Failure> Failures);

    /// <summary>
    /// Decrypt a whole vault into <paramref name="destination"/> as a ZIP.
    ///
    /// Failures are collected rather than thrown: an export is most often reached for when something
    /// is already wrong, and one unreadable file must not cost the user the other nine hundred.
    ///
    /// <c>.obscura</c> is skipped. Exporting it would put the <i>trash</i> — files the user
    /// deliberately deleted — into an archive they are likely to hand to somebody else. That is a
    /// privacy bug, not a completeness win.
    /// </summary>
    public static Summary Export(
        Vault vault,
        Stream destination,
        string root = "",
        Action<string, int>? onProgress = null)
    {
        var files = 0;
        var directories = 0;
        var bytes = 0L;
        var failures = new List<Failure>();

        // `leaveOpen` because the caller owns the stream — a picker-provided stream closed twice
        // throws, and the export is the last place to introduce a new way to fail.
        using (var archive = new ZipArchive(destination, ZipArchiveMode.Create, leaveOpen: true))
        {
            void Walk(string path)
            {
                foreach (var entry in vault.List(path))
                {
                    if (path.Length == 0 && entry.Name == InternalDir) continue;
                    var child = path.Length == 0 ? entry.Name : $"{path}/{entry.Name}";

                    if (entry.IsDirectory)
                    {
                        directories++;
                        archive.CreateEntry($"{child}/", CompressionLevel.NoCompression);
                        Walk(child);
                        continue;
                    }

                    byte[] data;
                    try
                    {
                        data = vault.ReadFile(child);
                    }
                    catch (ObscuraException error)
                    {
                        failures.Add(new Failure(child, error.Message));
                        continue;
                    }

                    // No compression: encrypted media is already incompressible, so deflate would
                    // spend CPU to save nothing.
                    var zipEntry = archive.CreateEntry(child, CompressionLevel.NoCompression);
                    using (var stream = zipEntry.Open()) stream.Write(data);

                    files++;
                    bytes += data.Length;
                    onProgress?.Invoke(child, files);
                }
            }

            Walk(root);
        }

        return new Summary(files, directories, bytes, failures);
    }

    /// <summary>
    /// Serialise the vault manifest for offline storage.
    ///
    /// What this contains is the wrapped master key — the same bytes already sitting in the storage
    /// provider's copy. Not plaintext and not a key, but it <i>is</i> the ciphertext an offline
    /// password-guessing attack would run against, which is what the embedded readme says in as many
    /// words.
    /// </summary>
    /// <summary>
    /// Argon2id cost for a sealed key backup: 512 MiB, deliberately painful.
    ///
    /// The whole answer to "rate limit the key file" is that you cannot. Once someone holds a copy
    /// they attack it offline at their hardware's speed, and no counter is in their way. The only
    /// lever is the cost of one guess — and a key backup, opened approximately never, can afford a
    /// cost the vault's interactive wrap cannot.
    ///
    /// Must match ARGON2_EXPORT in packages/crypto-core/src/types.ts.
    /// </summary>
    public static readonly Argon2Profile ExportProfile = new(524288, 4, 1);

    /// <summary>
    /// Seal a key backup under a passphrase or the recovery secret.
    ///
    /// Mirrors <c>createKeyBackup</c> in the TypeScript implementation, AAD included, so a backup
    /// sealed on a phone opens on the desktop.
    /// </summary>
    public static string SealedKeyBackup(
        Vault vault,
        string? passphrase = null,
        byte[]? recoverySecret = null,
        Argon2Profile? profile = null,
        DateTimeOffset? now = null)
    {
        var raw = vault.Manifest.RawJson;
        var salt = ObscuraCrypto.RandomBytes(32);
        var nonce = ObscuraCrypto.RandomBytes(ObscuraCrypto.GcmNonceLength);
        var aad = Enc.Utf8($"obscura/v1/keybackup|{vault.VaultId}");

        string protection;
        JsonObject kdf;
        byte[] key;
        if (recoverySecret is not null)
        {
            if (recoverySecret.Length != 32) throw new ObscuraException("a recovery secret is 32 bytes");
            protection = "phrase";
            key = ObscuraCrypto.HkdfSha256(recoverySecret, salt, "obscura/v1/keybackup");
            kdf = new JsonObject { ["alg"] = "hkdf-sha256", ["salt"] = Enc.ToB64U(salt) };
        }
        else if (passphrase is not null)
        {
            var cost = profile ?? ExportProfile;
            protection = "password";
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
            ciphertext = ObscuraCrypto.AesGcmSeal(key, nonce, Enc.Utf8(raw), aad);
        }
        finally
        {
            System.Security.Cryptography.CryptographicOperations.ZeroMemory(key);
        }

        var backup = new JsonObject
        {
            ["format"] = "obscura-key-backup",
            ["version"] = 2,
            ["exportedAt"] = (now ?? DateTimeOffset.UtcNow).ToString("yyyy-MM-ddTHH:mm:ssZ"),
            ["vaultId"] = vault.VaultId,
            ["sealed"] = new JsonObject
            {
                ["protection"] = protection,
                ["kdf"] = kdf,
                ["nonce"] = Enc.ToB64U(nonce),
                ["ciphertext"] = Enc.ToB64U(ciphertext),
            },
            ["readme"] = new JsonArray(SealedReadme.Select(line => (JsonNode)line!).ToArray()),
        };

        return backup.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) + "\n";
    }

    /// <summary>
    /// Recover the manifest JSON from a key backup, sealed or not.
    ///
    /// Failures are deliberately indistinguishable: a wrong passphrase, a wrong phrase, and a
    /// damaged file all raise the same thing. Telling them apart would hand an attacker a free
    /// oracle on a file they are already attacking offline.
    /// </summary>
    public static string OpenKeyBackup(string json, string? passphrase = null, byte[]? recoverySecret = null)
    {
        var root = JsonNode.Parse(json) as JsonObject
            ?? throw new ObscuraException("that file is not a key backup");
        if ((string?)root["format"] != "obscura-key-backup")
        {
            throw new ObscuraException("that file is not an Obscura key backup");
        }

        if (root["sealed"] is not JsonObject sealedNode)
        {
            // Unsealed: return the embedded manifest verbatim, fields this parser ignores included.
            return root["manifest"]?.ToJsonString(new JsonSerializerOptions { WriteIndented = true })
                ?? throw new ObscuraException("this key backup contains no manifest");
        }

        var kdf = sealedNode["kdf"] as JsonObject
            ?? throw new ObscuraException("this key backup is sealed but incomplete");
        var salt = Enc.FromB64U((string)kdf["salt"]!);

        byte[] key;
        switch ((string?)kdf["alg"])
        {
            case "hkdf-sha256":
                if (recoverySecret is null) throw new ObscuraException("this key backup needs your recovery phrase");
                key = ObscuraCrypto.HkdfSha256(recoverySecret, salt, "obscura/v1/keybackup");
                break;
            case "argon2id":
            {
                if (passphrase is null) throw new ObscuraException("this key backup needs its passphrase");
                // Cost comes from the file, not this build: a backup written at 512 MiB must open
                // even if the default changes later. Within bounds, though — a key backup is a file
                // people are told to save, move between machines, and open, which makes "whatever
                // the file says" a way to hand someone a document that kills the app opening it.
                var m = (int)kdf["m"]!;
                var t = (int)kdf["t"]!;
                var p = (int)kdf["p"]!;
                VaultManifest.AssertArgon2Params(m, t, p, "this key backup");
                key = ObscuraCrypto.DeriveKekFromPassword(passphrase, salt, m, t, p);
                break;
            }
            default:
                throw new ObscuraException("this key backup is sealed in a way this version does not understand");
        }

        try
        {
            return Enc.FromUtf8(ObscuraCrypto.AesGcmOpen(
                key,
                Enc.FromB64U((string)sealedNode["nonce"]!),
                Enc.FromB64U((string)sealedNode["ciphertext"]!),
                Enc.Utf8($"obscura/v1/keybackup|{(string?)root["vaultId"]}")));
        }
        catch (Exception error) when (error is not ObscuraException)
        {
            throw new ObscuraException("could not open this key backup — wrong credential, or the file is damaged");
        }
        finally
        {
            System.Security.Cryptography.CryptographicOperations.ZeroMemory(key);
        }
    }

    private static readonly string[] SealedReadme =
    [
        "This file restores access to an Obscura vault whose manifest has been lost. It is useless " +
        "without the encrypted files themselves, which live in your storage folder.",
        "It does NOT contain your files, your password, or your key in readable form.",
        "This copy is sealed. Opening it costs roughly half a gigabyte of memory and several seconds " +
        "per attempt, which is what makes guessing it impractical rather than merely slow.",
        "To use it: open it in Obscura with the same passphrase or recovery phrase, and it will " +
        "restore the vault manifest to your storage folder.",
    ];

    public static string KeyBackup(Vault vault, DateTimeOffset? now = null)
    {
        // The raw manifest is embedded, not a re-serialisation of the parsed object. The parser
        // deliberately ignores fields it does not need, so rebuilding the JSON from it would quietly
        // drop them — and a restored manifest missing a field another implementation expects is a
        // backup that looks fine right up to the moment it is needed.
        var manifest = JsonNode.Parse(vault.Manifest.RawJson)
            ?? throw new ObscuraException("the vault manifest is not valid JSON");

        var backup = new JsonObject
        {
            ["format"] = "obscura-key-backup",
            ["version"] = 1,
            ["exportedAt"] = (now ?? DateTimeOffset.UtcNow).ToString("yyyy-MM-ddTHH:mm:ssZ"),
            ["vaultId"] = vault.VaultId,
            ["manifest"] = manifest,
            ["readme"] = new JsonArray(Readme.Select(line => (JsonNode)line!).ToArray()),
        };

        return backup.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) + "\n";
    }

    private static readonly string[] Readme =
    [
        "This file restores access to an Obscura vault whose manifest has been lost. It is useless " +
        "without the encrypted files themselves, which live in your storage folder.",
        "It does NOT contain your files, your password, or your key in readable form. It contains " +
        "your master key encrypted under each of your unlock methods.",
        "It IS worth protecting: someone holding this file can try passwords against it offline, " +
        "as fast as their hardware allows, with no rate limit. Store it the way you would store the vault.",
        "To use it: put this file back as vault.obscura.json in your storage folder, then unlock " +
        "normally with your password or recovery phrase.",
    ];
}
