// Ryzen: the Curve Optimizer (a voltage margin per core) and the power limits, by generation. Message numbers: ZenStates-Core (Hardware/Smu/
// Settings) and, for what a notebook chip may draw, RyzenAdj (lib/api.c). The same number means something else on another generation:
// only what is in the table below is ever sent.
// Read and written on a 5800X3D (31.12.2026). The other rows follow those two projects and have not been run by us.
using System.Text.Json.Nodes;
using LibreHardwareMonitor.Hardware;

namespace BufferFans;

sealed class RyzenTune : ICpuTune
{
    /// `Msg, Rsp, Arg`: the mailbox for writing margins and an APU's limits. `Read, Write`: messages for a margin, 0 = none.
    /// `Limits`: messages of the main mailbox for package power, sustained and peak current. `Fuse`: where the chip says which of its cores were
    /// switched off in the factory, `Shift` = at which bit. `Apu`: one die, sustained and peak power instead.
    sealed record Gen(long Msg, long Rsp, uint Read, uint Write, int Lowest, (uint ppt, uint tdc, uint edc)? Limits, uint Fuse, int Shift, uint Ccd, bool Apu = false);
    const string Pci = @"Global\Access_PCI";
    const long Arg = 0x3B109C4, ApuArg = 0x3B10998;

    static Gen? Of(long code) => code switch
    {
        3 => new(0x3B10530, 0x3B1057C, 0, 0, 0, (0x53, 0x54, 0x55), 0, 0, 0),                                                          // Ryzen 3000
        11 => new(0x3B10530, 0x3B1057C, 0x7C, 0x35, -30, (0x53, 0x54, 0x55), 0x30081D98, 0, 0x5D218),                                    // Ryzen 5000
        16 or 28 => new(0x3B10530, 0x3B1057C, 0xD5, 0x35, -50, (0x56, 0x57, 0x58), 0x30081CD0, 0, 0x5D3BC),                              // Ryzen 7000, 7045HX
        17 => new(0x3B10530, 0x3B1057C, 0xD5, 0x35, -50, (0x56, 0x57, 0x58), 0x304A03DC, 0, 0x5D3BC),                                    // Ryzen 9000
        1 or 22 => new(0x3B10528, 0x3B10564, 0, 0, 0, null, 0, 0, 0, true),                                                             // 4000G / U / H, 5000U in part
        13 => new(0x3B10528, 0x3B10564, 0xC3, 0x54, -30, null, 0x5D448, 11, 0, true),                                                   // 5000G / U / H
        10 => new(0x3B10528, 0x3B10578, 0x2F, 0x4B, -30, null, 0, 0, 0, true),                                                          // 6000 / 7035
        23 or 30 => new(0x3B10528, 0x3B10578, 0xE1, 0x4B, -30, null, 0x5D528, 7, 0, true),                                              // 7040, 8000G, 8040
        24 or 25 => new(0x3B10528, 0x3B10578, 0, 0, 0, null, 0, 0, 0, true),                                                            // small cores mixed in, or budget
        31 or 32 or 33 or 34 => new(0x3B10928, 0x3B10978, 0, 0, 0, null, 0, 0, 0, true),                                                // Ryzen AI 300
        _ => null,
    };

    readonly Pawn smu;
    readonly Pawn? smn;
    readonly Gen g;
    readonly int count;
    readonly bool x3d;
    readonly uint[]? cores;                                          // which places on the chip have a core; null = not known, so no margins
    readonly Dictionary<string, int> own = [];
    public string Note = "";

    RyzenTune(Pawn smu, Gen g, IHardware hw)
    {
        (this.smu, this.g, x3d) = (smu, g, hw.Name.Contains("X3D"));
        smn = g.Fuse != 0 ? Pawn.Open("AMDFamily17.bin") : null;
        count = hw.Sensors.Count(s => s.SensorType == SensorType.Clock && s.Name.Contains("Core #") && !s.Name.Contains("Effective"));
        if (g.Read != 0) try { cores = Pawn.Alone(Pci, Places); } catch (Exception e) { Note = e.Message; }
        foreach (var (k, v) in Now()) own[k] = v;
    }

