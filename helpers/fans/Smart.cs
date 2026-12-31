// What SATA drives say about their own health (S.M.A.R.T.). NVMe drives answer everybody and are asked by the recorder; these answer
// only a program with administrator rights. Only read, and a drive that sleeps is left asleep.
// Each maker numbers "life left" differently; only the numbers whose meaning is well known are taken, all as "100 = new".
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text.Json.Nodes;
using Microsoft.Win32.SafeHandles;

namespace BufferFans;

static unsafe class Smart
{
    const uint Receive = 0x7C088, Predict = 0x2D1100;
    // 202 Crucial / Micron, 231 most small makers, 233 Intel, 177 Samsung, 173 others
    static readonly byte[] Life = [202, 231, 233, 177, 173];
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFileW(string name, uint access, uint share, nint sec, uint how, uint flags, nint template);
    [DllImport("kernel32", SetLastError = true)] static extern int DeviceIoControl(SafeFileHandle h, uint code, byte* input, uint size, byte* output, uint room, uint* got, nint overlapped);
    [DllImport("kernel32")] static extern int GetDevicePowerState(SafeFileHandle h, int* on);

    /// [{n, asleep} or {n, temp, life, hours, moved, waiting, lost, failing}], `n` = Windows' number of the drive
    public static JsonArray Drives()
    {
        var a = new JsonArray();
        for (int n = 0; n < 32; n++)
            try
            {
                using var h = CreateFileW($@"\\.\PhysicalDrive{n}", 0xC0000000, 3, 0, 3, 0, 0);
                if (h.IsInvalid) continue;
                int on = 1;
                if (GetDevicePowerState(h, &on) != 0 && on == 0) { a.Add(new JsonObject { ["n"] = n, ["asleep"] = true }); continue; }
                if (Table(h) is not { } t) continue;
                var o = new JsonObject { ["n"] = n };
                if (t.TryGetValue(194, out var c) || t.TryGetValue(190, out c)) { int deg = (int)(c.raw & 0xff); if (deg is > 0 and < 100) o["temp"] = deg; }
                foreach (var id in Life) if (t.TryGetValue(id, out var l) && l.now <= 100) { o["life"] = (int)l.now; break; }
                if (t.TryGetValue(9, out var u)) o["hours"] = u.raw & 0xffffff;
                foreach (var (key, id) in ((string, byte)[])[("moved", 5), ("waiting", 197), ("lost", 198)]) if (t.TryGetValue(id, out var x)) o[key] = x.raw & 0xffffffff;
                var p = stackalloc byte[516]; uint got;
                if (DeviceIoControl(h, Predict, null, 0, p, 516, &got, 0) != 0) o["failing"] = *(uint*)p != 0;
                a.Add(o);
            }
            catch (Exception e) { Console.Error.WriteLine($"drive {n}: {e.Message}"); }
        return a;
    }

    /// Attribute number -> its value (100 = new for most) and raw count; null = not an ATA drive.
    static Dictionary<byte, (byte now, long raw)>? Table(SafeFileHandle h)
    {
        // SENDCMDINPARAMS: size, registers (SMART READ DATA), the rest 0
        var q = stackalloc byte[36]; new Span<byte>(q, 36).Clear();
        *(uint*)q = 512;
        (q[4], q[5], q[6], q[7], q[8], q[9], q[10]) = (0xD0, 1, 1, 0x4F, 0xC2, 0xA0, 0xB0);
        var r = stackalloc byte[16 + 512]; new Span<byte>(r, 528).Clear(); uint got;
        if (DeviceIoControl(h, Receive, q, 36, r, 528, &got, 0) == 0 || got < 16 + 362 || r[4] != 0) return null;
        var t = new Dictionary<byte, (byte, long)>();
        for (int i = 0; i < 30; i++)
        {
            var e = r + 16 + 2 + 12 * i;
            if (e[0] != 0) t[e[0]] = (e[3], *(uint*)(e + 5) | (long)*(ushort*)(e + 9) << 32);
        }
        return t.Count > 0 ? t : null;
    }
}
