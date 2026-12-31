using System.Net;
using System.Net.Http.Json;
using Dapper;
using Luma.Server.Features.Transcoding;
using Luma.Server.MediaProcessing;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;

namespace Luma.Server.Tests;

public sealed class TranscodeJobTests
{
    [Fact]
    public async Task Permanent_copy_and_replacement_publish_verified_videos_and_recycle_original()
    {
        await using var fixture = await PipelineFixture.CreateAsync();
        var source = Path.Combine(fixture.Root.Path, "clip.mkv");
        await MediaProcessor.RunAsync(fixture.Options.FfmpegPath, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=128x96:rate=8",
            "-t", "2", "-c:v", "mpeg4", "-threads", "1", source], default);
        var original = await File.ReadAllBytesAsync(source);
        await fixture.ScanAsync();
        long id;
        await using (var db = await fixture.Database.OpenAsync(default))
        {
            id = await db.ExecuteScalarAsync<long>("SELECT Id FROM Media WHERE FileName='clip.mkv'");
            await db.ExecuteAsync("UPDATE Media SET Preference='liked' WHERE Id=@id", new { id });
        }
        await using var host = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Testing")
            .UseSetting("Luma:Auth:TestBypass", "true").UseSetting("Luma:Files:Enabled", "true")
            .UseSetting("Luma:DatabasePath", fixture.Database.Path).UseSetting("Luma:Indexing:CachePath", fixture.Options.CachePath)
            .UseSetting("Luma:Indexing:Libraries:0:Id", "1").UseSetting("Luma:Indexing:Libraries:0:Name", "Fixture")
            .UseSetting("Luma:Indexing:Libraries:0:Path", fixture.Root.Path).UseSetting("Luma:Indexing:Libraries:0:Writable", "true"));
        using var client = host.CreateClient();
        var request = new TranscodeJobRequest(new(Encoder: "software"), MediaIds: [id]);
        var previewResponse = await client.PostAsJsonAsync("/api/transcodes/preview", request);
        previewResponse.EnsureSuccessStatusCode();
        var preview = (await previewResponse.Content.ReadFromJsonAsync<TranscodePreview>())!;
        Assert.Equal(1, preview.Eligible);
        Assert.Equal("clip.transcoded.mp4", preview.Items[0].Target);
        var copy = await RunAsync(client, request);
        Assert.Equal("completed", copy.State);
        Assert.NotNull(copy.OutputMediaId);
        Assert.Equal(original, await File.ReadAllBytesAsync(source));
        Assert.True(File.Exists(Path.Combine(fixture.Root.Path, "clip.transcoded.mp4")));
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync("/api/transcodes/jobs", request with { OutputMode = "replace" })).StatusCode);
        var overwrite = await RunAsync(client, request with { OutputMode = "replace", ConfirmReplace = true });
        Assert.Equal("completed", overwrite.State);
        Assert.False(File.Exists(source));
        Assert.True(File.Exists(Path.Combine(fixture.Root.Path, "clip.mp4")));
        await using var journal = await fixture.Database.OpenAsync(default);
        var recycled = await journal.ExecuteScalarAsync<string>("SELECT ReplacementId FROM FileOperations WHERE Id=@FileOperationId", overwrite);
        Assert.Equal(original, await File.ReadAllBytesAsync(Path.Combine(fixture.Root.Path, ".luma-trash", recycled!, "content")));
        Assert.Equal("liked", await journal.ExecuteScalarAsync<string>("SELECT Preference FROM Media WHERE Id=@OutputMediaId", overwrite));
        Assert.Contains("transcode-" + overwrite.Id, await client.GetStringAsync("/api/tasks"));
    }

    private static async Task<TranscodeJob> RunAsync(HttpClient client, TranscodeJobRequest request)
    {
        var response = await client.PostAsJsonAsync("/api/transcodes/jobs", request);
        response.EnsureSuccessStatusCode();
        var batch = (await response.Content.ReadFromJsonAsync<TranscodeBatchAccepted>())!;
        Assert.Equal(1, batch.Queued);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(45));
        while (true)
        {
            var jobs = (await client.GetFromJsonAsync<TranscodeJob[]>($"/api/transcodes/batches/{batch.BatchId}", timeout.Token))!;
            var job = Assert.Single(jobs);
            if (job.State is "failed" or "skipped" or "cancelled" || job.Stage == "needsAttention")
                Assert.Fail($"Conversion stopped: {job.State}/{job.Stage}/{job.FailureCode}");
            if (job.State == "completed") return job;
            await Task.Delay(200, timeout.Token);
        }
    }
}
