using Dapper;
using Luma.Server.Data;
using Luma.Server.Features.Libraries;
using Luma.Server.Http;

namespace Luma.Server.Features.Media;

/// <summary>What a suggestion completes: an existing tag, a folder or an indexed file name.</summary>
public sealed record SearchSuggestion(string Kind, string Label, long Id, string? Detail = null, long? LibraryId = null);

public static class SearchSuggestions
{
    private const int MaximumTags = 4;
    private const int MaximumFolders = 3;

    // Tags by prefix on their unique key; only tags that still label something are offered.
    public static string TagQuery => TagQuerySql("");
    private static string TagQuerySql(string condition) => $"""
        SELECT t.Id,t.Name Label,NULL Detail FROM Tags t
        WHERE t.NormalizedKey>=@key AND t.NormalizedKey<@end AND EXISTS(SELECT 1 FROM MediaTags mt INDEXED BY IX_MediaTags_Tag CROSS JOIN Media m ON m.Id=mt.MediaId CROSS JOIN Libraries l ON l.Id=m.LibraryId WHERE mt.TagId=t.Id AND l.Enabled=1 {condition})
        ORDER BY t.NormalizedKey,t.Id LIMIT @count
        """;
    // Folders by their own name: a prefix seek on IX_Folders_Name, then (from three characters) names
    // containing the text from the folder trigram index. Library roots are libraries, not suggestions.
    public static string FolderPrefixQuery => FolderPrefixQuerySql("");
    private static string FolderPrefixQuerySql(string condition) => $"""
        SELECT f.Id,f.LibraryId,f.RelativePath,l.Name LibraryName FROM Folders f INDEXED BY IX_Folders_Name JOIN Libraries l ON l.Id=f.LibraryId
        WHERE f.NameKey>=@key AND f.NameKey<@end AND f.ParentId IS NOT NULL AND l.Enabled=1
          AND f.Id NOT IN ({HiddenFolders.Descendants})
          {condition}
        ORDER BY f.NameKey,f.Id LIMIT @count
        """;
    public static string FolderSubstringQuery => FolderSubstringQuerySql("");
    private static string FolderSubstringQuerySql(string condition) => $"""
        SELECT * FROM (
        SELECT f.Id,f.LibraryId,f.RelativePath,l.Name LibraryName,f.NameKey FROM FolderSearch
        CROSS JOIN Folders f ON f.Id=FolderSearch.rowid CROSS JOIN Libraries l ON l.Id=f.LibraryId
        WHERE FolderSearch MATCH @fts
          AND instr(f.NameKey,@key)>1 AND f.ParentId IS NOT NULL AND l.Enabled=1
          AND f.Id NOT IN ({HiddenFolders.Descendants})
          {condition}
        LIMIT 200) candidates ORDER BY NameKey,Id LIMIT @count
        """;
    // Names that start with the text: a range seek on IX_Media_Name.
    public static string PrefixQuery => PrefixQuerySql("");
    private static string PrefixQuerySql(string condition) => $"""
        SELECT m.Id,m.FileName Label,m.RelativePath Detail FROM Media m INDEXED BY IX_Media_Name
        WHERE m.NameKey>=@key AND m.NameKey<@end {condition}
        ORDER BY m.NameKey,m.Id LIMIT @count
        """;
    // Names containing the text, from the trigram index. A common fragment ("img") matches most of a
    // library, so rank only the first 200 matches within the requested scope.
    public static string SubstringQuery => SubstringQuerySql("");
    private static string SubstringQuerySql(string condition) => $"""
        SELECT Id,Label,Detail FROM (
            SELECT m.Id,m.FileName Label,m.RelativePath Detail,m.NameKey FROM MediaSearch
            CROSS JOIN Media m ON m.Id=MediaSearch.rowid
            WHERE MediaSearch MATCH @fts AND instr(m.NameKey,@key)>1 {condition}
            LIMIT 200
        ) candidates ORDER BY NameKey,Id LIMIT @count
        """;

    public static void MapSearchSuggestions(this IEndpointRouteBuilder app)
    {
        app.MapGet("/api/search/suggestions", async ([AsParameters] MediaQuery query, bool? foldersOnly, Database database, CancellationToken ct) =>
            TypedResults.Ok(await SuggestAsync(database, query.Q, query.Limit ?? 8, ct, scope: query, foldersOnly: foldersOnly == true))).WithName("GetSearchSuggestions");

        app.MapGet("/api/search/selection", async ([Microsoft.AspNetCore.Mvc.FromQuery] long[]? folders, long? fileId, Database database, CancellationToken ct) =>
        {
            var selection = new MediaQuery { Folders = folders, FileId = fileId }.Normalize();
            await using var db = await database.OpenAsync(ct);
            var rows = await db.QueryAsync<(string Kind, string Label, long Id, string? Detail, long LibraryId)>(new CommandDefinition($"""
                SELECT 'folder' Kind, CASE WHEN f.RelativePath='' THEN l.Name ELSE l.Name||' / '||f.RelativePath END Label,
                    f.Id,NULL Detail,l.Id LibraryId FROM Folders f JOIN Libraries l ON l.Id=f.LibraryId
                WHERE f.Id IN (SELECT value FROM json_each(@ids)) AND l.Enabled=1 AND f.Id NOT IN ({HiddenFolders.Descendants})
                UNION ALL
                SELECT 'file',m.FileName,m.Id,l.Name||' / '||m.RelativePath,l.Id FROM Media m JOIN Libraries l ON l.Id=m.LibraryId
                WHERE m.Id=@fileId AND l.Enabled=1 AND m.FolderId NOT IN ({HiddenFolders.Descendants})
                """, new { ids = System.Text.Json.JsonSerializer.Serialize(selection.Folders), fileId }, cancellationToken: ct));
            return TypedResults.Ok(rows.Select(x => new SearchSuggestion(x.Kind, x.Label, x.Id, x.Detail, x.LibraryId)).ToArray());
        }).WithName("GetSearchSelection");
    }

