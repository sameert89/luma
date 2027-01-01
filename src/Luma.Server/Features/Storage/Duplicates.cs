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
public sealed record DuplicateCandidate(long Id, long KeepId, string Hash, long SizeBytes);
public sealed record Cleanup(long LibraryId, long RemoveId, long KeepId, string Hash, bool Permanent);
public sealed record CleanupResult(long RemoveId, string? OperationId, string? Error);
public sealed record DuplicateCleanupStatus(string Id, string Source, string State);

internal static class Duplicates
{
    private static readonly SemaphoreSlim Reader = new(1);
    private const string Visible = "m.LibraryId=@libraryId AND m.Availability='present' AND m.FolderId NOT IN (" + HiddenFolders.Descendants + ")";
    private const string Join = " FROM Media m CROSS JOIN StorageHashes h ON m.Id=h.MediaId AND m.SourceRevision=h.Revision WHERE " + Visible;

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

    internal static async Task<DuplicateGroup[]> GroupsAsync(Database database, long libraryId, string kind, long? extra, string? hash, CancellationToken ct, int? limit = null)
    {
        if (kind is not ("all" or "image" or "video") || limit is < 1 or > 51 || extra.HasValue != (hash is not null))
            throw ApiRequestException.Invalid();
        await using var db = await database.OpenAsync(ct);
        using var interrupt = ct.Register(() => SQLitePCL.raw.sqlite3_interrupt(db.Handle));
        ct.ThrowIfCancellationRequested();
        var filter = kind == "all" ? "" : " AND m.MediaType=@kind";
        // Aggregate only narrow indexed hash rows. Materialize the bounded group page,
        // not the entire set of media paths; seek copies by digest and primary key.
        var rows = await db.QueryAsync<(string Hash, long Extra, long Count, long Id, long Folder, string Path, long Size, long Revision)>(new CommandDefinition($"""
            WITH matching AS MATERIALIZED (
                SELECT Xxh128 FROM StorageHashes INDEXED BY IX_StorageHashes_GroupRevision
                GROUP BY Xxh128 HAVING COUNT(*)>1
            ), groupsPage AS MATERIALIZED (
                SELECT h.Xxh128,m.SizeBytes,(COUNT(*)-1)*m.SizeBytes savings,COUNT(*) copies
                FROM matching d
                CROSS JOIN StorageHashes h INDEXED BY IX_StorageHashes_GroupRevision ON h.Xxh128=d.Xxh128
                CROSS JOIN Media m ON m.Id=h.MediaId AND m.SourceRevision=h.Revision
                WHERE {Visible} {filter}
                GROUP BY h.Xxh128,m.SizeBytes
                HAVING COUNT(*)>1 AND (@extra IS NULL OR (savings,hex(h.Xxh128))<(@extra,@hash))
                ORDER BY savings DESC,hex(h.Xxh128) DESC LIMIT @limit
            ), ranked AS (
                SELECT hex(g.Xxh128) digest,g.savings,g.copies,m.Id,m.FolderId,m.RelativePath,m.SizeBytes,m.SourceRevision,
                ROW_NUMBER() OVER(PARTITION BY g.Xxh128,g.SizeBytes ORDER BY length(m.RelativePath),m.Id) n
                FROM groupsPage g
                CROSS JOIN StorageHashes h INDEXED BY IX_StorageHashes_GroupRevision ON h.Xxh128=g.Xxh128
                CROSS JOIN Media m ON m.Id=h.MediaId AND m.SourceRevision=h.Revision AND m.SizeBytes=g.SizeBytes
                WHERE {Visible} {filter}
            )
            SELECT digest,savings,copies,Id,FolderId,RelativePath,SizeBytes,SourceRevision FROM ranked
            WHERE n<=100 ORDER BY savings DESC,digest DESC,n
            """, new { libraryId, kind, extra, hash, limit = limit ?? 10 }, cancellationToken: ct));
        return rows.GroupBy(x => (x.Hash, x.Extra, x.Count)).Select(g => new DuplicateGroup(g.Key.Hash, g.Key.Extra,
            g.Key.Count, g.Select(x => new DuplicateCopy(x.Id, x.Folder, x.Path, x.Size, x.Revision)).ToArray())).ToArray();
    }

