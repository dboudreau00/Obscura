using Avalonia.Media;

namespace Obscura.Desktop;

/// <summary>Line drawings on a field of 24 by 24, all with the same round line.</summary>
internal static class Icons
{
    private static Geometry Of(string path) => Geometry.Parse(path);

    public static readonly Geometry Files = Of("M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z");
    public static readonly Geometry Photo = Of("M3 4h18v16H3z M3 17l6-6 5 5 3-3 4 4 M16 8h1v1h-1z");
    public static readonly Geometry Video = Of("M3 5h18v14H3z M10 9l5 3-5 3z");
    public static readonly Geometry Document = Of("M5 2h9l5 5v15H5z M14 2v6h5 M9 12h6 M9 16h6");
    public static readonly Geometry Trash = Of("M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7");
    public static readonly Geometry Settings = Of("M4 7h4 M12 7h8 M4 17h8 M16 17h4 M12 7a2 2 0 1 1-4 0a2 2 0 1 1 4 0 M16 17a2 2 0 1 1-4 0a2 2 0 1 1 4 0");
    public static readonly Geometry Folder = Of("M2 6q0-2 2-2h5l3 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2z");
    public static readonly Geometry Search = Of("M17 10a7 7 0 1 1-14 0a7 7 0 1 1 14 0 M15 15l6 6");
    public static readonly Geometry Add = Of("M12 4v16 M4 12h16");
    public static readonly Geometry In = Of("M12 16V3 M7 8l5-5 5 5 M3 15v5h18v-5");
    public static readonly Geometry Out = Of("M12 3v13 M7 11l5 5 5-5 M3 15v5h18v-5");
    public static readonly Geometry Arrow = Of("M3 12h17 M13 5l7 7-7 7");
    public static readonly Geometry Next = Of("M9 6l6 6-6 6");
    public static readonly Geometry Back = Of("M15 6l-6 6 6 6");
    public static readonly Geometry More = Of("M5 12h.1 M12 12h.1 M19 12h.1");
    public static readonly Geometry Check = Of("M4 12l5 5L20 6");
    public static readonly Geometry Close = Of("M6 6l12 12 M6 18L18 6");
    public static readonly Geometry Open = Of("M5 19L19 5 M6 5h13v13");
    public static readonly Geometry Edit = Of("M4 16L17 3l4 4L8 20l-5 1z M14 6l4 4");
    public static readonly Geometry Restore = Of("M4 5v6h6 M4.5 11a8 8 0 1 1 1.5 6");
    public static readonly Geometry Warning = Of("M12 3L2 20h20z M12 10v4.5 M12 17.2h.1");
}
