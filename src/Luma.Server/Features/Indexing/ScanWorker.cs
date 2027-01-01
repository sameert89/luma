using System.Collections.Concurrent;
using System.Threading.Channels;
using Dapper;
using Luma.Server.Data;
using Microsoft.Data.Sqlite;

namespace Luma.Server.Features.Indexing;

public sealed class ScanWorker(Database database, IndexingOptions options, ILogger<ScanWorker> logger) : BackgroundService
{
    private readonly ConcurrentDictionary<long, CancellationTokenSource> active = new();
    private readonly Dictionary<long, Channel<PriorityFolder>> folderPriority = options.Libraries.ToDictionary(x => x.Id,
        _ => Channel.CreateBounded<PriorityFolder>(new BoundedChannelOptions(options.QueueCapacity)
        { SingleReader = true, FullMode = BoundedChannelFullMode.Wait }));

    /// <summary>A folder the running scan should discover next, ahead of where its traversal is.</summary>
    /// <param name="Force">
    /// Re-read a folder that was already indexed. Opening a folder only asks for one that was never
    /// indexed; asking for it explicitly means the folder in view, whatever it was last seen as.
    /// </param>
    private readonly record struct PriorityFolder(long Id, bool Force);

    public void PrioritizeFolder(long libraryId, long folderId, bool force = false)
    {
        if (folderPriority.TryGetValue(libraryId, out var queue)) queue.Writer.TryWrite(new PriorityFolder(folderId, force));
    }
    public void Cancel(long id) { if (active.TryGetValue(id, out var source)) source.Cancel(); }
    /// <summary>True while a worker still owns this scan, including while it is stopping.</summary>
    public bool IsActive(long id) => active.ContainsKey(id);

    protected override Task ExecuteAsync(CancellationToken stoppingToken) =>
        options.Libraries.Count == 0 ? Task.CompletedTask : Task.WhenAll(Enumerable.Range(0, options.DiscoveryWorkers).Select(_ => RunAsync(stoppingToken)));

