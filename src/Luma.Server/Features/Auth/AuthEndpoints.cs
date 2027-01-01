using Luma.Server.Features.Files;
using Luma.Server.Http;

namespace Luma.Server.Features.Auth;

public static class AuthEndpoints
{
    // The public surface is explicit endpoint metadata, never a prefix-based exception.
    private sealed class PublicAuth { }

    public static void MapAdminAuth(this IEndpointRouteBuilder app)
    {
        var auth = app.MapGroup("/api/auth");
        auth.MapGet("/profile", (HttpContext context, AdminAuth service) => TypedResults.Ok(service.Profile(context)))
            .WithMetadata(new PublicAuth()).WithName("GetAdminProfile");
        auth.MapPost("/login", async (Credentials input, HttpContext context, AdminAuth service, CancellationToken ct) =>
        {
            await service.LoginAsync(context, input, ct);
            return TypedResults.NoContent();
        }).WithMetadata(new PublicAuth()).WithName("AdminLogin");
        auth.MapPost("/recovery-code", async (AdminAuth service, CancellationToken ct) =>
        {
            await service.RequestRecoveryAsync(ct);
            return TypedResults.NoContent();
        }).WithMetadata(new PublicAuth()).WithName("RequestRecoveryCode");
        auth.MapPost("/recover", async (RecoveryCredentials input, HttpContext context, AdminAuth service, CancellationToken ct) =>
        {
            await service.RecoverAsync(context, input, ct);
            return TypedResults.NoContent();
        }).WithMetadata(new PublicAuth()).WithName("RecoverAdmin");
        auth.MapPost("/logout", (HttpContext context, AdminAuth service) =>
        {
            service.SignOut(context);
            return TypedResults.NoContent();
        }).WithName("AdminLogout");
        auth.MapPut("/password", async (PasswordChange input, HttpContext context, AdminAuth service, CancellationToken ct) =>
        {
            await service.ChangePasswordAsync(context, input, ct);
            return TypedResults.NoContent();
        }).WithName("ChangeAdminPassword");
        auth.MapPut("/random-access", async (RandomAccess input, HttpContext context, AdminAuth service, CancellationToken ct) =>
        {
            await service.SetRandomAccessAsync(context, input.Anonymous, ct);
            return TypedResults.NoContent();
        }).WithName("SetRandomAccess");
    }

    public static async Task AuthorizeAsync(HttpContext context, RequestDelegate next)
    {
        var path = context.Request.Path;
        if (!path.StartsWithSegments("/api") && !path.StartsWithSegments("/openapi"))
        {
            await next(context);
            return;
        }
        var service = context.RequestServices.GetRequiredService<AdminAuth>();
        if (service.TestBypass)
        {
            await next(context);
            return;
        }
        // Do not allow protected bytes into shared caches or disk caches surviving logout.
        context.Response.OnStarting(() =>
        {
            context.Response.Headers.CacheControl = "no-store";
            return Task.CompletedTask;
        });
        var endpoint = context.GetEndpoint();
        var random = endpoint?.Metadata.GetMetadata<IEndpointNameMetadata>()?.EndpointName == "GetRandomImage";
        if (random && service.AnonymousRandom)
        {
            await next(context);
            return;
        }
        if (!service.IsSecureTransport(context))
        {
            if (path == "/api/auth/profile" && context.Request.Headers.ContainsKey("X-Forwarded-Proto"))
                context.RequestServices.GetRequiredService<ILogger<AdminAuth>>().LogWarning(
                    "HTTPS forwarding was not accepted for the profile request; effective peer {Peer}. Check LUMA_TRUSTED_PROXIES and the proxy HTTPS scheme.",
                    context.Connection.RemoteIpAddress);
            throw new ApiRequestException(403, "https_required", "HTTPS is required. If using a reverse proxy, enable LUMA_FORWARD_HEADERS and configure LUMA_TRUSTED_PROXIES (see README). For local-only HTTP, explicitly allow insecure HTTP.");
        }
        if (!HttpMethods.IsGet(context.Request.Method) && !HttpMethods.IsHead(context.Request.Method))
            MutationAccess.CheckOrigin(context.Request);
        if (endpoint?.Metadata.GetMetadata<PublicAuth>() is not null ||
            endpoint?.Metadata.GetMetadata<Luma.Server.Features.Transcoding.StreamLinkEndpoints.PublicStream>() is not null || service.IsAuthenticated(context) ||
            (random && await service.BasicAsync(context.Request.Headers.Authorization.ToString(), context.RequestAborted)))
        {
            await next(context);
            return;
        }
        if (random) context.Response.Headers.WWWAuthenticate = "Basic realm=\"Luma random media\", charset=\"UTF-8\"";
        await Results.Problem(statusCode: 401, title: "Sign in to Luma.",
            extensions: new Dictionary<string, object?> { ["code"] = "authentication_required", ["traceId"] = context.TraceIdentifier })
            .ExecuteAsync(context);
    }
}
