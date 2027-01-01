using System.Globalization;
using Luma.Server.Http;
using Luma.Server.MediaProcessing;

namespace Luma.Server.Features.Transcoding;

public sealed record TranscodeOptions(
    string Preset = "web", string? Container = null, string? VideoCodec = null, string? AudioCodec = null,
    string Encoder = "auto", string? RateControl = null, int? Quality = null, int? VideoBitrateKbps = null,
    int? TargetSizeMb = null, int? MaxWidth = null, int? MaxHeight = null, int? MaxFps = null,
    int AudioBitrateKbps = 128, int? AudioChannels = null, string Speed = "balanced",
    bool Deinterlace = false, bool ToneMap = false, bool PreserveMetadata = true, bool SkipIfLarger = false, bool AllowTrackLoss = false);

public sealed record EncoderCapability(string Name, string Codec, bool Hardware, string? Device = null);
public sealed record TranscodePlan(string Container, string VideoCodec, string AudioCodec, string RateControl, int Quality,
    int? VideoBitrateKbps, int? MaxWidth, int? MaxHeight, int? MaxFps, int AudioBitrateKbps, int? AudioChannels,
    string Speed, bool Deinterlace, bool ToneMap, bool PreserveMetadata, bool SkipIfLarger, string Encoder,
    bool CopyVideo, bool CopyAudio, long? EstimatedBytes)
{
    public string Extension => "." + Container;
}

public static class TranscodePlanner
{
    public static TranscodePlan Plan(TranscodeOptions options, MediaMetadata source, long sourceBytes)
    {
        if (options.Preset is not ("web" or "space" or "target" or "custom") ||
            options.Speed is not ("fast" or "balanced" or "quality") ||
            options.Encoder is not { Length: >= 1 and <= 40 } ||
            options.MaxWidth is < 16 or > 7680 || options.MaxHeight is < 16 or > 7680 ||
            options.MaxFps is < 1 or > 240 || options.AudioBitrateKbps is < 32 or > 512 ||
            options.AudioChannels is not (null or 1 or 2 or 6))
            throw ApiRequestException.Invalid("Invalid transcoding settings.");
        var container = options.Container ?? "mp4";
        var video = options.VideoCodec ?? (options.Preset == "space" ? "hevc" : "h264");
        var audio = options.AudioCodec ?? (container == "webm" ? "opus" : "aac");
        var rate = options.RateControl ?? (options.Preset == "target" ? "target" : "quality");
        var quality = options.Quality ?? (video is "av1" or "vp9" ? 32 : options.Preset == "space" ? 28 : 23);
        var input = source.Playback;
        var resolvedVideo = video == "copy" ? input?.VideoCodec : video;
        var resolvedAudio = audio == "copy" ? input?.AudioCodec : audio;
        if (container is not ("mp4" or "mkv" or "webm") || video is not ("h264" or "hevc" or "av1" or "vp9" or "copy") ||
            audio is not ("aac" or "opus" or "copy" or "none") || rate is not ("quality" or "bitrate" or "target") ||
            quality < 0 || quality > (video is "vp9" or "av1" ? 63 : 51) ||
            options.VideoBitrateKbps is < 64 or > 200_000 || options.TargetSizeMb is < 1 or > 102_400)
            throw ApiRequestException.Invalid("Invalid codec, container or quality settings.");
        if (container == "webm" && (resolvedVideo is not ("vp9" or "av1") || resolvedAudio is not (null or "opus" or "vorbis" or "none")) ||
            container == "mp4" && (resolvedVideo is not ("h264" or "hevc" or "av1") || resolvedAudio is not (null or "aac" or "mp3" or "none")))
            throw ApiRequestException.Invalid("The selected streams are not compatible with this container.");
        var transforms = options.MaxWidth.HasValue || options.MaxHeight.HasValue || options.MaxFps.HasValue || options.Deinterlace || options.ToneMap;
        if (video == "copy" && (transforms || rate != "quality"))
            throw ApiRequestException.Invalid("Video stream copy cannot resize, filter or change bitrate.");
        if (audio == "copy" && options.AudioChannels.HasValue)
            throw ApiRequestException.Invalid("Audio stream copy cannot change the channel count.");
        var copyVideo = video == "copy" || options.Preset == "web" && options.VideoCodec is null && !transforms &&
            rate == "quality" && input is { VideoCodec: "h264", PixelFormat: "yuv420p" };
        var copyAudio = audio == "copy" || options.Preset == "web" && options.AudioCodec is null &&
            input?.AudioCodec == audio && !options.AudioChannels.HasValue;
        var bitrate = options.VideoBitrateKbps;
        long? estimated = null;
        if (rate == "target")
        {
            if (options.TargetSizeMb is not { } mb || source.DurationMs is not > 0)
                throw ApiRequestException.Invalid("Target size needs a known duration and a positive size.");
            // Reserve 3% for the container and the audio bitrate; target remains an estimate
            // under single-pass bitrate control.
            var available = mb * 1_000_000d * 8 * .97 / source.DurationMs.Value -
                (audio == "none" || input?.AudioCodec is null ? 0 : options.AudioBitrateKbps);
            if (available is < 64 or > 200_000 || copyAudio && input?.AudioCodec is not null)
                throw ApiRequestException.Invalid("Target size cannot accommodate the audio and video streams.");
            bitrate = (int)available;
            estimated = mb * 1_000_000L;
        }
        if (rate == "bitrate")
        {
            if (bitrate is null) throw ApiRequestException.Invalid("Specify the video bitrate.");
            if (source.DurationMs is > 0 && !copyAudio)
                estimated = (long)((bitrate.Value + (audio == "none" || input?.AudioCodec is null ? 0 : options.AudioBitrateKbps)) * (double)source.DurationMs.Value / 8 * 1.03);
        }
        if (copyVideo && copyAudio) estimated = sourceBytes;
        if (!copyVideo && (input?.ColorTransfer is "smpte2084" or "arib-std-b67") && !options.ToneMap)
            throw ApiRequestException.Invalid("HDR conversion requires tone mapping. Enable HDR to SDR tone mapping.");
        return new(container, resolvedVideo ?? throw ApiRequestException.Invalid("Unknown video codec."), resolvedAudio ?? "none",
            rate, quality, bitrate, options.MaxWidth, options.MaxHeight, options.MaxFps, options.AudioBitrateKbps, options.AudioChannels,
            options.Speed, options.Deinterlace, options.ToneMap, options.PreserveMetadata, options.SkipIfLarger || options.Preset == "space",
            options.Encoder, copyVideo, copyAudio, estimated);
    }

