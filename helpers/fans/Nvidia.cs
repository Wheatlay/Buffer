// The graphics card's clocks, voltage curve and power limit.
//   NVML (documented): power limit, clock cap ("locked clocks"), memory offset, live values.
//   NVAPI (the curve's calls are not documented; the same ones every tuning program uses): the voltage / frequency curve, one
//   offset per point. Sizes and offsets were checked by reading and writing an RTX 3090 (driver 621.47, 31.12.2026): a card
//   whose curve does not look like one (Curve()) gets only what NVML offers.
// The driver counts in steps of 15 MHz. An offset set through NVML and the points of the curve are the same thing.
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;

namespace BufferFans;

sealed unsafe class Nvidia
{
    const int Step = 15, MaxPoints = 255;
    [StructLayout(LayoutKind.Sequential)] struct Offsets { public uint Version, Type, PState; public int Mhz, Min, Max; }

    readonly nint nvml, dev, gpu;
    readonly delegate* unmanaged<uint, nint> query;
    readonly byte[] mask = new byte[32];
    readonly int points;            // of the core; the list goes on with the memory's
    int cap;                        // the driver does not tell what the clock is capped at
    readonly int powMin, powMax, powStock;
    readonly bool curve;

    nint F(string n) => NativeLibrary.TryGetExport(nvml, n, out var p) ? p : 0;
    static void Ok(int r, string what) { if (r != 0) throw new InvalidOperationException($"{what} (NVML {r})"); }

    public static Nvidia? Open()
    {
        var sys = Environment.GetFolderPath(Environment.SpecialFolder.System);
        return NativeLibrary.TryLoad(Path.Combine(sys, "nvml.dll"), out var m) && NativeLibrary.TryLoad(Path.Combine(sys, "nvapi64.dll"), out var a) ? new Nvidia(m, a) : null;
    }

    Nvidia(nint nvmlDll, nint nvapi)
    {
        nvml = nvmlDll;
        Ok(((delegate* unmanaged<int>)F("nvmlInit_v2"))(), "init");
        uint n = 0;
        Ok(((delegate* unmanaged<uint*, int>)F("nvmlDeviceGetCount_v2"))(&n), "count");
        // the card with the most memory is the one games run on
        ulong best = 0;
        for (uint i = 0; i < n; i++)
        {
            nint d; var mem = stackalloc ulong[3];
            if (((delegate* unmanaged<uint, nint*, int>)F("nvmlDeviceGetHandleByIndex_v2"))(i, &d) == 0 && ((delegate* unmanaged<nint, ulong*, int>)F("nvmlDeviceGetMemoryInfo"))(d, mem) == 0 && mem[0] > best) { best = mem[0]; dev = d; }
        }
        if (dev == 0) throw new InvalidOperationException("no card");
        uint lo, hi, def;
        if (((delegate* unmanaged<nint, uint*, uint*, int>)F("nvmlDeviceGetPowerManagementLimitConstraints"))(dev, &lo, &hi) == 0 && ((delegate* unmanaged<nint, uint*, int>)F("nvmlDeviceGetPowerManagementDefaultLimit"))(dev, &def) == 0)
            (powMin, powMax, powStock) = ((int)lo / 1000, (int)hi / 1000, (int)def / 1000);

        query = (delegate* unmanaged<uint, nint>)NativeLibrary.GetExport(nvapi, "nvapi_QueryInterface");
        if (((delegate* unmanaged<int>)query(0x0150e828))() != 0) return;
        var list = stackalloc nint[64]; uint cards = 0;
        if (((delegate* unmanaged<nint*, uint*, int>)query(0xe5ac921f))(list, &cards) != 0) return;
        // both libraries must talk about the same card
        uint bus = Bus();
        var busOf = (delegate* unmanaged<nint, uint*, int>)query(0x1be0b8e5);
        for (int i = 0; i < cards && busOf != null; i++) { uint b; if (busOf(list[i], &b) == 0 && b == bus) gpu = list[i]; }
        if (gpu == 0) return;
        var info = Block(0x507b4b59, 0x182c, new byte[32]);
        if (info == null) return;
        Array.Copy(info, 4, mask, 0, 32);
        // entries of the info block: 24 bytes from 68 on, the first number is 0 for a point of the core
        while (points < MaxPoints && (mask[points / 8] >> (points % 8) & 1) == 1 && BitConverter.ToInt32(info, 68 + 24 * points) == 0) points++;
        var c = points >= 20 ? Curve() : null;
        curve = c != null && Deltas() != null && Enumerable.Range(1, points - 1).All(i => c[i].mv >= c[i - 1].mv) && c.All(p => p.mv is >= 300 and <= 1500 && p.mhz is >= 100 and <= 5000);
    }

