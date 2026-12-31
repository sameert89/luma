using System.Collections.Concurrent;
using System.Globalization;
using System.Text;
using Luma.Server.Data;
using Luma.Server.Features.Indexing;
using Luma.Server.Http;
using Luma.Server.MediaProcessing;

namespace Luma.Server.Features.Transcoding;

public sealed record LiveTranscodeRequest(string Quality = "auto", string Encoder = "auto");
public sealed record LiveTranscodeSession(string Id, string PlaylistUrl, long DurationMs, string Quality);
public sealed record PlaybackFailure(string Reason, int? HttpStatus = null, int? Segment = null);
public sealed record LiveTranscodeStatus(string Id, EncodeProgress Progress, int CachedSegments, long CachedBytes);

public sealed class LiveTranscodes(Database database, IndexingOptions options, MediaProcessor processor, FfmpegTranscode engine,
    TranscodeScheduler scheduler, TranscodeSettings settings, TimeProvider clock, ILogger<LiveTranscodes> logger) : BackgroundService
{
    private const int SegmentSeconds = 6;
    // Audio padding can extend a clip a few milliseconds past a segment
    // boundary. Fold that tail into the last segment so it still has video.
    internal static int SegmentCount(long milliseconds) =>
        Math.Max(1, (int)Math.Ceiling((milliseconds - 250) / (SegmentSeconds * 1000d)));

    private const int MaxSessions = 16;
    private readonly SemaphoreSlim creation = new(1);
    private readonly ConcurrentDictionary<string, Session> sessions = new();
    private readonly object cacheGate = new();
    private long cacheBytes;
    private string DirectoryPath => Path.Combine(options.CachePath, "live-transcodes");
    private sealed class Session(TranscodeSource source, long duration, TranscodePlan plan, string id, string quality, DateTimeOffset now)
    {
        public TranscodeSource Source { get; } = source;
        public long Duration { get; } = duration;
        public TranscodePlan Plan { get; } = plan;
        public string Id { get; } = id;
        public string Quality { get; } = quality;
        public SemaphoreSlim Gate { get; } = new(1);
        public CancellationTokenSource Lifetime { get; } = new();
        public ConcurrentDictionary<int, long> Segments { get; } = new();
        public EncodeProgress Progress = new("ready", "auto");
        public long LastActivity = now.UtcTicks;
        public int Requests;
        public int FailureReported;
        public EncodeProgress? LastFailure;
        public int FailedSegment = -1;
        public int Count => SegmentCount(Duration);
        public double Seconds(int index) => index == Count - 1 ? Duration / 1000d - index * SegmentSeconds : SegmentSeconds;
    }

    public async Task<LiveTranscodeSession> CreateAsync(long mediaId, LiveTranscodeRequest request, string traceId, CancellationToken ct)
    {
        if (request.Quality is not ("auto" or "original" or "1080p" or "720p" or "480p") || request.Encoder is not { Length: >= 1 and <= 40 })
            throw ApiRequestException.Invalid("Invalid live playback settings.");
        if (!await creation.WaitAsync(TimeSpan.FromSeconds(3), ct)) throw new ApiRequestException(429, "transcode_busy", "Wait for the current playback session to start.");
        var stage = "source";
        try
        {
            await CleanupAsync();
            if (sessions.Count >= MaxSessions) throw new ApiRequestException(429, "transcode_limit", "Close an existing live playback session first.");
            var source = await TranscodeSource.FindAsync(database, mediaId, ct);
            var path = source.Resolve(options);
            using var probeTimeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            probeTimeout.CancelAfter(TimeSpan.FromSeconds(30));
            stage = "probing";
            MediaMetadata metadata;
            try { metadata = await processor.ProbeAsync(path, probeTimeout.Token); }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested) { throw new ApiRequestException(503, "probe_timeout", "Video metadata read timed out."); }
            if (metadata.DurationMs is not > 0 or > 86_400_000)
                throw ApiRequestException.Invalid("Live playback needs a known duration up to 24 hours.");
            stage = "planning";
            var height = request.Quality switch { "480p" => 480, "720p" => 720, "1080p" => 1080, "auto" => 720, _ => (int?)null };
            // Resolution tiers describe the short edge for both portrait and landscape video.
            int? width = height is null ? null : metadata.Width < metadata.Height ? height : height * 16 / 9;
            int? maxHeight = height is null ? null : metadata.Width < metadata.Height ? height * 16 / 9 : height;
            var plan = TranscodePlanner.Plan(new(Preset: "custom", VideoCodec: "h264",
                AudioCodec: metadata.Playback?.AudioCodec is null ? "none" : "aac", Encoder: request.Encoder,
                MaxWidth: width, MaxHeight: maxHeight, Speed: "fast", ToneMap: metadata.Playback?.ColorTransfer is "smpte2084" or "arib-std-b67"),
                metadata, source.SizeBytes);
            var id = Guid.NewGuid().ToString("N");
            stage = "cache";
            Directory.CreateDirectory(Path.Combine(DirectoryPath, id));
            var session = new Session(source, metadata.DurationMs.Value, plan, id, request.Quality, clock.GetUtcNow());
            sessions[id] = session;
            return new(id, $"/api/transcodes/live/{id}/index.m3u8", session.Duration, request.Quality);
        }
        catch (ProcessingException error)
        {
            var code = FfmpegTranscode.FailureCode(error, stage);
            logger.LogError("Live transcode trace {TraceId} media {MediaId} failed during {Stage}: {Code} {Detail}",
                traceId, mediaId, stage, code, error.Diagnostic);
            throw new ApiRequestException(422, code, "Video metadata could not be read.");
        }
        catch (ApiRequestException error)
        {
            logger.LogError("Live transcode trace {TraceId} media {MediaId} failed during {Stage}: {Code} {Detail}",
                traceId, mediaId, stage, error.Code, error.Message);
            throw;
        }
        finally { creation.Release(); }
    }

    private Session Get(string id)
    {
        if (!Guid.TryParseExact(id, "N", out _) || !sessions.TryGetValue(id, out var session) || session.Lifetime.IsCancellationRequested)
            throw ApiRequestException.Missing();
        Interlocked.Exchange(ref session.LastActivity, clock.GetUtcNow().UtcTicks);
        return session;
    }

    public string Playlist(string id)
    {
        var session = Get(id);
        var playlist = new StringBuilder("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-INDEPENDENT-SEGMENTS\n");
        for (var i = 0; i < session.Count; i++)
        {
            var seconds = session.Seconds(i);
            playlist.Append("#EXTINF:").Append(seconds.ToString("F3", CultureInfo.InvariantCulture)).Append(",\n").Append(i).Append(".ts\n");
        }
        return playlist.Append("#EXT-X-ENDLIST\n").ToString();
    }

    public LiveTranscodeStatus Status(string id)
    {
        var session = Get(id);
        return new(id, Volatile.Read(ref session.Progress), session.Segments.Count, session.Segments.Values.Sum());
    }

    // Browser and HLS failures can happen after successful HTTP responses. Accept
    // only bounded diagnostic identifiers, never player messages, URLs or headers.
    public LiveTranscodeStatus ReportFailure(string id, PlaybackFailure failure)
    {
        var session = Get(id);
        if (failure.Reason is not { Length: >= 1 and <= 64 } || failure.Reason.Any(c => !char.IsAsciiLetterOrDigit(c) && c != '_')
            || failure.HttpStatus is < 100 or > 599 || failure.Segment is < 0 || failure.Segment >= session.Count)
            throw ApiRequestException.Invalid("Invalid playback diagnostic.");
        var progress = Volatile.Read(ref session.LastFailure) ?? Volatile.Read(ref session.Progress);
        if (Interlocked.Exchange(ref session.FailureReported, 1) == 0)
            logger.LogError("Live session {Id} media {MediaId} player failed: {Reason}, HTTP {HttpStatus}, segment {Segment}, server stage {Stage}, encoder {Encoder}, cached segments {Cached}",
                id, session.Source.Id, failure.Reason, failure.HttpStatus, failure.Segment, progress.Stage, progress.Encoder, session.Segments.Count);
        return new(id, progress, session.Segments.Count, session.Segments.Values.Sum());
    }

    public async Task<IResult> SegmentAsync(string id, int index, HttpContext context, CancellationToken ct)
    {
        var session = Get(id);
        if (index < 0 || index >= session.Count) throw ApiRequestException.Missing();
        if (Interlocked.Increment(ref session.Requests) > 8)
        {
            Interlocked.Decrement(ref session.Requests);
            throw new ApiRequestException(429, "transcode_busy", "Too many pending segment requests.");
        }
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, session.Lifetime.Token);
        var token = linked.Token;
        try
        {
            await session.Gate.WaitAsync(token);
            var progress = new EncodeProgress("source", "auto");
            void Report(EncodeProgress next)
            {
                progress = next;
                Volatile.Write(ref session.Progress, next);
            }
            try
            {
                await session.Source.CheckAsync(database, options, token);
                var path = Path.Combine(DirectoryPath, id, $"{index}.ts");
                if (!session.Segments.ContainsKey(index) || !File.Exists(path))
                {
                    lock (cacheGate) if (session.Segments.TryRemove(index, out var missingBytes)) cacheBytes -= missingBytes;
                    Report(new("waiting", "auto"));
                    using var lease = await scheduler.AcquireAsync(true, token);
                    var scratch = path + ".tmp";
                    try
                    {
                        // At most one producer per session; a seek can cancel an abandoned
                        // request, and its partial output is never served.
                        if (new DriveInfo(options.CachePath).AvailableFreeSpace < options.ReserveFreeBytes + 128L * 1024 * 1024)
                            throw new ApiRequestException(507, "transcode_cache_full", "Not enough free storage for live conversion.");
                        var sourcePath = session.Source.Resolve(options);
                        var start = index * SegmentSeconds;
                        var duration = session.Seconds(index);
                        var encoder = await engine.EncodeSegmentAsync(sourcePath, scratch, session.Plan, start, duration,
                            lease.Threads, Report, token);
                        Report(new("cache", encoder));
                        await session.Source.CheckAsync(database, options, token);
                        var bytes = new FileInfo(scratch).Length;
                        lock (cacheGate)
                        {
                            var quota = settings.Value.LiveCacheGb * 1024L * 1024 * 1024;
                            // Evict old segments within this session before rejecting a new
                            // segment. They can always be recreated when the user seeks back.
                            foreach (var old in session.Segments.Keys.OrderByDescending(i => Math.Abs(i - index)))
                            {
                                if (cacheBytes + bytes <= quota) break;
                                if (session.Segments.TryGetValue(old, out var removed))
                                {
                                    File.Delete(Path.Combine(DirectoryPath, id, $"{old}.ts"));
                                    session.Segments.TryRemove(old, out _);
                                    cacheBytes -= removed;
                                }
                            }
                            if (cacheBytes + bytes > quota) throw new ApiRequestException(507, "transcode_cache_full", "The live playback cache is full.");
                            File.Move(scratch, path);
                            session.Segments[index] = bytes;
                            cacheBytes += bytes;
                        }
                        if (session.FailedSegment == index)
                            Volatile.Write(ref session.LastFailure, null);
                        Volatile.Write(ref session.Progress, new("ready", encoder, 100, Bytes: bytes));
                    }
                    finally { File.Delete(scratch); }
                }
                progress = new("cache", Volatile.Read(ref session.Progress).Encoder);
                var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete, 64 * 1024, FileOptions.Asynchronous);
                context.Response.Headers.CacheControl = "private, no-store";
                return Results.File(stream, "video/mp2t", enableRangeProcessing: true);
            }
            catch (Exception error) when (error is ProcessingException or ApiRequestException or IOException or UnauthorizedAccessException)
            {
                var code = error switch
                {
                    ProcessingException processing => FfmpegTranscode.FailureCode(processing, progress.Stage),
                    ApiRequestException api => api.Code,
                    _ => "filesystem_unavailable"
                };
                logger.LogError("Live session {Id} media {MediaId} segment {Index} trace {TraceId} failed during {Stage} with {Encoder}: {Code} {Detail}",
                    id, session.Source.Id, index, System.Diagnostics.Activity.Current?.Id ?? context.TraceIdentifier, progress.Stage, progress.Encoder, code,
                    (error as ProcessingException)?.Diagnostic ?? (error as ApiRequestException)?.Message ?? error.GetType().Name);
                var failed = new EncodeProgress(code, progress.Encoder);
                session.FailedSegment = index;
                Volatile.Write(ref session.LastFailure, failed);
                Volatile.Write(ref session.Progress, failed);
                if (error is ApiRequestException) throw;
                throw new ApiRequestException(422, code, "The video could not be converted for playback.");
            }
            finally { session.Gate.Release(); }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && session.Lifetime.IsCancellationRequested) { throw ApiRequestException.Missing(); }
        finally { Interlocked.Decrement(ref session.Requests); }
    }

    public async Task CloseAsync(string id)
    {
        if (sessions.TryRemove(id, out var session)) await DeleteAsync(session);
    }

    private async Task DeleteAsync(Session session)
    {
        session.Lifetime.Cancel();
        await session.Gate.WaitAsync();
        try
        {
            lock (cacheGate)
            {
                cacheBytes -= session.Segments.Values.Sum();
                session.Segments.Clear();
            }
            try { Directory.Delete(Path.Combine(DirectoryPath, session.Id), recursive: true); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { logger.LogWarning("Unable to remove expired live transcode cache."); }
        }
        finally { session.Gate.Release(); }
    }

    private async Task CleanupAsync()
    {
        var cutoff = clock.GetUtcNow().AddMinutes(-settings.Value.LiveIdleMinutes).UtcTicks;
        foreach (var pair in sessions)
            if (Volatile.Read(ref pair.Value.LastActivity) < cutoff && Volatile.Read(ref pair.Value.Requests) == 0 && sessions.TryRemove(pair.Key, out var removed))
                await DeleteAsync(removed);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // Only this dedicated disposable cache is removed, never original media.
        if (Directory.Exists(DirectoryPath)) Directory.Delete(DirectoryPath, recursive: true);
        Directory.CreateDirectory(DirectoryPath);
        try
        {
            using var timer = new PeriodicTimer(TimeSpan.FromMinutes(1));
            while (await timer.WaitForNextTickAsync(stoppingToken)) await CleanupAsync();
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { }
        finally
        {
            foreach (var pair in sessions)
                if (sessions.TryRemove(pair.Key, out var removed)) await DeleteAsync(removed);
        }
    }
}
