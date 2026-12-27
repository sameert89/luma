using System.Threading.Channels;
using Dapper;
using Luma.Server.Data;
using Luma.Server.Features.Indexing;
using Luma.Server.Http;

namespace Luma.Server.Features.Storage;

public sealed record DuplicateScan(long Id, long LibraryId, string State, long Processed, long Skipped);

public sealed class DuplicateScans(Database database, IndexingOptions options, ILogger<DuplicateScans> logger) : BackgroundService
{
    // SQLite owns the queue. Coalesce wake-ups so idle servers need no polling.
    private readonly Channel<bool> wake = Channel.CreateBounded<bool>(1);
    private readonly Lock gate = new();
    private long activeId;
    private CancellationTokenSource? active;
    private const string Columns = "Id,LibraryId,State,Processed,Skipped";

    internal async Task<DuplicateScan[]> LatestAsync(long libraryId, CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        return (await db.QueryAsync<DuplicateScan>(new CommandDefinition(
            $"SELECT {Columns} FROM DuplicateScans WHERE LibraryId=@libraryId ORDER BY Id DESC LIMIT 1",
            new { libraryId }, cancellationToken: ct))).ToArray();
    }

    internal async Task<DuplicateScan> QueueAsync(long libraryId, CancellationToken ct, long? retry = null)
    {
        await using var db = await database.OpenAsync(ct);
        using var tx = db.BeginTransaction();
        if (retry.HasValue)
        {
            libraryId = await db.QuerySingleOrDefaultAsync<long?>(new CommandDefinition("""
                UPDATE DuplicateScans SET QueueDismissed=1 WHERE Id=@retry AND State IN ('cancelled','failed','interrupted')
                RETURNING LibraryId
                """, new { retry }, tx, cancellationToken: ct)) ?? throw ApiRequestException.Invalid();
        }
        if (!options.Libraries.Any(x => x.Id == libraryId)) throw ApiRequestException.Missing();
        await db.ExecuteAsync(new CommandDefinition("""
            INSERT INTO DuplicateScans(LibraryId,CreatedAt) VALUES(@libraryId,@now) ON CONFLICT DO NOTHING
            """, new { libraryId, now = DateTimeOffset.UtcNow.ToString("O") }, tx, cancellationToken: ct));
        var job = await db.QuerySingleAsync<DuplicateScan>(new CommandDefinition(
            $"SELECT {Columns} FROM DuplicateScans WHERE LibraryId=@libraryId AND State IN ('queued','running')",
            new { libraryId }, tx, cancellationToken: ct));
        tx.Commit();
        wake.Writer.TryWrite(true);
        return job;
    }

    internal async Task CancelAsync(long id, CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        await db.ExecuteAsync(new CommandDefinition(
            "UPDATE DuplicateScans SET State='cancelled' WHERE Id=@id AND State IN ('queued','running')",
            new { id }, cancellationToken: ct));
        lock (gate) { if (activeId == id) active?.Cancel(); }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await using (var db = await database.OpenAsync(stoppingToken))
            await db.ExecuteAsync(new CommandDefinition("UPDATE DuplicateScans SET State='interrupted' WHERE State='running'", cancellationToken: stoppingToken));
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                if (!await RunNextAsync(stoppingToken)) await wake.Reader.ReadAsync(stoppingToken);
                continue;
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception e) { logger.LogError(e, "Could not process duplicate queue"); }
            await Task.Delay(1000, stoppingToken);
        }
    }

    internal async Task<bool> RunNextAsync(CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        var job = await db.QueryFirstOrDefaultAsync<DuplicateScan>(new CommandDefinition(
            $"SELECT {Columns} FROM DuplicateScans WHERE State='queued' ORDER BY Id LIMIT 1", cancellationToken: ct));
        if (job is null) return false;
        using var source = CancellationTokenSource.CreateLinkedTokenSource(ct);
        lock (gate) { activeId = job.Id; active = source; }
        try
        {
            if (await db.ExecuteAsync(new CommandDefinition(
                "UPDATE DuplicateScans SET State='running' WHERE Id=@Id AND State='queued'", new { job.Id }, cancellationToken: ct)) == 0) return true;
            long after = 0;
            while (true)
            {
                var page = await Duplicates.ScanAsync(database, options, job.LibraryId, after, source.Token);
                var changed = await db.ExecuteAsync(new CommandDefinition("""
                    UPDATE DuplicateScans SET Processed=Processed+@count,Skipped=Skipped+@Skipped,State=@state
                    WHERE Id=@Id AND State='running'
                    """, new { job.Id, count = page.Checked, page.Skipped, state = page.More ? "running" : "completed" }, cancellationToken: ct));
                if (!page.More || changed == 0) break;
                after = page.Next;
            }
        }
        catch (OperationCanceledException) when (source.IsCancellationRequested) { }
        catch (Exception e)
        {
            logger.LogError(e, "Duplicate scan {Id} failed", job.Id);
            await db.ExecuteAsync(new CommandDefinition(
                "UPDATE DuplicateScans SET State='failed' WHERE Id=@Id AND State='running'", new { job.Id }, cancellationToken: ct));
        }
        finally { lock (gate) { active = null; } }
        return true;
    }
}
