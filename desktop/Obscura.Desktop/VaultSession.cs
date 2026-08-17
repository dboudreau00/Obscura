using Obscura.Core;

namespace Obscura.Desktop;

/// <summary>
/// Holds the unlocked vault for the window.
///
/// The master key lives here and nowhere else, which is the same rule the Android repository
/// enforces and for the same reason: <see cref="Lock"/> must actually zero the key rather than drop
/// the reference and hope for the collector.
///
/// Everything here is synchronous and blocking. The UI calls it from <c>Task.Run</c> — threading is
/// the application's business, not the vault's, and an async interface would push `await` through a
/// library whose whole job is byte manipulation.
/// </summary>
public sealed class VaultSession
{
    private FileSystemBackend? _backend;
    private Vault? _vault;

    public string FolderPath => _backend?.Root ?? "(no folder chosen)";

    public bool IsOpen => _vault is not null;

    /// <summary>True when the chosen folder already holds a manifest.</summary>
    public bool HasVault => _backend?.Stat(VaultManifest.ManifestPath) is not null;

    public void UseFolder(string path) => _backend = new FileSystemBackend(path);

    public sealed record Created(string Phrase, string Code, string Fingerprint);

    /// <summary>
    /// Create a vault and leave it unlocked.
    ///
    /// The recovery material is returned as words rather than bytes: the UI needs something to show,
    /// and the raw secret is zeroed here so it does not linger in a string the window holds.
    /// </summary>
    public Created Create(string password)
    {
        var backend = _backend ?? throw new ObscuraException("choose a folder first");
        var created = Vault.Create(backend, password);
        _vault = created.Vault;

        var secret = created.RecoverySecret;
        try
        {
            return new Created(
                RecoveryPhrase.Encode(secret),
                RecoveryPhrase.ToShortCode(secret),
                RecoveryPhrase.Fingerprint(secret));
        }
        finally
        {
            System.Security.Cryptography.CryptographicOperations.ZeroMemory(secret);
        }
    }

    public bool Unlock(string password)
    {
        var backend = _backend ?? throw new ObscuraException("choose a folder first");
        _vault = Vault.UnlockWithPassword(backend, password);
        return _vault is not null;
    }

    /// <summary>
    /// Unlock from the 24 words.
    ///
    /// The phrase decodes to exactly the recovery secret the wrap was sealed under, so this is the
    /// ordinary recovery path — not a second key type. The decoded bytes are zeroed as soon as the
    /// wrap has been opened; they are as good as the master key while they exist.
    /// </summary>
    public bool UnlockWithPhrase(string phrase)
    {
        var backend = _backend ?? throw new ObscuraException("choose a folder first");
        var secret = RecoveryPhrase.Decode(phrase);
        try
        {
            _vault = Vault.UnlockWithRecovery(backend, Vault.ReadManifest(backend), secret);
            return _vault is not null;
        }
        finally
        {
            System.Security.Cryptography.CryptographicOperations.ZeroMemory(secret);
        }
    }

    public void Lock()
    {
        _vault?.Lock();
        _vault = null;
    }

    private Vault Require() => _vault ?? throw new ObscuraException("the vault is locked");

    public IReadOnlyList<Vault.Entry> List(string path)
    {
        try
        {
            return Require().List(path);
        }
        catch (NotFoundException)
        {
            return [];
        }
    }

    public void Write(string path, byte[] data) => Require().WriteFile(path, data);

    public byte[] Read(string path) => Require().ReadFile(path);

    public VaultExporter.Summary Export(Stream destination) => VaultExporter.Export(Require(), destination);

    public string KeyBackup() => VaultExporter.KeyBackup(Require());
}