    public static RyzenTune? Open(IHardware cpu)
    {
        try { return Pawn.Open("RyzenSMU.bin") is { } p && Of(p.Do("ioctl_get_code_name", [], 1)[0]) is { } g ? new(p, g, cpu) : null; }
        catch (Exception e) { Console.Error.WriteLine("ryzen: " + e.Message); return null; }
    }

    long Reg(long a) => smu.Do("ioctl_read_smu_register", [a], 1)[0] & 0xffffffff;
    void Reg(long a, long v) => smu.Do("ioctl_write_smu_register", [a, v], 0);
    uint Main(uint msg, uint arg = 0) => (uint)smu.Do("ioctl_send_smu_command", [msg, arg, 0, 0, 0, 0, 0], 6)[0];

    void Send(long msg, uint arg)
    {
        for (int i = 0; Reg(g.Rsp) == 0; i++) if (i > 2000) throw new InvalidOperationException("the processor is busy");
        Reg(g.Rsp, 0);
        for (int i = 0; i < 6; i++) Reg((g.Apu ? ApuArg : Arg) + 4 * i, i == 0 ? arg : 0);
        Reg(g.Msg, msg);
        long r = 0;
        for (int i = 0; i < 20000 && (r = Reg(g.Rsp)) == 0; i++) { }
        if (r != 1) throw new InvalidOperationException($"refused by the processor (0x{r:x})");
    }

    /// The chip has places for 8 cores per die and a 6-core model has two empty ones, not always the last two: the fuses tell which. Only
    /// believed when it comes to the number of cores Windows sees.
    uint[]? Places()
    {
        uint Smn(uint a) => (uint)smn!.Do("ioctl_read_smn", [a], 1)[0];
        var dies = new List<uint> { 0 };
        if (g.Ccd != 0 && smn != null)
        {
            uint there = Smn(g.Ccd), off = Smn(g.Ccd + 4), down = there >> 30 | (off & 0x3f) << 2;
            uint on = g.Ccd == 0x5D218 ? ~down & 0xff : there >> 22 & 3 & ~down;
            dies = Enumerable.Range(0, 8).Select(i => (uint)i).Where(i => (on >> (int)i & 1) == 1).ToList();
        }
        if (g.Fuse != 0 && smn != null)
        {
            var found = dies.SelectMany(d => { uint gone = Smn(g.Fuse + (d << 25)) >> g.Shift & 0xff; return Enumerable.Range(0, 8).Where(c => (gone >> c & 1) == 0).Select(c => d << 28 | (uint)c << 20); }).ToArray();
            if (found.Length == count) return found;
        }
        // all places taken: there is nothing to find out
        if (count == 8 || count == 16 && !g.Apu) return Enumerable.Range(0, count).Select(i => (uint)(i / 8) << 28 | (uint)(i % 8) << 20).ToArray();
        Note = "cores";
        return null;
    }

    int Margin(uint core) => unchecked((int)Main(g.Read, g.Apu ? core >> 20 & 0xf : core));

    public (int, int) Range => (g.Lowest, 10);        // above 0 only as much as steadies a weak core
    public int[]? Margins()
    {
        if (cores == null) return null;
        var m = Pawn.Alone(Pci, () => cores.Select(Margin).ToArray());
        return m.All(v => v is >= -100 and <= 100) ? m : null;       // not what it should be: leave it alone
    }

