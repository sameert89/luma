using Dapper;
using Luma.Server.Features.Storage;

namespace Luma.Server.Tests;

public sealed class StorageTests
{
    [Fact]
    public async Task Duplicate_job_drains_multiple_pages_without_a_client_and_reuses_hashes()
    {
        await using var f = await PipelineFixture.CreateAsync();
        for (var i = 0; i < 65; i++)
            await File.WriteAllTextAsync(Path.Combine(f.Root.Path, $"{i}.jpg"), "match");
        await f.ScanAsync();
        var scans = new DuplicateScans(f.Database, f.Options,
            Microsoft.Extensions.Logging.Abstractions.NullLogger<DuplicateScans>.Instance);
        using var request = new CancellationTokenSource();
        var job = await scans.QueueAsync(1, request.Token);
        request.Cancel();
        Assert.Equal(job.Id, (await scans.QueueAsync(1, default)).Id);
        Assert.True(await scans.RunNextAsync(default));
        Assert.False(await scans.RunNextAsync(default));
        Assert.Equal(job with { State = "completed", Processed = 65 }, Assert.Single(await scans.LatestAsync(1, default)));
        Assert.Equal(65, Assert.Single(await Duplicates.GroupsAsync(f.Database, 1, "all", null, null, default)).Count);

        var second = await scans.QueueAsync(1, default);
        await scans.CancelAsync(second.Id, default);
        Assert.False(await scans.RunNextAsync(default));
        Assert.Equal("cancelled", Assert.Single(await scans.LatestAsync(1, default)).State);
        var retry = await scans.QueueAsync(0, default, second.Id);
        Assert.True(await scans.RunNextAsync(default));
        Assert.Equal(retry with { State = "completed" }, Assert.Single(await scans.LatestAsync(1, default)));
    }

    [Fact]
    public async Task Duplicate_pages_use_indexed_hashes_and_preserve_order_without_originals()
    {
        await using var f = await PipelineFixture.CreateAsync();
        for (var i = 0; i < 55; i++)
        {
            var content = new string((char)('a' + i % 26), 100 + i);
            await File.WriteAllTextAsync(Path.Combine(f.Root.Path, $"a-{i}.jpg"), content);
            await File.WriteAllTextAsync(Path.Combine(f.Root.Path, $"b-{i}.jpg"), content);
        }
        await f.ScanAsync();
        long after = 0;
        while (true)
        {
            var batch = await Duplicates.ScanAsync(f.Database, f.Options, 1, after, default);
            if (!batch.More) break;
            after = batch.Next;
        }
        Directory.Move(f.Root.Path, f.Root.Path + "-offline");
        var first = await Duplicates.GroupsAsync(f.Database, 1, "all", null, null, default, 51);
        var candidates = await Duplicates.CandidatesAsync(f.Database, 1, "image", 0, default);
        Assert.Equal(55, candidates.Count(x => x.Id != x.KeepId));
        Assert.Empty(await Duplicates.CandidatesAsync(f.Database, 1, "video", 0, default));
        Assert.Empty(await Duplicates.CandidatesAsync(f.Database, 1, "all", candidates[^1].Id, default));
        Assert.Equal(51, first.Length);
        var last = first[49];
        var next = await Duplicates.GroupsAsync(f.Database, 1, "all", last.ExtraBytes, last.Hash, default, 51);
        Assert.Equal(5, next.Length);
        Assert.Equal(55, first.Take(50).Concat(next).Select(g => g.Hash).Distinct().Count());
        Assert.Equal(Enumerable.Range(100, 55).Reverse().Select(x => (long)x),
            first.Take(50).Concat(next).Select(g => g.ExtraBytes));
        Assert.All(first.Concat(next), group => Assert.Equal(2, group.Copies.Length));
        Assert.Equal(10, (await Duplicates.GroupsAsync(f.Database, 1, "all", null, null, default)).Length);
    }

