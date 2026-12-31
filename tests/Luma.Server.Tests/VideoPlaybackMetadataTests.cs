using Dapper;
using Luma.Server.Features.Media;
using Luma.Server.MediaProcessing;

namespace Luma.Server.Tests;

public sealed class VideoPlaybackMetadataTests
{
    [Fact]
    public async Task Video_metadata_is_indexed_and_legacy_rows_backfill_without_rebuilding_posters()
    {
        await using var fixture = await PipelineFixture.CreateAsync();
        var path = Path.Combine(fixture.Root.Path, "clip.mp4");
        await MediaProcessor.RunAsync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=128x96:r=4",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100", "-t", "1", "-c:v", "mpeg4", "-c:a", "aac", "-threads", "1", path], default);
        await fixture.ScanAsync();
        await fixture.ProcessAllAsync();
        await using var db = await fixture.Database.OpenAsync(default);
        var id = await db.ExecuteScalarAsync<long>("SELECT Id FROM Media WHERE FileName='clip.mp4'");
        var browser = await BrowsingTests.BrowserAsync(fixture);
        var item = await browser.DetailAsync(id, default);
        Assert.Equal("mpeg4", item.VideoPlayback!.VideoCodec);
        Assert.Equal("aac", item.VideoPlayback.AudioCodec);
        Assert.False(item.VideoProbePending);
        Assert.True(item.VideoPlayback.Bitrate > 0);
        var thumb = await db.ExecuteScalarAsync<string>("SELECT ContentHash FROM CacheEntries WHERE MediaId=@id AND Variant='thumbnail'", new { id });
        await db.ExecuteAsync("UPDATE Media SET VideoPlaybackJson=NULL,VideoProbeRevision=NULL WHERE Id=@id", new { id });
        Assert.True((await browser.DetailAsync(id, default)).VideoProbePending);
        Assert.True(await fixture.Processor.BackfillVideoMetadataAsync(default));
        Assert.False(await fixture.Processor.BackfillVideoMetadataAsync(default));
        var backfilled = await browser.DetailAsync(id, default);
        Assert.Equal(item.VideoPlayback, backfilled.VideoPlayback);
        Assert.False(backfilled.VideoProbePending);
        Assert.Equal(thumb, await db.ExecuteScalarAsync<string>("SELECT ContentHash FROM CacheEntries WHERE MediaId=@id AND Variant='thumbnail'", new { id }));
        // Indexed browse is still available even after the source disappears.
        File.Delete(path);
        Assert.Equal(item.VideoPlayback, (await browser.DetailAsync(id, default)).VideoPlayback);
    }
}