    public static async Task<IReadOnlyList<SearchSuggestion>> SuggestAsync(Database database, string? q, int limit, CancellationToken ct,
        string? mediaType = null, MediaQuery? scope = null, bool foldersOnly = false)
    {
        if (limit is < 1 or > 20 || q?.Length > 200) throw ApiRequestException.Invalid();
        var filters = ((scope ?? new MediaQuery { MediaType = mediaType }) with { Q = null, FileId = null }).Normalize();
        var text = q?.Trim() ?? "";
        if (text.Length == 0 && !foldersOnly) return [];
        var key = SearchText.Key(text);
        var (predicate, parameters) = filters.Predicate();
        parameters.Add("key", key);
        parameters.Add("end", key + "\U0010FFFF");
        parameters.Add("fts", "NameKey:\"" + key.Replace("\"", "\"\"") + "\"");
        var substring = text.EnumerateRunes().Count() >= 3;
        await using var db = await database.OpenAsync(ct);
        using var interrupt = ct.Register(() => SQLitePCL.raw.sqlite3_interrupt(db.Handle));
        async Task<List<T>> Read<T>(string sql, int count)
        {
            if (count <= 0) return [];
            parameters.Add("count", count);
            return (await db.QueryAsync<T>(new CommandDefinition(sql, parameters, cancellationToken: ct))).AsList();
        }

        var tags = await Read<SuggestionRow>(TagQuerySql($"AND {predicate}"),
            foldersOnly ? 0 : Math.Min(MaximumTags, limit));
        var folderCount = foldersOnly ? limit : Math.Min(MaximumFolders, limit - tags.Count);
        // The folder picker adds to the scope, so its candidates must be outside the current folder too.
        // Start each correlated check at the candidate folder. Otherwise SQLite can
        // scan the entire recursive search scope once per candidate.
        var folderCondition = foldersOnly
            ? (filters.LibraryId.HasValue ? " AND f.LibraryId=@libraryId" : "")
            : $" AND EXISTS(SELECT 1 FROM FolderAncestry a CROSS JOIN Media m INDEXED BY IX_Media_Folder ON m.FolderId=a.DescendantId WHERE a.AncestorId=f.Id AND {predicate})";
        if (foldersOnly && filters.Folders?.Length > 0)
            folderCondition += " AND f.Id NOT IN (SELECT value FROM json_each(@folders))";
        var folders = await Read<FolderRow>(FolderPrefixQuerySql(folderCondition), folderCount);
        if (substring)
            folders.AddRange(await Read<FolderRow>(FolderSubstringQuerySql(folderCondition), folderCount - folders.Count));
        var remaining = foldersOnly ? 0 : limit - tags.Count - folders.Count;
        var files = await Read<SuggestionRow>(PrefixQuerySql($"AND {predicate}"), remaining);
        if (substring)
            files.AddRange(await Read<SuggestionRow>(SubstringQuerySql($"AND {predicate}"), remaining - files.Count));
        return [.. tags.Select(x => new SearchSuggestion("tag", x.Label, x.Id)),
            .. folders.Select(x => new SearchSuggestion("folder", SearchText.FolderName(x.RelativePath), x.Id,
                string.Join(" / ", new[] { x.LibraryName, FolderOf(x.RelativePath)?.Replace("/", " / ") }.Where(part => !string.IsNullOrEmpty(part))), x.LibraryId)),
            .. files.Select(x => new SearchSuggestion("file", x.Label, x.Id, FolderOf(x.Detail)))];
    }

    // Where the file lives, so identical names in different folders can be told apart.
    private static string? FolderOf(string? relativePath)
    {
        var slash = relativePath?.LastIndexOf('/') ?? -1;
        return slash > 0 ? relativePath![..slash] : null;
    }

    private sealed class FolderRow
    {
        public long Id { get; set; }
        public long LibraryId { get; set; }
        public string RelativePath { get; set; } = "";
        public string LibraryName { get; set; } = "";
    }

    private sealed class SuggestionRow
    {
        public long Id { get; set; }
        public string Label { get; set; } = "";
        public string? Detail { get; set; }
    }
}
