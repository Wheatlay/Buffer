// The third pipe, "<pipe>-tune": clocks, voltage and power of the graphics card and the processor.
//   {"cmd":"info"} {"cmd":"read"} {"cmd":"gpu-stock"} {"cmd":"cpu-read"} {"cmd":"leave"}
//   {"cmd":"gpu","power":300,"cap":1600,"mem":0,"deltas":[..MHz per point..]}      an NVIDIA card (Nvidia.cs)
//   {"cmd":"gpu","set":{"volt":1050,"power":10}}                                    any other: values for the "knobs" it listed (Knob.cs)
//   {"cmd":"cpu","co":[-20,..],"set":{"ppt":120},"first":{..}}
// `info` says what each part can do; the recorder and the page know no makers.
// Whoever opens the pipe is an ordinary program, this one is elevated: every value is checked HERE against what the driver
// allows (graphics card) or fixed limits (processor), and nothing but these few settings can be reached.
// Nothing written here survives a restart of the PC (AMD's driver may keep a card's settings: the recorder takes them back on the way out).
using System.Text.Json.Nodes;
using LibreHardwareMonitor.Hardware;

namespace BufferFans;

static partial class Program
{
    static volatile bool TuneOn;
    static Nvidia? Card;
    static ICard? Other;
    static ICpuTune? CpuTune;
    static bool CardTried, CpuTried;

    static void TunePipe(string name, string sid)
    {
        while (!Quit)
        {
            try
            {
                using var s = Create(name, sid);
                s.WaitForConnection();
                TuneOn = true;
                Serve(s, HandleTune);
            }
            catch (Exception e) { Console.Error.WriteLine("tune pipe: " + e.Message); Thread.Sleep(500); }
            finally { TuneOn = false; LastClient = Environment.TickCount64; }
        }
    }

    static T? Try<T>(string what, Func<T?> f) where T : class { try { return f(); } catch (Exception e) { Console.Error.WriteLine($"{what}: {e.Message}"); return null; } }

    /// The card games run on: an NVIDIA one, else AMD, else Intel. In a notebook the others are the graphics inside the processor.
    static void FindCard()
    {
        if (CardTried) return;
        CardTried = true;
        Card = Try("nvidia", Nvidia.Open);
        if (Card == null) Other = Try<ICard>("radeon", Radeon.Open) ?? Try<ICard>("arc", Arc.Open);
    }

    static ICpuTune? Smu()
    {
        if (!CpuTried && Ready && CpuHw() is { } hw)
        {
            CpuTried = true;
            CpuTune = hw.Identifier.ToString().Contains("intel", StringComparison.OrdinalIgnoreCase) ? IntelTune.Open(hw) : RyzenTune.Open(hw);
        }
        return CpuTune;
    }

    static IHardware? CpuHw() => Pc!.Hardware.FirstOrDefault(h => h.HardwareType == HardwareType.Cpu);
    static IHardware? CardHw() => Pc!.Hardware.Where(h => h.HardwareType is HardwareType.GpuNvidia or HardwareType.GpuAmd or HardwareType.GpuIntel)
        .OrderBy(h => Card != null ? (h.HardwareType == HardwareType.GpuNvidia ? 0 : 1) : Other != null && Other.Name.Contains(h.Name, StringComparison.OrdinalIgnoreCase) ? 0 : h.HardwareType == HardwareType.GpuAmd ? 1 : 2).FirstOrDefault();

    static JsonObject? GpuInfo()
    {
        FindCard();
        if (Card != null) { var o = Card.Info(); o["vendor"] = "nvidia"; return o; }
        if (Other != null) return new() { ["id"] = Other.Id, ["name"] = Other.Name, ["vendor"] = Other is Radeon ? "amd" : "intel", ["waiver"] = Other.Waiver, ["knobs"] = Knob.List(Other.Knobs()) };
        // nothing that can be set, but its readings are worth showing
        return Ready && CardHw() is { } h ? new() { ["id"] = h.Identifier.ToString(), ["name"] = h.Name, ["vendor"] = "", ["knobs"] = new JsonArray() } : null;
    }

    static JsonObject State() => Card?.State() ?? new() { ["knobs"] = Other == null ? new JsonArray() : Knob.List(Other.Knobs()) };