    uint Bus()
    {
        // nvmlPciInfo_t: char legacy[16], domain, bus, device, ids, char busId[32]
        var b = stackalloc byte[128];
        Ok(((delegate* unmanaged<nint, byte*, int>)F("nvmlDeviceGetPciInfo_v3"))(dev, b), "pci");
        return *(uint*)(b + 20);
    }

    byte[]? Block(uint id, int size, byte[] m)
    {
        var f = (delegate* unmanaged<nint, byte*, int>)query(id);
        if (f == null) return null;
        var b = new byte[size];
        BitConverter.TryWriteBytes(b, (uint)size | 1u << 16);
        m.CopyTo(b, 4);
        fixed (byte* p = b) return f(gpu, p) == 0 ? b : null;
    }

    (int mv, int mhz)[]? Curve()
    {
        var b = Block(0x21537ad4, 0x1c28, mask);
        return b == null ? null : Enumerable.Range(0, points).Select(i => (BitConverter.ToInt32(b, 68 + 28 * i + 8) / 1000, BitConverter.ToInt32(b, 68 + 28 * i + 4) / 1000)).ToArray();
    }

    int[]? Deltas()
    {
        var b = Block(0x23f1b133, 0x2420, mask);
        return b == null ? null : Enumerable.Range(0, points).Select(i => BitConverter.ToInt32(b, 68 + 36 * i + 20) / 1000).ToArray();
    }

    void SetDeltas(int[] mhz)
    {
        var f = (delegate* unmanaged<nint, byte*, int>)query(0x0733e009);
        if (f == null) throw new InvalidOperationException("the driver has no curve");
        var b = new byte[0x2420];
        BitConverter.TryWriteBytes(b, 0x2420u | 1u << 16);
        for (int i = 0; i < points; i++)
        {
            b[4 + i / 8] |= (byte)(1 << (i % 8));                     // only the core's points, never the memory's
            BitConverter.TryWriteBytes(b.AsSpan(68 + 36 * i + 20), mhz[i] * 1000);
        }
        fixed (byte* p = b) { int r = f(gpu, p); if (r != 0) throw new InvalidOperationException($"the curve was refused (NVAPI {r})"); }
    }

    Offsets? Offset(uint type)
    {
        var f = (delegate* unmanaged<nint, Offsets*, int>)F("nvmlDeviceGetClockOffsets");
        var o = new Offsets { Version = (uint)sizeof(Offsets) | 1u << 24, Type = type };
        return f != null && f(dev, &o) == 0 ? o : null;
    }

    void SetOffset(uint type, int mhz)
    {
        if (Offset(type) is not { } now) { if (mhz == 0) return; throw new InvalidOperationException("the driver has no offsets"); }
        var o = new Offsets { Version = now.Version, Type = type, Mhz = Math.Clamp(mhz, now.Min, now.Max) };
        Ok(((delegate* unmanaged<nint, Offsets*, int>)F("nvmlDeviceSetClockOffsets"))(dev, &o), "offset");
    }

    uint U(string name, uint arg)
    {
        uint v; var f = (delegate* unmanaged<nint, uint, uint*, int>)F(name);
        return f != null && f(dev, arg, &v) == 0 ? v : 0;
    }

    uint U(string name)
    {
        uint v; var f = (delegate* unmanaged<nint, uint*, int>)F(name);
        return f != null && f(dev, &v) == 0 ? v : 0;
    }

    static int Snap(int mhz) => (int)Math.Round(mhz / (double)Step) * Step;
    static JsonArray Arr(IEnumerable<int> v) => new(v.Select(x => (JsonNode)JsonValue.Create(x)!).ToArray());

    /// All of it at once, always from a known state. If one part is refused the card goes back to stock.
    public void Apply(int? power, int? capMhz, int mem, int[] deltas)
    {
        if (deltas.Length != (curve ? points : 1)) throw new InvalidOperationException("another curve");
        var range = Offset(0);
        int lo = Math.Max(range?.Min ?? 0, -1000), hi = Math.Min(range?.Max ?? 0, 1000);
        var d = deltas.Select(x => Math.Clamp(Snap(x), lo, hi)).ToArray();
        try
        {
            if (powMax > 0) Ok(((delegate* unmanaged<nint, uint, int>)F("nvmlDeviceSetPowerManagementLimit"))(dev, (uint)Math.Clamp(power ?? powStock, powMin, powMax) * 1000), "power limit");
            // a lower cap first: the card must not run through the new curve's fastest points on the way
            if (capMhz is int c) Cap(c);
            // the memory first: NVML writes the whole table again with its own core offset, which wipes the curve
            SetOffset(2, mem);
            if (curve) SetDeltas(d); else SetOffset(0, d[0]);
            if (capMhz is null) Uncap();
        }
        catch { Stock(); throw; }
    }

