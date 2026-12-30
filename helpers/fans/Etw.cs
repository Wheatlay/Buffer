// Measures when a program shows a frame, without touching the program: Windows itself reports every "present" as an ETW event
// (the way PresentMon does it). Needs an elevated process, which is why it lives in this helper.
//   DXGI (Direct3D 10-12) Present / PresentMultiplaneOverlay, D3D9 Present: sent from inside the program, once per frame;
//   DxgKrnl Present: sent by the kernel for everything, so it is used for programs without the first two (Vulkan, OpenGL).
// One real-time session, on only while a program is watched. All struct offsets are the x64 layouts of evntrace.h / evntcons.h.
using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;

namespace BufferFans;

sealed unsafe class FrameMeter
{
    const string Session = "BufferFps";
    static readonly Guid Dxgi = new("ca11c036-0102-4a2d-a6ad-f03cfed5d3c9");
    static readonly Guid D3D9 = new("783aca0a-790e-4d7f-8451-aa850511c6b9");
    static readonly Guid Krnl = new("802ec45a-1e99-4b83-9920-87c98277ba9d");
    static FrameMeter? Live;

    sealed class Chain { public long Last; public int Count; }

    readonly object gate = new();
    readonly Dictionary<ulong, Chain> chains = new();
    readonly List<double> frames = new();
    uint pid;
    ulong primary;
    long windowStart, lastUser, lastFrame;
    string api = "";
    ulong session, trace;
    Thread? pump;

    /// The program to measure; 0 ends the session.
    public void Watch(uint p)
    {
        lock (gate)
        {
            if (p == pid && (p == 0 || session != 0)) return;
            pid = p;
            chains.Clear(); frames.Clear();
            primary = 0; windowStart = lastUser = lastFrame = 0; api = "";
        }
        if (p == 0) Stop(); else if (session == 0) Start();
    }

    /// Frame times (ms) since the last call, what they were read from, and how long ago the last frame was.
    public (double[] ms, string api, double age) Take()
    {
        lock (gate)
        {
            var f = frames.ToArray();
            frames.Clear();
            return (f, api, lastFrame == 0 ? -1 : (Stopwatch.GetTimestamp() - lastFrame) * 1000.0 / Stopwatch.Frequency);
        }
    }

    void OnPresent(Guid* provider, int id, int flags, long ts, byte* data, int len)
    {
        // a 32-bit program writes 4-byte pointers
        int ptr = (flags & 0x20) != 0 ? 4 : 8;
        bool kernel = *provider == Krnl;
        ulong key;
        if (kernel)
        {
            if (len < 4 + ptr) return;
            key = ptr == 8 ? *(ulong*)(data + 4) : *(uint*)(data + 4);          // hContext, then the window
        }
        else
        {
            if (len < ptr + 4) return;
            key = ptr == 8 ? *(ulong*)data : *(uint*)data;                      // the swap chain
            if ((*(uint*)(data + ptr) & 1) != 0 && *provider == Dxgi) return;   // DXGI_PRESENT_TEST shows nothing
        }
        long f = Stopwatch.Frequency;
        if (!kernel) lastUser = ts;
        else if (lastUser != 0 && ts - lastUser < f) return;                    // the same frame, already counted above it
        var name = kernel ? "kernel" : *provider == Dxgi ? "dxgi" : "d3d9";
        if (name != api) { api = name; chains.Clear(); primary = 0; windowStart = ts; }

        if (!chains.TryGetValue(key, out var c)) chains[key] = c = new Chain();
        long prev = c.Last;
        c.Last = ts;
        c.Count++;
        // a program can show more than one picture (a launcher part, an overlay): the busiest one is the game
        if (primary == 0) primary = key;
        if (ts - windowStart > f)
        {
            primary = chains.MaxBy(x => x.Value.Count).Key;
            foreach (var k in chains.Where(x => ts - x.Value.Last > 5 * f).Select(x => x.Key).ToArray()) chains.Remove(k);
            foreach (var x in chains.Values) x.Count = 0;
            windowStart = ts;
        }
        if (key != primary) return;
        lastFrame = ts;
        if (prev != 0 && ts > prev && frames.Count < 8192) frames.Add((ts - prev) * 1000.0 / f);
    }

    [UnmanagedCallersOnly]
    static void OnEvent(byte* rec)
    {
        var m = Live;
        if (m == null || *(uint*)(rec + 12) != m.pid) return;
        try
        {
            var provider = (Guid*)(rec + 24);
            int id = *(ushort*)(rec + 40);
            bool ours = *provider == Dxgi ? id is 42 or 55 : *provider == D3D9 ? id == 1 : *provider == Krnl && id == 184;
            if (!ours) return;
            lock (m.gate) m.OnPresent(provider, id, *(ushort*)(rec + 4), *(long*)(rec + 16), *(byte**)(rec + 96), *(ushort*)(rec + 86));
        }
        catch { }
    }

