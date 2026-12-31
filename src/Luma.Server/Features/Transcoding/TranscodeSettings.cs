using System.Text.Json;
using Dapper;
using Luma.Server.Data;
using Luma.Server.Http;

namespace Luma.Server.Features.Transcoding;

public sealed record TranscodingSettings(TranscodeResourceSettings Resources, int LiveCacheGb = 10, int LiveIdleMinutes = 10)
{
    public static TranscodingSettings Default => new(TranscodeResourceSettings.Default);
    public void Validate()
    {
        if (Resources is null || LiveCacheGb is < 1 or > 100 || LiveIdleMinutes is < 1 or > 60)
            throw ApiRequestException.Invalid("Invalid transcoding settings.");
        Resources.Validate();
    }
}

public sealed class TranscodeSettings(Database database, TranscodeScheduler scheduler)
{
    private TranscodingSettings value = TranscodingSettings.Default;
    public TranscodingSettings Value => Volatile.Read(ref value);
    public async Task InitializeAsync(CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        var json = await db.ExecuteScalarAsync<string?>(new CommandDefinition("SELECT Value FROM ApplicationState WHERE Key='transcodingSettings'", cancellationToken: ct));
        if (json is not null)
        {
            var saved = JsonSerializer.Deserialize<TranscodingSettings>(json);
            if (saved is not null) { saved.Validate(); Volatile.Write(ref value, saved); }
        }
        scheduler.Configure(Value.Resources);
    }
    public async Task SaveAsync(TranscodingSettings settings, CancellationToken ct)
    {
        settings.Validate();
        await using var db = await database.OpenAsync(ct);
        await db.ExecuteAsync(new CommandDefinition("""
            INSERT INTO ApplicationState(Key,Value) VALUES('transcodingSettings',@json)
            ON CONFLICT(Key) DO UPDATE SET Value=excluded.Value
            """, new { json = JsonSerializer.Serialize(settings) }, cancellationToken: ct));
        Volatile.Write(ref value, settings);
        scheduler.Configure(settings.Resources);
    }
}
