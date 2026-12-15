using Dapper;
using Luma.Server.Features.Storage;

namespace Luma.Server.Tests;

public sealed class StorageTests
{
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
}
