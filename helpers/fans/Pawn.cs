// The driver PawnIO, spoken to directly: LibreHardwareMonitorLib's own wrapper answers a refused call with zeros, so a setting
// that was not taken would look as if it had been. Here a refused call throws.
// The driver runs only modules signed by its author. Two come out of LibreHardwareMonitorLib, IntelMSR.bin is a newer one
// (PawnIO.Modules 0.2.12, LGPL-2.1, unmodified; the library's own cannot write).
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using LibreHardwareMonitor.Hardware;
using Microsoft.Win32.SafeHandles;

namespace BufferFans;

sealed unsafe class Pawn
{
    const uint Load = 41394u << 16 | 0x821 << 2, Run = 41394u << 16 | 0x841 << 2;
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFileW(string name, uint access, uint share, nint sec, uint how, uint flags, nint template);
    [DllImport("kernel32", SetLastError = true)] static extern int DeviceIoControl(SafeFileHandle h, uint code, byte* input, uint size, byte* output, uint room, uint* got, nint overlapped);

    readonly SafeFileHandle handle;
    Pawn(SafeFileHandle h) => handle = h;

    /// null = no driver, or it does not run on this processor
    public static Pawn? Open(string module)
    {
        using var s = typeof(Pawn).Assembly.GetManifestResourceStream(module) ?? typeof(Computer).Assembly.GetManifestResourceStream("LibreHardwareMonitor.Resources.PawnIo." + module);
        if (s == null) return null;
        var bin = new byte[s.Length];
        s.ReadExactly(bin);
        var h = CreateFileW(@"\\?\GLOBALROOT\Device\PawnIO", 0xC0000000, 3, 0, 3, 0x80, 0);
        if (h.IsInvalid) return null;
        uint got;
        fixed (byte* p = bin) if (DeviceIoControl(h, Load, p, (uint)bin.Length, null, 0, &got, 0) != 0) return new Pawn(h);
        h.Dispose();
        return null;
    }

    public long[] Do(string name, long[] args, int results)
    {
        var a = new byte[32 + args.Length * 8]; var b = new byte[Math.Max(8, results * 8)];
        Encoding.ASCII.GetBytes(name).CopyTo(a, 0);
        Buffer.BlockCopy(args, 0, a, 32, args.Length * 8);
        uint got;
        fixed (byte* p = a) fixed (byte* q = b)
            if (DeviceIoControl(handle, Run, p, (uint)a.Length, results > 0 ? q : null, (uint)results * 8, &got, 0) == 0) throw new InvalidOperationException("refused by the processor: " + new Win32Exception(Marshal.GetLastWin32Error()).NativeErrorCode);
        var r = new long[results];
        Buffer.BlockCopy(b, 0, r, 0, results * 8);
        return r;
    }

    /// The mailboxes are shared by every program that reads this processor: one at a time.
    public static T Alone<T>(string mutex, Func<T> f)
    {
        using var m = new Mutex(false, mutex);
        bool got;
        try { got = m.WaitOne(3000); } catch (AbandonedMutexException) { got = true; }
        if (!got) throw new InvalidOperationException("the processor is busy");
        try { return f(); } finally { m.ReleaseMutex(); }
    }
}
