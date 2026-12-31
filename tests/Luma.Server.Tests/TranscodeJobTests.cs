using System.Net;
using System.Net.Http.Json;
using Dapper;
using Luma.Server.Features.Transcoding;
using Luma.Server.Features.Files;
using Luma.Server.Http;
using Luma.Server.MediaProcessing;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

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
        var collision = (await (await client.PostAsJsonAsync("/api/transcodes/preview", request)).Content.ReadFromJsonAsync<TranscodePreview>())!;
        Assert.Equal(0, collision.Eligible);
        Assert.Equal("indexed_destination_exists", Assert.Single(collision.Items).FailureCode);
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync("/api/transcodes/jobs", request)).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync("/api/transcodes/jobs", request with { OutputMode = "replace" })).StatusCode);
        var overwrite = await RunAsync(client, request with { OutputMode = "replace", ConfirmReplace = true });
        Assert.Equal("completed", overwrite.State);
        Assert.False(File.Exists(source));
        Assert.True(File.Exists(Path.Combine(fixture.Root.Path, "clip.mp4")));
        await using var journal = await fixture.Database.OpenAsync(default);
        var recycled = await journal.ExecuteScalarAsync<string>("SELECT ReplacementId FROM FileOperations WHERE Id=@FileOperationId", overwrite);
        Assert.Equal(original, await File.ReadAllBytesAsync(Path.Combine(fixture.Root.Path, ".luma-trash", recycled!, "content")));
        Assert.Equal("liked", await journal.ExecuteScalarAsync<string>("SELECT Preference FROM Media WHERE Id=@OutputMediaId", overwrite));
        var tasks = await client.GetFromJsonAsync<Luma.Server.Features.Status.BackgroundTask[]>("/api/tasks");
        var task = Assert.Single(tasks!, task => task.Id == "transcode-" + overwrite.Id);
        Assert.Equal(overwrite.OutputMediaId, task.Transcode!.OutputMediaId);
        Assert.Equal(overwrite.BatchId, task.Transcode.BatchId);
    }

    [Fact]
    public async Task Publication_with_damaged_staging_never_recycles_original()
    {
        await using var fixture = await PipelineFixture.CreateAsync();
        fixture.Root.Writable = true;
        var sourcePath = Path.Combine(fixture.Root.Path, "clip.mkv");
        await MediaProcessor.RunAsync(fixture.Options.FfmpegPath, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=128x96:rate=8",
            "-t", "2", "-c:v", "mpeg4", "-threads", "1", sourcePath], default);
        var original = await File.ReadAllBytesAsync(sourcePath);
        await fixture.ScanAsync();
        using var processor = new MediaProcessor(fixture.Options);
        var engine = new FfmpegTranscode(fixture.Options, processor, new(fixture.Options, processor));
        var metadata = await processor.ProbeAsync(sourcePath, default);
        var outputPath = Path.Combine(fixture.Options.CachePath, "verified.mp4");
        var options = new TranscodeOptions(Encoder: "software");
        var plan = TranscodePlanner.Plan(options, metadata, original.Length);
        var result = await engine.EncodeAsync(sourcePath, outputPath, metadata, plan, 1, _ => { }, default);
        var access = new MutationAccess(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["Luma:Files:Enabled"] = "true" }).Build());
        var operations = new FileOperations(fixture.Database, fixture.Options);
        var publisher = new TranscodePublisher(fixture.Database, fixture.Options, access, operations);
        var queue = new TranscodeJobQueue(fixture.Database, fixture.Options, access, operations, new(), processor, engine, publisher, NullLogger<TranscodeJobQueue>.Instance);
        await using var db = await fixture.Database.OpenAsync(default);
        var id = await db.ExecuteScalarAsync<long>("SELECT Id FROM Media WHERE FileName='clip.mkv'");
        var batch = await queue.EnqueueAsync(new(options, "replace", [id], ConfirmReplace: true), default);
        var job = Assert.Single(await queue.BatchAsync(batch.BatchId, default));
        await db.ExecuteAsync("UPDATE TranscodeJobs SET State='running' WHERE Id=@Id", job);
        await publisher.PublishAsync(job, await TranscodeSource.FindAsync(fixture.Database, id, default), outputPath, result, default);
        var published = await queue.GetAsync(job.Id, default);
        Assert.Equal("publishing", published.State);
        Assert.NotNull(published.FileOperationId);
        await Assert.ThrowsAsync<ApiRequestException>(() => queue.CancelAsync(job.Id, false, default));
        await Assert.ThrowsAsync<ApiRequestException>(() => operations.CancelAsync(published.FileOperationId!, default));
        // Simulate a damaged staged upload before the journal worker starts replacing the source.
        var staging = MutationPaths.Internal(fixture.Root, MutationPaths.UploadDirectory, job.Id);
        await File.AppendAllTextAsync(staging, "damaged");
        var worker = new FileOperationWorker(operations, fixture.Database, NullLogger<FileOperationWorker>.Instance);
        var operation = await worker.ClaimAsync(default);
        Assert.NotNull(operation);
        await worker.ExecuteOperationAsync(operation, false, default);
        await publisher.ReconcileAsync(default);
        Assert.Equal("needsAttention", (await queue.GetAsync(job.Id, default)).Stage);
        Assert.Equal(original, await File.ReadAllBytesAsync(sourcePath));
        Assert.False(File.Exists(Path.Combine(fixture.Root.Path, "clip.mp4")));
        var replacement = await operations.GetAsync(operation.ReplacementId!, default);
        Assert.Equal("queued", replacement.State);
    }

    [Fact]
    public async Task Recursive_batches_exclude_photos_and_cancel_waiting_jobs_without_touching_sources()
    {
        await using var fixture = await PipelineFixture.CreateAsync();
        Directory.CreateDirectory(Path.Combine(fixture.Root.Path, "nested"));
        await File.WriteAllTextAsync(Path.Combine(fixture.Root.Path, "clip.mp4"), "video");
        await File.WriteAllTextAsync(Path.Combine(fixture.Root.Path, "nested", "other.mkv"), "video");
        await File.WriteAllTextAsync(Path.Combine(fixture.Root.Path, "photo.jpg"), "photo");
        await fixture.ScanAsync();
        using var processor = new MediaProcessor(fixture.Options);
        var access = new MutationAccess(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["Luma:Files:Enabled"] = "true" }).Build());
        var operations = new FileOperations(fixture.Database, fixture.Options);
        var publisher = new TranscodePublisher(fixture.Database, fixture.Options, access, operations);
        var queue = new TranscodeJobQueue(fixture.Database, fixture.Options, access, operations, new(), processor,
            new(fixture.Options, processor, new(fixture.Options, processor)), publisher, NullLogger<TranscodeJobQueue>.Instance);
        await using var db = await fixture.Database.OpenAsync(default);
        var folder = await db.ExecuteScalarAsync<long>("SELECT Id FROM Folders WHERE RelativePath=''");
        var request = new TranscodeJobRequest(new(), FolderId: folder, Recursive: true);
        var readonlyPreview = await queue.PreviewAsync(request, default);
        Assert.Equal(0, readonlyPreview.Eligible);
        Assert.All(readonlyPreview.Items, item => Assert.Equal("read_only_library", item.FailureCode));
        fixture.Root.Writable = true;
        Assert.Equal(1, (await queue.PreviewAsync(request with { Recursive = false }, default)).Eligible);
        Assert.Equal(2, (await queue.PreviewAsync(request, default)).Eligible);
        var batch = await queue.EnqueueAsync(request, default);
        Assert.Equal(2, batch.Queued);
        var interrupted = await queue.BatchAsync(batch.BatchId, default);
        var stages = interrupted.Select(job => MutationPaths.Internal(fixture.Root, MutationPaths.UploadDirectory, job.Id)).ToArray();
        foreach (var stage in stages)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(stage)!);
            await File.WriteAllTextAsync(stage, "partial conversion");
        }
        await db.ExecuteAsync("UPDATE TranscodeJobs SET State='running' WHERE Id=@Id", interrupted[0]);
        await db.ExecuteAsync("UPDATE TranscodeJobs SET State='cancelling' WHERE Id=@Id", interrupted[1]);
        await queue.RecoverInterruptedAsync(default);
        Assert.Equal("queued", (await queue.GetAsync(interrupted[0].Id, default)).State);
        Assert.Equal("cancelled", (await queue.GetAsync(interrupted[1].Id, default)).State);
        Assert.All(stages, stage => Assert.False(File.Exists(stage)));
        await queue.CancelAsync(batch.BatchId, true, default);
        Assert.All(await queue.BatchAsync(batch.BatchId, default), job => Assert.Equal("cancelled", job.State));
        Assert.Equal(0, await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM FileOperations"));
        Assert.Equal("video", await File.ReadAllTextAsync(Path.Combine(fixture.Root.Path, "clip.mp4")));
        Assert.Equal("video", await File.ReadAllTextAsync(Path.Combine(fixture.Root.Path, "nested", "other.mkv")));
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