    private async Task RunAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                await using var db = await database.OpenAsync(ct);
                var scan = await db.QuerySingleOrDefaultAsync<ScanRow>(new CommandDefinition("""
                    UPDATE Scans SET State='running' WHERE Id=(SELECT s.Id FROM Scans s JOIN Libraries l ON l.Id=s.LibraryId
                    WHERE s.State='queued' AND l.Enabled=1 AND NOT EXISTS(SELECT 1 FROM FileOperations o WHERE o.LibraryId=s.LibraryId AND o.State IN ('queued','running','reserved','deleting','published','finalizing','needsAttention')) ORDER BY s.Priority DESC,s.Id LIMIT 1) AND State='queued' RETURNING *
                    """, cancellationToken: ct));
                if (scan is null) { await Task.Delay(1000, ct); continue; }
                using var cancel = CancellationTokenSource.CreateLinkedTokenSource(ct);
                active[scan.Id] = cancel;
                try
                {
                    // Cover cancellation between the claim and registration.
                    if (await db.ExecuteScalarAsync<string>(new CommandDefinition("SELECT State FROM Scans WHERE Id=@Id", scan, cancellationToken: ct)) != "running") continue;
                    await ScanAsync(scan, options.Libraries.Single(x => x.Id == scan.LibraryId), cancel.Token);
                }
                catch (OperationCanceledException) when (cancel.IsCancellationRequested)
                {
                    await FinishFailedAsync(scan.Id, ct.IsCancellationRequested ? "interrupted" : "cancelled", "interrupted", CancellationToken.None);
                }
                // Stopped elsewhere (cancelled or interrupted): its state is already terminal.
                catch (ScanStoppedException) { }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                {
                    await FinishFailedAsync(scan.Id, "failed", "source_unavailable", ct);
                }
                catch (SqliteException error) when (error.SqliteErrorCode is 5 or 6)
                {
                    await Task.Delay(TimeSpan.FromSeconds(5), ct);
                    await FinishFailedAsync(scan.Id, "interrupted", "database_busy", ct);
                    await db.ExecuteAsync(new CommandDefinition("""
                        INSERT INTO Scans(LibraryId,FolderId,Recursive,State,Force,RetryFailures,StartedAt,MetadataMode)
                        SELECT @LibraryId,@FolderId,@Recursive,'queued',@Force,@RetryFailures,@now,@MetadataMode
                        WHERE NOT EXISTS(SELECT 1 FROM Scans WHERE LibraryId=@LibraryId AND State IN ('queued','running'))
                        """, new { scan.LibraryId, scan.FolderId, scan.Recursive, scan.Force, scan.RetryFailures, scan.MetadataMode, now = DateTimeOffset.UtcNow.ToString("O") }, cancellationToken: ct));
                }
                catch (Exception error)
                {
                    logger.LogError(error, "Scan {ScanId} failed", scan.Id);
                    await FinishFailedAsync(scan.Id, "failed", "indexing_failed", ct);
                }
                finally { active.TryRemove(scan.Id, out _); }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            catch (SqliteException error) when (error.SqliteErrorCode is 5 or 6)
            {
                await Task.Delay(TimeSpan.FromSeconds(5), ct);
            }
            catch (Exception error)
            {
                logger.LogError(error, "Index discovery failed; durable state will be recovered on restart");
                await Task.Delay(TimeSpan.FromSeconds(5), ct);
            }
        }
    }

    internal static string ReconciliationSql(ScanRow scan)
    {
        var full = scan.FolderId is null;
        var folderScope = full ? "LibraryId=@LibraryId" : scan.Recursive
            ? "Id IN (SELECT DescendantId FROM FolderAncestry WHERE AncestorId=@FolderId)" : "ParentId=@FolderId";
        var mediaScope = full ? "LibraryId=@LibraryId" : scan.Recursive
            ? "FolderId IN (SELECT DescendantId FROM FolderAncestry WHERE AncestorId=@FolderId)" : "FolderId=@FolderId";
        var missingFolders = full ? "SELECT Id FROM Folders INDEXED BY IX_Folders_Missing WHERE Missing=1 AND LibraryId=@LibraryId"
            : scan.Recursive ? "SELECT f.Id FROM Folders f JOIN FolderAncestry a ON a.DescendantId=f.Id WHERE a.AncestorId=@FolderId AND f.Missing=1"
            : "SELECT a.DescendantId FROM Folders f INDEXED BY IX_Folders_Parent JOIN FolderAncestry a ON a.AncestorId=f.Id WHERE f.ParentId=@FolderId AND f.Missing=1";
        var affectedMedia = full ? "LibraryId=@LibraryId" : scan.Recursive ? mediaScope
            : $"FolderId IN (SELECT @FolderId UNION {missingFolders})";
        var visitedFolders = full ? "LibraryId=@LibraryId AND LastSeenScanId=@Id" : scan.Recursive
            ? "Id IN (SELECT DescendantId FROM FolderAncestry WHERE AncestorId=@FolderId) AND (LastSeenScanId=@Id OR Id=@FolderId)" : "Id=@FolderId";
        var mediaIndex = full ? "" : "INDEXED BY IX_Media_Folder";
        return $"""
            UPDATE Folders SET Missing=1 WHERE {folderScope} AND Recycled=0
              AND ParentId IS NOT NULL AND COALESCE(LastSeenScanId,0)<>@Id
              AND Id NOT IN ({Luma.Server.Features.Libraries.HiddenFolders.Descendants});
            UPDATE Folders SET Missing=1 WHERE Id IN (
              SELECT a.DescendantId FROM Folders f INDEXED BY IX_Folders_Parent JOIN FolderAncestry a ON a.AncestorId=f.Id
              WHERE f.LibraryId=@LibraryId AND f.ParentId=@FolderId AND f.Missing=1 AND NOT @Recursive);
            DELETE FROM StorageOthers WHERE {mediaScope} AND LastSeenScanId<>@Id
              AND FolderId NOT IN ({Luma.Server.Features.Libraries.HiddenFolders.Descendants});
            UPDATE Libraries SET StorageScanned=1 WHERE Id=@LibraryId AND @FolderId IS NULL;
            UPDATE Media {mediaIndex} SET Availability='missing' WHERE {mediaScope} AND LastSeenScanId<>@Id
              AND FolderId NOT IN ({Luma.Server.Features.Libraries.HiddenFolders.Descendants});
            UPDATE Media {mediaIndex} SET Availability='missing' WHERE Availability='present' AND FolderId IN ({missingFolders});
            UPDATE ProcessingJobs SET State='waiting' WHERE State='pending' AND MediaId IN
              (SELECT Id FROM Media {mediaIndex} WHERE {affectedMedia} AND Availability='missing');
            UPDATE Libraries SET Availability='available' WHERE Id=@LibraryId;
            UPDATE Folders SET DirectIndexedAt=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
              ModifiedTicks=CASE WHEN Id=@FolderId OR (@FolderId IS NULL AND ParentId IS NULL)
                THEN MAX(ModifiedTicks,@sourceModifiedTicks) ELSE ModifiedTicks END,
              SourceModifiedTicks=CASE WHEN Id=@FolderId OR (@FolderId IS NULL AND ParentId IS NULL)
                THEN @sourceModifiedTicks ELSE SourceModifiedTicks END
              WHERE {visitedFolders};
            UPDATE Folders SET ModifiedTicks=MAX(ModifiedTicks,(SELECT ModifiedTicks FROM Folders WHERE Id=@FolderId))
              WHERE Id IN (SELECT AncestorId FROM FolderAncestry WHERE DescendantId=@FolderId);
            """;
    }

    private async Task FinishFailedAsync(long id, string state, string code, CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        await db.ExecuteAsync(new CommandDefinition("""
            UPDATE Scans SET State=@state,FailureCode=@code,FinishedAt=@now WHERE Id=@id AND State='running';
            UPDATE ProcessingJobs SET State='waiting' WHERE ScanId=@id AND State='pending';
            UPDATE Libraries SET Availability='unavailable' WHERE Id=(SELECT LibraryId FROM Scans WHERE Id=@id AND FolderId IS NULL) AND @state='failed';
            """, new { id, state, code, now = DateTimeOffset.UtcNow.ToString("O") }, cancellationToken: ct));
    }

    public async Task ScanAsync(ScanRow scan, LibraryOptions root, CancellationToken ct)
    {
        await using var lookup = await database.OpenAsync(ct);
        var relativeFolder = scan.FolderId is { } folderId
            ? await lookup.QuerySingleAsync<string>(new CommandDefinition("SELECT RelativePath FROM Folders WHERE Id=@folderId AND LibraryId=@LibraryId", new { folderId, scan.LibraryId }, cancellationToken: ct)) : "";
        var directoryPath = relativeFolder.Length == 0 ? root.Path : SourcePaths.Resolve(root, relativeFolder);
        // Hidden folders are excluded from indexing: their entry is still seen, but not descended into.
        var hidden = (await lookup.QueryAsync<string>(new CommandDefinition("SELECT PathKey FROM Folders WHERE LibraryId=@LibraryId AND Hidden=1 UNION SELECT PathKey FROM PanelSources WHERE LibraryId=@LibraryId AND ExcludeFromGallery=1",
            scan, cancellationToken: ct))).ToHashSet(StringComparer.Ordinal);
        if (hidden.Any(path => path.Length == 0 || root.Key(relativeFolder) == path || root.Key(relativeFolder).StartsWith(path + "/", StringComparison.Ordinal)))
        {
            await lookup.ExecuteAsync(new CommandDefinition("UPDATE Scans SET State='completed',FinishedAt=@now WHERE Id=@Id AND State='running'", new { scan.Id, now = DateTimeOffset.UtcNow.ToString("O") }, cancellationToken: ct));
            return;
        }
        var channel = Channel.CreateBounded<DiscoveredEntry>(new BoundedChannelOptions(options.QueueCapacity)
        { SingleWriter = true, SingleReader = true, FullMode = BoundedChannelFullMode.Wait });
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var producer = Task.Run(async () =>
        {
            try
            {
                SourcePaths.Check(root, root.Path);
                // Access errors are not ignored: any traversal error prohibits missing reconciliation.
                await channel.Writer.WriteAsync(new DiscoveredEntry(relativeFolder, true, 0, ""), linked.Token);
                foreach (var entry in SourceTraversal.Enumerate(directoryPath, recursive: scan.FolderId is null || scan.Recursive, skipDirectory: hidden.Count == 0 ? null
                    : path => hidden.Contains(root.Key(Path.GetRelativePath(root.Path, path).Replace(Path.DirectorySeparatorChar, '/')))))
                {
                    linked.Token.ThrowIfCancellationRequested();
                    var relative = Path.GetRelativePath(root.Path, entry.FullName).Replace(Path.DirectorySeparatorChar, '/');
                    var directory = entry.Attributes.HasFlag(FileAttributes.Directory);
                    await channel.Writer.WriteAsync(new DiscoveredEntry(relative, directory,
                        directory ? 0 : ((FileInfo)entry).Length, entry.LastWriteTimeUtc.ToString("O")), linked.Token);
                }
                channel.Writer.TryComplete();
            }
            catch (Exception error) { channel.Writer.TryComplete(error); throw; }
        }, linked.Token);
        try
        {
            await using var db = await database.OpenAsync(ct);
            while (await channel.Reader.WaitToReadAsync(ct))
            {
                // A folder rescan can serve a priority request too, as long as the folder is inside
                // the subtree it owns: the person browsing into a subfolder of a running rescan is
                // waiting on exactly that folder.
                if (folderPriority.TryGetValue(root.Id, out var priority) && priority.Reader.TryRead(out var requested)
                    && await CoversAsync(db, scan, requested.Id, ct))
                    await DiscoverPriorityFolderAsync(db, scan, root, requested, ct);
                await database.YieldToForegroundAsync(ct);
                using (var batch = db.BeginTransaction())
                {
                    var folders = new Dictionary<string, long>();
                    var excludedPaths = (await db.QueryAsync<string>(new CommandDefinition("SELECT PathKey FROM PanelSources WHERE LibraryId=@LibraryId AND ExcludeFromGallery=1", new { scan.LibraryId }, batch, cancellationToken: ct))).ToArray();
                    var started = System.Diagnostics.Stopwatch.StartNew();
                    for (var count = 0; count < 32 && channel.Reader.TryRead(out var entry); count++)
                    {
                        await PersistEntryAsync(db, batch, folders, scan, root, entry, ct, excludedPaths);
                        if (started.ElapsedMilliseconds >= 25) break;
                    }
                    await EnsureRunningAsync(db, batch, scan.Id, ct);
                    batch.Commit();
                }
                // Give processing and interactive writes a chance between discovery batches.
                await Task.Delay(1, ct);
            }
            await producer;
            SourcePaths.Check(root, root.Path);
            var sourceModifiedTicks = Directory.GetLastWriteTimeUtc(directoryPath).Ticks;
            await database.YieldToForegroundAsync(ct);
            using var tx = db.BeginTransaction();
            var owned = await db.ExecuteAsync(new CommandDefinition("""
                UPDATE Scans SET State='completed',FinishedAt=@now WHERE Id=@Id AND State='running'
                """, new { scan.Id, now = DateTimeOffset.UtcNow.ToString("O") }, tx, cancellationToken: ct));
            if (owned == 1)
                await db.ExecuteAsync(new CommandDefinition(ReconciliationSql(scan), new
                {
                    scan.Id,
                    scan.LibraryId,
                    scan.FolderId,
                    scan.Recursive,
                    sourceModifiedTicks
                }, tx, cancellationToken: ct));
            tx.Commit();
            await RefreshStatisticsAsync(db, ct);
        }
        finally
        {
            await linked.CancelAsync();
            try { await producer; } catch (Exception) when (linked.IsCancellationRequested) { }
        }
    }

    /// <summary>
    /// Keeps the planner's idea of how big Media is within reach of the truth.
    /// </summary>
    /// <remarks>
    /// SQLite plans every browse query from sqlite_stat1, and the migrations that wrote it ran
    /// before the first file was indexed. Left at those numbers the planner costs a seek over an
    /// established sort index against a table it believes is empty, and prefers to walk the
    /// library instead: barely noticeable while the pages are cached, minutes off a disk that has
    /// spun down. Re-reading it after every scan would be waste, so this only runs once the count
    /// has drifted by an order of magnitude, which in practice means after the first index and
    /// after a library grows or shrinks substantially. analysis_limit samples each index rather
    /// than reading it whole, so the refresh itself stays bounded on a library of any size.
    /// </remarks>
    private async Task RefreshStatisticsAsync(SqliteConnection db, CancellationToken ct)
    {
        try
        {
            // A partial index legitimately holds fewer rows than the table, so the largest count
            // recorded for Media is the one to compare: it comes from an index covering all of it.
            var counts = await db.QuerySingleAsync<StatisticsCounts>(new CommandDefinition("""
                SELECT (SELECT COUNT(*) FROM Media) AS Actual,
                       (SELECT MAX(CAST(stat AS INTEGER)) FROM sqlite_stat1 WHERE tbl='Media') AS Planned
                """, cancellationToken: ct));
            if (counts.Planned is { } planned && planned * 10 >= counts.Actual && counts.Actual * 10 >= planned) return;
            await database.YieldToForegroundAsync(ct);
            await db.ExecuteAsync(new CommandDefinition("PRAGMA analysis_limit=400; ANALYZE Media;", cancellationToken: ct));
            logger.LogInformation("Refreshed query statistics for {Count} media rows (planner assumed {Planned}).",
                counts.Actual, counts.Planned);
        }
        catch (SqliteException error) when (Database.IsBusy(error))
        {
            // The scan is already recorded as complete; the next one refreshes these instead.
            logger.LogDebug(error, "Query statistics left for a later scan.");
        }
    }

    private sealed record StatisticsCounts(long Actual, long? Planned);

    // A stopped scan's in-flight batch must not land after its state changed: that would count
    // progress on a terminal task, or stamp media with a scan a newer one has replaced.
    private static async Task EnsureRunningAsync(SqliteConnection db, SqliteTransaction tx, long id, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (await db.ExecuteScalarAsync<string>(new CommandDefinition("SELECT State FROM Scans WHERE Id=@id", new { id }, tx, cancellationToken: ct)) != "running")
            throw new ScanStoppedException();
    }
    private sealed class ScanStoppedException : Exception;

    /// <summary>
    /// A library scan covers every folder; a folder rescan covers its own subtree. A request for
    /// anything else is dropped, and the caller asks again while it still wants that folder.
    /// </summary>
    private static async Task<bool> CoversAsync(SqliteConnection db, ScanRow scan, long folderId, CancellationToken ct) =>
        scan.FolderId is null || scan.FolderId == folderId
        || (scan.Recursive && await db.ExecuteScalarAsync<bool>(new CommandDefinition(
            "SELECT EXISTS(SELECT 1 FROM FolderAncestry WHERE AncestorId=@ancestor AND DescendantId=@folderId)",
            new { ancestor = scan.FolderId, folderId }, cancellationToken: ct)));

    private async Task DiscoverPriorityFolderAsync(SqliteConnection db, ScanRow scan, LibraryOptions root, PriorityFolder requested, CancellationToken ct)
    {
        var folderId = requested.Id;
        var relative = await db.QuerySingleOrDefaultAsync<string>(new CommandDefinition(
            "SELECT RelativePath FROM Folders WHERE Id=@folderId AND LibraryId=@LibraryId AND (@force OR DirectIndexedAt IS NULL)",
            new { folderId, scan.LibraryId, force = requested.Force }, cancellationToken: ct));
        if (relative is null) return;
        var excluded = await db.QueryAsync<string>(new CommandDefinition("SELECT PathKey FROM PanelSources WHERE LibraryId=@LibraryId AND ExcludeFromGallery=1", new { scan.LibraryId }, cancellationToken: ct));
        var key = root.Key(relative);
        if (excluded.Any(path => path.Length == 0 || key == path || key.StartsWith(path + "/", StringComparison.Ordinal))) return;
        try
        {
            var path = relative.Length == 0 ? root.Path : SourcePaths.Resolve(root, relative);
            using var entries = SourceTraversal.Enumerate(path, recursive: false).GetEnumerator();
            var more = true;
            while (more)
            {
                ct.ThrowIfCancellationRequested();
                var discovered = new List<DiscoveredEntry>(32);
                for (var count = 0; count < 32; count++)
                {
                    ct.ThrowIfCancellationRequested();
                    if (!entries.MoveNext()) { more = false; break; }
                    var entry = entries.Current;
                    var directory = entry.Attributes.HasFlag(FileAttributes.Directory);
                    discovered.Add(new DiscoveredEntry(
                        Path.GetRelativePath(root.Path, entry.FullName).Replace(Path.DirectorySeparatorChar, '/'), directory,
                        directory ? 0 : ((FileInfo)entry).Length, entry.LastWriteTimeUtc.ToString("O")));
                }
                await database.YieldToForegroundAsync(ct);
                using (var tx = db.BeginTransaction())
                {
                    var folders = new Dictionary<string, long>();
                    var excludedPaths = (await db.QueryAsync<string>(new CommandDefinition("SELECT PathKey FROM PanelSources WHERE LibraryId=@LibraryId AND ExcludeFromGallery=1", new { scan.LibraryId }, tx, cancellationToken: ct))).ToArray();
                    foreach (var entry in discovered)
                        await PersistEntryAsync(db, tx, folders, scan, root, entry, ct, excludedPaths, priority: true);
                    await EnsureRunningAsync(db, tx, scan.Id, ct);
                    tx.Commit();
                }
                await Task.Delay(1, ct);
            }
            SourcePaths.Check(root, path);
            await db.ExecuteAsync(new CommandDefinition("""
                UPDATE Folders SET DirectIndexedAt=strftime('%Y-%m-%dT%H:%M:%fZ','now'),ModifiedTicks=MAX(ModifiedTicks,@ticks),SourceModifiedTicks=@ticks WHERE Id=@folderId;
                UPDATE Folders SET ModifiedTicks=MAX(ModifiedTicks,@ticks)
                  WHERE Id IN (SELECT AncestorId FROM FolderAncestry WHERE DescendantId=@folderId) AND ModifiedTicks<@ticks;
                """, new { folderId, ticks = Directory.GetLastWriteTimeUtc(path).Ticks }, cancellationToken: ct));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // Advisory discovery does not reconcile missing media; the owning full traversal handles source failures.
        }
    }

    // Used only by the mutation worker after publication. It visits the new path, not the
    // containing folder, and never performs missing-file reconciliation on unrelated records.
    internal static async Task IndexPublishedPathAsync(Database database, LibraryOptions root, string relative, CancellationToken ct, bool importMetadata = false)
    {
        var path = Luma.Server.Features.Files.MutationPaths.Resolve(root, relative);
        await using var db = await database.OpenAsync(ct);
        var now = DateTimeOffset.UtcNow.ToString("O");
        var id = await db.ExecuteScalarAsync<long>(new CommandDefinition("INSERT INTO Scans(LibraryId,State,StartedAt,FinishedAt) VALUES(@Id,'completed',@now,@now) RETURNING Id",
            new { root.Id, now }, cancellationToken: ct));
        var scan = new ScanRow { Id = id, LibraryId = root.Id };
        var excluded = (await db.QueryAsync<string>(new CommandDefinition("SELECT PathKey FROM Folders WHERE LibraryId=@Id AND Hidden=1 UNION SELECT PathKey FROM PanelSources WHERE LibraryId=@Id AND ExcludeFromGallery=1", root, cancellationToken: ct))).ToArray();
        IEnumerable<FileSystemInfo> Entries()
        {
            if (!Directory.Exists(path)) { yield return new FileInfo(path); yield break; }
            yield return new DirectoryInfo(path);
            foreach (var entry in SourceTraversal.Enumerate(path, recursive: true)) yield return entry;
        }
        foreach (var batch in Entries().Chunk(32))
        {
            ct.ThrowIfCancellationRequested();
            await database.YieldToForegroundAsync(ct);
            using var tx = db.BeginTransaction();
            var folders = new Dictionary<string, long>();
            foreach (var entry in batch)
            {
                var directory = entry.Attributes.HasFlag(FileAttributes.Directory);
                await PersistEntryAsync(db, tx, folders, scan, root, new(Path.GetRelativePath(root.Path, entry.FullName).Replace(Path.DirectorySeparatorChar, '/'),
                    directory, directory ? 0 : ((FileInfo)entry).Length, entry.LastWriteTimeUtc.ToString("O")), ct, excluded);
                if (directory)
                    await db.ExecuteAsync(new CommandDefinition("UPDATE Folders SET DirectIndexedAt=@now WHERE LibraryId=@Id AND PathKey=@key",
                        new { root.Id, now, key = root.Key(Path.GetRelativePath(root.Path, entry.FullName).Replace(Path.DirectorySeparatorChar, '/')) }, tx, cancellationToken: ct));
            }
            tx.Commit();
        }
        if (importMetadata)
        {
            using var tx = db.BeginTransaction();
            var mode = await db.ExecuteScalarAsync<string>(new CommandDefinition("SELECT MetadataMode FROM Libraries WHERE Id=@Id", root, tx, cancellationToken: ct));
            var ids = (await db.QueryAsync<long>(new CommandDefinition("SELECT Id FROM Media WHERE LibraryId=@Id AND LastSeenScanId=@scanId LIMIT 500", new { root.Id, scanId = id }, tx, cancellationToken: ct))).ToArray();
            if (mode is "embedded" or "xmp" && ids.Length > 0 && await db.ExecuteScalarAsync<int>(new CommandDefinition("SELECT COUNT(*) FROM MetadataJobs WHERE State IN ('queued','running')", transaction: tx, cancellationToken: ct)) < 16)
            {
                var request = new Luma.Server.Features.Tags.MetadataJobRequest(MediaIds: ids, Query: new Luma.Server.Features.Media.MediaQuery { LibraryId = root.Id }.Normalize(), IncludeSidecars: mode == "xmp", Automatic: true, ScanId: id);
                await db.ExecuteAsync(new CommandDefinition("INSERT INTO MetadataJobs(Kind,State,Request,CreatedAt,ScanId) VALUES('import','queued',@request,@now,@id); UPDATE Scans SET MetadataQueued=1 WHERE Id=@id",
                    new { request = System.Text.Json.JsonSerializer.Serialize(request), now, id }, tx, cancellationToken: ct));
            }
            tx.Commit();
        }
    }

    private static async Task PersistEntryAsync(SqliteConnection db, SqliteTransaction tx, Dictionary<string, long> folders, ScanRow scan, LibraryOptions root, DiscoveredEntry entry, CancellationToken ct, string[] excludedPaths, bool priority = false)
    {
        var entryKey = root.Key(entry.RelativePath);
        if (excludedPaths.Any(path => path.Length == 0 || entryKey == path || entryKey.StartsWith(path + "/", StringComparison.Ordinal))) return;
        priority |= scan.Priority > 0;
        if (entry.Directory)
        {
            var folderId = await EnsureFolderAsync(db, tx, root, entry.RelativePath, scan.Id, ct, folders);
            // The traversal already listed the directory's time, so folders can sort by date
            // without browsing ever touching disk. The scan's starting folder carries none.
            if (entry.ModifiedAt.Length > 0)
                await db.ExecuteAsync(new CommandDefinition("""
                    UPDATE Folders SET ModifiedTicks=MAX(ModifiedTicks,@ticks),
                      SourceModifiedTicks=CASE WHEN Id=@folderId THEN @ticks ELSE SourceModifiedTicks END
                    WHERE Id IN (SELECT AncestorId FROM FolderAncestry WHERE DescendantId=@folderId)
                      AND (ModifiedTicks<@ticks OR (Id=@folderId AND (SourceModifiedTicks IS NULL OR SourceModifiedTicks<>@ticks)));
                    """, new { folderId, ticks = Media.SearchText.Ticks(entry.ModifiedAt) }, tx, cancellationToken: ct));
        }
        else if (!MediaFormats.TryGet(entry.RelativePath, out var format))
        {
            var name = Path.GetFileName(entry.RelativePath);
            var parent = entry.RelativePath[..(entry.RelativePath.Length - name.Length)].TrimEnd('/');
            var folderId = await EnsureFolderAsync(db, tx, root, parent, scan.Id, ct, folders);
            await db.ExecuteAsync(new CommandDefinition("""
                INSERT INTO StorageOthers(LibraryId,FolderId,FileName,NameKey,SizeBytes,LastSeenScanId)
                VALUES(@libraryId,@folderId,@name,@key,@Size,@Id)
                ON CONFLICT(FolderId,NameKey) DO UPDATE SET FileName=excluded.FileName,
                  SizeBytes=excluded.SizeBytes,LastSeenScanId=excluded.LastSeenScanId;
                UPDATE Scans SET Skipped=Skipped+1 WHERE Id=@Id;
                """, new { libraryId = root.Id, folderId, name, key = root.Key(name), entry.Size, scan.Id }, tx, cancellationToken: ct));
        }
        else
        {
            var folderPath = entry.RelativePath.Contains('/') ? entry.RelativePath[..entry.RelativePath.LastIndexOf('/')] : "";
            var folderId = await EnsureFolderAsync(db, tx, root, folderPath, scan.Id, ct, folders);
            var key = root.Key(entry.RelativePath);
            var now = DateTimeOffset.UtcNow.ToString("O");
            var mediaId = await db.ExecuteScalarAsync<long?>(new CommandDefinition("""
                INSERT INTO Media(LibraryId,FolderId,RelativePath,PathKey,FileName,MediaType,MimeType,Extension,SizeBytes,ModifiedAt,IndexedAt,EffectiveDate,LastSeenScanId)
                VALUES(@rootId,@folderId,@RelativePath,@key,@name,@type,@mime,@extension,@Size,@ModifiedAt,@now,@ModifiedAt,@scanId)
                ON CONFLICT(LibraryId,PathKey) DO UPDATE SET
                  SourceRevision=Media.SourceRevision + CASE WHEN (@force AND Media.LastSeenScanId<>@scanId) OR Media.SizeBytes<>excluded.SizeBytes OR Media.ModifiedAt<>excluded.ModifiedAt THEN 1 ELSE 0 END,
                  Width=CASE WHEN (@force AND Media.LastSeenScanId<>@scanId) OR Media.SizeBytes<>excluded.SizeBytes OR Media.ModifiedAt<>excluded.ModifiedAt THEN NULL ELSE Media.Width END,
                  Height=CASE WHEN (@force AND Media.LastSeenScanId<>@scanId) OR Media.SizeBytes<>excluded.SizeBytes OR Media.ModifiedAt<>excluded.ModifiedAt THEN NULL ELSE Media.Height END,
                  CapturedAt=CASE WHEN (@force AND Media.LastSeenScanId<>@scanId) OR Media.SizeBytes<>excluded.SizeBytes OR Media.ModifiedAt<>excluded.ModifiedAt THEN NULL ELSE Media.CapturedAt END,
                  DurationMs=CASE WHEN (@force AND Media.LastSeenScanId<>@scanId) OR Media.SizeBytes<>excluded.SizeBytes OR Media.ModifiedAt<>excluded.ModifiedAt THEN NULL ELSE Media.DurationMs END,
                  EffectiveDate=CASE WHEN (@force AND Media.LastSeenScanId<>@scanId) OR Media.SizeBytes<>excluded.SizeBytes OR Media.ModifiedAt<>excluded.ModifiedAt THEN excluded.ModifiedAt ELSE Media.EffectiveDate END,
                  ProcessingStatus=CASE WHEN (@force AND Media.LastSeenScanId<>@scanId) OR Media.SizeBytes<>excluded.SizeBytes OR Media.ModifiedAt<>excluded.ModifiedAt THEN 'pending' ELSE Media.ProcessingStatus END,
                  SizeBytes=excluded.SizeBytes,ModifiedAt=excluded.ModifiedAt,RelativePath=excluded.RelativePath,FileName=excluded.FileName,
                  FolderId=excluded.FolderId,Availability='present',LastSeenScanId=excluded.LastSeenScanId
                WHERE Media.LastSeenScanId<>@scanId OR Media.SizeBytes<>excluded.SizeBytes
                  OR Media.ModifiedAt<>excluded.ModifiedAt OR Media.Availability<>'present'
                RETURNING Id;
                """, new
            {
                rootId = root.Id,
                folderId,
                entry.RelativePath,
                key,
                name = Path.GetFileName(entry.RelativePath),
                type = format.Type,
                mime = format.Mime,
                extension = Path.GetExtension(entry.RelativePath).ToLowerInvariant(),
                entry.Size,
                entry.ModifiedAt,
                now,
                scanId = scan.Id,
                force = scan.Force
            }, tx, cancellationToken: ct));
            if (mediaId is null) return;
            await db.ExecuteAsync(new CommandDefinition("""
                UPDATE ProcessingJobs SET State='obsolete',Claim=NULL WHERE MediaId=@mediaId
                  AND (SourceRevision<>(SELECT SourceRevision FROM Media WHERE Id=@mediaId) OR EncoderVersion<>@version);
                INSERT INTO ProcessingJobs(MediaId,SourceRevision,EncoderVersion,ScanId,MediaType,NextAttemptAt)
                  SELECT Id,SourceRevision,@version,@scanId,MediaType,@next FROM Media WHERE Id=@mediaId
                ON CONFLICT(MediaId,SourceRevision,EncoderVersion) DO UPDATE SET
                  ScanId=excluded.ScanId,
                  State=CASE WHEN ProcessingJobs.State='waiting' OR (@retry AND ProcessingJobs.State='failed') THEN 'pending' ELSE ProcessingJobs.State END,
                  Attempts=CASE WHEN @retry THEN 0 ELSE ProcessingJobs.Attempts END,
                  NextAttemptAt=CASE WHEN @retry OR ProcessingJobs.State='waiting' THEN @next
                    WHEN @priority AND ProcessingJobs.State='pending' AND ProcessingJobs.NextAttemptAt>@next THEN @next
                    ELSE ProcessingJobs.NextAttemptAt END;
                UPDATE Scans SET Discovered=Discovered+1 WHERE Id=@scanId;
                """, new
            {
                mediaId,
                version = IndexingOptions.EncoderVersion,
                scanId = scan.Id,
                next = priority ? DateTimeOffset.UtcNow.AddYears(-1).ToString("O") : now,
                priority,
                retry = scan.RetryFailures
            }, tx, cancellationToken: ct));
        }
    }

    private static async Task<long> EnsureFolderAsync(SqliteConnection db, SqliteTransaction tx, LibraryOptions root, string path, long scanId, CancellationToken ct, Dictionary<string, long> folders)
    {
        var key = root.Key(path);
        if (folders.TryGetValue(key, out var cached)) return cached;
        var existing = await db.QuerySingleOrDefaultAsync<long?>(new CommandDefinition(
            "SELECT Id FROM Folders WHERE LibraryId=@Id AND PathKey=@key", new { root.Id, key }, tx, cancellationToken: ct));
        if (existing is { } id)
        {
            await db.ExecuteAsync(new CommandDefinition("UPDATE Folders SET LastSeenScanId=@scanId,RelativePath=@path,Missing=0,Recycled=0 WHERE Id=@id", new { scanId, path, id }, tx, cancellationToken: ct));
            folders[key] = id;
            return id;
        }
        long? parentId = path == "" ? null : await EnsureFolderAsync(db, tx, root,
            path.Contains('/') ? path[..path.LastIndexOf('/')] : "", scanId, ct, folders);
        var newId = await db.ExecuteScalarAsync<long>(new CommandDefinition("""
            INSERT INTO Folders(LibraryId,ParentId,RelativePath,PathKey,LastSeenScanId) VALUES(@Id,@parentId,@path,@key,@scanId) RETURNING Id
            """, new { root.Id, parentId, path, key, scanId }, tx, cancellationToken: ct));
        await db.ExecuteAsync(new CommandDefinition("""
            INSERT INTO FolderAncestry VALUES(@newId,@newId);
            INSERT INTO FolderAncestry SELECT AncestorId,@newId FROM FolderAncestry WHERE DescendantId=@parentId;
            """, new { newId, parentId }, tx, cancellationToken: ct));
        folders[key] = newId;
        return newId;
    }
    private sealed record DiscoveredEntry(string RelativePath, bool Directory, long Size, string ModifiedAt);
}

