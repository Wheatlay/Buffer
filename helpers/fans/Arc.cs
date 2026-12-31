// Intel graphics cards through IGCL, Intel's documented control library (ControlLib.dll, comes with the driver): igcl_api.h, the "V2" calls, whose
// units the driver tells. Sizes and places below are those of that header's structures. Intel wants the user to agree to the risk before
// anything can be set (ctlOverclockWaiverSet): the page asks, once.
// Not run by us on real hardware.
using System.Runtime.InteropServices;
using System.Text;

namespace BufferFans;

sealed unsafe class Arc : ICard
{
    /// `At` = place in ctl_oc_properties_t; `Scale` = how many of ours make one of the driver's
    sealed record Item(string Key, string Call, int At, string Unit, double Scale);

    readonly nint dll, dev;
    readonly List<Item> items = [];
    public string Id { get; }
    public string Name { get; }
    public bool Waiver => true;

    nint F(string n) => NativeLibrary.TryGetExport(dll, n, out var p) ? p : 0;

    public static Arc? Open()
    {
        if (!NativeLibrary.TryLoad(Path.Combine(Environment.SystemDirectory, "ControlLib.dll"), out var dll)) return null;
        nint Fn(string n) => NativeLibrary.TryGetExport(dll, n, out var p) ? p : 0;
        if (Fn("ctlInit") == 0 || Fn("ctlOverclockGpuFrequencyOffsetSetV2") == 0) return null;
        // ctl_init_args_t: size, version, our version 1.1, flags, theirs, 16 bytes of identity
        var a = stackalloc byte[36]; new Span<byte>(a, 36).Clear();
        *(uint*)a = 36; *(uint*)(a + 8) = 1 << 16 | 1;
        nint api;
        if (((delegate* unmanaged<byte*, nint*, int>)Fn("ctlInit"))(a, &api) != 0) return null;
        uint n = 0; var list = (delegate* unmanaged<nint, uint*, nint*, int>)Fn("ctlEnumerateDevices");
        if (list(api, &n, null) != 0 || n == 0) return null;
        var devs = new nint[n];
        fixed (nint* d = devs) if (list(api, &n, d) != 0) return null;
        // a separate card before the graphics inside the processor
        return devs.Select(d => { try { return new Arc(dll, d); } catch (Exception e) { Console.Error.WriteLine("arc: " + e.Message); return null; } }).Where(x => x != null).OrderBy(x => x!.inside).FirstOrDefault();
    }

    readonly bool inside;

    Arc(nint dll, nint dev)
    {
        (this.dll, this.dev) = (dll, dev);
        // ctl_device_adapter_properties_t: the name at 88, flags at 188 (bit 0 = inside the processor), PCI ids at 64
        var p = stackalloc byte[512]; long luid = 0; new Span<byte>(p, 512).Clear();
        *(uint*)p = 320; p[4] = 2; *(nint*)(p + 8) = (nint)(&luid); *(uint*)(p + 16) = 8;
        Check(((delegate* unmanaged<nint, byte*, int>)F("ctlGetDeviceProperties"))(dev, p), "properties");
        Name = Encoding.ASCII.GetString(p + 88, 100).Split('\0')[0];
        inside = (*(uint*)(p + 188) & 1) != 0;
        Id = $"INTEL-{*(uint*)(p + 68):x}-{*(uint*)(p + 72):x}";
        var o = Properties();
        if (o[5] == 0) return;
        foreach (var (k, call, at) in ((string, string, int)[])[("power", "PowerLimit", 200), ("clock", "GpuFrequencyOffset", 8), ("volt", "GpuMaxVoltageOffset", 56), ("vram", "VramMemSpeedLimit", 296), ("temp", "TemperatureLimit", 248)])
        {
            if (o[at] == 0 || F($"ctlOverclock{call}SetV2") == 0) continue;
            (string unit, double scale) = BitConverter.ToInt32(o, at + 4) switch { 0 => ("MHz", 1.0), 1 => ("MT/s", 1000), 2 => ("MT/s", 1), 3 => ("mV", 1000), 4 => ("W", 1), 5 => ("°C", 1), 10 => ("W", 0.001), 11 => ("%", 1), 12 => ("MT/s", 1000), _ => ("", 0) };
            if (scale > 0) items.Add(new(k, call, at, unit, scale));
        }
    }

    static void Check(int r, string what) { if (r != 0) throw new InvalidOperationException(r is 0x40000024 or 0x40000025 or 0x44000007 ? $"{what}: only after a restart of the PC" : $"{what}: refused by the driver (0x{r:x})"); }

    byte[] Properties()
    {
        // ctl_oc_properties_t, version 1: 8 + 9 blocks of 48 bytes (three flags, unit, then lowest, highest, step, default, reference)
        var o = new byte[440];
        o[0] = 0xB8; o[1] = 1; o[4] = 1;
        fixed (byte* p = o) Check(((delegate* unmanaged<nint, byte*, int>)F("ctlOverclockGetProperties"))(dev, p), "overclocking");
        return o;
    }

    double Get(Item i) { double v; Check(((delegate* unmanaged<nint, double*, int>)F($"ctlOverclock{i.Call}GetV2"))(dev, &v), i.Key); return v; }

    public IEnumerable<Knob> Knobs()
    {
        if (items.Count == 0) yield break;
        var o = Properties();
        foreach (var i in items)
        {
            int V(int at) => (int)Math.Round(BitConverter.ToDouble(o, i.At + at) * i.Scale);
            if (V(16) > V(8)) yield return new(i.Key, V(8), V(32), V(16), Math.Max(1, V(24)), i.Unit, (int)Math.Round(Get(i) * i.Scale));
        }
    }

    public void Set(Dictionary<string, int> want)
    {
        Check(((delegate* unmanaged<nint, int>)F("ctlOverclockWaiverSet"))(dev), "waiver");
        try
        {
            foreach (var k in Knobs().ToArray())
            {
                int to = k.To(want);
                if (to == k.Now) continue;
                var i = items.First(x => x.Key == k.Key);
                Check(((delegate* unmanaged<nint, double, int>)F($"ctlOverclock{i.Call}SetV2"))(dev, to / i.Scale), i.Key);
            }
        }
        catch { Stock(); throw; }
    }

    public void Stock()
    {
        int r = ((delegate* unmanaged<nint, int>)F("ctlOverclockResetToDefault"))(dev);
        if (r != 0) Console.Error.WriteLine($"stock: IGCL 0x{r:x}");
        // the call above leaves the memory's speed out
        try { if (Knobs().FirstOrDefault(k => k.Key == "vram") is { } v && v.Now != v.Own) { var i = items.First(x => x.Key == "vram"); Check(((delegate* unmanaged<nint, double, int>)F($"ctlOverclock{i.Call}SetV2"))(dev, v.Own / i.Scale), i.Key); } } catch (Exception e) { Console.Error.WriteLine("stock: " + e.Message); }
    }
}