    /// Limits as the processor's own table has them. Only places we are sure of: a desktop Ryzen 3000 / 5000 and every APU.
    Dictionary<string, int> Now()
    {
        var r = new Dictionary<string, int>();
        try
        {
            if (!g.Apu && g.Limits is { } l && l.ppt == 0x56)
            {
                // Ryzen 7000 and 9000 tell what they were made for
                foreach (var (k, m) in ((string, uint)[])[("ppt", 0xD9), ("tdc", 0xDB), ("edc", 0xDC)])
                    try { int v = (int)(Pawn.Alone(Pci, () => Main(m)) / 1000); if (v is > 10 and < 1000) r[k] = set.GetValueOrDefault(k, v); } catch { }
                return r;
            }
            var t = Table(16);
            foreach (var (k, i) in g.Apu ? ((string, int)[])[("pl1", 0), ("pl2", 2)] : [("ppt", 0), ("tdc", 2), ("edc", 8)])
                if (t[i] is > 3 and < 1000) r[k] = (int)MathF.Round(t[i]);
        }
        catch (Exception e) { Note = e.Message; }
        return r;
    }
    /// the first numbers of the table the processor keeps about itself
    float[] Table(int n)
    {
        var raw = Pawn.Alone(Pci, () => { smu.Do("ioctl_resolve_pm_table", [], 2); smu.Do("ioctl_update_pm_table", [], 0); return smu.Do("ioctl_read_pm_table", [], n / 2); });
        var t = new float[n];
        Buffer.BlockCopy(raw, 0, t, 0, n * 4);
        return t;
    }

    JsonObject? near, mem; long nearAt, memAt = -60000; Pawn? bus; bool busTried;

    /// How close it is to each of its limits, and how its memory runs: added to the live readings, once a second at most.
    public void Watch(JsonObject to)
    {
        long t0 = Environment.TickCount64;
        if (t0 - nearAt >= 950)
        {
            nearAt = t0;
            near = null;
            try
            {
                var t = Table(80);
                // timings do not change while the PC runs; the clocks do
                if (mem == null && t0 - memAt >= 30000) { memAt = t0; mem = Timings(); }
                if (mem != null) Clocks(mem, t);
                // only where the places in the table are known: each limit is followed by its value now
                if (g.Apu || g.Limits is { ppt: 0x53 })
                {
                    var o = new JsonObject();
                    foreach (var (k, i) in g.Apu ? ((string, int)[])[("pl1", 0), ("pl2", 2)] : [("ppt", 0), ("tdc", 2), ("edc", 8)])
                        if (t[i] is > 3 and < 1000 && t[i + 1] >= 0 && t[i + 1] <= t[i] * 1.5f) o[k] = new JsonArray(MathF.Round(t[i + 1], 1), MathF.Round(t[i]));
                    if (o.Count > 0) near = o;
                }
            }
            catch (Exception e) { Note = e.Message; }
        }
        if (near != null) to["limits"] = near.DeepClone();
        if (mem != null) to["mem"] = mem.DeepClone();
    }

    /// What the memory controller was set to while the PC started. Registers: ZenTimings (irusanov), the same from Ryzen 1000 on for
    /// DDR4 and from 7000 on for DDR5; anything else, or numbers no memory has, is no answer.
    JsonObject? Timings()
    {
        if (!busTried) { busTried = true; bus = smn ?? Pawn.Open("AMDFamily17.bin"); }
        if (bus == null) return null;
        return Pawn.Alone(Pci, () =>
        {
            uint R(uint a) => (uint)bus.Do("ioctl_read_smn", [a], 1)[0];
            // the first channel with a stick in it
            for (uint ch = 0; ch < 8; ch++)
            {
                uint at = ch << 20 | 0x50000;
                if (((R(at) | R(at + 4) | R(at + 8) | R(at + 12)) & 1) == 0) continue;
                uint type = R(at + 0x100) & 7, set = R(at + 0x200), a = R(at + 0x204), b = R(at + 0x208);
                if (type > 1) return null;
                bool d5 = type == 1;
                double clock = d5 ? (set & 0xffff) / 100.0 * 100 : (set & 0x7f) / 3.0 * 100;
                int cl = (int)(a & 0x3f), ras = (int)(a >> 8 & 0x7f), rcd = (int)(a >> 16 & 0x3f), rp = (int)(b >> 16 & 0x3f);
                if (cl is < 5 or > 63 || rcd < 5 || rp < 5 || ras < 10 || clock is < 400 or > 6000) return null;
                bool two = (set >> (d5 ? 17 : 10) & 1) == 1, gear = (set >> (d5 ? 18 : 11) & 1) == 1;
                return new JsonObject { ["ddr"] = d5 ? 5 : 4, ["cl"] = cl, ["rcd"] = rcd, ["rp"] = rp, ["ras"] = ras, ["rate"] = gear ? "GDM" : two ? "2T" : "1T", ["mclk"] = (int)Math.Round(clock) };
            }
            return null;
        });
    }