public static class SourcePaths
{
    public static bool IsInside(LibraryOptions root, string path)
    {
        var relative = Path.GetRelativePath(root.Path, Path.GetFullPath(path));
        return !Path.IsPathRooted(relative) && relative != ".." && !relative.StartsWith(".." + Path.DirectorySeparatorChar);
    }

    public static string Resolve(LibraryOptions root, string relativePath)
    {
        var path = Path.GetFullPath(Path.Combine(root.Path, relativePath));
        Check(root, path);
        return path;
    }
    public static void Check(LibraryOptions root, string path)
    {
        var relative = Path.GetRelativePath(root.Path, path);
        if (Path.IsPathRooted(relative) || relative == ".." || relative.StartsWith(".." + Path.DirectorySeparatorChar))
            throw new IOException("Source outside root.");
        var current = root.Path;
        for (var directory = new DirectoryInfo(current); directory is not null; directory = directory.Parent)
            if ((File.GetAttributes(directory.FullName) & FileAttributes.ReparsePoint) != 0) throw new IOException("Source link.");
        foreach (var segment in relative.Split(Path.DirectorySeparatorChar))
        {
            if (segment == ".") continue;
            current = Path.Combine(current, segment);
            if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) throw new IOException("Source link.");
        }
    }
}

public sealed record MediaFormat(string Type, string Mime);
public static class MediaFormats
{
    public static bool TryGet(string path, out MediaFormat format)
    {
        format = Path.GetExtension(path).ToLowerInvariant() switch
        {
            ".jpg" or ".jpeg" => new("image", "image/jpeg"),
            ".png" => new("image", "image/png"),
            ".webp" => new("image", "image/webp"),
            ".gif" => new("image", "image/gif"),
            ".bmp" => new("image", "image/bmp"),
            ".tif" or ".tiff" => new("image", "image/tiff"),
            ".mp4" or ".m4v" => new("video", "video/mp4"),
            ".mov" => new("video", "video/quicktime"),
            ".mkv" => new("video", "video/x-matroska"),
            ".webm" => new("video", "video/webm"),
            ".avi" => new("video", "video/x-msvideo"),
            _ => null!
        };
        return format is not null;
    }
}
