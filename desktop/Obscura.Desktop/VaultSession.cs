using Obscura.Core;

namespace Obscura.Desktop;

/// <summary>
/// The chosen folder and the vault that is open in it.
///
/// The master key lives here and nowhere else, which is the same rule the Android repository
/// enforces and for the same reason: <see cref="Lock"/> must actually zero the key rather than drop
/// the reference and hope for the collector.
///
/// Everything here is synchronous and blocking. The window calls it from <c>Task.Run</c>: threading is
/// the application's business, not the vault's.
/// </summary>
internal sealed class VaultSession
{
    private FileSystemBackend? _backend;

    public Vault? Vault { get; private set; }

    /// <summary>One per folder. Choosing another folder is not a way around the wait, because it comes back with it.</summary>
    private readonly Dictionary<string, UnlockThrottle> _throttles = new(StringComparer.Ordinal);

    public string FolderPath => _backend?.Root ?? "";

    public UnlockThrottle Throttle
    {
        get
        {
            if (!_throttles.TryGetValue(FolderPath, out var throttle)) _throttles[FolderPath] = throttle = new UnlockThrottle();
            return throttle;
        }
    }

    private FileSystemBackend Backend => _backend ?? throw new ObscuraException("Choose a folder first.");

    /// <summary>Use a folder that exists. One that has gone is an error, never an empty vault.</summary>
    public void UseFolder(string path)
    {
        Lock();
        _backend = new FileSystemBackend(path);
    }

    public VaultStatus Inspect() => Core.Vault.Inspect(Backend);

    /// <summary>Create a vault, leave it unlocked, and return the words to write down.</summary>
    public string Create(string password)
    {
        var created = Core.Vault.Create(Backend, password);
        Vault = created.Vault;
        try
        {
            return RecoveryPhrase.Encode(created.RecoverySecret);
        }
        finally
        {
            System.Security.Cryptography.CryptographicOperations.ZeroMemory(created.RecoverySecret);
        }
    }

    public bool Unlock(string password) => Keep(Core.Vault.UnlockWithPassword(Backend, password));

    /// <summary>
    /// Unlock from the 24 words. They decode to exactly the recovery secret the wrap was sealed under. The decoded
    /// bytes are as good as the master key while they exist, so they are zeroed as soon as the wrap is open.
    /// </summary>
    public bool UnlockWithPhrase(string phrase) =>
        WithSecret(phrase, secret => Keep(Core.Vault.UnlockWithRecovery(Backend, Core.Vault.ReadManifest(Backend), secret)));

    /// <summary>Put the manifest from a key backup back and open the vault with it. False when the password is wrong.</summary>
    public bool Restore(string backup, string? passphrase, string? password, string? phrase) =>
        phrase is null
            ? Keep(Core.Vault.RestoreWithPassword(Backend, VaultExporter.OpenKeyBackup(backup, passphrase), password!))
            : WithSecret(phrase, secret =>
                Keep(Core.Vault.RestoreWithRecovery(Backend, VaultExporter.OpenKeyBackup(backup, passphrase, secret), secret)));

    public static T WithSecret<T>(string phrase, Func<byte[], T> use)
    {
        var secret = RecoveryPhrase.Decode(phrase);
        try
        {
            return use(secret);
        }
        finally
        {
            System.Security.Cryptography.CryptographicOperations.ZeroMemory(secret);
        }
    }

    private bool Keep(Vault? vault)
    {
        if (vault is null) return false;
        Vault = vault;
        // It takes up room and does no harm, so nobody waits for it and nobody hears when it fails.
        var backend = Backend;
        _ = Task.Run(() => backend.RemoveUnfinished(DateTime.UtcNow.AddDays(-1)));
        return true;
    }

    public void Lock()
    {
        Vault?.Lock();
        Vault = null;
    }
}
