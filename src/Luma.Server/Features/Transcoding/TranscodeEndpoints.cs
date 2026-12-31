using Luma.Server.Features.Files;
using Luma.Server.Http;
using Luma.Server.MediaProcessing;

namespace Luma.Server.Features.Transcoding;

public static class TranscodeEndpoints
{
    public static void MapTranscodes(this IEndpointRouteBuilder app)
    {
        var routes = app.MapGroup("/api/transcodes");
        routes.MapPost("/preview", async (TranscodeJobRequest request, TranscodeJobQueue queue, CancellationToken ct) =>
            TypedResults.Ok(await queue.PreviewAsync(request, ct))).AddEndpointFilter<SameOriginFilter>().WithName("PreviewTranscodeJobs");
        routes.MapPost("/jobs", async (TranscodeJobRequest request, TranscodeJobQueue queue, CancellationToken ct) =>
            TypedResults.Ok(await queue.EnqueueAsync(request, ct))).AddEndpointFilter<MutationAccessFilter>().WithName("EnqueueTranscodeJobs");
        routes.MapGet("/jobs/{id}", async (string id, TranscodeJobQueue queue, CancellationToken ct) =>
            TypedResults.Ok(await queue.GetAsync(id, ct))).WithName("GetTranscodeJob");
        routes.MapGet("/batches/{id}", async (string id, TranscodeJobQueue queue, CancellationToken ct) =>
            TypedResults.Ok(await queue.BatchAsync(id, ct))).WithName("GetTranscodeBatch");
        routes.MapPost("/jobs/{id}/cancel", async (string id, TranscodeJobQueue queue, CancellationToken ct) =>
        {
            await queue.CancelAsync(id, false, ct);
            return TypedResults.NoContent();
        }).AddEndpointFilter<SameOriginFilter>().WithName("CancelTranscodeJob");
        routes.MapPost("/batches/{id}/cancel", async (string id, TranscodeJobQueue queue, CancellationToken ct) =>
        {
            await queue.CancelAsync(id, true, ct);
            return TypedResults.NoContent();
        }).AddEndpointFilter<SameOriginFilter>().WithName("CancelTranscodeBatch");
        routes.MapPost("/jobs/{id}/retry", async (string id, TranscodeJobQueue queue, CancellationToken ct) =>
            TypedResults.Ok(await queue.RetryAsync(id, ct))).AddEndpointFilter<MutationAccessFilter>().WithName("RetryTranscodeJob");
        routes.MapPost("/jobs/{id}/prioritize", async (string id, TranscodeJobQueue queue, CancellationToken ct) =>
        {
            await queue.MoveToFrontAsync(id, ct);
            return TypedResults.NoContent();
        }).AddEndpointFilter<SameOriginFilter>().WithName("PrioritizeTranscodeJob");
        routes.MapGet("/settings", (TranscodeSettings settings) => TypedResults.Ok(settings.Value)).WithName("GetTranscodingSettings");
        routes.MapPut("/settings", async (TranscodingSettings value, TranscodeSettings settings, CancellationToken ct) =>
        {
            await settings.SaveAsync(value, ct);
            return TypedResults.NoContent();
        }).AddEndpointFilter<SameOriginFilter>().WithName("SetTranscodingSettings");
        routes.MapGet("/resources", (TranscodeScheduler scheduler) => TypedResults.Ok(scheduler.Snapshot)).WithName("GetTranscodingResources");
        routes.MapGet("/encoders/{codec}", async (string codec, EncoderCapabilities capabilities, HttpContext context, CancellationToken ct) =>
        {
            if (codec is not ("h264" or "hevc" or "av1" or "vp9")) throw ApiRequestException.Invalid("Unknown video codec.");
            context.Response.Headers.CacheControl = "no-store";
            try { return TypedResults.Ok(await capabilities.ForCodecAsync(codec, ct, refresh: true)); }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested) { throw new ApiRequestException(503, "encoder_unavailable", "FFmpeg encoder detection timed out."); }
            catch (ProcessingException) { throw new ApiRequestException(503, "encoder_unavailable", "FFmpeg encoder detection failed."); }
        }).WithName("GetTranscodeEncoders");
        routes.MapPost("/live/{mediaId:long}", async (long mediaId, LiveTranscodeRequest request, LiveTranscodes live, HttpContext context, CancellationToken ct) =>
            TypedResults.Ok(await live.CreateAsync(mediaId, request, System.Diagnostics.Activity.Current?.Id ?? context.TraceIdentifier, ct))).AddEndpointFilter<SameOriginFilter>().WithName("CreateLiveTranscode");
        routes.MapGet("/live/{id}/index.m3u8", (string id, LiveTranscodes live, HttpContext context) =>
        {
            context.Response.Headers.CacheControl = "private, no-store";
            return TypedResults.Text(live.Playlist(id), "application/vnd.apple.mpegurl");
        }).WithName("GetLiveTranscodePlaylist");
        routes.MapGet("/live/{id}/{index:int}.ts", (string id, int index, LiveTranscodes live, HttpContext context, CancellationToken ct) =>
            live.SegmentAsync(id, index, context, ct)).WithName("GetLiveTranscodeSegment").Produces(200).Produces(206);
        routes.MapGet("/live/{id}/status", (string id, LiveTranscodes live) =>
            TypedResults.Ok(live.Status(id))).WithName("GetLiveTranscodeStatus");
        routes.MapPost("/live/{id}/failure", (string id, PlaybackFailure failure, LiveTranscodes live) =>
            TypedResults.Ok(live.ReportFailure(id, failure))).AddEndpointFilter<SameOriginFilter>().WithName("ReportLivePlaybackFailure");
        routes.MapDelete("/live/{id}", async (string id, LiveTranscodes live) =>
        {
            await live.CloseAsync(id);
            return TypedResults.NoContent();
        }).AddEndpointFilter<SameOriginFilter>().WithName("CloseLiveTranscode");
    }
}
