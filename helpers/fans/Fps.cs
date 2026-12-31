// The second pipe, "<pipe>-fps": what Buffer's FPS overlay reads. It never touches a fan, so it does not feed the fan watchdog.
//   {"cmd":"hello"} {"cmd":"watch","pid":1234} {"cmd":"frames"} {"cmd":"list"} {"cmd":"read"} {"cmd":"leave"}
// "read" answers at once with the last values; a thread refreshes them once a second while they are being asked for, because
// reading the hardware can take longer than a frame of the overlay.
using System.IO.Pipes;
using System.Text.Json.Nodes;
using LibreHardwareMonitor.Hardware;

namespace BufferFans;

static partial class Program
{
    static readonly FrameMeter Meter = new();
    static volatile bool FpsOn, FansOn;
    static readonly Dictionary<string, ISensor> More = new();   // the fans' sensors plus graphics memory and clock speeds
    static volatile JsonObject? FpsValues;
    static long FpsAsked, LastUpdate, LastClient = Environment.TickCount64;

    static void FpsPipe(string name, string sid)
    {
        new Thread(Refresh) { IsBackground = true, Name = "fps sensors" }.Start();
        while (!Quit)
        {
            try
            {
                using var s = Create(name, sid);
                s.WaitForConnection();
                FpsOn = true;
                Serve(s, HandleFps);
            }
            catch (Exception e) { Console.Error.WriteLine("fps pipe: " + e.Message); Thread.Sleep(500); }
            finally { FpsOn = false; LastClient = Environment.TickCount64; try { Meter.Watch(0); } catch { } }
        }
    }

    static string HandleFps(JsonObject q)
    {
        var o = new JsonObject { ["ok"] = true };
        switch ((string)q["cmd"]!)
        {
            case "hello": o["version"] = Version; break;
            case "watch": Meter.Watch((uint)q["pid"]!); break;
            case "frames":
                var (ms, api, age) = Meter.Take();
                o["ms"] = new JsonArray(ms.Select(m => (JsonNode)JsonValue.Create(Math.Round(m, 3))!).ToArray());
                o["api"] = api;
                o["age"] = Math.Round(age, 1);
                break;
            case "list":
                lock (Gate)
                {
                    var a = new JsonArray();
                    if (Ready)
                    {
                        More.Clear();
                        foreach (var h in Walk(Pc!.Hardware))
                            foreach (var s in h.Sensors)
                                if (Wanted(s) || s.SensorType is SensorType.SmallData or SensorType.Clock) { More[s.Identifier.ToString()] = s; a.Add(Describe(h, s)); }
                        // not a sensor but belongs to them: it does not change while the PC runs
                        foreach (var h in Pc!.Hardware)
                            if (CpuLimit.Read(h) is float w)
                                a.Add(new JsonObject { ["id"] = "limit" + h.Identifier, ["name"] = "Package", ["hw"] = h.Name, ["hwType"] = "Cpu", ["type"] = "limit", ["value"] = w, ["control"] = false });
                        Heat.Find(Pc!.Hardware);
                    }
                    o["sensors"] = a;
                }
                break;
            case "read":
                Interlocked.Exchange(ref FpsAsked, Environment.TickCount64);
                o["values"] = FpsValues?.DeepClone() ?? new JsonObject();
                break;
            // the overlay is off: the helper ends too, unless the fans still need it
            case "leave":
                o["stays"] = FansOn || TuneOn;
                if (!FansOn && !TuneOn) Quit = true;
                break;
            default: o["ok"] = false; o["error"] = "unknown command"; break;
        }
        return o.ToJsonString();
    }

    static void Refresh()
    {
        while (!Quit)
        {
            Thread.Sleep(250);
            if (Environment.TickCount64 - Interlocked.Read(ref FpsAsked) > 3000) { FpsValues = null; continue; }
            lock (Gate)
            {
                if (!Ready || (FpsValues != null && Environment.TickCount64 - LastFps < 1000)) continue;
                // the fans read the same hardware every second: no need to do it twice
                if (Environment.TickCount64 - LastUpdate > 900) UpdateAll();
                var o = new JsonObject();
                foreach (var (id, s) in More) if (s.Value is float v && float.IsFinite(v)) o[id] = v;
                Heat.Read(o);
                FpsValues = o;
                LastFps = Environment.TickCount64;
            }
        }
    }
    static long LastFps;

    static void UpdateAll()
    {
        foreach (var h in Walk(Pc!.Hardware)) h.Update();
        LastUpdate = Environment.TickCount64;
    }
}
