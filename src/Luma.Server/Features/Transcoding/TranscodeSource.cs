using Dapper;
using Luma.Server.Data;
using Luma.Server.Features.Indexing;
using Luma.Server.Http;

namespace Luma.Server.Features.Transcoding;

internal sealed record TranscodeSource(long Id, long LibraryId, string RelativePath, string FileName, long SourceRevision, long SizeBytes, long ModifiedTicks)
{
    internal string Resolve(IndexingOptions options)
    {
        var root = options.Libraries.Find(x => x.Id == LibraryId) ?? throw ApiRequestException.Missing();
        try
        {
            var path = SourcePaths.Resolve(root, RelativePath);
            var info = new FileInfo(path);
            if (!info.Exists || info.Length != SizeBytes || info.LastWriteTimeUtc.Ticks != ModifiedTicks)
                throw new ApiRequestException(409, "source_changed", "The video changed since it was indexed. Refresh the library and try again.");
            return path;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw new ApiRequestException(503, "source_unavailable", "The original video is unavailable.");
        }
    }

    internal static async Task<TranscodeSource> FindAsync(Database database, long id, CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        return await db.QuerySingleOrDefaultAsync<TranscodeSource>(new CommandDefinition("""
            SELECT m.Id,m.LibraryId,m.RelativePath,m.FileName,m.SourceRevision,m.SizeBytes,m.ModifiedTicks FROM Media m
            JOIN Libraries l ON l.Id=m.LibraryId WHERE m.Id=@id AND l.Enabled=1 AND m.MediaType='video' AND m.Availability='present'
            """, new { id }, cancellationToken: ct)) ?? throw ApiRequestException.Missing();
    }

    internal async Task CheckAsync(Database database, IndexingOptions options, CancellationToken ct)
    {
        if (await FindAsync(database, Id, ct) != this)
            throw new ApiRequestException(409, "source_changed", "The video changed during conversion.");
        Resolve(options);
    }
}