    [Fact]
    public async Task Duplicate_batch_keeps_one_copy_and_reports_completed_operations()
    {
        await using var f = await PipelineFixture.CreateAsync();
        f.Root.Writable = true;
        var operations = new Luma.Server.Features.Files.FileOperations(f.Database, f.Options);
        var worker = new Luma.Server.Features.Files.FileOperationWorker(operations, f.Database,
            Microsoft.Extensions.Logging.Abstractions.NullLogger<Luma.Server.Features.Files.FileOperationWorker>.Instance);
        foreach (var name in new[] { "a.jpg", "b.jpg", "c.jpg" })
            await File.WriteAllTextAsync(Path.Combine(f.Root.Path, name), "identical");
        await f.ScanAsync();
        await Duplicates.ScanAsync(f.Database, f.Options, 1, 0, default);
        var group = Assert.Single(await Duplicates.GroupsAsync(f.Database, 1, "all", null, null, default));
        var keep = group.Copies[0];
        var requests = group.Copies.Skip(1).Select(copy => new Cleanup(1, copy.Id, keep.Id, group.Hash, false)).ToArray();
        await Assert.ThrowsAsync<Luma.Server.Http.ApiRequestException>(() =>
            Duplicates.QueueBatchAsync([requests[0], new(1, keep.Id, requests[0].RemoveId, group.Hash, false)], f.Database, operations, default));
        var queued = await Duplicates.QueueBatchAsync(requests, f.Database, operations, default);
        Assert.Equal(2, queued.Length);
        Assert.All(queued, result => { Assert.NotNull(result.OperationId); Assert.Null(result.Error); });
        Assert.All(await Duplicates.CleanupStatusAsync(f.Database, 1, default), status => Assert.Equal("queued", status.State));
        foreach (var _ in queued)
        {
            var row = await worker.ClaimAsync(default);
            Assert.NotNull(row);
            await worker.ExecuteOperationAsync(row, false, default);
        }
        Assert.All(await Duplicates.CleanupStatusAsync(f.Database, 1, default), status => Assert.Equal("completed", status.State));
        Assert.Empty(await Duplicates.GroupsAsync(f.Database, 1, "all", null, null, default));
        Assert.True(File.Exists(Path.Combine(f.Root.Path, keep.RelativePath)));
    }

    [Fact]
    public async Task Storage_counts_each_file_once_and_reconciles_others()
    {
        await using var f = await PipelineFixture.CreateAsync();
        Directory.CreateDirectory(Path.Combine(f.Root.Path, "a/b"));
        await File.WriteAllBytesAsync(Path.Combine(f.Root.Path, "a/b/video.mp4"), new byte[45]);
        await File.WriteAllBytesAsync(Path.Combine(f.Root.Path, "a/note.txt"), new byte[20]);
        await File.WriteAllBytesAsync(Path.Combine(f.Root.Path, "pic.jpg"), new byte[6]);
        await f.ScanAsync();
        Task<StoragePage> Page(string kind, bool files) => StorageEndpoints.GetAsync(f.Database, f.Options, 1, kind, files, null, null, default);
        var first = await Page("all", false);
        Assert.True(first.Scanned);
        Assert.Equal(71, first.Total);
        Assert.Equal([65L, 6L], first.Items.Select(x => x.Bytes));
        Assert.Equal(["video", "other", "image"], (await Page("all", true)).Items.Select(x => x.Kind));
        Assert.Equal("unsupported", Assert.Single((await Page("other", false)).Items).Kind);
        File.Delete(Path.Combine(f.Root.Path, "a/note.txt"));
        await f.ScanAsync();
        Assert.Equal(51, (await Page("all", true)).Total);
        await using var db = await f.Database.OpenAsync(default);
        await db.ExecuteAsync("UPDATE Folders SET Hidden=1 WHERE RelativePath='a'");
        Assert.Equal(6, (await Page("all", false)).Total);
        Assert.Empty((await Page("video", true)).Items);
    }

