using System.Collections.Concurrent;
using Luma.Server.Features.Indexing;
using Luma.Server.MediaProcessing;

namespace Luma.Server.Features.Transcoding;

// Encoder listings alone do not establish access to a GPU inside a container. Probe each
// eligible backend with a tiny real encode and decode. Cache results for this server lifetime.
public sealed class EncoderCapabilities(IndexingOptions options, MediaProcessor processor)
{
    private readonly ConcurrentDictionary<string, IReadOnlyList<EncoderCapability>> cache = new();
    private readonly SemaphoreSlim probeGate = new(1);

    public async Task<IReadOnlyList<EncoderCapability>> ForCodecAsync(string codec, CancellationToken ct, bool refresh = false)
    {
        if (!refresh && cache.TryGetValue(codec, out var cached)) return cached;
        var previous = cache.GetValueOrDefault(codec);
        await probeGate.WaitAsync(ct);
        try
        {
            if (cache.TryGetValue(codec, out cached) && (!refresh || !ReferenceEquals(previous, cached))) return cached;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(10));
            var listing = await MediaProcessor.RunAsync(options.FfmpegPath, ["-hide_banner", "-encoders"], timeout.Token);
            var available = listing.Split('\n').Select(line => line.Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries))
                .Where(parts => parts.Length >= 2 && parts[0].Length == 6 && parts[0][0] == 'V').Select(parts => parts[1]).ToHashSet();
            List<EncoderCapability> results = [];
            foreach (var candidate in Candidates(codec).Where(c => available.Contains(c.Name)))
            {
                if (await TestAsync(candidate, ct)) results.Add(candidate);
            }
            cache[codec] = results.AsReadOnly();
            return cache[codec];
        }
        finally { probeGate.Release(); }
    }

    private static IEnumerable<EncoderCapability> Candidates(string codec)
    {
        if (codec is "h264" or "hevc" or "av1")
        {
            yield return new(codec + "_nvenc", codec, true);
            yield return new(codec + "_qsv", codec, true);
            if (OperatingSystem.IsWindows()) yield return new(codec + "_amf", codec, true);
            if (OperatingSystem.IsLinux() && Directory.Exists("/dev/dri"))
                foreach (var device in Directory.EnumerateFiles("/dev/dri", "renderD*").Order().Take(4))
                    yield return new(codec + "_vaapi", codec, true, device);
        }
        foreach (var name in codec switch
        {
            "h264" => new[] { "libx264" },
            "hevc" => ["libx265"],
            "av1" => ["libsvtav1", "libaom-av1"],
            "vp9" => ["libvpx-vp9"],
            _ => []
        }) yield return new(name, codec, false);
    }

    private async Task<bool> TestAsync(EncoderCapability candidate, CancellationToken ct)
    {
        var directory = Path.Combine(options.CachePath, "encoder-probes");
        Directory.CreateDirectory(directory);
        var output = Path.Combine(directory, Guid.NewGuid().ToString("N") + ".mkv");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(15));
        try
        {
            List<string> args = ["-hide_banner", "-loglevel", "error", "-nostdin", "-n", "-filter_threads", "1"];
            if (candidate.Device is { } device) args.AddRange(["-vaapi_device", device]);
            args.AddRange(["-f", "lavfi", "-i", "testsrc2=size=128x128:rate=8", "-frames:v", "4"]);
            var plan = new TranscodePlan("mkv", candidate.Codec, "none", "quality", 25, null, null, null, null, 128, null,
                "fast", false, false, false, false, candidate.Name, false, false, null);
            args.AddRange(TranscodePlanner.VideoArguments(plan, candidate, 1));
            args.AddRange(["-an", "-f", "matroska", output]);
            await MediaProcessor.RunAsync(options.FfmpegPath, args, timeout.Token);
            var metadata = await processor.ProbeAsync(output, timeout.Token);
            if (metadata.Playback?.VideoCodec != candidate.Codec) return false;
            await MediaProcessor.RunAsync(options.FfmpegPath, ["-v", "error", "-xerror", "-nostdin", "-threads", "1",
                "-protocol_whitelist", "file,pipe", "-f", "matroska", "-i", output, "-f", "null", "-"], timeout.Token);
            return true;
        }
        catch (ProcessingException) { return false; }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return false; }
        finally { File.Delete(output); }
    }
}
