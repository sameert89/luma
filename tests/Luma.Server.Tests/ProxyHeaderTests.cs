using System.Net;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;

namespace Luma.Server.Tests;

[Collection("Authentication console")]
public sealed class ProxyHeaderTests
{
    [Theory]
    [InlineData("172.30.50.2", "172.30.50.2", true, "https", 200)]
    [InlineData("172.30.50.0/24", "172.30.50.2", true, "https", 200)]
    [InlineData("172.30.50.2", "172.30.50.3", true, "https", 403)]
    [InlineData("172.30.50.2", "172.30.50.2", false, "https", 403)]
    [InlineData("172.30.50.2", "172.30.50.2", true, "http", 403)]
    [InlineData("", "172.30.50.2", true, "https", 403)]
    [InlineData("172.30.50.2", "172.30.50.3", true, "https, https", 403)]
    public async Task Only_the_configured_proxy_can_forward_https(string trusted, string peer, bool enabled, string scheme, int status)
    {
        await using var factory = new LumaFactory();
        await using var host = factory.WithWebHostBuilder(builder => builder
            .UseSetting("Luma:Auth:TestBypass", "false")
            .UseSetting("Luma:Auth:AllowInsecureHttp", "false")
            .UseSetting("Luma:Proxy:ForwardHeaders", enabled.ToString())
            .UseSetting("Luma:Proxy:TrustedProxies", trusted));
        var result = await host.Server.SendAsync(context =>
        {
            context.Connection.RemoteIpAddress = IPAddress.Parse(peer);
            context.Request.Method = HttpMethods.Get;
            context.Request.Scheme = "http";
            context.Request.Host = new HostString("luma.example.com");
            context.Request.Path = "/api/auth/profile";
            context.Request.Headers["X-Forwarded-Proto"] = scheme;
            context.Request.Headers["X-Forwarded-For"] = "198.51.100.4";
        });
        Assert.Equal(status, result.Response.StatusCode);
    }
}
