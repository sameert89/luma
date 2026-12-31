using System.Diagnostics;
using System.Globalization;
using Luma.Server.Features.Indexing;
using Luma.Server.MediaProcessing;

namespace Luma.Server.Features.Transcoding;

public sealed record EncodeProgress(string Stage, string Encoder, double? Percent = null, double? Fps = null,
    double? Speed = null, long? Bytes = null, long? EtaSeconds = null);
public sealed record EncodeResult(string Encoder, long Bytes, MediaMetadata Metadata, bool Skipped);

public sealed class FfmpegTranscode(IndexingOptions indexing, MediaProcessor processor, EncoderCapabilities capabilities)
{
    internal static string FailureCode(ProcessingException error, string stage)
    {
        if (error.Code != "invalid_media") return error.Code;
        if (stage.StartsWith("validating", StringComparison.Ordinal)) return "invalid_transcode";
        if (error.Diagnostic?.Contains("moov atom not found", StringComparison.OrdinalIgnoreCase) == true) return "missing_mp4_index";
        return stage == "probing" ? "probe_failed" : error.Code;
    }

    public async Task<EncodeResult> EncodeAsync(string source, string temporaryOutput, MediaMetadata metadata, TranscodePlan plan,
        int threads, Action<EncodeProgress> progress, CancellationToken ct)
    {
        // The caller owns a unique staging location. Never attempt an in-place encoding.
        if (File.Exists(temporaryOutput) || Path.GetFullPath(source) == Path.GetFullPath(temporaryOutput) ||
            threads is < 1 or > 16 || Path.GetExtension(temporaryOutput) != plan.Extension)
            throw new InvalidOperationException("Invalid transcoding staging path or resource limit.");
        var originalBytes = new FileInfo(source).Length;
        var choices = plan.CopyVideo ? new EncoderCapability?[] { null } : (await capabilities.ForCodecAsync(plan.VideoCodec, ct))
            .Where(c => plan.Encoder switch { "auto" => true, "hardware" => c.Hardware, "software" => !c.Hardware, _ => c.Name == plan.Encoder })
            .Cast<EncoderCapability?>().ToArray();
        if (choices.Length == 0) throw new ProcessingException("encoder_unavailable");
        ProcessingException? failure = null;
        foreach (var encoder in choices)
        {
            ct.ThrowIfCancellationRequested();
            var name = encoder?.Name ?? "copy";
            try
            {
                progress(new("encoding", name));
                await RunAsync(indexing.FfmpegPath, TranscodePlanner.Arguments(source, temporaryOutput, plan, encoder, threads),
                    metadata.DurationMs, name, progress, ct);
                progress(new("validating", name, 100));
                var output = await ValidateAsync(temporaryOutput, metadata, plan, ct);
                var size = new FileInfo(temporaryOutput).Length;
                if (plan.SkipIfLarger && size >= originalBytes)
                {
                    File.Delete(temporaryOutput);
                    return new(name, size, output, true);
                }
                return new(name, size, output, false);
            }
            catch (ProcessingException exception)
            {
                failure = exception;
                File.Delete(temporaryOutput);
                if (plan.Encoder != "auto" || encoder is not { Hardware: true }) throw;
                progress(new("fallback", name));
            }
            catch
            {
                File.Delete(temporaryOutput);
                throw;
            }
        }
        throw failure ?? new ProcessingException("encoder_unavailable");
    }

    internal async Task<string> EncodeSegmentAsync(string source, string output, TranscodePlan plan, double start, double duration,
        int threads, Action<EncodeProgress> progress, CancellationToken ct)
    {
        // Each requested time range starts at a decoded frame, not an arbitrary compressed
        // keyframe. Re-encode video so every segment is independently seekable.
        plan = plan with { CopyVideo = false, CopyAudio = false };
        var choices = (await capabilities.ForCodecAsync("h264", ct))
            .Where(c => plan.Encoder switch { "auto" => true, "hardware" => c.Hardware, "software" => !c.Hardware, _ => c.Name == plan.Encoder }).ToArray();
        if (choices.Length == 0) throw new ProcessingException("encoder_unavailable");
        ProcessingException? failure = null;
        foreach (var encoder in choices)
        {
            try
            {
                progress(new("encoding", encoder.Name));
                await RunAsync(indexing.FfmpegPath, TranscodePlanner.Arguments(source, output, plan, encoder, threads, start, duration),
                    (long)(duration * 1000), encoder.Name, progress, ct);
                progress(new("validating", encoder.Name));
                if (!File.Exists(output) || new FileInfo(output).Length == 0) throw new ProcessingException("invalid_transcode");
                await MediaProcessor.RunAsync(indexing.FfmpegPath, ["-v", "error", "-xerror", "-nostdin", "-threads", "1",
                    "-protocol_whitelist", "file,pipe", "-f", "mpegts", "-i", output, "-map", "0:v:0", "-frames:v", "1", "-f", "null", "-"], ct);
                return encoder.Name;
            }
            catch (ProcessingException exception)
            {
                failure = exception;
                File.Delete(output);
                if (plan.Encoder != "auto" || !encoder.Hardware) throw;
                progress(new("fallback", encoder.Name));
            }
            catch { File.Delete(output); throw; }
        }
        throw failure ?? new ProcessingException("encoder_unavailable");
    }

