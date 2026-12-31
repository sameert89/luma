using Luma.Server.Features.Transcoding;
using Luma.Server.Http;
using Luma.Server.MediaProcessing;

namespace Luma.Server.Tests;

public sealed class TranscodeEngineTests
{
    private static MediaMetadata Input(string codec = "h264", string pixelFormat = "yuv420p", string? transfer = null) =>
        new(1080, 1920, 60_000, null, new(codec, null, null, pixelFormat, null, "aac", null, "matroska", "30/1", null, transfer));

    [Fact]
    public void Planner_remuxes_compatible_streams_and_validates_advanced_settings()
    {
        var remux = TranscodePlanner.Plan(new(), Input(), 20_000_000);
        Assert.True(remux.CopyVideo);
        Assert.True(remux.CopyAudio);
        Assert.Equal("mp4", remux.Container);
        Assert.Equal(20_000_000, remux.EstimatedBytes);
        var encode = TranscodePlanner.Plan(new(MaxHeight: 720), Input(), 20_000_000);
        Assert.False(encode.CopyVideo);
        Assert.True(encode.CopyAudio);
        Assert.Throws<ApiRequestException>(() => TranscodePlanner.Plan(new(Container: "webm"), Input(), 100));
        Assert.Throws<ApiRequestException>(() => TranscodePlanner.Plan(new(VideoCodec: "copy", MaxHeight: 720), Input(), 100));
        Assert.Throws<ApiRequestException>(() => TranscodePlanner.Plan(new(VideoCodec: "h264"), Input("hevc", transfer: "smpte2084"), 100));
        Assert.True(TranscodePlanner.Plan(new(Preset: "space"), Input(), 100).SkipIfLarger);
        var target = TranscodePlanner.Plan(new(Preset: "target", TargetSizeMb: 10), Input(), 20_000_000);
        Assert.Equal(1165, target.VideoBitrateKbps);
        Assert.Equal(10_000_000, target.EstimatedBytes);
        Assert.False(target.CopyVideo);
    }

    [Fact]
    public void Progress_uses_microseconds_and_reports_remaining_time()
    {
        var parser = new FfmpegProgressParser(40_000, "libx264");
        Assert.Null(parser.Accept("out_time_us=10000000"));
        parser.Accept("fps=45.5");
        parser.Accept("speed=2.0x");
        parser.Accept("total_size=12345");
        var progress = parser.Accept("progress=continue")!;
        Assert.Equal(25, progress.Percent);
        Assert.Equal(15L, progress.EtaSeconds);
        Assert.Equal(45.5, progress.Fps);
        Assert.Equal(12345L, progress.Bytes);
    }

    [Fact]
    public async Task Transport_stream_named_mp4_can_be_probed_remuxed_and_streamed()
    {
        await using var fixture = await PipelineFixture.CreateAsync();
        using var processor = new MediaProcessor(fixture.Options);
        var source = Path.Combine(fixture.Root.Path, "Sub-Thai Sub-Eng.mp4");
        await MediaProcessor.RunAsync(fixture.Options.FfmpegPath, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24000/1001",
            "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-t", "8", "-c:v", "libx264", "-profile:v", "baseline", "-threads", "1", "-c:a", "aac", "-f", "mpegts", source], default);
        var metadata = await processor.ProbeAsync(source, default);
        Assert.Equal("mpegts", metadata.Playback!.Container);
        var caps = new EncoderCapabilities(fixture.Options, processor);
        var first = await caps.ForCodecAsync("h264", default);
        Assert.NotSame(first, await caps.ForCodecAsync("h264", default, refresh: true));
        var engine = new FfmpegTranscode(fixture.Options, processor, caps);
        var plan = TranscodePlanner.Plan(new(Encoder: "software"), metadata, new FileInfo(source).Length);
        var output = Path.Combine(fixture.Options.CachePath, "converted.mp4");
        var result = await engine.EncodeAsync(source, output, metadata, plan, 1, _ => { }, default);
        Assert.Equal("mov", MediaProcessor.VideoDemuxer(output));
        Assert.Equal("aac", result.Metadata.Playback!.AudioCodec);
        await engine.EncodeSegmentAsync(source, output + ".ts", plan, 0, 6, 1, _ => { }, default);
        await engine.EncodeSegmentAsync(source, output + ".last.ts", plan, 6, 2, 1, _ => { }, default);
        await File.WriteAllTextAsync(source, "#EXTM3U\nhttp://example.invalid/sample.ts");
        Assert.Equal("mov", MediaProcessor.VideoDemuxer(source));
        var error = await Assert.ThrowsAsync<ProcessingException>(() => processor.ProbeAsync(source, default));
        Assert.Contains("exit", error.Diagnostic);
        Assert.DoesNotContain(source, error.Diagnostic);
    }

    [Fact]
    public async Task Scheduler_prioritizes_live_and_releases_cancelled_waiters()
    {
        var scheduler = new TranscodeScheduler();
        scheduler.Configure(new(false, 1, 75, 2));
        using var initial = await scheduler.AcquireAsync(false, default);
        using var cancellation = new CancellationTokenSource();
        var batch = scheduler.AcquireAsync(false, cancellation.Token);
        var live = scheduler.AcquireAsync(true, default);
        Assert.Equal(2, scheduler.Snapshot.Waiting);
        initial.Dispose();
        using var liveLease = await live.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.False(batch.IsCompleted);
        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => batch);
        Assert.Equal(0, scheduler.Snapshot.Waiting);
        liveLease.Dispose();
        Assert.Equal(0, scheduler.Snapshot.Running);
    }

    [Fact]
    public async Task Software_encoder_is_tested_and_portrait_video_is_encoded_and_validated()
    {
        await using var fixture = await PipelineFixture.CreateAsync();
        using var processor = new MediaProcessor(fixture.Options);
        var source = Path.Combine(fixture.Root.Path, "portrait.mkv");
        var output = Path.Combine(fixture.Options.CachePath, "encoded.mp4");
        await MediaProcessor.RunAsync(fixture.Options.FfmpegPath, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=96x160:rate=10",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100", "-t", "2", "-c:v", "mpeg4", "-c:a", "aac", "-threads", "1", source], default);
        var metadata = await processor.ProbeAsync(source, default);
        var caps = new EncoderCapabilities(fixture.Options, processor);
        var supported = await caps.ForCodecAsync("h264", default);
        Assert.Contains(supported, c => c.Name == "libx264" && !c.Hardware);
        var engine = new FfmpegTranscode(fixture.Options, processor, caps);
        var plan = TranscodePlanner.Plan(new(Encoder: "software", MaxHeight: 80), metadata, new FileInfo(source).Length);
        var progress = new List<EncodeProgress>();
        var result = await engine.EncodeAsync(source, output, metadata, plan, 1, progress.Add, default);
        Assert.False(result.Skipped);
        Assert.Equal("h264", result.Metadata.Playback!.VideoCodec);
        Assert.Equal("aac", result.Metadata.Playback.AudioCodec);
        Assert.Equal(48, result.Metadata.Width);
        Assert.Equal(80, result.Metadata.Height);
        Assert.Contains(progress, p => p.Stage == "validating");
        Assert.True(File.Exists(source));
        Assert.True(File.Exists(output));
        Assert.True(result.Bytes > 0);
        Assert.Equal("libx264", result.Encoder);
    }
}