    // Read a compact review snapshot before any mutations. Include groups beyond
    // the display limit and copies beyond the first 100 in a group.
    internal static async Task<DuplicateCandidate[]> CandidatesAsync(Database database, long libraryId, string kind, long after, CancellationToken ct)
    {
        if (after < 0 || kind is not ("all" or "image" or "video")) throw ApiRequestException.Invalid();
        await using var db = await database.OpenAsync(ct);
        using var interrupt = ct.Register(() => SQLitePCL.raw.sqlite3_interrupt(db.Handle));
        var rows = await db.QueryAsync<(long Id, long KeepId, string Hash, long SizeBytes)>(new CommandDefinition($"""
            WITH page AS MATERIALIZED (
                SELECT m.Id,h.Xxh128,m.SizeBytes FROM StorageHashes h
                CROSS JOIN Media m ON m.Id=h.MediaId AND m.SourceRevision=h.Revision
                WHERE h.MediaId>@after AND {Visible} AND (@kind='all' OR m.MediaType=@kind)
                  AND EXISTS (SELECT 1 FROM StorageHashes other WHERE other.Xxh128=h.Xxh128 AND other.MediaId<>h.MediaId)
                ORDER BY h.MediaId LIMIT 500
            )
            SELECT p.Id,(
                SELECT m.Id FROM StorageHashes h INDEXED BY IX_StorageHashes_GroupRevision
                CROSS JOIN Media m ON m.Id=h.MediaId AND m.SourceRevision=h.Revision
                WHERE h.Xxh128=p.Xxh128 AND m.SizeBytes=p.SizeBytes AND {Visible} AND (@kind='all' OR m.MediaType=@kind)
                ORDER BY length(m.RelativePath),m.Id LIMIT 1
            ) KeepId,hex(p.Xxh128) Hash,p.SizeBytes FROM page p ORDER BY p.Id
            """, new { libraryId, kind, after }, cancellationToken: ct));
        return rows.Select(x => new DuplicateCandidate(x.Id, x.KeepId, x.Hash, x.SizeBytes)).ToArray();
    }

    internal static async Task<CleanupResult[]> QueueBatchAsync(Cleanup[] requests, Database database, FileOperations operations, CancellationToken ct)
    {
        if (requests is null || requests.Length is < 1 or > 500 || requests.Any(x => x is null) || requests.Select(x => x.LibraryId).Distinct().Count() != 1 ||
            requests.Select(x => x.RemoveId).Distinct().Count() != requests.Length ||
            requests.Select(x => x.KeepId).Intersect(requests.Select(x => x.RemoveId)).Any())
            throw ApiRequestException.Invalid("Select up to 500 distinct copies and keep at least one copy of each group.");
        var results = new List<CleanupResult>(requests.Length);
        foreach (var request in requests)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                var accepted = await QueueAsync(request, database, operations, ct);
                results.Add(new(request.RemoveId, accepted.Id, null));
            }
            catch (ApiRequestException e)
            {
                results.Add(new(request.RemoveId, null, e.Message));
                // Avoid hundreds of repeated filesystem/queue checks when the library is blocked.
                if (e.Code is "queue_full" or "library_busy" or "read_only_library") break;
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                results.Add(new(request.RemoveId, null, "The selected file could not be accessed."));
            }
        }
        return results.ToArray();
    }

    internal static async Task<DuplicateCleanupStatus[]> CleanupStatusAsync(Database database, long libraryId, CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        return (await db.QueryAsync<DuplicateCleanupStatus>(new CommandDefinition($"""
            SELECT Id,Source,State FROM FileOperations WHERE LibraryId=@libraryId AND RetainPath IS NOT NULL AND State IN ({FileOperations.ActiveStates})
            UNION ALL
            SELECT Id,Source,State FROM (
                SELECT Id,Source,State FROM FileOperations WHERE LibraryId=@libraryId AND RetainPath IS NOT NULL
                AND State NOT IN ({FileOperations.ActiveStates}) ORDER BY FinishedAt DESC LIMIT 500
            )
            """, new { libraryId }, cancellationToken: ct))).ToArray();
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
