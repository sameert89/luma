using System.Security.Cryptography;
using System.Text;
using Dapper;
using Luma.Server.Data;
using Luma.Server.Http;
using Luma.Server.Features.Media;

namespace Luma.Server.Features.Transcoding;

public sealed record StreamLinkSettings(int ExpiryHours);
public sealed record StreamLinkResponse(string Url, DateTimeOffset ExpiresAt);
internal sealed record StreamIdentity(long MediaId, long LibraryId, string RelativePath, long SourceRevision, long SizeBytes, long ModifiedTicks);

public sealed class StreamLinks(Database database, TimeProvider clock)
{
    private const int DefaultExpiryHours = 24;
    private const int MaxActiveLinks = 1000;

    public async Task<StreamLinkSettings> SettingsAsync(CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        var value = await db.ExecuteScalarAsync<string?>(new CommandDefinition("SELECT Value FROM ApplicationState WHERE Key='streamLinkExpiryHours'", cancellationToken: ct));
        return new(int.TryParse(value, out var hours) && hours is >= 1 and <= 168 ? hours : DefaultExpiryHours);
    }

    public async Task SaveSettingsAsync(StreamLinkSettings settings, CancellationToken ct)
    {
        if (settings.ExpiryHours is < 1 or > 168) throw new ApiRequestException(400, "invalid_stream_expiry", "Stream links must expire in 1–168 hours.");
        await using var db = await database.OpenAsync(ct);
        await db.ExecuteAsync(new CommandDefinition("INSERT INTO ApplicationState(Key,Value) VALUES('streamLinkExpiryHours',CAST(@ExpiryHours AS TEXT)) ON CONFLICT(Key) DO UPDATE SET Value=excluded.Value", settings, cancellationToken: ct));
    }

    public async Task<StreamLinkResponse> CreateAsync(long id, CancellationToken ct)
    {
        var settings = await SettingsAsync(ct);
        var now = clock.GetUtcNow();
        var expires = now.AddHours(settings.ExpiryHours);
        var token = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        await using var db = await database.OpenAsync(ct);
        await using var tx = db.BeginTransaction();
        await db.ExecuteAsync(new CommandDefinition("DELETE FROM StreamLinks WHERE ExpiresAt<=@now", new { now = now.ToUnixTimeMilliseconds() }, tx, cancellationToken: ct));
        if (await db.ExecuteScalarAsync<int>(new CommandDefinition("SELECT COUNT(*) FROM StreamLinks", transaction: tx, cancellationToken: ct)) >= MaxActiveLinks)
            throw new ApiRequestException(429, "stream_link_limit", "Too many active stream links. Revoke unused links or wait for them to expire.");
        var inserted = await db.ExecuteAsync(new CommandDefinition("""
            INSERT INTO StreamLinks(TokenHash,MediaId,LibraryId,RelativePath,SourceRevision,SizeBytes,ModifiedTicks,ExpiresAt)
            SELECT @hash,m.Id,m.LibraryId,m.RelativePath,m.SourceRevision,m.SizeBytes,m.ModifiedTicks,@expires
            FROM Media m JOIN Libraries l ON l.Id=m.LibraryId
            WHERE m.Id=@id AND m.MediaType='video' AND l.Enabled=1 AND m.Availability='present'
            """, new { hash = Hash(token), id, expires = expires.ToUnixTimeMilliseconds() }, tx, cancellationToken: ct));
        if (inserted != 1) throw ApiRequestException.Missing();
        await tx.CommitAsync(ct);
        // Keep the secret out of route paths (including Luma's slow-request logs).
        return new($"/api/stream?token={token}", expires);
    }

    internal async Task<StreamIdentity> ResolveAsync(string? token, CancellationToken ct)
    {
        if (token is not { Length: 64 } || !token.All(c => c is >= '0' and <= '9' or >= 'A' and <= 'F')) throw ApiRequestException.Missing();
        await using var db = await database.OpenAsync(ct);
        var link = await db.QuerySingleOrDefaultAsync<StreamIdentity>(new CommandDefinition("""
            SELECT MediaId,LibraryId,RelativePath,SourceRevision,SizeBytes,ModifiedTicks FROM StreamLinks
            WHERE TokenHash=@hash AND ExpiresAt>@now
            """, new { hash = Hash(token), now = clock.GetUtcNow().ToUnixTimeMilliseconds() }, cancellationToken: ct));
        return link ?? throw ApiRequestException.Missing();
    }

    public async Task RevokeAsync(long? id, CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        await db.ExecuteAsync(new CommandDefinition(id is null ? "DELETE FROM StreamLinks" : "DELETE FROM StreamLinks WHERE MediaId=@id", new { id }, cancellationToken: ct));
    }

    private static string Hash(string token) => Convert.ToHexString(SHA256.HashData(Encoding.ASCII.GetBytes(token)));
}

public static class StreamLinkEndpoints
{
    internal sealed class PublicStream { }
    public static void MapStreamLinks(this IEndpointRouteBuilder app)
    {
        app.MapPost("/api/media/{id:long}/stream-links", async (long id, StreamLinks links, CancellationToken ct) =>
            TypedResults.Ok(await links.CreateAsync(id, ct))).WithName("CreateStreamLink");
        app.MapGet("/api/stream-links/settings", async (StreamLinks links, CancellationToken ct) =>
            TypedResults.Ok(await links.SettingsAsync(ct))).WithName("GetStreamLinkSettings");
        app.MapPut("/api/stream-links/settings", async (StreamLinkSettings settings, StreamLinks links, CancellationToken ct) =>
        { await links.SaveSettingsAsync(settings, ct); return TypedResults.NoContent(); }).WithName("SetStreamLinkSettings");
        app.MapDelete("/api/stream-links", async (StreamLinks links, CancellationToken ct) =>
        { await links.RevokeAsync(null, ct); return TypedResults.NoContent(); }).WithName("RevokeStreamLinks");
        app.MapDelete("/api/media/{id:long}/stream-links", async (long id, StreamLinks links, CancellationToken ct) =>
        { await links.RevokeAsync(id, ct); return TypedResults.NoContent(); }).WithName("RevokeMediaStreamLinks");
        app.MapGet("/api/stream", ServeAsync).WithMetadata(new PublicStream()).WithName("GetLinkedStream")
            .Produces(200).Produces(206).Produces(304).Produces(404).Produces(416);
        app.MapMethods("/api/stream", [HttpMethods.Head], ServeAsync).WithMetadata(new PublicStream()).WithName("HeadLinkedStream")
            .Produces(200).Produces(206).Produces(304).Produces(404).Produces(416);
    }

    private static async Task<IResult> ServeAsync(string? token, HttpContext context, StreamLinks links, OriginalContent originals, CancellationToken ct)
    {
        context.Response.Headers.CacheControl = "no-store";
        context.Response.Headers["Referrer-Policy"] = "no-referrer";
        var link = await links.ResolveAsync(token, ct);
        return await originals.ServeLinkedAsync(link, context, ct);
    }
}