    internal async Task<MediaMetadata> ValidateAsync(string path, MediaMetadata source, TranscodePlan plan, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromMinutes(2));
        try
        {
            if (!File.Exists(path) || new FileInfo(path).Length == 0) throw new ProcessingException("invalid_transcode");
            var output = await processor.ProbeAsync(path, timeout.Token);
            if (output.Playback?.VideoCodec != plan.VideoCodec ||
                plan.AudioCodec != "none" && source.Playback?.AudioCodec is not null && output.Playback.AudioCodec != plan.AudioCodec ||
                plan.AudioCodec == "none" && output.Playback.AudioCodec is not null ||
                output.DurationMs is not > 0 ||
                source.DurationMs is > 0 && Math.Abs(output.DurationMs.Value - source.DurationMs.Value) > Math.Max(500, source.DurationMs.Value * .03))
                throw new ProcessingException("invalid_transcode");
            foreach (var fraction in new[] { 0d, .5, .95 })
            {
                var seconds = output.DurationMs.Value / 1000d * fraction;
                await MediaProcessor.RunAsync(indexing.FfmpegPath, ["-v", "error", "-xerror", "-nostdin", "-threads", "1",
                    "-max_alloc", "268435456", "-protocol_whitelist", "file,pipe", "-ss", seconds.ToString("F3", CultureInfo.InvariantCulture),
                    "-f", MediaProcessor.VideoDemuxer(path), "-i", path, "-map", "0:V:0", "-map", "0:a:0?",
                    "-t", "1", "-frames:v", "1", "-threads", "1", "-f", "null", "-"], timeout.Token);
            }
            return output;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { throw new ProcessingException("validation_timeout"); }
    }

    internal static async Task RunAsync(string executable, IEnumerable<string> arguments, long? durationMs, string encoder,
        Action<EncodeProgress> report, CancellationToken ct)
    {
        using var process = new Process
        {
            StartInfo = new ProcessStartInfo(executable)
            {
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true
            }
        };
        foreach (var argument in arguments) process.StartInfo.ArgumentList.Add(argument);
        try { process.Start(); }
        catch (System.ComponentModel.Win32Exception) { throw new ProcessingException("tool_unavailable", true); }
        try { process.PriorityClass = ProcessPriorityClass.BelowNormal; }
        catch (Exception ex) when (ex is InvalidOperationException or System.ComponentModel.Win32Exception or PlatformNotSupportedException) { }
        void Kill()
        {
            try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
            catch (Exception ex) when (ex is InvalidOperationException or System.ComponentModel.Win32Exception) { }
        }
        using var registration = ct.Register(Kill);
        // Retain a bounded tail for diagnostics even for long encodes.
        var tail = new System.Text.StringBuilder();
        async Task DrainAsync()
        {
            var buffer = new char[4096];
            int count;
            while ((count = await process.StandardError.ReadAsync(buffer, ct)) > 0)
            {
                tail.Append(buffer, 0, count);
                if (tail.Length > 8192) tail.Remove(0, tail.Length - 8192);
            }
        }
        async Task ProgressAsync()
        {
            var parser = new FfmpegProgressParser(durationMs, encoder);
            while (await process.StandardOutput.ReadLineAsync(ct) is { } line)
                if (parser.Accept(line) is { } value) report(value);
        }
        var stderr = DrainAsync();
        var stdout = ProgressAsync();
        // A reporting callback failure must also stop the child; otherwise a full pipe can
        // deadlock WaitForExit.
        _ = stdout.ContinueWith(_ => Kill(), CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        try
        {
            await Task.WhenAll(stderr, stdout, process.WaitForExitAsync(ct));
            ct.ThrowIfCancellationRequested();
            if (process.ExitCode != 0) throw ProcessingException.ToolFailure("encode_failed", process.ExitCode, tail.ToString(), process.StartInfo.ArgumentList);
        }
        finally { Kill(); await process.WaitForExitAsync(CancellationToken.None); }
    }
}

internal sealed class FfmpegProgressParser(long? durationMs, string encoder)
{
    private long? timeUs, bytes;
    private double? fps, speed;
    internal EncodeProgress? Accept(string line)
    {
        var index = line.IndexOf('=');
        if (index < 0) return null;
        var value = line[(index + 1)..];
        switch (line[..index])
        {
            case "out_time_us": timeUs = Long(value); break;
            case "total_size": bytes = Long(value); break;
            case "fps": fps = Number(value); break;
            case "speed": speed = Number(value.TrimEnd('x')); break;
            case "progress":
                double? percent = durationMs is > 0 && timeUs is >= 0 ? Math.Clamp(timeUs.Value / (durationMs.Value * 10d), 0, 99.9) : null;
                long? eta = durationMs is > 0 && timeUs is >= 0 && speed is > 0.001
                    ? (long)Math.Clamp((durationMs.Value / 1000d - timeUs.Value / 1_000_000d) / speed.Value, 0, int.MaxValue) : null;
                return new("encoding", encoder, percent, fps, speed, bytes, eta);
        }
        return null;
    }
    private static long? Long(string value) => long.TryParse(value, CultureInfo.InvariantCulture, out var n) && n >= 0 ? n : null;
    private static double? Number(string value) => double.TryParse(value, CultureInfo.InvariantCulture, out var n) && double.IsFinite(n) && n >= 0 ? n : null;
}
