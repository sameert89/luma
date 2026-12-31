using Luma.Server.Features.Storage;
using Dapper;
using Luma.Server.Features.Transcoding;
using Luma.Server.Features.Files;
using Luma.Server.Features.Uploads;
using Luma.Server.Features.Panels;
using Luma.Server.Data;
using Luma.Server.Features.Tags;
using Luma.Server.Features.Indexing;
using Luma.Server.Http;
using Microsoft.Data.Sqlite;

namespace Luma.Server.Features.Status;

public sealed record BackgroundTask(string Id, string Kind, string State, string CreatedAt, long Processed, long Failed, long Pending, string? Scope = null, TranscodeJob? Transcode = null);
public static class TaskEndpoints
{
    public static void MapTasks(this IEndpointRouteBuilder app)
    {
        // Every terminal task is finished: completed, cancelled, failed and interrupted alike. A
        // completed scan still preparing previews is shown as running, so it is not finished yet.
        app.MapPost("/api/tasks/clear-finished", async (Database database, CancellationToken ct) =>
        {
            await using var db = await database.OpenAsync(ct);
            using var tx = db.BeginTransaction();
            await db.ExecuteAsync(new CommandDefinition($"""
                UPDATE TranscodeJobs SET QueueDismissed=1 WHERE State IN ('completed','cancelled','failed','skipped');
                UPDATE DuplicateScans SET QueueDismissed=1 WHERE QueueDismissed=0 AND State NOT IN ('queued','running');
                UPDATE ComicJobs SET QueueDismissed=1 WHERE State IN ('completed','failed','cancelled');
                UPDATE UploadSessions SET QueueDismissed=1 WHERE State IN ('completed','cancelled');
                UPDATE FileOperations SET QueueDismissed=1 WHERE State IN ('completed','cancelled') AND QueueDismissed=0;
                UPDATE MetadataJobs SET QueueDismissed=1 WHERE QueueDismissed=0 AND {MetadataFinished};
                UPDATE Scans SET QueueDismissed=1 WHERE QueueDismissed=0 AND {ScanFinished};
                """, transaction: tx, cancellationToken: ct));
            tx.Commit();
            return TypedResults.NoContent();
        }).WithName("ClearFinishedBackgroundTasks");
        app.MapPost("/api/tasks/{id}/clear", async (string id, Database database, MutationAccess access, HttpContext context, CancellationToken ct) =>
        {
            if (id.StartsWith("transcode-", StringComparison.Ordinal))
            {
                MutationAccess.CheckOrigin(context.Request);
                await using var transcodeDb = await database.OpenAsync(ct);
                if (await transcodeDb.ExecuteAsync(new CommandDefinition("UPDATE TranscodeJobs SET QueueDismissed=1 WHERE Id=@key AND State IN ('completed','cancelled','failed','skipped')", new { key = id[10..] }, cancellationToken: ct)) == 0)
                    throw new ApiRequestException(409, "conflict", "Only finished conversions can be cleared.");
                return TypedResults.NoContent();
            }
            if (id.StartsWith("upload-", StringComparison.Ordinal))
            {
                access.Authorize(context);
                await using var uploadDb = await database.OpenAsync(ct);
                if (await uploadDb.ExecuteAsync(new CommandDefinition("UPDATE UploadSessions SET QueueDismissed=1 WHERE Id=@key AND State IN ('completed','cancelled')", new { key = id[7..] }, cancellationToken: ct)) == 0)
                    throw new ApiRequestException(409, "upload_unresolved", "Only completed or cancelled uploads can be cleared.");
                return TypedResults.NoContent();
            }
            if (id.StartsWith("file-", StringComparison.Ordinal))
            {
                access.Authorize(context);
                await using var filesDb = await database.OpenAsync(ct);
                if (await filesDb.ExecuteAsync(new CommandDefinition("UPDATE FileOperations SET QueueDismissed=1 WHERE Id=@key AND State IN ('completed','cancelled')", new { key = id[5..] }, cancellationToken: ct)) == 0)
                    throw new ApiRequestException(409, "operation_unresolved", "Only completed or cancelled file operations can be cleared.");
                return TypedResults.NoContent();
            }
            var (kind, key) = Parse(id);
            var (table, finished) = kind switch
            {
                "duplicate" => ("DuplicateScans", "State NOT IN ('queued','running')"),
                "scan" => ("Scans", ScanFinished),
                "comic" => ("ComicJobs", "State IN ('completed','failed','cancelled')"),
                _ => ("MetadataJobs", MetadataFinished)
            };
            await using var db = await database.OpenAsync(ct);
            if (!await db.ExecuteScalarAsync<bool>(new CommandDefinition($"SELECT EXISTS(SELECT 1 FROM {table} WHERE Id=@key)", new { key }, cancellationToken: ct))) throw ApiRequestException.Missing();
            if (await db.ExecuteAsync(new CommandDefinition($"UPDATE {table} SET QueueDismissed=1 WHERE Id=@key AND {finished}", new { key }, cancellationToken: ct)) == 0)
                throw new ApiRequestException(409, "conflict", "Only finished tasks can be cleared. Cancel it first.");
            return TypedResults.NoContent();
        }).WithName("ClearBackgroundTask");
        app.MapPost("/api/tasks/{id}/cancel", async (string id, DuplicateScans duplicates, MetadataJobs jobs, Database database, FileOperations operations, UploadSessions uploads, TranscodeJobQueue transcodes, MutationAccess access, HttpContext context, CancellationToken ct) =>
        {
            if (id.StartsWith("transcode-", StringComparison.Ordinal))
            {
                MutationAccess.CheckOrigin(context.Request);
                await transcodes.CancelAsync(id[10..], false, ct);
                return Results.NoContent();
            }
            if (id.StartsWith("upload-", StringComparison.Ordinal))
            {
                access.Authorize(context);
                await uploads.ChangeStateAsync(id[7..], "cancel", ct);
                return Results.NoContent();
            }
            if (id.StartsWith("file-", StringComparison.Ordinal))
            {
                access.Authorize(context);
                await operations.CancelAsync(id[5..], ct);
                return Results.NoContent();
            }
            var (kind, key) = Parse(id);
            if (kind == "duplicate")
            {
                MutationAccess.CheckOrigin(context.Request);
                await duplicates.CancelAsync(key, ct);
                return Results.NoContent();
            }
            if (kind == "comic")
            {
                MutationAccess.CheckOrigin(context.Request);
                await using var comicDb = await database.OpenAsync(ct);
                await comicDb.ExecuteAsync(new CommandDefinition("UPDATE ComicJobs SET State='cancelled' WHERE Id=@key AND State IN ('queued','running')", new { key }, cancellationToken: ct));
                return Results.NoContent();
            }
            if (kind == "scan") return Results.Redirect($"/api/scans/{key}/cancel", preserveMethod: true);
            await jobs.CancelAsync(key, ct);
            return Results.Accepted($"/api/jobs/{key}", new JobAccepted(key));
        }).WithName("CancelBackgroundTask");
        // Queue again always creates a new task; the old record stays terminal and leaves the list.
        app.MapPost("/api/tasks/{id}/queue", async (string id, DuplicateScans duplicates, Database database, MetadataJobs jobs, ScanWorker worker, ComicLibrary comics, TranscodeJobQueue transcodes, MutationAccess access, HttpContext context, CancellationToken ct) =>
        {
            if (id.StartsWith("transcode-", StringComparison.Ordinal))
            {
                access.Authorize(context);
                return Results.Accepted(value: await transcodes.RetryAsync(id[10..], ct));
            }
            var (kind, key) = Parse(id);
            if (kind == "duplicate")
            {
                MutationAccess.CheckOrigin(context.Request);
                return Results.Accepted(value: await duplicates.QueueAsync(0, ct, key));
            }
            if (kind == "comic")
            {
                MutationAccess.CheckOrigin(context.Request);
                await using var comicDb = await database.OpenAsync(ct);
                var old = await comicDb.QuerySingleOrDefaultAsync<ComicJob>(new CommandDefinition("SELECT * FROM ComicJobs WHERE Id=@key", new { key }, cancellationToken: ct)) ?? throw ApiRequestException.Missing();
                if (old.State is "queued" or "running") throw new ApiRequestException(409, "comic_job_active", "The comic task is still active.");
                var queued = await comics.QueueAsync(new(old.LibraryId, old.Source), ct, old.Recursive, old.ImageFolders, old.Shallow, old.Automatic);
                await comicDb.ExecuteAsync(new CommandDefinition("UPDATE ComicJobs SET QueueDismissed=1 WHERE Id=@key", new { key }, cancellationToken: ct));
                return Results.Accepted(value: queued);
            }
            if (kind == "metadata") return Results.Accepted(value: await jobs.QueueAgainAsync(key, ct));
            await using var db = await database.OpenAsync(ct);
            using var tx = db.BeginTransaction();
            var scan = await db.QuerySingleOrDefaultAsync<ScanRow>(new CommandDefinition("SELECT * FROM Scans WHERE Id=@key", new { key }, tx, cancellationToken: ct)) ?? throw ApiRequestException.Missing();
            if (scan.State is "queued" or "running") throw new ApiRequestException(409, "conflict", "This operation is already active.");
            // A worker still winding down the old scan would otherwise write alongside the new one.
            if (worker.IsActive(key) || await db.ExecuteScalarAsync<bool>(new CommandDefinition("SELECT EXISTS(SELECT 1 FROM ProcessingJobs WHERE ScanId=@key AND State IN ('pending','running'))", new { key }, tx, cancellationToken: ct))) throw new ApiRequestException(409, "conflict", "This operation is still stopping. Try again in a moment.");
            try
            {
                var next = await db.ExecuteScalarAsync<long?>(new CommandDefinition("INSERT INTO Scans(LibraryId,FolderId,Recursive,State,Force,RetryFailures,StartedAt,MetadataMode) SELECT @LibraryId,@FolderId,@Recursive,'queued',@Force,@RetryFailures,@now,@MetadataMode FROM Libraries WHERE Id=@LibraryId AND Enabled=1 RETURNING Id", new { scan.LibraryId, scan.FolderId, scan.Recursive, scan.Force, scan.RetryFailures, scan.MetadataMode, now = DateTimeOffset.UtcNow.ToString("O") }, tx, cancellationToken: ct)) ?? throw ApiRequestException.Missing();
                await IndexingEndpoints.QueueMetadataAsync(db, tx, next, scan.LibraryId, scan.FolderId, scan.MetadataMode, ct, scan.Recursive);
                await db.ExecuteAsync(new CommandDefinition("UPDATE Scans SET QueueDismissed=1 WHERE Id=@key", new { key }, tx, cancellationToken: ct));
                tx.Commit();
                return Results.Accepted($"/api/scans/{next}", new ScanAccepted(next));
            }
            catch (SqliteException error) when (error.SqliteErrorCode == 19) { throw new ApiRequestException(409, "conflict", "A scan for this library is already queued."); }
        }).WithName("QueueBackgroundTaskAgain");
        app.MapGet("/api/tasks", async (Database database, CancellationToken ct) =>
        {
            await using var db = await database.OpenAsync(ct);
            // On-demand preview work re-attaches to a library's latest completed scan, even one already
            // cleared from the queue; such a scan is listed again while that work runs, or it would be invisible.
            // Computed columns report no type when SQLite has no row to infer from (an empty or
            // freshly cleared queue), so rows map by property rather than by constructor.
            var rows = (await db.QueryAsync<TaskRow>(new CommandDefinition($"""
                SELECT * FROM (
                SELECT 'metadata-'||j.Id Id,j.Kind,CASE WHEN j.State='failed' AND j.FailureCode='interrupted' THEN 'interrupted' ELSE j.State END State,j.CreatedAt,j.Processed,j.Failed,0 Pending,
                  COALESCE(NULLIF(f.RelativePath,''),l.Name,(SELECT FileName FROM Media WHERE Id=json_extract(j.Request,'$.MediaIds[0]')),'Filtered library') Scope
                FROM (SELECT * FROM MetadataJobs WHERE QueueDismissed=0 ORDER BY CASE WHEN State IN ('queued','running') THEN 0 ELSE 1 END,Id DESC LIMIT 50) j
                LEFT JOIN Folders f ON f.Id=json_extract(j.Request,'$.Query.FolderId')
                LEFT JOIN Libraries l ON l.Id=json_extract(j.Request,'$.Query.LibraryId')
                UNION ALL
                SELECT 'scan-'||s.Id,'indexing',CASE WHEN s.State='completed' AND
                  EXISTS(SELECT 1 FROM ProcessingJobs WHERE ScanId=s.Id AND State IN ('pending','running')) THEN 'running' ELSE s.State END,
                  s.StartedAt,s.Discovered,
                  (SELECT COUNT(*) FROM ProcessingJobs WHERE ScanId=s.Id AND State='failed'),
                  CASE WHEN s.State IN ('queued','running','completed') THEN (SELECT COUNT(*) FROM ProcessingJobs WHERE ScanId=s.Id AND State IN ('pending','running')) ELSE 0 END,
                  COALESCE(NULLIF(f.RelativePath,''),l.Name)
                FROM (SELECT * FROM Scans WHERE QueueDismissed=0 OR State='completed' AND
                  EXISTS(SELECT 1 FROM ProcessingJobs WHERE ScanId=Scans.Id AND State IN ('pending','running')) ORDER BY CASE WHEN {ScanFinished} THEN 1 ELSE 0 END,Id DESC LIMIT 50) s
                LEFT JOIN Libraries l ON l.Id=s.LibraryId LEFT JOIN Folders f ON f.Id=s.FolderId
                UNION ALL
                SELECT 'file-'||Id,Kind,State,CreatedAt,CASE WHEN State='completed' THEN 1 ELSE 0 END,
                  CASE WHEN State='needsAttention' THEN 1 ELSE 0 END,CASE WHEN State='queued' THEN 1 ELSE 0 END,
                  Source||CASE WHEN Destination IS NULL THEN '' ELSE ' → '||Destination END
                FROM (
                    SELECT * FROM (SELECT * FROM FileOperations WHERE QueueDismissed=0 AND State IN ({FileOperations.ActiveStates}) ORDER BY CreatedAt DESC LIMIT 50)
                    UNION ALL
                    SELECT * FROM (SELECT * FROM FileOperations WHERE QueueDismissed=0 AND State NOT IN ({FileOperations.ActiveStates}) ORDER BY CreatedAt DESC LIMIT 50)
                )
                UNION ALL
                SELECT 'upload-'||u.Id,'upload',COALESCE(CASE WHEN o.State='needsAttention' THEN o.State END,u.State),u.CreatedAt,u.CommittedOffset,0,u.SizeBytes-u.CommittedOffset,u.Target
                FROM (SELECT * FROM UploadSessions WHERE QueueDismissed=0 ORDER BY CASE WHEN State IN ('finalizing','waitingForClient','paused') THEN 0 ELSE 1 END,CreatedAt DESC LIMIT 50) u
                LEFT JOIN FileOperations o ON o.Id=u.OperationId
                UNION ALL
                SELECT 'duplicate-'||d.Id,'duplicates',d.State,d.CreatedAt,d.Processed,d.Skipped,0,l.Name
                FROM (SELECT * FROM DuplicateScans WHERE QueueDismissed=0 ORDER BY CASE WHEN State IN ('queued','running') THEN 0 ELSE 1 END,Id DESC LIMIT 50) d
                JOIN Libraries l ON l.Id=d.LibraryId
                UNION ALL
                SELECT 'transcode-'||Id,'transcode',CASE WHEN State='publishing' THEN CASE WHEN Stage='needsAttention' THEN 'needsAttention' ELSE 'finalizing' END WHEN State='cancelling' THEN 'running' ELSE State END,CreatedAt,
                  CAST(COALESCE(Percent,0) AS INTEGER),CASE WHEN State='failed' THEN 1 ELSE 0 END,100-CAST(COALESCE(Percent,0) AS INTEGER),FileName
                FROM (SELECT * FROM TranscodeJobs WHERE QueueDismissed=0 ORDER BY CASE WHEN State IN ('running','publishing','cancelling') THEN 0 WHEN State='queued' THEN 1 ELSE 2 END,Priority DESC,CreatedAt DESC LIMIT 50)
                UNION ALL
                SELECT 'comic-'||Id,'comics',State,CreatedAt,Processed,Failed,0,COALESCE(Source,'Comic archive discovery')
                FROM (SELECT * FROM ComicJobs WHERE QueueDismissed=0 ORDER BY CASE WHEN State IN ('queued','running') THEN 0 ELSE 1 END,Id DESC LIMIT 50)
                ) ORDER BY CASE WHEN State IN ('queued','running','reserved','deleting','published','finalizing') THEN 0
                    WHEN State IN ('needsAttention','waitingForClient','paused') THEN 1 ELSE 2 END,CreatedAt DESC LIMIT 100
                """, cancellationToken: ct))).AsList();
            // Attach progress in a single bounded query instead of having each task row poll its own endpoint.
            var ids = rows.Where(x => x.Kind == "transcode").Select(x => x.Id[10..]).ToArray();
            var conversions = ids.Length == 0 ? new Dictionary<string, TranscodeJob>() :
                (await db.QueryAsync<TranscodeJob>(new CommandDefinition("SELECT * FROM TranscodeJobs WHERE Id IN @ids", new { ids }, cancellationToken: ct))).ToDictionary(x => "transcode-" + x.Id);
            return TypedResults.Ok(rows.Select(x => new BackgroundTask(x.Id, x.Kind, x.State, x.CreatedAt, x.Processed, x.Failed, x.Pending, x.Scope, conversions.GetValueOrDefault(x.Id))).ToArray());
        }).WithName("GetBackgroundTasks");
    }
    private sealed class TaskRow
    {
        public string Id { get; set; } = "";
        public string Kind { get; set; } = "";
        public string State { get; set; } = "";
        public string CreatedAt { get; set; } = "";
        public long Processed { get; set; }
        public long Failed { get; set; }
        public long Pending { get; set; }
        public string? Scope { get; set; }
    }
    private const string MetadataFinished = "State IN ('completed','cancelled','failed','expired')";
    private const string ScanFinished = "(State IN ('cancelled','failed','interrupted') OR State='completed' AND NOT EXISTS(SELECT 1 FROM ProcessingJobs WHERE ScanId=Scans.Id AND State IN ('pending','running')))";
    private static (string Kind, long Id) Parse(string id)
    {
        var parts = id.Split('-');
        if (parts.Length != 2 || parts[0] is not ("scan" or "metadata" or "comic" or "duplicate") || !long.TryParse(parts[1], out var key) || key <= 0) throw ApiRequestException.Invalid();
        return (parts[0], key);
    }
}
