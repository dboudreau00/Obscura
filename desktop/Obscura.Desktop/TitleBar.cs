using System.Runtime.InteropServices;
using Avalonia.Controls;

namespace Obscura.Desktop;

/// <summary>
/// The bar with the window's name belongs to the system, and so do its buttons and what they can do. Windows 11 lets an
/// app say what color it has. Everywhere else it stays as the system draws it.
/// </summary>
internal static partial class TitleBar
{
    private const uint Border = 34;
    private const uint Caption = 35;
    private const uint Text = 36;

    [LibraryImport("dwmapi.dll")]
    private static partial int DwmSetWindowAttribute(nint window, uint attribute, in uint value, uint size);

    public static void Color(Window window)
    {
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000) || window.TryGetPlatformHandle() is not { HandleDescriptor: "HWND" } handle) return;
        // Blue, green, red. An answer that says no costs nothing but the color.
        void Set(uint attribute, uint color) => DwmSetWindowAttribute(handle.Handle, attribute, color, sizeof(uint));
        Set(Caption, 0x1D1515);
        Set(Border, 0x362A2A);
        Set(Text, 0xE4EFF4);
    }
}
