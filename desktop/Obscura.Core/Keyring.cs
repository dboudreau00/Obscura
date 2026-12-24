using System.Text.Json.Nodes;

namespace Obscura.Core;

/// <summary>
/// Changing the ways into a vault: the password, the recovery phrase, and removing one that is lost.
///
/// The same rules as <c>keyring.ts</c>. A change re-wraps the same master key and re-encrypts nothing, since
/// every name and every chunk is derived from that key. The consequence belongs on the screen that offers it:
/// <b>whoever already copied the vault folder can still open that copy with the old password.</b> The remedy
/// for a password that is really in someone else's hands is a new vault.
/// </summary>
public static class Keyring
{
    /// <summary>
    /// Replace the password.
    ///
    /// The current one is asked for even though the vault is open. It may have been opened with the phrase an
    /// hour ago, and a session left alone at a desk must not be enough to take the vault over.
    /// </summary>
    public static void ChangePassword(Vault vault, string current, string next, Argon2Profile? profile = null)
    {
        var wrapId = vault.VerifyPassword(current);
        // Derived before the manifest is read for the change, so that the gap between reading and writing it is
        // milliseconds and not the seconds Argon2 takes. The cost is this build's own: taking it from the
        // manifest would let an edited one decide how weak the next password is.
        var replacement = vault.NewPasswordWrap(next, profile ?? Argon2Profile.Default);
        vault.ReplaceWrap(wrapId, replacement);
    }

    /// <summary>
    /// Replace a password that was forgotten, with the recovery phrase as the proof instead.
    ///
    /// The phrase is as good a proof as the old password, because either of them opens the vault by itself. A vault
    /// that is open is not, for the reason given at <see cref="ChangePassword"/>.
    /// </summary>
    public static void ResetPassword(Vault vault, byte[] recoverySecret, string next, Argon2Profile? profile = null)
    {
        vault.VerifyRecovery(recoverySecret);
        var replacement = vault.NewPasswordWrap(next, profile ?? Argon2Profile.Default);
        vault.UpdateManifest(manifest =>
        {
            var wraps = manifest["keyWraps"]!.AsArray();
            RemoveAll(wraps, "password");
            wraps.Insert(0, replacement);
        });
    }

    /// <summary>
    /// Make <paramref name="recoverySecret"/> the only recovery phrase.
    ///
    /// The caller generates it with <see cref="RecoveryPhrase.Generate"/> and shows it first, so that the old
    /// phrase keeps working until the new one is known to be written down. Replacing, not adding: two live
    /// phrases are two chances for the wrong person to hold one.
    /// </summary>
    public static void SetRecoveryPhrase(Vault vault, byte[] recoverySecret)
    {
        var wrap = vault.NewRecoveryWrap(recoverySecret);
        vault.UpdateManifest(manifest =>
        {
            var wraps = manifest["keyWraps"]!.AsArray();
            RemoveAll(wraps, "recovery");
            wraps.Add(wrap);
        });
    }

    private static void RemoveAll(JsonArray wraps, string type)
    {
        for (var i = wraps.Count - 1; i >= 0; i--)
        {
            if (TypeOf(wraps[i]) == type) wraps.RemoveAt(i);
        }
    }

    /// <summary>
    /// Remove one way in, such as the key of a lost phone.
    ///
    /// Refuses to remove the last one, and refuses to leave only device keys. Each of those lives in the secure
    /// hardware of a single phone, so the vault would be one broken screen away from gone.
    /// </summary>
    public static void RemoveWrap(Vault vault, string wrapId) => vault.UpdateManifest(manifest =>
    {
        var wraps = manifest["keyWraps"]!.AsArray();
        var target = wraps.FirstOrDefault(wrap => VaultManifest.Text(wrap?["id"]) == wrapId)
            ?? throw new NotFoundException("That way in is not part of this vault any more.");
        wraps.Remove(target);
        if (wraps.Count == 0)
        {
            throw new ObscuraException("This is the only way into the vault. Add another one before you remove it.");
        }
        if (wraps.All(wrap => TypeOf(wrap) == "device"))
        {
            throw new ObscuraException(
                "Only device keys would be left, and each of them is lost with its phone. Set a password or a recovery phrase first.");
        }
    });

    private static string? TypeOf(JsonNode? wrap) => VaultManifest.Text(wrap?["type"]);
}