    internal static List<string> Arguments(string source, string destination, TranscodePlan plan, EncoderCapability? encoder, int threads, double? segmentStart = null, double? segmentDuration = null)
    {
        List<string> args = ["-hide_banner", "-loglevel", "error", "-nostdin", "-n", "-xerror", "-max_alloc", "268435456",
            "-filter_threads", threads.ToString(CultureInfo.InvariantCulture), "-threads", threads.ToString(CultureInfo.InvariantCulture)];
        if (encoder?.Device is { } device) args.AddRange(["-vaapi_device", device]);
        var demuxer = MediaProcessor.VideoDemuxer(source);
        // Transport streams often have no keyframe index. Seeking directly can
        // discard all video until the next IDR, including the entire last segment.
        // Decode a bounded preroll and trim it on the output side.
        var preroll = demuxer == "mpegts" ? Math.Min(12, segmentStart ?? 0) : 0;
        if (segmentStart is { } start && start > preroll)
            args.AddRange(["-ss", (start - preroll).ToString("F3", CultureInfo.InvariantCulture)]);
        args.AddRange(["-protocol_whitelist", "file,pipe", "-f", demuxer, "-i", source,
            "-map", "0:V:0", "-map", "0:a:0?", "-sn", "-dn", "-map_metadata", plan.PreserveMetadata ? "0" : "-1"]);
        if (preroll > 0) args.AddRange(["-ss", preroll.ToString("F3", CultureInfo.InvariantCulture)]);
        args.AddRange(VideoArguments(plan, encoder, threads));
        if (plan.AudioCodec == "none") args.Add("-an");
        else if (plan.CopyAudio) args.AddRange(["-c:a", "copy"]);
        else
        {
            args.AddRange(["-c:a", plan.AudioCodec == "opus" ? "libopus" : "aac", "-b:a", $"{plan.AudioBitrateKbps}k"]);
            if (plan.AudioChannels is { } channels) args.AddRange(["-ac", channels.ToString(CultureInfo.InvariantCulture)]);
        }
        if (segmentDuration is { } duration)
        {
            args.AddRange(["-t", duration.ToString("F3", CultureInfo.InvariantCulture), "-output_ts_offset", segmentStart!.Value.ToString("F3", CultureInfo.InvariantCulture),
                "-muxdelay", "0", "-muxpreload", "0", "-progress", "pipe:1", "-stats_period", "1", "-nostats", "-f", "mpegts", destination]);
            return args;
        }
        if (plan.Container == "mp4") args.AddRange(["-movflags", "+faststart"]);
        if (plan.VideoCodec == "hevc" && plan.Container == "mp4") args.AddRange(["-tag:v", "hvc1"]);
        args.AddRange(["-progress", "pipe:1", "-stats_period", "1", "-nostats", "-f", plan.Container == "mkv" ? "matroska" : plan.Container, destination]);
        return args;
    }