    /// Infinity Fabric and memory controller, from the table. Its layout differs, so a place only counts when the memory clock beside it is
    /// the one the memory controller itself reports.
    static void Clocks(JsonObject mem, float[] t)
    {
        float want = (int)mem["mclk"]!;
        mem.Remove("fclk"); mem.Remove("uclk"); mem.Remove("at");
        foreach (var (f, u, m) in new[] { (48, 50, 51), (48, 50, 52), (70, 74, 78) })
            if (Math.Abs(t[m] - want) <= want * 0.02f && t[f] is > 200 and < 4000 && t[u] is > 200 and < 6000) { mem["fclk"] = (int)MathF.Round(t[f]); mem["uclk"] = (int)MathF.Round(t[u]); return; }
        // another layout: where that clock stands in it, for a report
        mem["at"] = new JsonArray(Enumerable.Range(0, t.Length).Where(i => Math.Abs(t[i] - want) <= want * 0.02f).Select(i => (JsonNode)JsonValue.Create(i)!).ToArray());
    }

    readonly Dictionary<string, int> set = [];                       // what a Ryzen 7000 / 9000 was told: it does not say what it has

    public IEnumerable<Knob> Knobs()
    {
        var now = Now();
        foreach (var (k, v) in now)
        {
            int o = own.GetValueOrDefault(k, v);
            // a processor with stacked cache takes nothing above its own limits
            int lo = g.Apu ? Math.Min(6, o) : (int)(o * 0.4), hi = x3d ? o : (int)(o * 1.4);
            yield return new(k, lo, o, hi, 1, k is "tdc" or "edc" ? "A" : "W", v);
        }
    }

    public JsonObject? First() => null;

    public void Set(int[]? m, Dictionary<string, int> want, JsonObject? first)
    {
        if (m != null)
        {
            if (cores == null || m.Length != cores.Length) throw new InvalidOperationException("another number of cores");
            if (m.Any(v => v < g.Lowest || v > 10)) throw new InvalidOperationException("outside what is allowed");
            Pawn.Alone(Pci, () =>
            {
                for (int i = 0; i < m.Length; i++) Send(g.Write, cores[i] | (uint)(m[i] & 0xffff));
                for (int i = 0; i < m.Length; i++) if (Margin(cores[i]) != m[i]) throw new InvalidOperationException("the processor kept its own margin");
                return 0;
            });
        }
        foreach (var (k, v) in want.Where(w => own.ContainsKey(w.Key)))
        {
            if (v < 3 || v > Math.Max(own[k] * 2, 400)) throw new InvalidOperationException("outside what is allowed");
            Pawn.Alone(Pci, () =>
            {
                if (g.Apu) { if (k == "pl1") { Send(0x14, (uint)v * 1000); Send(0x16, (uint)v * 1000); } else Send(0x15, (uint)v * 1000); }
                else Main(k == "ppt" ? g.Limits!.Value.ppt : k == "tdc" ? g.Limits!.Value.tdc : g.Limits!.Value.edc, (uint)v * 1000);
                return 0;
            });
            set[k] = v;
        }
        // the table is written about once a millisecond, a notebook's firmware may take its time
        for (int i = 0; ; i++)
        {
            var now = Now();
            var off = want.Where(w => now.TryGetValue(w.Key, out var n) && Math.Abs(n - w.Value) > 1).ToArray();
            if (off.Length == 0) return;
            if (i == 4) throw new InvalidOperationException($"the processor kept its own limit: {off[0].Key.ToUpperInvariant()} {now[off[0].Key]}");
            Thread.Sleep(50);
        }
    }
}