    [Fact]
    public async Task Hashes_are_reused_but_a_changed_copy_cannot_be_cleaned()
    {
        await using var f = await PipelineFixture.CreateAsync();
        var original = Path.Combine(f.Root.Path, "original.jpg");
        var copy = Path.Combine(f.Root.Path, "copy.jpg");
        await File.WriteAllTextAsync(original, "first");
        File.Copy(original, copy);
        await File.WriteAllTextAsync(Path.Combine(f.Root.Path, "different.jpg"), "other");
        await File.WriteAllTextAsync(Path.Combine(f.Root.Path, "unique.jpg"), "unique");
        await f.ScanAsync();
        Assert.Equal(3, (await Duplicates.ScanAsync(f.Database, f.Options, 1, 0, default)).Checked);
        Assert.Equal(0, (await Duplicates.ScanAsync(f.Database, f.Options, 1, 0, default)).Checked);
        var group = Assert.Single(await Duplicates.GroupsAsync(f.Database, 1, "all", null, null, default));
        Assert.Equal(5, group.ExtraBytes);
        Assert.Equal(2, group.Copies.Length);
        Assert.True(await Duplicates.EqualAsync(original, copy, default));
        await File.WriteAllTextAsync(copy, "other");
        Assert.False(await Duplicates.EqualAsync(original, copy, default));
        await f.ScanAsync(force: true);
        Assert.Empty(await Duplicates.GroupsAsync(f.Database, 1, "all", null, null, default));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Cleanup_reserves_the_retained_file_and_rechecks_content_before_staging(bool changed)
    {
        await using var f = await PipelineFixture.CreateAsync();
        f.Root.Writable = true;
        var operations = new Luma.Server.Features.Files.FileOperations(f.Database, f.Options);
        var worker = new Luma.Server.Features.Files.FileOperationWorker(operations, f.Database,
            Microsoft.Extensions.Logging.Abstractions.NullLogger<Luma.Server.Features.Files.FileOperationWorker>.Instance);
        await File.WriteAllTextAsync(Path.Combine(f.Root.Path, "a.jpg"), "hello");
        await File.WriteAllTextAsync(Path.Combine(f.Root.Path, "b.jpg"), "hello");
        await f.ScanAsync();
        await Duplicates.ScanAsync(f.Database, f.Options, 1, 0, default);
        var group = Assert.Single(await Duplicates.GroupsAsync(f.Database, 1, "image", null, null, default));
        var keep = group.Copies[0];
        var remove = group.Copies[1];
        await Duplicates.QueueAsync(new(1, remove.Id, keep.Id, group.Hash, false), f.Database, operations, default);
        await Assert.ThrowsAsync<Luma.Server.Http.ApiRequestException>(() =>
            operations.QueueAsync(new(1, "delete", keep.RelativePath), default));
        if (changed) await File.WriteAllTextAsync(Path.Combine(f.Root.Path, keep.RelativePath), "other");
        var job = await worker.ClaimAsync(default);
        Assert.NotNull(job);
        await worker.ExecuteOperationAsync(job, false, default);
        Assert.True(File.Exists(Path.Combine(f.Root.Path, keep.RelativePath)));
        Assert.Equal(changed, File.Exists(Path.Combine(f.Root.Path, remove.RelativePath)));
    }

    [Fact]
    public async Task Equal_size_files_page_across_kinds_without_duplicates_or_source_access()
    {
        await using var f = await PipelineFixture.CreateAsync();
        for (var i = 0; i < 35; i++)
            await File.WriteAllBytesAsync(Path.Combine(f.Root.Path, i + (i % 2 == 0 ? ".jpg" : ".txt")), new byte[10]);
        await f.ScanAsync();
        Directory.Move(f.Root.Path, f.Root.Path + "-offline");
        var first = await StorageEndpoints.GetAsync(f.Database, f.Options, 1, "all", true, null, null, default);
        Assert.True(first.More);
        var last = first.Items[^1];
        var next = await StorageEndpoints.GetAsync(f.Database, f.Options, 1, "all", true, last.Bytes, last.Id, default);
        Assert.False(next.More);
        Assert.Equal(35, first.Items.Concat(next.Items).DistinctBy(x => x.Id).Count());
        Assert.Equal(350, next.Total);
    }

    [Fact]
    public async Task Drill_down_and_folder_size_sort_share_visible_recursive_totals()
    {
        await using var f = await PipelineFixture.CreateAsync();
        foreach (var name in new[] { "A/deep", "A/private", "B", "C" })
            Directory.CreateDirectory(Path.Combine(f.Root.Path, name));
        foreach (var (path, size) in new[] { ("A/deep/video.mp4", 20), ("A/note.txt", 4), ("A/private/hidden.jpg", 400), ("B/b.jpg", 3), ("C/c.jpg", 30) })
            await File.WriteAllBytesAsync(Path.Combine(f.Root.Path, path), new byte[size]);
        await f.ScanAsync();
        await using var db = await f.Database.OpenAsync(default);
        await db.ExecuteAsync("UPDATE Folders SET Hidden=1 WHERE RelativePath='A/private'");
        var signer = new Luma.Server.Features.Media.CursorSigner(f.Database);
        await signer.InitializeAsync(default);
        var browser = new Luma.Server.Features.Libraries.LibraryBrowser(f.Database, signer);
        var first = await browser.FoldersAsync(1, null, 2, null, default, "size", "desc");
        Assert.Equal(["C", "A"], first.Items.Select(x => x.Name));
        var next = await browser.FoldersAsync(1, null, 2, first.NextCursor, default, "size", "desc");
        Assert.Equal("B", Assert.Single(next.Items).Name);
        var previous = await browser.FoldersAsync(1, null, 2, next.PreviousCursor, default, "size", "desc");
        Assert.Equal(["C", "A"], previous.Items.Select(x => x.Name));
        Assert.Equal(["B", "A", "C"], (await browser.FoldersAsync(1, null, 3, null, default, "size", "asc")).Items.Select(x => x.Name));
        var folder = first.Items[1].Id;
        Task<StoragePage> Page(bool files, bool direct = false) =>
            StorageEndpoints.GetAsync(f.Database, f.Options, 1, "all", files, null, null, default, folder, direct);
        var inside = await Page(false);
        Assert.Equal("A", inside.FolderPath);
        Assert.Equal(24, inside.Total);
        Assert.Equal([20L, 4L], inside.Items.Select(x => x.Bytes));
        Assert.Equal(["A/deep/video.mp4", "A/note.txt"], (await Page(true)).Items.Select(x => x.Name));
        Assert.Equal(4, (await Page(true, true)).Total);
    }
}
