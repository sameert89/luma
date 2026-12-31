using System.Diagnostics;
using System.Collections.Concurrent;
using System.Text.Json;
using Dapper;
using Luma.Server.Data;
using Luma.Server.Features.Files;
using Luma.Server.Features.Indexing;
using Luma.Server.Http;
using Luma.Server.MediaProcessing;
using Microsoft.Data.Sqlite;

namespace Luma.Server.Features.Transcoding;

public sealed class TranscodeJobQueue(Database database, IndexingOptions indexing, MutationAccess access, FileOperations operations,
    TranscodeScheduler scheduler, MediaProcessor processor, FfmpegTranscode encoder, TranscodePublisher publisher,
    ILogger<TranscodeJobQueue> logger) : BackgroundService
{
    private const int MaxBatch = 500;
    private const int MaxQueue = 2000;
    private readonly ConcurrentDictionary<string, CancellationTokenSource> active = new();
    private string WorkPath => Path.Combine(indexing.CachePath, "transcode-work");

    private sealed class Candidate
    {
        public long Id { get; set; }
        public long LibraryId { get; set; }
        public string RelativePath { get; set; } = "";
        public string FileName { get; set; } = "";
        public long SourceRevision { get; set; }
        public long SizeBytes { get; set; }
        public long ModifiedTicks { get; set; }
        public string MediaType { get; set; } = "";
        public string Availability { get; set; } = "";
        public int? Width { get; set; }
        public int? Height { get; set; }
        public long? DurationMs { get; set; }
        public string? CapturedAt { get; set; }
        public string? VideoPlaybackJson { get; set; }
        public long? VideoProbeRevision { get; set; }
        public bool Busy { get; set; }
        public TranscodeSource Source => new(Id, LibraryId, RelativePath, FileName, SourceRevision, SizeBytes, ModifiedTicks);
    }

    private static void ValidateRequest(TranscodeJobRequest request, bool enqueue)
    {
        if (request.Options is null || request.OutputMode is not ("copy" or "replace") ||
            request.Suffix is not { Length: >= 1 and <= 40 } || request.Suffix.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('.' or '_' or '-')) ||
            (request.MediaIds is null) == (request.FolderId is null) ||
            request.MediaIds is { } ids && (ids.Length is < 1 or > MaxBatch || ids.Any(id => id <= 0)) ||
            request.FolderId is <= 0 || enqueue && request.OutputMode == "replace" && !request.ConfirmReplace)
            throw ApiRequestException.Invalid("Select up to 500 videos, valid conversion settings and confirm any original replacement.");
    }

    private async Task<IReadOnlyList<Candidate>> CandidatesAsync(SqliteConnection db, SqliteTransaction? tx, TranscodeJobRequest request, CancellationToken ct)
    {
        const string columns = """
            SELECT m.Id,m.LibraryId,m.RelativePath,m.FileName,m.SourceRevision,m.SizeBytes,m.ModifiedTicks,m.MediaType,m.Availability,
            m.Width,m.Height,m.DurationMs,m.CapturedAt,m.VideoPlaybackJson,m.VideoProbeRevision,
            EXISTS(SELECT 1 FROM TranscodeJobs j WHERE j.MediaId=m.Id AND j.State IN ('queued','running','cancelling','publishing')) Busy
            FROM Media m JOIN Libraries l ON l.Id=m.LibraryId WHERE l.Enabled=1
            """;
        var ids = request.MediaIds?.Distinct().ToArray();
        if (ids is not null)
            return (await db.QueryAsync<Candidate>(new CommandDefinition(columns + " AND m.Id IN (SELECT value FROM json_each(@ids)) ORDER BY m.Id",
                new { ids = JsonSerializer.Serialize(ids) }, tx, cancellationToken: ct))).AsList();
        if (!await db.ExecuteScalarAsync<bool>(new CommandDefinition("SELECT EXISTS(SELECT 1 FROM Folders f JOIN Libraries l ON l.Id=f.LibraryId WHERE f.Id=@folder AND f.Recycled=0 AND f.Missing=0 AND l.Enabled=1)", new { folder = request.FolderId }, tx, cancellationToken: ct)))
            throw ApiRequestException.Missing();
        var filter = request.Recursive ? "m.FolderId IN (SELECT DescendantId FROM FolderAncestry WHERE AncestorId=@folder)" : "m.FolderId=@folder";
        var found = (await db.QueryAsync<Candidate>(new CommandDefinition(columns + $" AND {filter} AND m.MediaType='video' AND m.Availability='present' ORDER BY m.Id LIMIT {MaxBatch + 1}",
            new { folder = request.FolderId }, tx, cancellationToken: ct))).AsList();
        if (found.Count > MaxBatch) throw ApiRequestException.Invalid("This folder contains more than 500 videos. Choose a smaller folder or select videos in Gallery.");
        return found;
    }

    private TranscodePreviewItem Evaluate(Candidate row, TranscodeJobRequest request)
    {
        string? failure = !access.Enabled ? "file_management_disabled" : row.MediaType != "video" ? "not_video" : row.Availability != "present" ? "source_unavailable" :
            row.Busy ? "already_queued" : null;
        if (failure is not null) return new(row.Id, row.FileName, row.SizeBytes, null, null, failure);
        try
        {
            var root = operations.WritableRoot(row.LibraryId); // Cached mount status only, no source I/O.
            var playback = row.VideoProbeRevision == row.SourceRevision && row.VideoPlaybackJson is not null
                ? JsonSerializer.Deserialize<VideoPlaybackMetadata>(row.VideoPlaybackJson) : null;
            if (request.OutputMode == "replace" && playback?.ExtraStreams is > 0 && !request.Options.AllowTrackLoss)
                return new(row.Id, row.FileName, row.SizeBytes, null, null, "extra_tracks");
            var plan = TranscodePlanner.Plan(request.Options, new(row.Width ?? 0, row.Height ?? 0, row.DurationMs, row.CapturedAt, playback), row.SizeBytes);
            var target = Path.ChangeExtension(row.RelativePath, null) + (request.OutputMode == "copy" ? request.Suffix : "") + plan.Extension;
            target = MutationPaths.Normalize(target);
            if (request.OutputMode == "copy" && root.Key(target) == root.Key(row.RelativePath))
                throw ApiRequestException.Invalid("Choose a different copy suffix.");
            return new(row.Id, row.FileName, row.SizeBytes, plan.EstimatedBytes, target, null);
        }
        catch (ApiRequestException error) { return new(row.Id, row.FileName, row.SizeBytes, null, null, error.Code); }
    }

    private sealed record TargetKey
    {
        public long LibraryId { get; init; }
        public string PathKey { get; init; } = "";
    }

    private sealed class TargetReservation
    {
        public long LibraryId { get; set; }
        public string Target { get; set; } = "";
    }

    // Review the same collisions at admission that can be found from the index. No source
    // or destination stat calls: unexpected files added outside Luma are checked at publication.
    private async Task<TranscodePreviewItem[]> EvaluateAllAsync(SqliteConnection db, SqliteTransaction? tx,
        IReadOnlyList<Candidate> rows, TranscodeJobRequest request, IReadOnlyList<TargetReservation> activeJobs, CancellationToken ct)
    {
        var items = rows.Select(row => Evaluate(row, request)).ToArray();
        var byId = rows.ToDictionary(row => row.Id);
        TargetKey Key(long libraryId, string path) => new() { LibraryId = libraryId, PathKey = indexing.Libraries.Find(root => root.Id == libraryId)?.Key(path) ?? path };
        var targets = items.Where(x => x.FailureCode is null && x.Target is not null)
            .Select(x => (Item: x, Target: Key(byId[x.MediaId].LibraryId, x.Target!), Source: Key(byId[x.MediaId].LibraryId, byId[x.MediaId].RelativePath)))
            .ToArray();
        var keys = targets.Where(x => x.Target != x.Source).Select(x => x.Target).Distinct().ToArray();
        var occupied = keys.Length == 0 ? new HashSet<TargetKey>() :
            (await db.QueryAsync<TargetKey>(new CommandDefinition("""
                WITH desired AS (SELECT json_extract(value,'$.LibraryId') LibraryId,json_extract(value,'$.PathKey') PathKey FROM json_each(@keys))
                SELECT d.LibraryId,d.PathKey FROM desired d WHERE
                    EXISTS(SELECT 1 FROM Media WHERE LibraryId=d.LibraryId AND PathKey=d.PathKey)
                    OR EXISTS(SELECT 1 FROM Folders WHERE LibraryId=d.LibraryId AND PathKey=d.PathKey)
                    OR EXISTS(SELECT 1 FROM Comics WHERE LibraryId=d.LibraryId AND PathKey=d.PathKey)
                """, new { keys = JsonSerializer.Serialize(keys) }, tx, cancellationToken: ct))).ToHashSet();
        var reserved = activeJobs.Select(x => Key(x.LibraryId, x.Target)).ToHashSet();
        var failures = new Dictionary<long, string>();
        foreach (var target in targets)
        {
            if (occupied.Contains(target.Target)) failures[target.Item.MediaId] = "indexed_destination_exists";
            else if (!reserved.Add(target.Target)) failures[target.Item.MediaId] = "path_busy";
        }
        return items.Select(x => failures.TryGetValue(x.MediaId, out var code) ? x with { FailureCode = code } : x).ToArray();
    }

    private static async Task<IReadOnlyList<TargetReservation>> ActiveJobsAsync(SqliteConnection db, SqliteTransaction? tx, CancellationToken ct) =>
        (await db.QueryAsync<TargetReservation>(new CommandDefinition("SELECT LibraryId,Target FROM TranscodeJobs WHERE State IN ('queued','running','cancelling','publishing') LIMIT 2001", transaction: tx, cancellationToken: ct))).AsList();

    public async Task<TranscodePreview> PreviewAsync(TranscodeJobRequest request, CancellationToken ct)
    {
        ValidateRequest(request, false);
        await using var db = await database.OpenAsync(ct);
        var rows = await CandidatesAsync(db, null, request, ct);
        var items = await EvaluateAllAsync(db, null, rows, request, await ActiveJobsAsync(db, null, ct), ct);
        var eligible = items.Where(x => x.FailureCode is null).ToArray();
        return new(request.MediaIds?.Distinct().Count() ?? rows.Count, eligible.Length, eligible.Sum(x => x.SourceBytes),
            eligible.All(x => x.EstimatedBytes.HasValue) ? eligible.Sum(x => x.EstimatedBytes ?? 0) : null, items);
    }

    public async Task<TranscodeBatchAccepted> EnqueueAsync(TranscodeJobRequest request, CancellationToken ct)
    {
        ValidateRequest(request, true);
        if (!access.Enabled) throw new ApiRequestException(403, "file_management_disabled", "Enable file management to save conversions.");
        await using var db = await database.OpenAsync(ct);
        using var tx = db.BeginTransaction();
        var rows = await CandidatesAsync(db, tx, request, ct);
        var batch = Guid.NewGuid().ToString("N");
        var queue = await ActiveJobsAsync(db, tx, ct);
        var reviewed = (await EvaluateAllAsync(db, tx, rows, request, queue, ct)).ToDictionary(x => x.MediaId);
        var optionsJson = JsonSerializer.Serialize(request.Options);
        var now = DateTimeOffset.UtcNow.ToString("O");
        List<TranscodeJob> jobs = [];
        foreach (var row in rows)
        {
            var item = reviewed[row.Id];
            if (item.FailureCode is not null || item.Target is null) continue;
            jobs.Add(new()
            {
                Id = Guid.NewGuid().ToString("N"),
                BatchId = batch,
                MediaId = row.Id,
                LibraryId = row.LibraryId,
                FileName = row.FileName,
                SourceJson = JsonSerializer.Serialize(row.Source),
                OptionsJson = optionsJson,
                OutputMode = request.OutputMode,
                SourceBytes = row.SizeBytes,
                EstimatedBytes = item.EstimatedBytes,
                Target = item.Target,
                CreatedAt = now
            });
        }
        if (jobs.Count == 0) throw new ApiRequestException(409, "no_eligible_videos", "No selected videos can be converted with these settings.");
        if (jobs.Count + queue.Count > MaxQueue) throw new ApiRequestException(429, "transcode_queue_full", "Wait for existing conversion jobs to finish.");
        await db.ExecuteAsync(new CommandDefinition("""
            INSERT INTO TranscodeJobs(Id,BatchId,MediaId,LibraryId,FileName,SourceJson,OptionsJson,OutputMode,Target,SourceBytes,EstimatedBytes,CreatedAt)
            VALUES(@Id,@BatchId,@MediaId,@LibraryId,@FileName,@SourceJson,@OptionsJson,@OutputMode,@Target,@SourceBytes,@EstimatedBytes,@CreatedAt)
            """, jobs, tx, cancellationToken: ct));
        tx.Commit();
        return new(batch, jobs.Count, (request.MediaIds?.Distinct().Count() ?? rows.Count) - jobs.Count);
    }

    public async Task<TranscodeJob> GetAsync(string id, CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        return await db.QuerySingleOrDefaultAsync<TranscodeJob>(new CommandDefinition("SELECT * FROM TranscodeJobs WHERE Id=@id", new { id }, cancellationToken: ct)) ?? throw ApiRequestException.Missing();
    }

    public async Task<IReadOnlyList<TranscodeJob>> BatchAsync(string id, CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        return (await db.QueryAsync<TranscodeJob>(new CommandDefinition("SELECT * FROM TranscodeJobs WHERE BatchId=@id ORDER BY Id LIMIT 500", new { id }, cancellationToken: ct))).AsList();
    }

    public async Task CancelAsync(string id, bool batch, CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        using var tx = db.BeginTransaction();
        var predicate = batch ? "BatchId=@id" : "Id=@id";
        var rows = (await db.QueryAsync<TranscodeJob>(new CommandDefinition($"SELECT * FROM TranscodeJobs WHERE {predicate}", new { id }, tx, cancellationToken: ct))).AsList();
        if (rows.Count == 0) throw ApiRequestException.Missing();
        if (!batch && rows[0].State == "publishing") throw new ApiRequestException(409, "publication_started", "The validated output is being published and cannot be cancelled.");
        await db.ExecuteAsync(new CommandDefinition($"""
            UPDATE TranscodeJobs SET State=CASE State WHEN 'queued' THEN 'cancelled' ELSE 'cancelling' END,
              Stage='cancelled',FinishedAt=CASE State WHEN 'queued' THEN @now ELSE NULL END
            WHERE {predicate} AND State IN ('queued','running')
            """, new { id, now = DateTimeOffset.UtcNow.ToString("O") }, tx, cancellationToken: ct));
        tx.Commit();
        foreach (var row in rows)
            if (row.State is "queued" or "running" && active.TryGetValue(row.Id, out var source))
                try { source.Cancel(); } catch (ObjectDisposedException) { }
    }

    public async Task<TranscodeBatchAccepted> RetryAsync(string id, CancellationToken ct)
    {
        var old = await GetAsync(id, ct);
        if (old.State is not ("failed" or "cancelled" or "skipped"))
            throw new ApiRequestException(409, "conflict", "Only failed, skipped or cancelled conversions can be retried.");
        if (old.FileOperationId is not null)
            throw new ApiRequestException(409, "publication_started", "Resolve the existing file operation before retrying.");
        var original = JsonSerializer.Deserialize<TranscodeSource>(old.SourceJson)!;
        await original.CheckAsync(database, indexing, ct);
        var suffix = old.OutputMode == "copy" ? Path.GetFileNameWithoutExtension(old.Target)[Path.GetFileNameWithoutExtension(original.RelativePath).Length..] : ".transcoded";
        var queued = await EnqueueAsync(new(JsonSerializer.Deserialize<TranscodeOptions>(old.OptionsJson)!, old.OutputMode, [old.MediaId], Suffix: suffix, ConfirmReplace: true), ct);
        await using var db = await database.OpenAsync(ct);
        await db.ExecuteAsync(new CommandDefinition("UPDATE TranscodeJobs SET QueueDismissed=1 WHERE Id=@id", new { id }, cancellationToken: ct));
        return queued;
    }

    public async Task MoveToFrontAsync(string id, CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        if (await db.ExecuteAsync(new CommandDefinition("UPDATE TranscodeJobs SET Priority=(SELECT COALESCE(MAX(Priority),0)+1 FROM TranscodeJobs WHERE State='queued') WHERE Id=@id AND State='queued'", new { id, now = DateTimeOffset.UtcNow.ToString("O") }, cancellationToken: ct)) == 0)
            throw new ApiRequestException(409, "conflict", "Only waiting conversions can be prioritized.");
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // Owned disposable local staging only. Publication journals live on the library and
        // must survive restarts; their source is never deleted here.
        Directory.CreateDirectory(WorkPath);
        foreach (var file in Directory.EnumerateFiles(WorkPath)) File.Delete(file);
        await RecoverInterruptedAsync(stoppingToken);
        if (!operations.HasWritableLibraries) return;
        // Fixed worker count; the shared scheduler admits only available slots. No unbounded
        // per-file tasks even for a large batch. Publication monitoring is separate.
        await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => WorkerAsync(stoppingToken)).Append(MonitorAsync(stoppingToken)));
    }

    internal async Task RecoverInterruptedAsync(CancellationToken ct)
    {
        // A crash during the copy to the destination filesystem can leave a partial
        // upload with no journal. Clean only interrupted, unjournaled job staging,
        // before the jobs are requeued or marked cancelled.
        IReadOnlyList<TranscodeJob> interrupted;
        await using (var lookup = await database.OpenAsync(ct))
            interrupted = (await lookup.QueryAsync<TranscodeJob>(new CommandDefinition(
                "SELECT * FROM TranscodeJobs WHERE State IN ('running','cancelling') AND FileOperationId IS NULL", cancellationToken: ct))).AsList();
        foreach (var job in interrupted)
        {
            ct.ThrowIfCancellationRequested();
            await CleanupAsync(job, ct);
        }
        await using var db = await database.OpenAsync(ct);
        await db.ExecuteAsync(new CommandDefinition("""
            UPDATE TranscodeJobs SET State='queued',Stage='queued',Percent=NULL,Fps=NULL,Speed=NULL,BytesWritten=NULL,EtaSeconds=NULL WHERE State='running';
            UPDATE TranscodeJobs SET State='cancelled',Stage='cancelled',FinishedAt=@now WHERE State='cancelling'
            """, new { now = DateTimeOffset.UtcNow.ToString("O") }, cancellationToken: ct));
    }

    private async Task CleanupAsync(TranscodeJob job, CancellationToken ct)
    {
        try { await publisher.CleanupUnpublishedAsync(job, ct); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ApiRequestException)
        { logger.LogWarning("Could not clean staging for transcode {Id}", job.Id); }
    }

    private async Task WorkerAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                await using (var lookup = await database.OpenAsync(ct))
                    if (!await lookup.ExecuteScalarAsync<bool>(new CommandDefinition("SELECT EXISTS(SELECT 1 FROM TranscodeJobs WHERE State='queued')", cancellationToken: ct)))
                    { await Task.Delay(1000, ct); continue; }
                using var lease = await scheduler.AcquireAsync(false, ct);
                await database.YieldToForegroundAsync(ct);
                TranscodeJob? job;
                await using (var db = await database.OpenAsync(ct))
                    job = await db.QuerySingleOrDefaultAsync<TranscodeJob>(new CommandDefinition("""
                        UPDATE TranscodeJobs SET State='running',Stage='probing' WHERE Id=(SELECT Id FROM TranscodeJobs WHERE State='queued' ORDER BY Priority DESC,CreatedAt,Id LIMIT 1) AND State='queued' RETURNING *
                        """, cancellationToken: ct));
                if (job is not null) await RunAsync(job, lease.Threads, ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            catch (Exception error)
            {
                logger.LogWarning(error, "Transcode worker will retry");
                await Task.Delay(1000, ct);
            }
        }
    }

    private async Task RunAsync(TranscodeJob job, int threads, CancellationToken stoppingToken)
    {
        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
        active[job.Id] = cancellation;
        var ct = cancellation.Token;
        string? path = null;
        var stage = "probing";
        try
        {
            if ((await GetAsync(job.Id, ct)).State != "running") { cancellation.Cancel(); ct.ThrowIfCancellationRequested(); }
            if (!access.Enabled) throw new ApiRequestException(403, "file_management_disabled", "File management is disabled.");
            _ = operations.WritableRoot(job.LibraryId);
            var source = JsonSerializer.Deserialize<TranscodeSource>(job.SourceJson)!;
            await source.CheckAsync(database, indexing, ct);
            var sourcePath = source.Resolve(indexing);
            using var probeTimeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            probeTimeout.CancelAfter(TimeSpan.FromSeconds(30));
            MediaMetadata metadata;
            try { metadata = await processor.ProbeAsync(sourcePath, probeTimeout.Token); }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested) { throw new ProcessingException("probe_timeout"); }
            var options = JsonSerializer.Deserialize<TranscodeOptions>(job.OptionsJson)!;
            if (job.OutputMode == "replace" && metadata.Playback?.ExtraStreams is > 0 && !options.AllowTrackLoss)
                throw new ProcessingException("extra_tracks");
            var plan = TranscodePlanner.Plan(options, metadata, source.SizeBytes);
            path = Path.Combine(WorkPath, job.Id + plan.Extension);
            File.Delete(path);
            await publisher.CleanupUnpublishedAsync(job, ct);
            var free = new DriveInfo(indexing.CachePath).AvailableFreeSpace;
            if (free < indexing.ReserveFreeBytes + Math.Min(plan.EstimatedBytes ?? source.SizeBytes, 1024L * 1024 * 1024))
                throw new ApiRequestException(507, "transcode_cache_full", "Not enough free storage for conversion.");
            var last = Stopwatch.GetTimestamp();
            var result = await encoder.EncodeAsync(sourcePath, path, metadata, plan, threads, p =>
            {
                stage = p.Stage + "/" + p.Encoder;
                if (new DriveInfo(indexing.CachePath).AvailableFreeSpace < indexing.ReserveFreeBytes)
                    throw new ProcessingException("transcode_cache_full");
                // FFmpeg progress occurs at one-second intervals. Only persist once per
                // second (or a stage transition) so SQLite remains quiet during browsing.
                if (p.Stage == "encoding" && p.Percent.HasValue && Stopwatch.GetElapsedTime(last) < TimeSpan.FromSeconds(1)) return;
                last = Stopwatch.GetTimestamp();
                UpdateProgressAsync(job.Id, p, ct).GetAwaiter().GetResult();
            }, ct);
            ct.ThrowIfCancellationRequested();
            if (result.Skipped)
            {
                await FinishAsync(job, "skipped", "not_smaller", result.Bytes, ct);
                return;
            }
            stage = "publishing";
            await publisher.PublishAsync(job, source, path, result, ct);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            // Restart requeues interrupted encodes. The durable publishing state is not
            // touched if the journal transaction already committed.
        }
        catch (OperationCanceledException)
        { await FinishAsync(job, "cancelled", null, null, CancellationToken.None); }
        catch (Exception error)
        {
            var code = error switch { ApiRequestException api => api.Code, ProcessingException processing => FfmpegTranscode.FailureCode(processing, stage), IOException or UnauthorizedAccessException => "filesystem_unavailable", _ => "transcode_failed" };
            logger.LogError("Transcode {Id} media {MediaId} stopped during {Stage}: {Code} {Detail}", job.Id, job.MediaId, stage, code,
                (error as ProcessingException)?.Diagnostic ?? error.GetType().Name);
            await FinishAsync(job, "failed", code, null, CancellationToken.None);
        }
        finally
        {
            active.TryRemove(job.Id, out _);
            if (path is not null) try { File.Delete(path); } catch (IOException) { }
            await CleanupAsync(job, CancellationToken.None);
        }
    }

    private async Task UpdateProgressAsync(string id, EncodeProgress p, CancellationToken ct)
    {
        await database.YieldToForegroundAsync(ct);
        await using var db = await database.OpenAsync(ct);
        await db.ExecuteAsync(new CommandDefinition("""
            UPDATE TranscodeJobs SET Stage=@Stage,Encoder=@Encoder,Percent=@Percent,Fps=@Fps,Speed=@Speed,BytesWritten=@Bytes,EtaSeconds=@EtaSeconds
            WHERE Id=@id AND State='running'
            """, new { id, p.Stage, p.Encoder, p.Percent, p.Fps, p.Speed, p.Bytes, p.EtaSeconds }, cancellationToken: ct));
    }

    private async Task FinishAsync(TranscodeJob job, string state, string? code, long? bytes, CancellationToken ct)
    {
        await CleanupAsync(job, ct);
        var id = job.Id;
        await using var db = await database.OpenAsync(ct);
        await db.ExecuteAsync(new CommandDefinition("""
            UPDATE TranscodeJobs SET State=CASE WHEN State='cancelling' THEN 'cancelled' ELSE @state END,
              Stage=CASE WHEN State='cancelling' THEN 'cancelled' ELSE @state END,FailureCode=@code,OutputBytes=@bytes,FinishedAt=@now,EtaSeconds=NULL
            WHERE Id=@id AND State IN ('running','cancelling')
            """, new { id, state, code, bytes, now = DateTimeOffset.UtcNow.ToString("O") }, cancellationToken: ct));
    }

    private async Task MonitorAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                await publisher.ReconcileAsync(ct);
                await Task.Delay(1000, ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            catch (Exception error) { logger.LogWarning(error, "Transcode publication monitoring will retry"); await Task.Delay(1000, ct); }
        }
    }
}
