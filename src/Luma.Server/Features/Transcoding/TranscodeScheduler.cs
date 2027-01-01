using System.Globalization;
using Luma.Server.Http;

namespace Luma.Server.Features.Transcoding;

public sealed record TranscodeResourceSettings(bool Automatic = true, int MaxParallel = 2, int CpuTargetPercent = 75, int ThreadsPerEncode = 2)
{
    public static TranscodeResourceSettings Default => new(MaxParallel: Math.Clamp(Environment.ProcessorCount / 2, 1, 4),
        ThreadsPerEncode: Math.Clamp(Environment.ProcessorCount / 2, 1, 4));
    public void Validate()
    {
        if (MaxParallel is < 1 or > 8 || CpuTargetPercent is < 25 or > 100 || ThreadsPerEncode is < 1 or > 16)
            throw ApiRequestException.Invalid("Invalid transcoding resource limits.");
    }
}

public sealed record TranscodeResources(int Running, int LiveRunning, int Waiting, int LiveWaiting, double? CpuPercent, TranscodeResourceSettings Settings);

// One admission controller shared by live sessions and durable conversion workers. Never
// enumerate media or start an encoder while waiting for a slot.
public sealed class TranscodeScheduler
{
    private readonly object gate = new();
    private readonly LinkedList<Waiter> waiting = new();
    private readonly CpuSampler cpu = new();
    private int running, liveRunning;
    private TranscodeResourceSettings settings = TranscodeResourceSettings.Default;
    private sealed record Waiter(bool Live);
    public TranscodeResources Snapshot
    {
        get
        {
            lock (gate) return new(running, liveRunning, waiting.Count, waiting.Count(w => w.Live), cpu.Read(), settings);
        }
    }

    public void Configure(TranscodeResourceSettings value)
    {
        value.Validate();
        lock (gate) settings = value;
    }

    public async Task<Lease> AcquireAsync(bool live, CancellationToken ct)
    {
        LinkedListNode<Waiter> node;
        lock (gate)
        {
            if (waiting.Count >= 64) throw new ApiRequestException(429, "transcode_queue_full", "Too many pending conversions.");
            node = waiting.AddLast(new Waiter(live));
        }
        try
        {
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                lock (gate)
                {
                    var first = waiting.FirstOrDefault(w => w.Live) ?? waiting.First!.Value;
                    var usage = cpu.Read();
                    // Keep one slot for live playback when multiple encodes are permitted.
                    // On a one-slot server a running batch is not killed or interrupted.
                    var batchLimit = Math.Max(1, settings.MaxParallel - 1);
                    if (ReferenceEquals(node.Value, first) && running < settings.MaxParallel &&
                        (live || running - liveRunning < batchLimit) &&
                        (live || !settings.Automatic || running == 0 || usage is null || usage < settings.CpuTargetPercent))
                    {
                        running++;
                        if (live) liveRunning++;
                        waiting.Remove(node);
                        return new(this, live, settings.ThreadsPerEncode);
                    }
                }
                await Task.Delay(250, ct);
            }
        }
        finally
        {
            lock (gate) if (node.List is not null) waiting.Remove(node);
        }
    }

    public sealed class Lease : IDisposable
    {
        private TranscodeScheduler? owner;
        private readonly bool live;
        public int Threads { get; }
        internal Lease(TranscodeScheduler owner, bool live, int threads) => (this.owner, this.live, Threads) = (owner, live, threads);
        public void Dispose()
        {
            var scheduler = Interlocked.Exchange(ref owner, null);
            if (scheduler is null) return;
            lock (scheduler.gate)
            {
                scheduler.running--;
                if (live) scheduler.liveRunning--;
            }
        }
    }

    // Prefer cgroup v2 accounting so a Docker quota is not mistaken for host capacity.
    // Fall back to system CPU accounting on Linux; other platforms use bounded admission
    // without pretending to measure system utilization.
    private sealed class CpuSampler
    {
        private long stamp;
        private double previousBusy, previousTotal;
        private double? percent;
        internal double? Read()
        {
            var now = System.Diagnostics.Stopwatch.GetTimestamp();
            if (stamp != 0 && System.Diagnostics.Stopwatch.GetElapsedTime(stamp, now) < TimeSpan.FromSeconds(1)) return percent;
            if (!OperatingSystem.IsLinux()) return null;
            try
            {
                double busy, total;
                if (File.Exists("/sys/fs/cgroup/cpu.stat"))
                {
                    var line = File.ReadLines("/sys/fs/cgroup/cpu.stat").FirstOrDefault(x => x.StartsWith("usage_usec ", StringComparison.Ordinal));
                    if (line is null) return null;
                    busy = double.Parse(line["usage_usec ".Length..], CultureInfo.InvariantCulture);
                    total = now / (double)System.Diagnostics.Stopwatch.Frequency * 1_000_000 * Environment.ProcessorCount;
                }
                else
                {
                    var fields = File.ReadLines("/proc/stat").First().Split(' ', StringSplitOptions.RemoveEmptyEntries);
                    var values = fields.Skip(1).Take(8).Select(x => double.Parse(x, CultureInfo.InvariantCulture)).ToArray();
                    total = values.Sum();
                    busy = total - values[3] - values[4];
                }
                if (stamp != 0 && total > previousTotal && busy >= previousBusy)
                    percent = Math.Clamp(100 * (busy - previousBusy) / (total - previousTotal), 0, 100);
                stamp = now;
                previousBusy = busy;
                previousTotal = total;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or FormatException or InvalidOperationException or IndexOutOfRangeException) { percent = null; }
            return percent;
        }
    }
}
