using System.IO.Hashing;
using Dapper;
using Luma.Server.Data;
using Luma.Server.Features.Files;
using Luma.Server.Features.Indexing;
using Luma.Server.Features.Libraries;
using Luma.Server.Http;

namespace Luma.Server.Features.Storage;

public sealed record ScanBatch(long Next, int Checked, int Skipped, bool More);
public sealed record DuplicateCopy(long Id, long FolderId, string RelativePath, long SizeBytes, long SourceRevision);
public sealed record DuplicateGroup(string Hash, long ExtraBytes, long Count, DuplicateCopy[] Copies);
public sealed record Cleanup(long LibraryId, long RemoveId, long KeepId, string Hash, bool Permanent);

internal static class Duplicates
{
    private static readonly SemaphoreSlim Reader = new(1);
    private const string Visible = "m.LibraryId=@libraryId AND m.Availability='present' AND m.FolderId NOT IN (" + HiddenFolders.Descendants + ")";
    private const string Join = " FROM StorageHashes h JOIN Media m ON m.Id=h.MediaId AND m.SourceRevision=h.Revision WHERE " + Visible;

    // A request is a bounded unit of work. Disconnecting stops I/O and a later scan reuses completed rows.
    internal static async Task<ScanBatch> ScanAsync(Database database, IndexingOptions options, long libraryId, long after, CancellationToken ct)
    {
        var root = options.Libraries.Find(x => x.Id == libraryId) ?? throw ApiRequestException.Missing();
        await Reader.WaitAsync(ct);
        try
        {
            await using var db = await database.OpenAsync(ct);
            var page = (await db.QueryAsync<DuplicateCopy>(new CommandDefinition($"""
                SELECT m.Id,m.FolderId,m.RelativePath,m.SizeBytes,m.SourceRevision FROM Media m
                WHERE {Visible} AND m.Id>@after AND m.SizeBytes>0
                AND NOT EXISTS(SELECT 1 FROM StorageHashes h WHERE h.MediaId=m.Id AND h.Revision=m.SourceRevision)
                AND EXISTS(SELECT 1 FROM Media p WHERE p.LibraryId=m.LibraryId AND p.SizeBytes=m.SizeBytes
                    AND p.Availability='present' AND p.Id<>m.Id AND p.FolderId NOT IN ({HiddenFolders.Descendants}))
                ORDER BY m.Id LIMIT 32
                """, new { libraryId, after }, cancellationToken: ct))).ToArray();
            var skipped = 0;
            foreach (var item in page)
            {
                ct.ThrowIfCancellationRequested();
                try
                {
                    var path = SourcePaths.Resolve(root, item.RelativePath);
                    var stamp = File.GetLastWriteTimeUtc(path);
                    await using var input = Open(path);
                    var hash = new XxHash128();
                    await hash.AppendAsync(input, ct);
                    if (input.Length != item.SizeBytes || File.GetLastWriteTimeUtc(path) != stamp) { skipped++; continue; }
                    await database.YieldToForegroundAsync(ct);
                    await db.ExecuteAsync(new CommandDefinition("""
                        INSERT INTO StorageHashes SELECT Id,SourceRevision,@digest FROM Media
                        WHERE Id=@Id AND SourceRevision=@SourceRevision AND Availability='present' AND RelativePath=@RelativePath
                        ON CONFLICT(MediaId) DO UPDATE SET Revision=excluded.Revision,Xxh128=excluded.Xxh128
                        """, new { item.Id, item.SourceRevision, item.RelativePath, digest = hash.GetHashAndReset() }, cancellationToken: ct));
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { skipped++; }
            }
            return new(page.LastOrDefault()?.Id ?? after, page.Length, skipped, page.Length == 32);
        }
        finally { Reader.Release(); }
    }

    internal static async Task<DuplicateGroup[]> GroupsAsync(Database database, long libraryId, string kind, long? extra, string? hash, CancellationToken ct)
    {
        if (kind is not ("all" or "image" or "video")) throw ApiRequestException.Invalid();
        await using var db = await database.OpenAsync(ct);
        // SQLite executes synchronously; interrupt native work when the client leaves.
        using var interrupt = ct.Register(() => SQLitePCL.raw.sqlite3_interrupt(db.Handle));
        ct.ThrowIfCancellationRequested();
        var filter = kind == "all" ? "" : " AND m.MediaType=@kind";
        // Hashes are sparse until a scan completes. Start with known hashes instead of
        // scanning every media row in the library to discover whether it has a hash.
        const string hashedCandidates = " FROM StorageHashes h CROSS JOIN Media m ON m.Id=h.MediaId AND m.SourceRevision=h.Revision WHERE " + Visible;
        var rows = await db.QueryAsync<(string Hash, long Extra, long Count, long Id, long Folder, string Path, long Size, long Revision)>(new CommandDefinition($"""
            WITH candidates AS MATERIALIZED (
                SELECT h.Xxh128,m.Id,m.FolderId,m.RelativePath,m.SizeBytes,m.SourceRevision {hashedCandidates} {filter}
            ), groupsPage AS (
                SELECT Xxh128,SizeBytes,(COUNT(*)-1)*SizeBytes savings,COUNT(*) copies FROM candidates
                GROUP BY Xxh128,SizeBytes HAVING COUNT(*)>1 AND (@extra IS NULL OR (savings,hex(Xxh128))<(@extra,@hash))
                ORDER BY savings DESC,hex(Xxh128) DESC LIMIT 10
            ), ranked AS (
                SELECT hex(g.Xxh128) digest,g.savings,g.copies,c.Id,c.FolderId,c.RelativePath,c.SizeBytes,c.SourceRevision,
                ROW_NUMBER() OVER(PARTITION BY g.Xxh128,g.SizeBytes ORDER BY length(c.RelativePath),c.Id) n
                FROM groupsPage g JOIN candidates c USING(Xxh128,SizeBytes)
            )
            SELECT digest,savings,copies,Id,FolderId,RelativePath,SizeBytes,SourceRevision FROM ranked
            WHERE n<=100 ORDER BY savings DESC,digest DESC,n
            """, new { libraryId, kind, extra, hash }, cancellationToken: ct));
        return rows.GroupBy(x => (x.Hash, x.Extra, x.Count)).Select(g => new DuplicateGroup(g.Key.Hash, g.Key.Extra,
            g.Key.Count, g.Select(x => new DuplicateCopy(x.Id, x.Folder, x.Path, x.Size, x.Revision)).ToArray())).ToArray();
    }

    internal static async Task<FileOperationAccepted> QueueAsync(Cleanup request, Database database, FileOperations operations, CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        var copies = (await db.QueryAsync<(long Id, string Path)>(new CommandDefinition(
            "SELECT m.Id,m.RelativePath" + Join + " AND hex(h.Xxh128)=@Hash AND m.Id IN (@KeepId,@RemoveId)", new { libraryId = request.LibraryId, request.Hash, request.KeepId, request.RemoveId }, cancellationToken: ct))).ToDictionary(x => x.Id, x => x.Path);
        if (copies.Count != 2) throw ApiRequestException.Invalid();
        return await operations.QueueAsync(new(request.LibraryId, request.Permanent ? "delete" : "recycle", copies[request.RemoveId]),
            ct, request.RemoveId, retainPath: copies[request.KeepId]);
    }

    private static FileStream Open(string path) => new(path, FileMode.Open, FileAccess.Read, FileShare.Read, 65536, FileOptions.Asynchronous | FileOptions.SequentialScan);

    internal static async Task<bool> EqualAsync(string source, string keep, CancellationToken ct)
    {
        await using var left = Open(source);
        await using var right = Open(keep);
        if (left.Length != right.Length || left.Length == 0) return false;
        var a = new byte[65536];
        var b = new byte[a.Length];
        for (var remaining = left.Length; remaining > 0; remaining -= a.Length)
        {
            var size = (int)Math.Min(remaining, a.Length);
            await left.ReadExactlyAsync(a.AsMemory(0, size), ct);
            await right.ReadExactlyAsync(b.AsMemory(0, size), ct);
            if (!a.AsSpan(0, size).SequenceEqual(b.AsSpan(0, size))) return false;
        }
        return left.Position == left.Length && right.Position == right.Length;
    }
}
