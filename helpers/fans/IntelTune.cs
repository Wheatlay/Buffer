// Intel Core: power limits, a voltage offset and the turbo clocks, through model-specific registers. Offered is only what the processor and
// its BIOS leave open: a locked power limit or a turbo table that cannot be written is not listed, and every write is read back.
//   0x606 / 0x610 / 0x614  power unit, limits (PL1 sustained, PL2 peak; bit 63 = locked until a restart), what it was made for (SDM vol. 4)
//   0x0CE bit 28, 0x1AD    turbo table can be written ("K" models), one byte per number of busy cores, in steps of 100 MHz
//   0x150                  the voltage mailbox (not in the SDM; the layout intel-undervolt and ThrottleStop's users documented)
// Not run by us on real hardware: written from those documents. A board may hold a second, lower limit elsewhere: the watts shown tell.
using System.Text.Json.Nodes;
using LibreHardwareMonitor.Hardware;

namespace BufferFans;

sealed class IntelTune : ICpuTune
{
    const uint Unit = 0x606, Limit = 0x610, Info = 0x614, Platform = 0xCE, Turbo = 0x1AD, Volt = 0x150;
    const int Core = 0, Cache = 2;                                   // both take the same: they share a rail, and the higher one wins
    readonly Pawn msr;
    readonly double unit;
    readonly int tdp;
    readonly bool ratios, volts;
    readonly ulong limit0, turbo0;

    IntelTune(Pawn p)
    {
        msr = p;
        unit = 1.0 / (1 << (int)(Rd(Unit) & 15));
        tdp = (int)((Rd(Info) & 0x7fff) * unit);
        (limit0, turbo0) = (Rd(Limit), Rd(Turbo));
        ratios = (Rd(Platform) >> 28 & 1) == 1 && Bytes(turbo0).Any(b => b is >= 8 and <= 80);
        try { Offset(Core); volts = true; } catch { }
    }

    public static IntelTune? Open(IHardware cpu)
    {
        try { return Pawn.Open("IntelMSR.bin") is { } p ? new(p) : null; }
        catch (Exception e) { Console.Error.WriteLine("intel: " + e.Message); return null; }
    }

    ulong Rd(uint r) => unchecked((ulong)msr.Do("ioctl_read_msr", [r], 1)[0]);
    void Wr(uint r, ulong v) => msr.Do("ioctl_write_msr", [r, unchecked((long)v)], 0);
    static byte[] Bytes(ulong v) => BitConverter.GetBytes(v);

    /// the offset of one plane, in the register's own 1/1.024 mV
    int Offset(int plane)
    {
        Wr(Volt, 0x8000001000000000 | (ulong)plane << 40);
        ulong r = Rd(Volt);
        if ((r >> 32 & 0xff) != 0) throw new InvalidOperationException("the voltage is locked");
        int v = (int)(r >> 21 & 0x7ff);
        return v >= 1024 ? v - 2048 : v;
    }

    void SetOffset(int plane, int v)
    {
        Wr(Volt, 0x8000001100000000 | (ulong)plane << 40 | (ulong)(uint)(v & 0x7ff) << 21);
        if ((Rd(Volt) >> 32 & 0xff) != 0 || Offset(plane) != v) throw new InvalidOperationException("the voltage is locked by the BIOS");
    }

    int Watts(ulong raw, int at) => (int)Math.Round((raw >> at & 0x7fff) * unit);
    /// how far every step of the turbo table is from the one it came with
    static int Shift(ulong now, ulong first) { var (a, b) = (Bytes(now), Bytes(first)); int i = Array.FindIndex(b, x => x is >= 8 and <= 80); return i < 0 ? 0 : a[i] - b[i]; }

    public (int, int) Range => (0, 0);
    public int[]? Margins() => null;
    public JsonObject First() => new() { ["limit"] = limit0.ToString("x"), ["turbo"] = turbo0.ToString("x") };

    public IEnumerable<Knob> Knobs()
    {
        var l = Rd(Limit);
        if ((l >> 63) == 0)
            foreach (var (k, at) in ((string, int)[])[("pl1", 0), ("pl2", 32)])
            {
                int own = Watts(limit0, at);
                // boards write 4095 W for "no limit"
                yield return new(k, Math.Max(6, tdp * 2 / 5), own, own > 1000 ? Math.Clamp(tdp * 3, 150, 400) : Math.Max(own, tdp * 2), 1, "W", Watts(l, at));
            }
        if (volts) yield return new("volt", -150, 0, 50, 5, "mV", (int)Math.Round(Offset(Core) / 1.024));
        if (ratios) yield return new("turbo", -1000, 0, 500, 100, "MHz", Shift(Rd(Turbo), turbo0) * 100);
    }

    public void Set(int[]? margins, Dictionary<string, int> want, JsonObject? first)
    {
        // what it came with, although this program may have been started again since
        ulong From(string k, ulong mine) => first?[k] is { } f && ulong.TryParse((string)f!, System.Globalization.NumberStyles.HexNumber, null, out var v) && v != 0 ? v : mine;
        ulong l0 = From("limit", limit0), t0 = From("turbo", turbo0);
        if (want.ContainsKey("pl1") || want.ContainsKey("pl2"))
        {
            ulong l = l0 & ~(1UL << 63);                             // never the lock: only a restart would open it again
            foreach (var (k, at) in ((string, int)[])[("pl1", 0), ("pl2", 32)])
            {
                if (!want.TryGetValue(k, out var w) || w == Watts(l0, at)) continue;
                if (w is < 5 or > 1000) throw new InvalidOperationException("outside what is allowed");
                // value, and the bits "on" and "may go below the base clock"
                l = l & ~(0x7fffUL << at) | (ulong)(w / unit) << at | 3UL << (at + 15);
            }
            Wr(Limit, l);
            if (Rd(Limit) != l) throw new InvalidOperationException("the power limit is locked by the BIOS");
        }
        if (want.TryGetValue("volt", out var mv))
        {
            if (mv is < -150 or > 50) throw new InvalidOperationException("outside what is allowed");
            int v = (int)Math.Round(mv * 1.024);
            SetOffset(Core, v);
            SetOffset(Cache, v);
        }
        if (ratios && want.TryGetValue("turbo", out var mhz))
        {
            if (mhz is < -1000 or > 500) throw new InvalidOperationException("outside what is allowed");
            var t = BitConverter.ToUInt64(Bytes(t0).Select(b => b is >= 8 and <= 80 ? (byte)Math.Clamp(b + mhz / 100, 8, 80) : b).ToArray());
            Wr(Turbo, t);
            if (Rd(Turbo) != t) throw new InvalidOperationException("the turbo clocks are locked");
        }
    }
}
