using System.Net;
using Microsoft.AspNetCore.HttpOverrides;

namespace Luma.Server.Http;

internal static class ProxyHeaders
{
    // The legacy ASP.NET Core switch installs its own middleware automatically, but
    // also clears the trusted-proxy lists. Override its options even in that mode.
    public static bool Configure(WebApplicationBuilder builder)
    {
        var config = builder.Configuration;
        var legacy = config.GetValue<bool>("ASPNETCORE_FORWARDEDHEADERS_ENABLED");
        var enabled = config.GetValue<bool?>("Luma:Proxy:ForwardHeaders")
            ?? config.GetValue<bool?>("LUMA_FORWARD_HEADERS") ?? legacy;
        var trusted = config["Luma:Proxy:TrustedProxies"] ?? config["LUMA_TRUSTED_PROXIES"] ?? "";
        var proxies = new List<IPAddress>();
        var networks = new List<System.Net.IPNetwork>();
        foreach (var value in trusted.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
        {
            if (IPAddress.TryParse(value, out var address)) proxies.Add(address);
            else if (System.Net.IPNetwork.TryParse(value, out var network) && network.PrefixLength > 0) networks.Add(network);
            else throw new InvalidOperationException($"Invalid trusted proxy address or CIDR: {value}");
        }
        // Preserve the documented Docker/standalone aliases.
        if (config["Luma:PublicOrigin"] is null && config["LUMA_PUBLIC_ORIGIN"] is { } origin)
            config["Luma:PublicOrigin"] = origin;
        if (config["Luma:Auth:AllowInsecureHttp"] is null && config["LUMA_ALLOW_INSECURE_HTTP"] is { } insecure)
            config["Luma:Auth:AllowInsecureHttp"] = insecure;

        builder.Services.PostConfigure<ForwardedHeadersOptions>(options =>
        {
            options.ForwardedHeaders = enabled ? ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto : ForwardedHeaders.None;
            options.ForwardLimit = 1;
            options.KnownProxies.Clear();
            options.KnownIPNetworks.Clear();
            // Loopback is safe for a local reverse proxy. Never leave both lists empty:
            // ASP.NET Core interprets that as trusting every peer.
            options.KnownProxies.Add(IPAddress.Loopback);
            options.KnownProxies.Add(IPAddress.IPv6Loopback);
            foreach (var proxy in proxies) options.KnownProxies.Add(proxy);
            foreach (var network in networks) options.KnownIPNetworks.Add(network);
        });
        return enabled && !legacy;
    }

    public static void Log(WebApplication app)
    {
        var options = app.Services.GetRequiredService<Microsoft.Extensions.Options.IOptions<ForwardedHeadersOptions>>().Value;
        app.Logger.LogInformation("Proxy forwarding: {Forwarding}; trusted addresses: {Proxies}; trusted networks: {Networks}; insecure HTTP: {InsecureHttp}",
            options.ForwardedHeaders, string.Join(", ", options.KnownProxies), string.Join(", ", options.KnownIPNetworks),
            app.Configuration.GetValue<bool>("Luma:Auth:AllowInsecureHttp"));
    }
}
