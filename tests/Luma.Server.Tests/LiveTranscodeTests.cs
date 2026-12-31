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
        await using var host = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Testing").UseSetting("Luma:Auth:TestBypass", "true")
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
        Assert.Equal(HttpStatusCode.NoContent, (await client.DeleteAsync(prefix)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync(session.PlaylistUrl)).StatusCode);
        Assert.False(Directory.Exists(Path.Combine(fixture.Options.CachePath, "live-transcodes", session.Id)));
        Assert.True(File.Exists(source));
    }
}
