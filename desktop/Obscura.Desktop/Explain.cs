using Obscura.Core;

namespace Obscura.Desktop;

/// <summary>Turns an exception into a sentence that says what happened and what to do.</summary>
internal static class Explain
{
    // Win32 error codes, and the Linux one for a full disk, as they arrive in HResult.
    private const int SharingViolation = unchecked((int)0x80070020);
    private const int LockViolation = unchecked((int)0x80070021);
    private const int HandleDiskFull = unchecked((int)0x80070027);
    private const int DiskFull = unchecked((int)0x80070070);
    private const int FileTooLarge = unchecked((int)0x800700DF);
    private const int NoSpaceOnLinux = 28;

    public static string Error(Exception error) => error switch
    {
        // The core writes its messages for people already.
        ObscuraException => error.Message,
        AggregateException { InnerException: { } inner } => Error(inner),
        FileNotFoundException or DirectoryNotFoundException => "It is not there any more. It may have been moved or deleted.",
        UnauthorizedAccessException => "No permission for this file or folder. It may be read-only. Change that, or choose another place.",
        PathTooLongException => "The path is too long. Choose a folder closer to the top.",
        IOException { HResult: SharingViolation or LockViolation } => "It is open in another program. Close it there and try again.",
        IOException { HResult: DiskFull or HandleDiskFull or NoSpaceOnLinux } => "The disk is full. Free up space and try again.",
        IOException { HResult: FileTooLarge } => "The file is too large for that disk. Drives formatted as FAT32 stop at 4 GB.",
        OutOfMemoryException => "There is not enough memory for this. Close other programs and try again.",
        IOException => $"The disk or network reported a problem: {error.Message}",
        _ => $"Something went wrong: {error.Message}",
    };
}
