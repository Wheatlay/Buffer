// AMD graphics cards through ADLX, AMD's documented tuning interface (amdadlx64.dll, comes with the driver). It is called through its C tables;
// the numbers below are places in those tables, counted in the headers of ADLX 2.0 (ISystem.h, IGPUTuning.h, IGPUManual*Tuning.h).
// What a value means is up to the generation: RX 6000 and 7000 take a highest clock and a voltage, RX 9000 takes both as offsets. The ranges
// tell, and the page shows them as they come. Cards before RX 5000 have a table of states instead of these: only their power limit is offered.
// Not run by us on real hardware.
using System.Runtime.InteropServices;

namespace BufferFans;

sealed unsafe class Radeon : ICard
{
    [StructLayout(LayoutKind.Sequential)] struct Span { public int Min, Max, Step; }
    /// one setting: the interface it belongs to and the places of range, get, set and (newer drivers) the value it came with
    sealed record Item(string Key, string Unit, nint On, int Range, int Get, int Set, nint OnNew, int Def);

    readonly nint gpu, tuning;
    readonly List<Item> items = [];
    readonly Dictionary<string, int> own = [];
    public string Id { get; }
    public string Name { get; }
    public bool Waiver => false;

    static nint F(nint o, int at) => (*(nint**)o)[at];
    static bool Good(int r) => r is 0 or 1 or 2;                     // OK, ALREADY_ENABLED, ALREADY_INITIALIZED
    static int Int(nint o, int at) { int v; int r = ((delegate* unmanaged<nint, int*, int>)F(o, at))(o, &v); return Good(r) ? v : throw new InvalidOperationException($"the driver did not answer (ADLX {r})"); }
    static nint Ptr(nint o, int at) { nint v; return Good(((delegate* unmanaged<nint, nint*, int>)F(o, at))(o, &v)) ? v : 0; }
    static nint As(nint o, string iid) { nint v; fixed (char* p = iid) return o != 0 && Good(((delegate* unmanaged<nint, char*, nint*, int>)F(o, 2))(o, p, &v)) ? v : 0; }
    nint Part(int supported, int get)
    {
        byte ok; nint v;
        return Good(((delegate* unmanaged<nint, nint, byte*, int>)F(tuning, supported))(tuning, gpu, &ok)) && ok != 0 && Good(((delegate* unmanaged<nint, nint, nint*, int>)F(tuning, get))(tuning, gpu, &v)) ? v : 0;
    }

    public static Radeon? Open()
    {
        if (!NativeLibrary.TryLoad(Path.Combine(Environment.SystemDirectory, "amdadlx64.dll"), out var dll) || !NativeLibrary.TryGetExport(dll, "ADLXInitialize", out var init) || !NativeLibrary.TryGetExport(dll, "ADLXQueryFullVersion", out var ver)) return null;
        ulong v; nint sys;
        if (!Good(((delegate* unmanaged<ulong*, int>)ver)(&v)) || !Good(((delegate* unmanaged<ulong, nint*, int>)init)(v, &sys))) return null;
        nint list = Ptr(sys, 1), tune = Ptr(sys, 8);
        if (list == 0 || tune == 0) return null;
        // the separate card with the most memory; graphics inside the processor only if there is nothing else
        nint best = 0; long most = -1;
        uint n = ((delegate* unmanaged<nint, uint>)F(list, 3))(list);
        for (uint i = 0; i < n; i++)
        {
            nint g;
            if (!Good(((delegate* unmanaged<nint, uint, nint*, int>)F(list, 11))(list, i, &g))) continue;
            long score = (uint)Int(g, 11) + (Int(g, 5) == 2 ? 1L << 40 : 0);
            if (score > most) (best, most) = (g, score);
        }
        return best == 0 ? null : new(best, tune);
    }

    Radeon(nint g, nint t)
    {
        (gpu, tuning) = (g, t);
        Name = Marshal.PtrToStringAnsi(Ptr(g, 7)) ?? "Radeon";
        Id = "AMD-" + Int(g, 18).ToString("x");
        nint gfx = Part(8, 14), mem = Part(9, 15), pow = Part(11, 17), g2 = As(gfx, "IADLXManualGraphicsTuning2"), m2 = As(mem, "IADLXManualVRAMTuning2"), p1 = As(pow, "IADLXManualPowerTuning");
        if (p1 != 0) items.Add(new("power", "%", p1, 3, 4, 5, As(pow, "IADLXManualPowerTuning1"), 10));
        if (g2 != 0)
        {
            nint d = As(gfx, "IADLXManualGraphicsTuning2_1");
            items.Add(new("clock", "MHz", g2, 6, 7, 8, d, 13));
            items.Add(new("volt", "mV", g2, 9, 10, 11, d, 14));
        }
        if (m2 != 0) items.Add(new("vram", "MHz", m2, 7, 8, 9, As(mem, "IADLXManualVRAMTuning2_1"), 10));
        foreach (var i in items) own[i.Key] = Own(i);
    }

    /// as it came. An older driver does not tell: then it is what is set when this program first looks.
    static int Own(Item i) { try { if (i.OnNew != 0) return Int(i.OnNew, i.Def); } catch { } return Int(i.On, i.Get); }

    public IEnumerable<Knob> Knobs()
    {
        var all = new List<Knob>();
        foreach (var i in items)
        {
            Span s;
            if (Good(((delegate* unmanaged<nint, Span*, int>)F(i.On, i.Range))(i.On, &s)) && s.Max > s.Min) all.Add(Of(i, s));
        }
        return all;
    }
    Knob Of(Item i, Span s) => new(i.Key, s.Min, own[i.Key], s.Max, Math.Max(1, s.Step), i.Unit, Int(i.On, i.Get));

    public void Set(Dictionary<string, int> want)
    {
        try
        {
            foreach (var k in Knobs().ToArray())
            {
                var i = items.First(x => x.Key == k.Key);
                int to = k.To(want), r;
                if (to == k.Now) continue;
                r = ((delegate* unmanaged<nint, int, int>)F(i.On, i.Set))(i.On, to);
                if (!Good(r)) throw new InvalidOperationException($"{i.Key}: refused by the driver (ADLX {r})");
            }
        }
        catch { Stock(); throw; }
    }

    public void Stock()
    {
        int r = ((delegate* unmanaged<nint, nint, int>)F(tuning, 5))(tuning, gpu);
        if (!Good(r)) Console.Error.WriteLine($"stock: ADLX {r}");
    }
}
