using Dapper;
using Luma.Server.Data;
using Luma.Server.Features.Files;
using Luma.Server.Features.Indexing;
using Luma.Server.Features.Libraries;
using Luma.Server.Http;

namespace Luma.Server.Features.Storage;

public sealed record StorageEntry(long Id, long FolderId, string Name, string Kind, long Bytes)
{
    private StorageEntry() : this(0, 0, "", "", 0) { }
}
public sealed record StoragePage(long Total, bool Scanned, StorageEntry[] Items, bool More, string FolderPath, long? ParentId);
public static class StorageEndpoints
{
    public static void MapStorage(this IEndpointRouteBuilder api)
    {
        api.MapGet("/api/storage", GetAsync).WithName("GetStorage");
        api.MapPost("/api/storage/duplicate-scan", async (DuplicateScans scans, long libraryId, CancellationToken ct) =>
            TypedResults.Accepted($"/api/storage/duplicate-scan?libraryId={libraryId}", await scans.QueueAsync(libraryId, ct))).AddEndpointFilter<SameOriginFilter>().WithName("QueueDuplicateScan");
        api.MapGet("/api/storage/duplicate-scan", (DuplicateScans scans, long libraryId, CancellationToken ct) =>
            scans.LatestAsync(libraryId, ct)).WithName("LatestDuplicateScan");
        api.MapPost("/api/storage/scan", Duplicates.ScanAsync).AddEndpointFilter<SameOriginFilter>().WithName("ScanDuplicates");
        api.MapGet("/api/storage/duplicates", Duplicates.GroupsAsync).WithName("GetDuplicates");
        api.MapPost("/api/storage/cleanup", Duplicates.QueueAsync).AddEndpointFilter<MutationAccessFilter>().WithName("CleanDuplicate");
        api.MapGet("/api/storage/duplicate-candidates", Duplicates.CandidatesAsync).WithName("DuplicateCandidates");
        api.MapPost("/api/storage/cleanup-batch", Duplicates.QueueBatchAsync).AddEndpointFilter<MutationAccessFilter>().WithName("CleanDuplicates");
        api.MapGet("/api/storage/cleanup-status", Duplicates.CleanupStatusAsync).WithName("GetDuplicateCleanupStatus");
    }

    internal static async Task<StoragePage> GetAsync(Database database, IndexingOptions options, long libraryId,
        string kind, bool files, long? bytes, long? id, CancellationToken ct, long? folderId = null, bool direct = false)
    {
        if (!options.Libraries.Any(x => x.Id == libraryId)) throw ApiRequestException.Missing();
        if (kind is not ("all" or "image" or "video" or "other") || bytes.HasValue != id.HasValue)
            throw ApiRequestException.Invalid();
        await using var db = await database.OpenAsync(ct);
        using var tx = db.BeginTransaction(deferred: true);
        var filter = kind == "all" ? "" : "AND t.Kind=@kind";
        var visible = $"NOT IN ({HiddenFolders.Descendants})";
        var scope = await db.QuerySingleOrDefaultAsync<(long Id, string Path, long? Parent)>(new CommandDefinition($"""
            SELECT Id,RelativePath,ParentId FROM Folders WHERE LibraryId=@libraryId AND Id {visible}
            AND {(folderId.HasValue ? "Id=@folderId" : "PathKey=''")}
            """, new { libraryId, folderId }, tx, cancellationToken: ct));
        if (scope.Id == 0 && folderId.HasValue) throw ApiRequestException.Missing();
        var restriction = direct && files ? "AND x.FolderId=@rootId" : scope.Parent.HasValue
            ? "AND x.FolderId IN (SELECT DescendantId FROM FolderAncestry WHERE AncestorId=@rootId)" : "";
        var args = new { libraryId, kind, bytes, id, rootId = scope.Id };
        var summary = await db.QuerySingleAsync<(long Total, long Scanned)>(new CommandDefinition($"""
            SELECT COALESCE(SUM(t.Bytes),0),(SELECT StorageScanned FROM Libraries WHERE Id=@libraryId)
            FROM Folders f JOIN StorageTotals t ON f.Id=t.FolderId
            WHERE f.LibraryId=@libraryId AND f.Id {visible} {filter} {restriction.Replace("x.FolderId", "t.FolderId")}
            """, args, tx, cancellationToken: ct));
        // A negative ID distinguishes unsupported files from Gallery IDs without changing their identity.
        string Files(bool other)
        {
            var where = other ? "" : " AND x.Availability='present'" + (kind == "all" ? "" : " AND x.MediaType=@kind");
            var key = other ? "-x.Id" : "x.Id";
            var cursor = bytes.HasValue ? $" AND x.SizeBytes<=@bytes AND (x.SizeBytes<@bytes OR {key}<@id)" : "";
            return $"""
                SELECT * FROM (
                  SELECT {key} Id,x.FolderId,CASE WHEN f.RelativePath='' THEN x.FileName ELSE f.RelativePath||'/'||x.FileName END Name,
                  {(other ? "'other'" : "x.MediaType")} Kind,x.SizeBytes Bytes
                  FROM {(other ? "StorageOthers" : "Media")} x JOIN Folders f ON f.Id=x.FolderId
                  WHERE x.LibraryId=@libraryId {restriction} {where} {cursor} AND x.FolderId {visible}
                  ORDER BY x.SizeBytes DESC,x.Id {(other ? "ASC" : "DESC")} LIMIT 26)
                """;
        }
        var sql = files ? (kind switch
        {
            "all" => Files(false) + " UNION ALL " + Files(true),
            "other" => Files(true),
            _ => Files(false)
        }) : $"""
            SELECT * FROM (
              SELECT f.Id,f.Id FolderId,f.RelativePath Name,
                CASE WHEN f.Id=@rootId THEN 'root' WHEN SUM(CASE WHEN t.Kind!='other' THEN t.Bytes ELSE 0 END)>0 THEN 'folder' ELSE 'unsupported' END Kind,
                SUM(t.Bytes) Bytes
              FROM Folders root JOIN Folders f ON f.ParentId=root.Id OR f.Id=root.Id
              JOIN FolderAncestry a ON a.AncestorId=f.Id AND (f.Id!=root.Id OR a.DescendantId=root.Id)
              JOIN StorageTotals t ON t.FolderId=a.DescendantId
              WHERE root.LibraryId=@libraryId AND root.Id=@rootId AND t.FolderId {visible} {filter}
              GROUP BY f.Id HAVING SUM(t.Bytes)>0)
            WHERE @bytes IS NULL OR (Bytes,Id)<(@bytes,@id)
            """;
        var rows = (await db.QueryAsync<StorageEntry>(new CommandDefinition(
            sql + " ORDER BY Bytes DESC,Id DESC LIMIT 26", args, tx, cancellationToken: ct))).ToArray();
        return new(summary.Total, summary.Scanned != 0, rows.Take(25).ToArray(), rows.Length > 25, scope.Path ?? "", scope.Parent);
    }
}