    void Cap(int mhz)
    {
        uint top = U("nvmlDeviceGetMaxClockInfo", 0);
        int to = Math.Clamp(Snap(mhz), 300, top > 300 ? (int)top + 1000 : 5000);
        Ok(((delegate* unmanaged<nint, uint, uint, int>)F("nvmlDeviceSetGpuLockedClocks"))(dev, 210, (uint)to), "clock cap");
        cap = to;
    }

    void Uncap()
    {
        var f = (delegate* unmanaged<nint, int>)F("nvmlDeviceResetGpuLockedClocks");
        if (f != null) f(dev);
        cap = 0;
    }

    public void Stock()
    {
        // each on its own: one that fails must not keep the others from going back; faster points go before the cap
        void Try(Action a) { try { a(); } catch (Exception e) { Console.Error.WriteLine("stock: " + e.Message); } }
        if (curve) Try(() => SetDeltas(new int[points]));
        Try(() => SetOffset(0, 0));
        Try(() => SetOffset(2, 0));
        Try(Uncap);
        if (powMax > 0) Try(() => Ok(((delegate* unmanaged<nint, uint, int>)F("nvmlDeviceSetPowerManagementLimit"))(dev, (uint)powStock * 1000), "power limit"));
    }

    /// What the driver says is set now.
    public JsonObject State() => new()
    {
        ["power"] = (int)U("nvmlDeviceGetPowerManagementLimit") / 1000, ["cap"] = cap, ["mem"] = Offset(2)?.Mhz ?? 0,
        ["deltas"] = Arr(curve ? Deltas() ?? [] : [Offset(0)?.Mhz ?? 0]),
    };

    public JsonObject Info()
    {
        var name = stackalloc byte[96]; var id = stackalloc byte[96]; var drv = stackalloc byte[96];
        ((delegate* unmanaged<nint, byte*, uint, int>)F("nvmlDeviceGetName"))(dev, name, 96);
        ((delegate* unmanaged<nint, byte*, uint, int>)F("nvmlDeviceGetUUID"))(dev, id, 96);
        ((delegate* unmanaged<byte*, uint, int>)F("nvmlSystemGetDriverVersion"))(drv, 96);
        static string S(byte* p) => Encoding.ASCII.GetString(MemoryMarshal.CreateReadOnlySpanFromNullTerminated(p));
        var core = Offset(0); var mem = Offset(2);
        var o = new JsonObject
        {
            ["id"] = S(id), ["name"] = S(name), ["driver"] = S(drv), ["power"] = Arr([powMin, powStock, powMax]),
            ["core"] = Arr([Math.Max(core?.Min ?? 0, -1000), Math.Min(core?.Max ?? 0, 1000)]), ["memory"] = Arr([mem?.Min ?? 0, mem?.Max ?? 0]),
            ["top"] = (int)U("nvmlDeviceGetMaxClockInfo", 0), ["state"] = State(),
        };
        if (curve && Curve() is { } c && Deltas() is { } d)
            // the card's own curve: what is measured now without what was added (it moves by a step or two with the temperature)
            o["curve"] = new JsonArray(c.Select((p, i) => (JsonNode)Arr([p.mv, p.mhz - (int)Math.Floor(d[i] / (double)Step) * Step])).ToArray());
        return o;
    }

    public JsonObject Read()
    {
        var o = new JsonObject
        {
            ["mhz"] = (int)U("nvmlDeviceGetClockInfo", 0), ["mem"] = (int)U("nvmlDeviceGetClockInfo", 2), ["w"] = Math.Round(U("nvmlDeviceGetPowerUsage") / 1000.0, 1),
            ["temp"] = (int)U("nvmlDeviceGetTemperature", 0), ["fan"] = (int)U("nvmlDeviceGetFanSpeed"), ["state"] = State(),
        };
        uint* use = stackalloc uint[2];
        if (((delegate* unmanaged<nint, uint*, int>)F("nvmlDeviceGetUtilizationRates"))(dev, use) == 0) o["load"] = (int)use[0];
        ulong why; var f = (delegate* unmanaged<nint, ulong*, int>)F("nvmlDeviceGetCurrentClocksThrottleReasons");
        // what holds the clock down: 4 power limit, 0x20 / 0x40 heat, 8 / 0x80 emergency brake
        if (f != null && f(dev, &why) == 0) o["why"] = (why & 0xe8) != 0 ? "heat" : (why & 4) != 0 ? "power" : "";
        if (gpu != 0 && Block(0x465f9bcf, 0x4c, []) is { } v) o["mv"] = BitConverter.ToInt32(v, 40) / 1000;
        return o;
    }
}
