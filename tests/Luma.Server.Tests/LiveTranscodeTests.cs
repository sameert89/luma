using System.Collections.Concurrent;
using Microsoft.Extensions.Logging;
using System.Net;
using System.Net.Http.Json;
using Dapper;
using Luma.Server.Features.Transcoding;
using Luma.Server.MediaProcessing;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;

namespace Luma.Server.Tests;

public sealed class LiveTranscodeTests
{
    [Theory]
    [InlineData(80, 1)]
    [InlineData(6000, 1)]
    [InlineData(24005, 4)]
    [InlineData(24760, 5)]
    public void Audio_padding_does_not_create_an_empty_video_segment(long duration, int count) =>
        Assert.Equal(count, LiveTranscodes.SegmentCount(duration));

    [Fact]
    public async Task Seekable_live_segments_are_created_on_demand_and_removed_on_close()
    {
        await using var fixture = await PipelineFixture.CreateAsync();
        var source = Path.Combine(fixture.Root.Path, "clip.mkv");
        await MediaProcessor.RunAsync(fixture.Options.FfmpegPath, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=128x96:rate=8",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100", "-t", "14", "-c:v", "mpeg4", "-c:a", "aac", "-threads", "1", source], default);
        await fixture.ScanAsync();
        long id;
        await using (var db = await fixture.Database.OpenAsync(default))
            id = await db.ExecuteScalarAsync<long>("SELECT Id FROM Media WHERE FileName='clip.mkv'");
        var messages = new ConcurrentQueue<string>();
        await using var host = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Testing")
            .ConfigureLogging(logging => logging.AddProvider(new CaptureProvider(messages)))
            .UseSetting("Luma:Auth:TestBypass", "true")
            .UseSetting("Luma:DatabasePath", fixture.Database.Path)
            .UseSetting("Luma:Indexing:CachePath", fixture.Options.CachePath)
            .UseSetting("Luma:Indexing:Libraries:0:Id", "1")
            .UseSetting("Luma:Indexing:Libraries:0:Name", "Fixture")
            .UseSetting("Luma:Indexing:Libraries:0:Path", fixture.Root.Path));
        using var client = host.CreateClient();
        var response = await client.PostAsJsonAsync($"/api/transcodes/live/{id}", new LiveTranscodeRequest("original", "software"));
        response.EnsureSuccessStatusCode();
        var session = (await response.Content.ReadFromJsonAsync<LiveTranscodeSession>())!;
        var prefix = $"/api/transcodes/live/{session.Id}";
        var playlist = await client.GetStringAsync(session.PlaylistUrl);
        Assert.Contains("#EXT-X-PLAYLIST-TYPE:VOD", playlist);
        Assert.Contains("2.ts", playlist);
        Assert.Equal(0, (await client.GetFromJsonAsync<LiveTranscodeStatus>(prefix + "/status"))!.CachedSegments);
        // Seek straight to the last segment: no preceding video has been encoded.
        var segment = await client.GetAsync(prefix + "/2.ts");
        segment.EnsureSuccessStatusCode();
        var bytes = await segment.Content.ReadAsByteArrayAsync();
        Assert.True(bytes.Length > 0);
        Assert.Equal(0x47, bytes[0]);
        Assert.Equal("video/mp2t", segment.Content.Headers.ContentType!.MediaType);
        var status = (await client.GetFromJsonAsync<LiveTranscodeStatus>(prefix + "/status"))!;
        Assert.Equal(1, status.CachedSegments);
        var segmentPath = Path.Combine(fixture.Options.CachePath, "live-transcodes", session.Id, "2.ts");
        var timestamp = await MediaProcessor.RunAsync(fixture.Options.FfprobePath, ["-v", "error", "-f", "mpegts", "-show_entries", "format=start_time", "-of", "default=noprint_wrappers=1:nokey=1", segmentPath], default);
        Assert.InRange(double.Parse(timestamp.Trim(), System.Globalization.CultureInfo.InvariantCulture), 11.8, 12.3);
        Assert.Equal(bytes.Length, status.CachedBytes);
        Assert.Equal(bytes, await client.GetByteArrayAsync(prefix + "/2.ts"));
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync(prefix + "/3.ts")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync(prefix + "/failure", new PlaybackFailure("private/path"))).StatusCode);
        var report = new PlaybackFailure("media3");
        var snapshot = await client.PostAsJsonAsync(prefix + "/failure", report);
        snapshot.EnsureSuccessStatusCode();
        Assert.Equal(1, (await snapshot.Content.ReadFromJsonAsync<LiveTranscodeStatus>())!.CachedSegments);
        (await client.PostAsJsonAsync(prefix + "/failure", report)).EnsureSuccessStatusCode();
        Assert.Single(messages, m => m.Contains($"Error Live session {session.Id} media {id} player failed: media3"));
        // A failed source check must be visible even when the player only reports a failed HLS request.
        await File.AppendAllTextAsync(source, "changed");
        Assert.Equal(HttpStatusCode.Conflict, (await client.GetAsync(prefix + "/0.ts")).StatusCode);
        Assert.Equal("source_changed", (await client.GetFromJsonAsync<LiveTranscodeStatus>(prefix + "/status"))!.Progress.Stage);
        Assert.Contains(messages, m => m.Contains($"Error Live session {session.Id} media {id} segment 0") && m.Contains("source_changed"));
        Assert.Equal(HttpStatusCode.NoContent, (await client.DeleteAsync(prefix)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync(session.PlaylistUrl)).StatusCode);
        Assert.False(Directory.Exists(Path.Combine(fixture.Options.CachePath, "live-transcodes", session.Id)));
        Assert.True(File.Exists(source));
    }

    [Fact]
    public async Task Failed_probe_logs_the_tool_error_with_the_public_trace_id()
    {
        await using var fixture = await PipelineFixture.CreateAsync();
        await File.WriteAllTextAsync(Path.Combine(fixture.Root.Path, "private-video.mp4"), "invalid MP4 bytes");
        await fixture.ScanAsync();
        await using var db = await fixture.Database.OpenAsync(default);
        var id = await db.ExecuteScalarAsync<long>("SELECT Id FROM Media WHERE FileName='private-video.mp4'");
        var messages = new ConcurrentQueue<string>();
        await using var host = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Testing")
            .ConfigureLogging(logging => logging.AddProvider(new CaptureProvider(messages)))
            .UseSetting("Luma:Auth:TestBypass", "true")
            .UseSetting("Luma:DatabasePath", fixture.Database.Path)
            .UseSetting("Luma:Indexing:CachePath", fixture.Options.CachePath)
            .UseSetting("Luma:Indexing:Libraries:0:Id", "1")
            .UseSetting("Luma:Indexing:Libraries:0:Name", "Fixture")
            .UseSetting("Luma:Indexing:Libraries:0:Path", fixture.Root.Path));
        using var client = host.CreateClient();
        var response = await client.PostAsJsonAsync($"/api/transcodes/live/{id}", new LiveTranscodeRequest());
        Assert.Equal(HttpStatusCode.UnprocessableEntity, response.StatusCode);
        var body = await response.Content.ReadAsStringAsync();
        var problem = System.Text.Json.JsonDocument.Parse(body).RootElement;
        Assert.Equal("missing_mp4_index", problem.GetProperty("code").GetString());
        var trace = problem.GetProperty("traceId").GetString();
        Assert.False(string.IsNullOrEmpty(trace));
        Assert.DoesNotContain("private-video", body);
        Assert.DoesNotContain("moov atom", body);
        var log = Assert.Single(messages, m => m.StartsWith("Error ", StringComparison.Ordinal));
        Assert.Contains(trace, log);
        Assert.Contains("probing", log);
        Assert.Contains("ffprobe", log);
        Assert.Contains("format=mov exit", log);
        Assert.Contains("moov atom not found", log);
        Assert.DoesNotContain("private-video", log);
    }

    private sealed class CaptureProvider(ConcurrentQueue<string> messages) : ILoggerProvider
    {
        public ILogger CreateLogger(string categoryName) =>
            categoryName == typeof(LiveTranscodes).FullName ? new Capture(messages) : Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance;
        public void Dispose() { }

        private sealed class Capture(ConcurrentQueue<string> messages) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
            public bool IsEnabled(LogLevel logLevel) => true;
            public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? error, Func<TState, Exception?, string> formatter) =>
                messages.Enqueue($"{logLevel} {formatter(state, error)}");
        }
    }
}
