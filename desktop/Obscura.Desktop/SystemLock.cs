using System.Runtime.InteropServices;
using Avalonia.Controls;

namespace Obscura.Desktop;

/// <summary>
/// Tells the app when Windows is locked or goes to sleep. Elsewhere nothing does, and the idle timer notices a sleep
/// the moment the computer wakes up.
/// </summary>
internal static partial class SystemLock
{
    private const uint SessionChange = 0x02B1;
    private const uint PowerBroadcast = 0x0218;
    private const int SessionLocked = 7;
    private const int Suspending = 4;

    [LibraryImport("wtsapi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool WTSRegisterSessionNotification(nint window, int flags);

    /// <summary>
    /// Call <paramref name="locked"/> for as long as <paramref name="window"/> exists. That is as long as the program
    /// runs, so nothing takes the registration back.
    /// </summary>
    public static void Watch(Window window, Action locked)
    {
        if (!OperatingSystem.IsWindows() || window.TryGetPlatformHandle() is not { HandleDescriptor: "HWND" } handle) return;
        WTSRegisterSessionNotification(handle.Handle, 0);
        Win32Properties.AddWndProcHookCallback(window, (nint _, uint message, nint wParam, nint _, ref bool _) =>
        {
            if ((message == SessionChange && wParam == SessionLocked) || (message == PowerBroadcast && wParam == Suspending)) locked();
            return 0;
        });
    }
}
