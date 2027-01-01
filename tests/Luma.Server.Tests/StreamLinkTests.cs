using System.Net;
using System.Net.Http.Json;
using Dapper;
using Luma.Server.Features.Auth;
using Luma.Server.Features.Indexing;
using Luma.Server.Features.Transcoding;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;

namespace Luma.Server.Tests;

public sealed class StreamLinkTests
{
    [Fact]
    public async Task Stream_links_are_scoped_expiring_revocable_and_support_ranges_without_login()
    {
        await using var fixture = await PipelineFixture.CreateAsync();
        var path = Path.Combine(fixture.Root.Path, "video.mp4");
        var bytes = Enumerable.Range(0, 64).Select(value => (byte)value).ToArray();
        await File.WriteAllBytesAsync(path, bytes);
        await fixture.ScanAsync();
        const string password = "Strong!Pass1";
        long id;
        await using (var db = await fixture.Database.OpenAsync(default))
        {
            await db.ExecuteAsync("INSERT INTO AdminAccount(Id,Username,PasswordHash) VALUES(1,'admin',@hash)",
                new { hash = new PasswordHasher<string>().HashPassword("admin", password) });
            id = await db.ExecuteScalarAsync<long>("SELECT Id FROM Media WHERE FileName='video.mp4'");
        }
        var clock = new TestClock();
        await using var host = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Testing")
            .UseSetting("Luma:Auth:TestBypass", "false")
            .UseSetting("Luma:DatabasePath", fixture.Database.Path)
            .UseSetting("Luma:Indexing:CachePath", fixture.Options.CachePath)
            .UseSetting("Luma:Indexing:Libraries:0:Id", "1")
            .UseSetting("Luma:Indexing:Libraries:0:Name", "Fixture")
            .UseSetting("Luma:Indexing:Libraries:0:Path", fixture.Root.Path)
            .ConfigureServices(services => services.AddSingleton<TimeProvider>(clock)));
        var options = new WebApplicationFactoryClientOptions { BaseAddress = new Uri("https://localhost") };
        using var admin = host.CreateClient(options);
        using var anonymous = host.CreateClient(options);
        var createPath = $"/api/media/{id}/stream-links";
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.PostAsync(createPath, null)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync("/api/stream-links/settings")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync($"/api/media/{id}/original")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await anonymous.GetAsync("/api/stream?token=invalid")).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await admin.PostAsJsonAsync("/api/auth/login", new Credentials("admin", password))).StatusCode);
        Assert.Equal(24, (await admin.GetFromJsonAsync<StreamLinkSettings>("/api/stream-links/settings"))!.ExpiryHours);
        Assert.Equal(HttpStatusCode.BadRequest, (await admin.PutAsJsonAsync("/api/stream-links/settings", new StreamLinkSettings(0))).StatusCode);
        async Task<StreamLinkResponse> Create()
        {
            var response = await admin.PostAsync(createPath, null);
            response.EnsureSuccessStatusCode();
            return (await response.Content.ReadFromJsonAsync<StreamLinkResponse>())!;
        }
        var first = await Create();
        await host.Services.GetRequiredService<IndexingSetup>().InitializeAsync(default);
        Assert.Equal(HttpStatusCode.OK, (await anonymous.GetAsync(first.Url)).StatusCode);
        Assert.Equal(clock.GetUtcNow().AddHours(24), first.ExpiresAt);
        await using (var db = await fixture.Database.OpenAsync(default))
        {
            var stored = await db.ExecuteScalarAsync<string>("SELECT TokenHash FROM StreamLinks");
            Assert.DoesNotContain(stored!, first.Url);
            Assert.Equal(64, stored!.Length);
        }
        using var range = new HttpRequestMessage(HttpMethod.Get, first.Url);
        range.Headers.Range = new(2, 9);
        var partial = await anonymous.SendAsync(range);
        Assert.Equal(HttpStatusCode.PartialContent, partial.StatusCode);
        Assert.Equal(bytes[2..10], await partial.Content.ReadAsByteArrayAsync());
        Assert.True(partial.Headers.CacheControl!.NoStore);
        using var head = new HttpRequestMessage(HttpMethod.Head, first.Url);
        Assert.Equal(HttpStatusCode.OK, (await anonymous.SendAsync(head)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.DeleteAsync("/api/stream-links")).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await admin.PutAsJsonAsync("/api/stream-links/settings", new StreamLinkSettings(1))).StatusCode);
        var second = await Create();
        Assert.Equal(clock.GetUtcNow().AddHours(1), second.ExpiresAt);
        clock.Advance(TimeSpan.FromHours(2));
        Assert.Equal(HttpStatusCode.NotFound, (await anonymous.GetAsync(second.Url)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await anonymous.GetAsync(first.Url)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await admin.DeleteAsync(createPath)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await anonymous.GetAsync(first.Url)).StatusCode);
        var third = await Create();
        await File.AppendAllTextAsync(path, "changed");
        Assert.Equal(HttpStatusCode.NotFound, (await anonymous.GetAsync(third.Url)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await admin.DeleteAsync("/api/stream-links")).StatusCode);
        await using var finalDb = await fixture.Database.OpenAsync(default);
        Assert.Equal(0, await finalDb.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM StreamLinks"));
    }

    private sealed class TestClock : TimeProvider
    {
        private DateTimeOffset now = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => now;
        public void Advance(TimeSpan value) => now += value;
    }
}
