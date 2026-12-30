// The processor's package power limit in watts. LibreHardwareMonitor reads the places it is kept in but publishes no sensor
// for it, so its own (non-public) readers are asked here; a library version without them simply means "unknown".
//   AMD:   the SMU's power table starts with pairs of limit and current value (PPT first). Layouts differ between generations,
//          so a pair only counts when its value agrees with the package power the library measures by other means.
//   Intel: MSR 0x610 (package power limit; PL2 = what it may draw for a while, else PL1), in the units of MSR 0x606.
using System.Reflection;
using LibreHardwareMonitor.Hardware;

namespace BufferFans;

static class CpuLimit
{
    const BindingFlags Any = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

    public static float? Read(IHardware cpu)
    {
        try
        {
            float? w = cpu.HardwareType == HardwareType.Cpu ? Amd(cpu) ?? Intel(cpu) : null;
            // boards that lift the limit write absurd ones (4095 W): a share of that says nothing
            return w is >= 10 and <= 700 ? w : null;
        }
        catch { return null; }
    }

    static object? Field(object? o, string name)
    {
        for (var t = o?.GetType(); t != null; t = t.BaseType)
            if (t.GetField(name, Any | BindingFlags.DeclaredOnly) is { } f) return f.GetValue(o);
        return null;
    }

    static float? Amd(IHardware cpu)
    {
        var smu = Field(cpu, "_smu");
        if (smu?.GetType().GetMethod("GetPmTable", Any)?.Invoke(smu, null) is not float[] t) return null;
        var package = cpu.Sensors.FirstOrDefault(s => s.SensorType == SensorType.Power && s.Name == "Package")?.Value;
        if (package is not float p || p <= 1) return null;
        for (int i = 0; i + 1 < Math.Min(t.Length, 8); i += 2)
            if (t[i] >= t[i + 1] * 0.9f && Math.Abs(t[i + 1] - p) <= 5 + p * 0.25f) return MathF.Round(t[i]);
        return null;
    }

    static float? Intel(IHardware cpu)
    {
        var msr = Field(cpu, "_pawnModule");
        var read = msr?.GetType().GetMethod("ReadMsr", Any, [typeof(uint), typeof(ulong).MakeByRefType()]);
        if (read == null || msr!.GetType().Name != "IntelMsr") return null;
        ulong? Get(uint reg) { object?[] a = [reg, 0ul]; return read.Invoke(msr, a) is true ? (ulong)a[1]! : null; }
        if (Get(0x606) is not ulong unit || Get(0x610) is not ulong lim) return null;
        float per = 1f / (1 << (int)(unit & 0xf));
        float Part(int shift) => (lim >> shift & 0x7fff) * per;
        return Part(32) is >= 10 and <= 700 ? Part(32) : Part(0);
    }
}
