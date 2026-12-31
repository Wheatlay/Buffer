// One setting of a card or processor, as the page gets it: what it goes from and to, what it is by itself, and what it is now. The page
// and the recorder know nothing about makers and models, they only show and clamp what is listed here.
using System.Text.Json.Nodes;

namespace BufferFans;

/// `Own` = as it came. A step of 0.x units never happens: what the driver counts in tenths is passed on in a smaller unit.
sealed record Knob(string Key, int Lo, int Own, int Hi, int Step, string Unit, int Now)
{
    public JsonNode Json() => new JsonObject { ["k"] = Key, ["lo"] = Lo, ["own"] = Own, ["hi"] = Hi, ["step"] = Step, ["unit"] = Unit, ["now"] = Now };
    public static JsonArray List(IEnumerable<Knob> k) => new(k.Select(x => (JsonNode?)x.Json()).ToArray());
    public static Dictionary<string, int> Wishes(JsonNode? set) => (set as JsonObject ?? []).Where(p => p.Value != null).ToDictionary(p => p.Key, p => (int)p.Value!);
    /// what to set: the wish inside the limits, or the hardware's own value
    public int To(Dictionary<string, int> want) => want.TryGetValue(Key, out var v) && v != Own ? Math.Clamp(v, Lo, Hi) : Own;
}

/// A processor that can be set.
interface ICpuTune
{
    IEnumerable<Knob> Knobs();
    /// voltage margins per core and their range; null = this one has none
    int[]? Margins();
    (int lo, int hi) Range { get; }
    /// what must be known to give everything back: the recorder keeps it and sends it along, as this program may have been restarted
    JsonObject? First();
    void Set(int[]? margins, Dictionary<string, int> want, JsonObject? first);
}

/// A graphics card without a curve that can be edited: a handful of settings.
interface ICard
{
    string Id { get; }
    string Name { get; }
    /// the maker wants the user to agree to losing the warranty first
    bool Waiver { get; }
    IEnumerable<Knob> Knobs();
    void Set(Dictionary<string, int> want);
    void Stock();
}