    internal static List<string> VideoArguments(TranscodePlan p, EncoderCapability? encoder, int threads)
    {
        if (p.CopyVideo) return ["-c:v", "copy"];
        if (encoder is null) throw new InvalidOperationException("Missing encoder.");
        List<string> args = ["-c:v", encoder.Name, "-threads", threads.ToString(CultureInfo.InvariantCulture)];
        List<string> filters = [];
        if (p.Deinterlace) filters.Add("yadif");
        if (p.ToneMap) filters.Add("zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p");
        var w = p.MaxWidth is { } maxW ? $"min(iw,{maxW})" : "iw";
        var h = p.MaxHeight is { } maxH ? $"min(ih,{maxH})" : "ih";
        filters.Add($"scale=w='{w}':h='{h}':force_original_aspect_ratio=decrease:force_divisible_by=2");
        filters.Add(encoder.Device is not null ? "format=nv12,hwupload" : "format=yuv420p");
        args.AddRange(["-vf", string.Join(',', filters)]);
        if (p.MaxFps is { } fps) args.AddRange(["-fpsmax", fps.ToString(CultureInfo.InvariantCulture)]);
        else args.AddRange(["-fps_mode", "passthrough"]);
        if (encoder.Name is "libx264" or "libx265")
        {
            args.AddRange(["-preset", p.Speed switch { "fast" => "veryfast", "quality" => "slow", _ => "medium" }]);
            if (encoder.Name == "libx265") args.AddRange(["-x265-params", $"pools={threads}:frame-threads={threads}"]);
        }
        else if (encoder.Name.Contains("nvenc")) args.AddRange(["-preset", p.Speed switch { "fast" => "p2", "quality" => "p6", _ => "p4" }]);
        else if (encoder.Name == "libvpx-vp9" || encoder.Name == "libaom-av1") args.AddRange(["-cpu-used", p.Speed switch { "fast" => "6", "quality" => "2", _ => "4" }]);
        else if (encoder.Name == "libsvtav1") args.AddRange(["-preset", p.Speed switch { "fast" => "10", "quality" => "5", _ => "8" }]);
        if (p.RateControl == "quality")
        {
            var quality = p.Quality.ToString(CultureInfo.InvariantCulture);
            if (encoder.Name.Contains("nvenc")) args.AddRange(["-rc", "vbr", "-cq", quality, "-b:v", "0"]);
            else if (encoder.Name.Contains("qsv")) args.AddRange(["-global_quality", quality]);
            else if (encoder.Name.Contains("vaapi")) args.AddRange(["-rc_mode", "CQP", "-qp", quality]);
            else if (encoder.Name.Contains("amf")) args.AddRange(["-rc", "cqp", "-qp_i", quality, "-qp_p", quality]);
            else
            {
                args.AddRange(["-crf", quality]);
                if (encoder.Name is "libaom-av1" or "libvpx-vp9") args.AddRange(["-b:v", "0"]);
            }
        }
        else args.AddRange(["-b:v", $"{p.VideoBitrateKbps}k"]);
        return args;
    }
}
