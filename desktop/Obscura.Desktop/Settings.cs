using System.Text.Json;

namespace Obscura.Desktop;

/// <summary>
/// What the app remembers between starts. No secrets: where the vault folder is, how long before it locks, and which
/// vaults have a recovery phrase that nobody confirmed writing down.
/// </summary>
internal sealed class Settings
{
    /// <summary>Choices offered for <see cref="AutoLockMinutes"/>. Zero is never.</summary>
    public static readonly int[] AutoLockChoices = [1, 5, 10, 30, 60, 0];

    public string? LastFolder { get; set; }
    public int AutoLockMinutes { get; set; } = 10;

    /// <summary>No pictures and no names of photos where they would be shown.</summary>
    public bool HidePhotos { get; set; }

    public HashSet<string> UnconfirmedPhrases { get; set => field = value ?? []; } = [];

    private static readonly JsonSerializerOptions Readable = new() { WriteIndented = true };

    private string _file = "";

    public static string DefaultFile => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData, Environment.SpecialFolderOption.Create),
        "Obscura", "settings.json");

    public static Settings Load(string file)
    {
        Settings settings;
        try
        {
            settings = JsonSerializer.Deserialize<Settings>(File.ReadAllText(file)) ?? new Settings();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            // Missing on the first start, and nothing here is worth refusing to start over.
            settings = new Settings();
        }
        if (!AutoLockChoices.Contains(settings.AutoLockMinutes)) settings.AutoLockMinutes = 10;
        settings._file = file;
        return settings;
    }

    public void Save()
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_file)!);
            Outgoing.Write(_file, stream => JsonSerializer.Serialize(stream, this, Readable));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // A profile that cannot be written costs convenience and nothing else.
        }
    }
}
