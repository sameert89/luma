using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.RegularExpressions;
using Dapper;
using Luma.Server.Data;
using Luma.Server.Features.Auth;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;

namespace Luma.Server.Tests;

[Collection("Authentication console")]
public sealed class AuthTests
{
    [Fact]
    public async Task Setup_login_logout_reset_and_random_access_are_enforced()
    {
        var clock = new TestClock();
        await using var factory = new LumaFactory();
        await using var host = factory.WithWebHostBuilder(builder => builder
            .UseEnvironment("Testing").UseSetting("Luma:Auth:TestBypass", "false")
            .ConfigureServices(services => services.AddSingleton<TimeProvider>(clock)));
        var output = new StringWriter();
        var original = Console.Out;
        Console.SetOut(output);
        try
        {
            var options = new WebApplicationFactoryClientOptions { BaseAddress = new Uri("https://localhost") };
            using var anonymous = host.CreateClient(options);
            using var admin = host.CreateClient(options);
            using var second = host.CreateClient(options);
            var profile = await anonymous.GetFromJsonAsync<AdminProfile>("/api/auth/profile");
            Assert.True(profile!.SetupRequired);
            Assert.False(profile.Authenticated);
            foreach (var route in new[] { "/api/libraries", "/api/media/1/original", "/api/media/1/cache/1/preview", "/api/status", "/api/panels/comics", "/api/random" })
                Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync(route)).StatusCode);
            var challenge = await anonymous.GetAsync("/api/random");
            Assert.Contains(challenge.Headers.WwwAuthenticate, value => value.Scheme == "Basic");
            Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.PutAsJsonAsync("/api/auth/random-access", new Luma.Server.Features.Auth.RandomAccess(true))).StatusCode);
            var code = Regex.Match(output.ToString(), @"code \(expires in 10 minutes\): ([A-Za-z0-9_-]{16})").Groups[1].Value;
            Assert.Equal(16, code.Length);
            Assert.Equal(HttpStatusCode.BadRequest, (await admin.PostAsJsonAsync("/api/auth/recover", new RecoveryCredentials(code, "admin", "weak"))).StatusCode);
            const string password = "Strong!Pass1";
            var setup = await admin.PostAsJsonAsync("/api/auth/recover", new RecoveryCredentials(code, "admin", password));
            Assert.Equal(HttpStatusCode.NoContent, setup.StatusCode);
            var cookie = string.Join(";", setup.Headers.GetValues("Set-Cookie"));
            Assert.Contains("httponly", cookie, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("secure", cookie, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("samesite=strict", cookie, StringComparison.OrdinalIgnoreCase);
            Assert.Equal(HttpStatusCode.BadRequest, (await anonymous.PostAsJsonAsync("/api/auth/recover", new RecoveryCredentials(code, "other", password))).StatusCode);
            var status = await admin.GetAsync("/api/status");
            Assert.Equal(HttpStatusCode.OK, status.StatusCode);
            Assert.True(status.Headers.CacheControl!.NoStore);
            Assert.Equal("admin", (await admin.GetFromJsonAsync<AdminProfile>("/api/auth/profile"))!.Username);
            Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.PostAsJsonAsync("/api/auth/login", new Credentials("admin", "wrong"))).StatusCode);
            Assert.Equal(HttpStatusCode.NoContent, (await second.PostAsJsonAsync("/api/auth/login", new Credentials("ADMIN", password))).StatusCode);
            var basic = new HttpRequestMessage(HttpMethod.Get, "/api/random");
            basic.Headers.Authorization = new AuthenticationHeaderValue("Basic", Convert.ToBase64String(Encoding.UTF8.GetBytes($"admin:{password}")));
            Assert.Equal(HttpStatusCode.NotFound, (await anonymous.SendAsync(basic)).StatusCode); // No media yet, but authorized.
            var forbiddenBasic = new HttpRequestMessage(HttpMethod.Get, "/api/libraries");
            forbiddenBasic.Headers.Authorization = basic.Headers.Authorization;
            Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.SendAsync(forbiddenBasic)).StatusCode);
            var crossSite = new HttpRequestMessage(HttpMethod.Put, "/api/auth/random-access") { Content = JsonContent.Create(new Luma.Server.Features.Auth.RandomAccess(true)) };
            crossSite.Headers.Add("Origin", "https://other.example");
            Assert.Equal(HttpStatusCode.Forbidden, (await admin.SendAsync(crossSite)).StatusCode);
            Assert.Equal(HttpStatusCode.NoContent, (await admin.PutAsJsonAsync("/api/auth/random-access", new Luma.Server.Features.Auth.RandomAccess(true))).StatusCode);
            Assert.Equal(HttpStatusCode.NotFound, (await anonymous.GetAsync("/api/random")).StatusCode);
            Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync("/api/libraries")).StatusCode);
            Assert.Equal(HttpStatusCode.NoContent, (await admin.PutAsJsonAsync("/api/auth/random-access", new Luma.Server.Features.Auth.RandomAccess(false))).StatusCode);
            Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync("/api/random")).StatusCode);
            Assert.Equal(HttpStatusCode.NoContent, (await admin.PutAsJsonAsync("/api/auth/password", new PasswordChange(password, "New!Password2"))).StatusCode);
            Assert.Equal(HttpStatusCode.Unauthorized, (await second.GetAsync("/api/libraries")).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await admin.GetAsync("/api/libraries")).StatusCode);
            await using var db = await host.Services.GetRequiredService<Database>().OpenAsync(default);
            var hash = await db.ExecuteScalarAsync<string>("SELECT PasswordHash FROM AdminAccount");
            Assert.DoesNotContain("New!Password2", hash);
            Assert.Equal(HttpStatusCode.NoContent, (await admin.PostAsync("/api/auth/logout", null)).StatusCode);
            Assert.Equal(HttpStatusCode.Unauthorized, (await admin.GetAsync("/api/libraries")).StatusCode);
            // A recovery code cannot be used after expiry, and issuing a new code does not sign out an active session.
            clock.Advance(TimeSpan.FromMinutes(11));
            Assert.Equal(HttpStatusCode.NoContent, (await second.PostAsJsonAsync("/api/auth/login", new Credentials("admin", "New!Password2"))).StatusCode);
            Assert.Equal(HttpStatusCode.NoContent, (await anonymous.PostAsync("/api/auth/recovery-code", null)).StatusCode);
            var reset = Regex.Matches(output.ToString(), @"code \(expires in 10 minutes\): ([A-Za-z0-9_-]{16})")[^1].Groups[1].Value;
            clock.Advance(TimeSpan.FromMinutes(11));
            Assert.Equal(HttpStatusCode.BadRequest, (await anonymous.PostAsJsonAsync("/api/auth/recover", new RecoveryCredentials(reset, "admin", "Reset!Pass3"))).StatusCode);
            Assert.Equal(HttpStatusCode.NoContent, (await anonymous.PostAsync("/api/auth/recovery-code", null)).StatusCode);
            reset = Regex.Matches(output.ToString(), @"code \(expires in 10 minutes\): ([A-Za-z0-9_-]{16})")[^1].Groups[1].Value;
            Assert.Equal(HttpStatusCode.NoContent, (await anonymous.PostAsJsonAsync("/api/auth/recover", new RecoveryCredentials(reset, "newadmin", "Reset!Pass3"))).StatusCode);
            Assert.Equal(HttpStatusCode.Unauthorized, (await second.GetAsync("/api/libraries")).StatusCode);
            Assert.Equal("newadmin", (await anonymous.GetFromJsonAsync<AdminProfile>("/api/auth/profile"))!.Username);

        }
        finally { Console.SetOut(original); }
    }

    private sealed class TestClock : TimeProvider
    {
        private DateTimeOffset now = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => now;
        public void Advance(TimeSpan duration) => now += duration;
    }
}

[CollectionDefinition("Authentication console", DisableParallelization = true)]
public sealed class AuthenticationConsoleCollection;
