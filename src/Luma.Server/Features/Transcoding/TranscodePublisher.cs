using Dapper;
using Luma.Server.Data;
using Luma.Server.Features.Files;
using Luma.Server.Features.Indexing;
using Luma.Server.Http;

namespace Luma.Server.Features.Transcoding;

// Conversion never modifies a source. Only the existing recoverable file-operation worker
// may publish a verified output or recycle the original.
public sealed class TranscodePublisher(Database database, IndexingOptions indexing, MutationAccess access, FileOperations operations)
{
    internal async Task CleanupUnpublishedAsync(TranscodeJob job, CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        if (await db.ExecuteScalarAsync<bool>(new CommandDefinition("SELECT EXISTS(SELECT 1 FROM TranscodeJobs WHERE Id=@Id AND FileOperationId IS NOT NULL)", job, cancellationToken: ct))) return;
        var root = operations.WritableRoot(job.LibraryId, requireAvailable: false);
        var staging = MutationPaths.Internal(root, MutationPaths.UploadDirectory, job.Id);
        if (File.Exists(staging)) File.Delete(staging);
        MutationPaths.RemoveEmptyStaging(root, MutationPaths.UploadDirectory, job.Id);
    }

    internal async Task PublishAsync(TranscodeJob job, TranscodeSource source, string output, EncodeResult result, CancellationToken ct)
    {
        if (!access.Enabled) throw new ApiRequestException(403, "file_management_disabled", "File management is disabled.");
        var root = operations.WritableRoot(job.LibraryId);
        await source.CheckAsync(database, indexing, ct);
        _ = MutationPaths.Resolve(root, source.RelativePath);
        var samePath = root.Key(source.RelativePath) == root.Key(job.Target);
        if (samePath && job.OutputMode != "replace") throw ApiRequestException.Invalid();
        FileOperations.EnsureDestination(root, job.Target, samePath);
        if (new DriveInfo(root.Path).AvailableFreeSpace < indexing.ReserveFreeBytes + result.Bytes)
            throw new ApiRequestException(507, "transcode_destination_full", "Not enough free storage in the destination library.");
        var staging = MutationPaths.Internal(root, MutationPaths.UploadDirectory, job.Id);
        Directory.CreateDirectory(Path.GetDirectoryName(staging)!);
        staging = MutationPaths.Internal(root, MutationPaths.UploadDirectory, job.Id);
        await using (var input = File.OpenRead(output))
        await using (var destination = new FileStream(staging, FileMode.CreateNew, FileAccess.Write, FileShare.None, 128 * 1024, FileOptions.Asynchronous))
        {
            await input.CopyToAsync(destination, ct);
            await destination.FlushAsync(ct);
            destination.Flush(flushToDisk: true);
            if (destination.Length != result.Bytes) throw new IOException("Conversion staging size differs from verified output.");
        }

        await using var db = await operations.OpenJournalAsync(ct);
        using var tx = db.BeginTransaction();
        if (await db.ExecuteScalarAsync<string>(new CommandDefinition("SELECT State FROM TranscodeJobs WHERE Id=@Id", job, tx, cancellationToken: ct)) != "running")
            throw new OperationCanceledException(ct);
        if (!access.Enabled) throw new ApiRequestException(403, "file_management_disabled", "File management is disabled.");
        var current = await db.QuerySingleOrDefaultAsync<TranscodeSource>(new CommandDefinition("""
            SELECT Id,LibraryId,RelativePath,FileName,SourceRevision,SizeBytes,ModifiedTicks FROM Media
            WHERE Id=@Id AND Availability='present' AND LibraryId IN (SELECT Id FROM Libraries WHERE Enabled=1)
            """, source, tx, cancellationToken: ct));
        if (current != source) throw new ApiRequestException(409, "source_changed", "The original video changed.");
        source.Resolve(indexing);
        FileOperations.EnsureDestination(root, job.Target, samePath);
        if (!samePath && await FileOperations.HasIndexedDestinationAsync(db, tx, root, job.Target, ct))
            throw new ApiRequestException(409, "indexed_destination_exists", "The destination already has retained library metadata.");
        var pending = (await db.QueryAsync<FileOperation>(new CommandDefinition($"SELECT * FROM FileOperations WHERE LibraryId=@Id AND State IN ({FileOperations.ActiveStates}) LIMIT 501", root, tx, cancellationToken: ct))).AsList();
        bool Overlap(string path) => FileOperations.PathsOverlap(root, source.RelativePath, path) || FileOperations.PathsOverlap(root, job.Target, path);
        if (pending.Count >= 499 || pending.Any(x => x.State == "needsAttention" || new[] { x.Source, x.Destination, x.RetainPath }.OfType<string>().Any(Overlap)) ||
            (await db.QueryAsync<string>(new CommandDefinition("SELECT Target FROM UploadSessions WHERE LibraryId=@Id AND State IN ('waitingForClient','paused','finalizing') LIMIT 129", root, tx, cancellationToken: ct))).Any(Overlap))
            throw new ApiRequestException(409, "path_busy", "Another file operation is using this source or destination.");
        string? replacement = null;
        if (job.OutputMode == "replace")
        {
            replacement = await FileOperations.ReserveReplacementAsync(db, tx, root, source.RelativePath, false, ct);
            var reserved = await db.QuerySingleAsync<FileOperation>(new CommandDefinition("SELECT * FROM FileOperations WHERE Id=@replacement", new { replacement }, tx, cancellationToken: ct));
            if (reserved.State != "queued" || reserved.Source != source.RelativePath || reserved.SourceSize != source.SizeBytes || reserved.SourceModifiedTicks != source.ModifiedTicks)
                throw new ApiRequestException(409, "source_changed", "The original video changed.");
            await db.ExecuteAsync(new CommandDefinition("UPDATE FileOperations SET QueueDismissed=1 WHERE Id=@replacement", new { replacement }, tx, cancellationToken: ct));
        }
        var operationId = Guid.NewGuid().ToString("N");
        var now = DateTimeOffset.UtcNow.ToString("O");
        await db.ExecuteAsync(new CommandDefinition("""
            INSERT INTO UploadSessions(Id,LibraryId,Target,SizeBytes,CommittedOffset,State,CreatedAt,UpdatedAt,QueueDismissed)
            VALUES(@Id,@LibraryId,@Target,@Bytes,@Bytes,'finalizing',@now,@now,1);
            INSERT INTO FileOperations(Id,LibraryId,Kind,Source,Destination,ReplacementId,UploadId,IsDirectory,SourceSize,SourceModifiedTicks,CreatedAt,QueueDismissed)
            VALUES(@operationId,@LibraryId,'upload',@Target,@Target,@replacement,@Id,0,@Bytes,@ticks,@now,1);
            UPDATE UploadSessions SET OperationId=@operationId WHERE Id=@Id;
            UPDATE TranscodeJobs SET State='publishing',Stage='publishing',FileOperationId=@operationId,OutputBytes=@Bytes,Encoder=@Encoder,Percent=100,EtaSeconds=NULL WHERE Id=@Id;
            """, new { job.Id, job.LibraryId, job.Target, result.Bytes, result.Encoder, operationId, replacement, ticks = File.GetLastWriteTimeUtc(staging).Ticks, now }, tx, cancellationToken: ct));
        tx.Commit();
    }

    internal async Task ReconcileAsync(CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        await db.ExecuteAsync(new CommandDefinition("""
            UPDATE TranscodeJobs SET Stage=CASE WHEN o.State='needsAttention' THEN 'needsAttention' ELSE 'publishing' END,
              FailureCode=o.FailureCode
            FROM FileOperations o WHERE TranscodeJobs.FileOperationId=o.Id AND TranscodeJobs.State='publishing'
              AND (TranscodeJobs.Stage<>CASE WHEN o.State='needsAttention' THEN 'needsAttention' ELSE 'publishing' END
                OR TranscodeJobs.FailureCode IS NOT o.FailureCode);
            """, cancellationToken: ct));
    }
}