    static byte* Props()
    {
        const int size = 120 + 2 * 128;
        var p = (byte*)NativeMemory.AllocZeroed(size);
        *(uint*)p = size;
        *(uint*)(p + 40) = 1;              // time stamps from the performance counter
        *(uint*)(p + 44) = 0x20000;        // WNODE_FLAG_TRACED_GUID
        *(uint*)(p + 48) = 16;             // KB per buffer: small ones, so frames arrive soon
        *(uint*)(p + 52) = 32;
        *(uint*)(p + 56) = 128;
        *(uint*)(p + 64) = 0x100 | 0x10;   // real time, flush timer in ms
        *(uint*)(p + 68) = 100;
        *(uint*)(p + 116) = 120;           // where the session name goes
        return p;
    }

    void Start()
    {
        StopSession();                     // one left behind by a helper that was killed
        var p = Props();
        uint r;
        try { fixed (char* n = Session) r = StartTraceW(out session, n, p); }
        finally { NativeMemory.Free(p); }
        if (r != 0) { session = 0; throw new Exception("frame session: error " + r); }
        Live = this;
        Enable(Dxgi, 2, 42, 55);
        Enable(D3D9, 2, 1);
        Enable(Krnl, 0x8000000, 184);
        var log = stackalloc byte[448];
        Unsafe.InitBlock(log, 0, 448);
        fixed (char* n = Session)
        {
            *(char**)(log + 8) = n;
            *(uint*)(log + 28) = 0x100 | 0x10000000 | 0x1000;   // real time, event records, raw time stamps
            *(delegate* unmanaged<byte*, void>*)(log + 424) = &OnEvent;
            trace = OpenTraceW(log);
        }
        if (trace == ulong.MaxValue) { int e = Marshal.GetLastPInvokeError(); trace = 0; Stop(); throw new Exception("frame trace: error " + e); }
        ulong t = trace;
        pump = new Thread(() => { ulong h = t; ProcessTrace(&h, 1, null, null); }) { IsBackground = true, Name = "frames", Priority = ThreadPriority.AboveNormal };
        pump.Start();
    }

    void Enable(Guid provider, ulong keyword, params ushort[] ids)
    {
        // only the events we count leave the provider: a busy game sends thousands of others
        var ev = stackalloc byte[4 + 2 * ids.Length];
        ev[0] = 1; ev[1] = 0;
        *(ushort*)(ev + 2) = (ushort)ids.Length;
        for (int i = 0; i < ids.Length; i++) *(ushort*)(ev + 4 + 2 * i) = ids[i];
        var filter = stackalloc byte[16];
        *(ulong*)filter = (ulong)ev;
        *(uint*)(filter + 8) = (uint)(4 + 2 * ids.Length);
        *(uint*)(filter + 12) = 0x80000200;                      // EVENT_FILTER_TYPE_EVENT_ID
        var par = stackalloc byte[48];
        Unsafe.InitBlock(par, 0, 48);
        *(uint*)par = 2;
        *(byte**)(par + 32) = filter;
        *(uint*)(par + 40) = 1;
        uint r = EnableTraceEx2(session, &provider, 1, 4, keyword, 0, 0, par);
        if (r != 0) Console.Error.WriteLine("enable " + provider + ": " + r);
    }

    static void StopSession()
    {
        var p = Props();
        fixed (char* n = Session) ControlTraceW(0, n, p, 1);
        NativeMemory.Free(p);
    }

    public void Stop()
    {
        if (session != 0) StopSession();
        session = 0;
        if (trace != 0) CloseTrace(trace);
        trace = 0;
        pump?.Join(2000);
        pump = null;
    }

    [DllImport("advapi32", ExactSpelling = true)] static extern uint StartTraceW(out ulong handle, char* name, byte* props);
    [DllImport("advapi32", ExactSpelling = true)] static extern uint ControlTraceW(ulong handle, char* name, byte* props, uint code);
    [DllImport("advapi32", ExactSpelling = true)] static extern uint EnableTraceEx2(ulong handle, Guid* provider, uint code, byte level, ulong any, ulong all, uint timeout, byte* par);
    [DllImport("advapi32", ExactSpelling = true, SetLastError = true)] static extern ulong OpenTraceW(byte* log);
    [DllImport("advapi32", ExactSpelling = true)] static extern uint ProcessTrace(ulong* handles, uint count, void* start, void* end);
    [DllImport("advapi32", ExactSpelling = true)] static extern uint CloseTrace(ulong handle);
}
