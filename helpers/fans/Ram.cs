// What the memory sticks say about themselves in the small chip each of them carries (SPD): who made the memory chips on it, and
// when the stick was built. Windows and the BIOS do not know the first one. Read once, on request, and only read: on DDR4 the
// single thing sent to a stick is which half of its chip to show (JEDEC's page select).
// RAMSPDToolkit (MPL-2.0) comes with LibreHardwareMonitorLib, which also brings it to the PawnIO driver. Both take the lock
// "Access_SMBUS.HTP.Method", as OpenRGB does, so the lights of the sticks and this do not talk over each other.
using System.Reflection;
using System.Text.Json.Nodes;
using LibreHardwareMonitor.Hardware;
using RAMSPDToolkit.I2CSMBus;
using RAMSPDToolkit.SPD;
using RAMSPDToolkit.SPD.Enums;
using RAMSPDToolkit.SPD.Interop.Shared;
using RAMSPDToolkit.Windows.Driver;
using RAMSPDToolkit.Windows.Driver.Interfaces;

namespace BufferFans;

static class Ram
{
    static JsonArray? known;

    /// [{at, chips, made, part}], `at` = the place on the bus, in the order of the slots
    public static JsonArray Sticks()
    {
        if (known != null) return (JsonArray)known.DeepClone();
        var a = new JsonArray();
        // The library has the piece that connects the toolkit to the PawnIO driver, but only for itself. Never open and close a second
        // `Computer` for it: closing one closes the locks all of them share, and the fans' sensors fail from then on (31.12.2026).
        if (DriverManager.Driver is not { IsOpen: true })
        {
            var t = typeof(Computer).Assembly.GetType("LibreHardwareMonitor.RAMSPDToolkitDriver") ?? throw new InvalidOperationException("no way to the memory");
            DriverManager.Driver = (IDriver)Activator.CreateInstance(t, BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic, null, null, null)!;
            SMBusManager.UseWMI = false;
        }
        if (!DriverManager.LoadDriver()) throw new InvalidOperationException("the driver does not answer");
        {
            if (SMBusManager.RegisteredSMBuses.Count == 0) SMBusManager.DetectSMBuses();
            foreach (var bus in SMBusManager.RegisteredSMBuses.ToArray())
                for (byte at = SPDConstants.SPD_BEGIN; at <= SPDConstants.SPD_END; at++)
                    try
                    {
                        if (new SPDDetector(bus, at).Accessor is not { } s) continue;
                        var o = new JsonObject { ["at"] = at - SPDConstants.SPD_BEGIN };
                        if (s.ChangePage(PageData.ModulePartNumber)) o["part"] = Text(s.ModulePartNumber());
                        if (s.ChangePage(PageData.DRAMManufacturerCode)) o["chips"] = Text(s.GetDRAMManufacturerString());
                        if (s.ChangePage(PageData.ModuleManufacturingDate) && s.ModuleManufacturingDate() is { Year: >= 2010 and <= 2060 } d) o["made"] = d.ToString("MM.yyyy");
                        s.ChangePage(PageData.ThermalData);          // back to the first half, where others expect it
                        a.Add(o);
                    }
                    catch (Exception e) { Console.Error.WriteLine($"stick {at}: {e.Message}"); }
        }
        known = a;
        return (JsonArray)a.DeepClone();
    }

    static string Text(string? s) => new string((s ?? "").Where(c => c is >= ' ' and < (char)127).ToArray()).Trim();
}