    static string HandleTune(JsonObject q)
    {
        var o = new JsonObject { ["ok"] = true };
        // slow, and nothing the others wait for
        if ((string)q["cmd"]! == "ram") { o["sticks"] = Ram.Sticks(); return o.ToJsonString(); }
        if ((string)q["cmd"]! == "drives") { o["drives"] = Smart.Drives(); return o.ToJsonString(); }
        lock (Gate)
        {
            switch ((string)q["cmd"]!)
            {
                case "hello": o["version"] = Version; break;
                case "info":
                    o["ready"] = Ready;
                    o["gpu"] = GpuInfo();
                    o["cpu"] = Ready ? CpuInfo() : null;
                    break;
                case "read":
                    if (Ready && Environment.TickCount64 - LastUpdate > 900) UpdateAll();
                    FindCard();
                    // a notebook's own card sleeps while nothing uses it, and asking would wake it
                    var g = (bool?)q["quiet"] == true ? null : Card?.Read();
                    if (g != null && Ready) AddSensors(g, HardwareType.GpuNvidia, ("hot", SensorType.Temperature, ["GPU Hot Spot"]), ("vram", SensorType.Temperature, ["GPU Memory Junction"]));
                    if (Card == null && Ready && CardHw() is { } h)
                    {
                        g = new JsonObject { ["state"] = State() };
                        AddSensors(g, h.HardwareType, ("temp", SensorType.Temperature, ["GPU Core"]), ("hot", SensorType.Temperature, ["GPU Hot Spot"]), ("vram", SensorType.Temperature, ["GPU Memory"]), ("mhz", SensorType.Clock, ["GPU Core"]), ("mem", SensorType.Clock, ["GPU Memory"]),
                            ("w", SensorType.Power, ["GPU Package", "GPU Total", "GPU PPT", "GPU Core", "GPU Power"]), ("load", SensorType.Load, ["GPU Core", "D3D 3D"]), ("fan", SensorType.Control, ["GPU Fan"]), ("mv", SensorType.Voltage, ["GPU Core"]));
                        if ((float?)g["mv"] is { } v) g["mv"] = (int)(v * 1000);
                    }
                    o["gpu"] = g;
                    var c = new JsonObject();
                    if (Ready) AddSensors(c, HardwareType.Cpu, ("w", SensorType.Power, ["Package", "CPU Package"]), ("temp", SensorType.Temperature, ["Core (Tctl/Tdie)", "Core (Tctl)", "Core (Tdie)", "CPU Package", "Core Max"]), ("load", SensorType.Load, ["CPU Total"]));
                    if (Ready)
                    {
                        // each core's clock, in the order of the margins
                        var cores = Cores().Select(s => (int)(s.Value ?? 0)).ToArray();
                        if (cores.Length > 0) (c["mhz"], c["cores"]) = (cores.Max(), new JsonArray(cores.Select(x => (JsonNode)JsonValue.Create(x)!).ToArray()));
                    }
                    if (Smu() is RyzenTune ry) ry.Watch(c);
                    o["cpu"] = c;
                    break;
                case "gpu":
                    FindCard();
                    if (Card != null) Card.Apply((int?)q["power"], (int?)q["cap"], (int?)q["mem"] ?? 0, q["deltas"]!.AsArray().Select(x => (int)x!).ToArray());
                    else (Other ?? throw new InvalidOperationException("this card cannot be tuned")).Set(Knob.Wishes(q["set"]));
                    o["gpu"] = State();
                    break;
                case "gpu-stock": FindCard(); Card?.Stock(); Other?.Stock(); o["gpu"] = State(); break;
                case "cpu-read": o["cpu"] = CpuInfo(); break;
                case "cpu":
                    (Smu() ?? throw new InvalidOperationException("this processor cannot be tuned")).Set((q["co"] as JsonArray)?.Select(x => (int)x!).ToArray(), Knob.Wishes(q["set"]), q["first"] as JsonObject);
                    o["cpu"] = CpuInfo();
                    break;
                case "leave":
                    o["stays"] = FansOn || FpsOn;
                    if (!FansOn && !FpsOn) Quit = true;
                    break;
                default: o["ok"] = false; o["error"] = "unknown command"; break;
            }
        }
        return o.ToJsonString();
    }

    /// Intel calls them "P-Core #1", "E-Core #1" or "CPU Core #1", AMD "Core #1".
    static IEnumerable<ISensor> Cores() => CpuHw()!.Sensors.Where(s => s.SensorType == SensorType.Clock && s.Name.Contains("Core #") && !s.Name.Contains("Effective")).OrderBy(s => s.Index);

    /// the first of the names that has a value
    static void AddSensors(JsonObject to, HardwareType type, params (string key, SensorType kind, string[] names)[] wanted)
    {
        var all = Pc!.Hardware.Where(h => h.HardwareType == type).SelectMany(h => h.Sensors).ToArray();
        foreach (var (key, kind, names) in wanted)
            foreach (var n in names)
                if (all.FirstOrDefault(s => s.SensorType == kind && s.Name == n)?.Value is float v && float.IsFinite(v)) { to[key] = MathF.Round(v, kind == SensorType.Voltage ? 3 : 1); break; }
    }

    static JsonObject? CpuInfo()
    {
        if (CpuHw() is not { } hw) return null;
        var o = new JsonObject { ["name"] = hw.Name, ["can"] = false, ["knobs"] = new JsonArray() };
        if (Smu() is not { } t) return o;
        try
        {
            if (t.Margins() is { } m) { o["co"] = new JsonArray(m.Select(x => (JsonNode)JsonValue.Create(x)!).ToArray()); o["range"] = new JsonArray(t.Range.lo, t.Range.hi); }
            var k = t.Knobs().ToArray();
            o["knobs"] = Knob.List(k);
            o["can"] = k.Length > 0 || o["co"] != null;
            if (t.First() is { } f) o["first"] = f;
        }
        catch (Exception e) { o["error"] = e.Message; }
        return o;
    }
}
