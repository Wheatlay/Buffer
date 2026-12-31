// Is heat holding the clocks down right now? Asked of the hardware itself, never guessed from a temperature alone:
//   NVIDIA: NVML's reasons for a lower clock, 0x20 (driver) and 0x40 (card) = too hot. Not the power limit, which is normal.
//   Intel:  MSR 0x1B1 IA32_PACKAGE_THERM_STATUS, bit 0 = the package is throttling now.
//   AMD:    a Ryzen has no such flag, but its power table holds the temperature it steers at: at that limit it slows down.
// Unknown (other cards, a table that does not look right) = no answer, not "no".
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json.Nodes;
using LibreHardwareMonitor.Hardware;

namespace BufferFans;

static unsafe class Heat
{
    const BindingFlags Any = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
    static bool opened;
    static nint dev;
    static delegate* unmanaged<nint, ulong*, int> reasons;
    static ISensor? tctl;
    static float limit;             // of a Ryzen; 0 = not known
    static IHardware? intel;

    /// Looks for what can be asked; called again whenever the overlay asks for the list of sensors.
    public static void Find(IEnumerable<IHardware> hardware)
    {
        if (!opened) { opened = true; try { OpenNvml(); } catch (Exception e) { Console.Error.WriteLine("nvml: " + e.Message); } }
        (tctl, limit, intel) = (null, 0, null);
        foreach (var h in hardware.Where(h => h.HardwareType == HardwareType.Cpu))
        {
            tctl = h.Sensors.FirstOrDefault(s => s.SensorType == SensorType.Temperature && s.Name.StartsWith("Core (Tctl"));
            try { if (tctl != null) limit = RyzenLimit(h, tctl.Value ?? 0); else if (Package(h) != null) intel = h; } catch { }
        }
    }

    /// "heat/gpu" and "heat/cpu": 1 = throttling, 0 = not, missing = nobody knows
    public static void Read(JsonObject o)
    {
        ulong why;
        if (reasons != null && reasons(dev, &why) == 0) o["heat/gpu"] = (why & 0x60) != 0 ? 1 : 0;
        if (tctl?.Value is float t && t > 0)
        {
            if (limit > 0) o["heat/cpu"] = t >= limit - 0.5f ? 1 : 0;
            else if (t >= 95) o["heat/cpu"] = 1;            // no Ryzen is allowed more
        }
        else if (intel != null) try { if (Package(intel) is ulong v) o["heat/cpu"] = (int)(v & 1); } catch { }
    }

    static void OpenNvml()
    {
        if (!NativeLibrary.TryLoad(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "nvml.dll"), out var m)) return;
        nint F(string n) => NativeLibrary.TryGetExport(m, n, out var p) ? p : 0;
        var (init, count, get, memory, why) = (F("nvmlInit_v2"), F("nvmlDeviceGetCount_v2"), F("nvmlDeviceGetHandleByIndex_v2"), F("nvmlDeviceGetMemoryInfo"), F("nvmlDeviceGetCurrentClocksThrottleReasons"));
        if (init == 0 || count == 0 || get == 0 || memory == 0 || why == 0 || ((delegate* unmanaged<int>)init)() != 0) return;
        uint n = 0;
        if (((delegate* unmanaged<uint*, int>)count)(&n) != 0) return;
        // the card with the most memory, as everywhere else
        ulong best = 0;
        var mem = stackalloc ulong[3];
        for (uint i = 0; i < n; i++)
        {
            nint d;
            if (((delegate* unmanaged<uint, nint*, int>)get)(i, &d) == 0 && ((delegate* unmanaged<nint, ulong*, int>)memory)(d, mem) == 0 && mem[0] > best) { best = mem[0]; dev = d; }
        }
        if (dev != 0) reasons = (delegate* unmanaged<nint, ulong*, int>)why;
    }

    static object? Field(object? o, string name)
    {
        for (var t = o?.GetType(); t != null; t = t.BaseType)
            if (t.GetField(name, Any | BindingFlags.DeclaredOnly) is { } f) return f.GetValue(o);
        return null;
    }

    /// The table has pairs of limit and current value; the place of the temperature's differs between generations, so it only
    /// counts when its value is the temperature measured now.
    static float RyzenLimit(IHardware cpu, float now)
    {
        var smu = Field(cpu, "_smu");
        if (now <= 0 || smu?.GetType().GetMethod("GetPmTable", Any)?.Invoke(smu, null) is not float[] t) return 0;
        foreach (int i in new[] { 4, 10 })
            if (i + 1 < t.Length && t[i] is >= 60 and <= 115 && Math.Abs(t[i + 1] - now) <= 4) return t[i];
        return 0;
    }

    static ulong? Package(IHardware cpu)
    {
        var msr = Field(cpu, "_pawnModule");
        if (msr?.GetType().Name != "IntelMsr") return null;
        object?[] a = [0x1B1u, 0ul];
        return msr.GetType().GetMethod("ReadMsr", Any, [typeof(uint), typeof(ulong).MakeByRefType()])?.Invoke(msr, a) is true ? (ulong)a[1]! : null;
    }
}
