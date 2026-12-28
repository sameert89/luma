using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using Dapper;
using Luma.Server.Data;
using Luma.Server.Http;
using Microsoft.AspNetCore.Identity;

namespace Luma.Server.Features.Auth;

public sealed record AdminProfile(bool Authenticated, bool SetupRequired, string? Username, bool AnonymousRandom);
public sealed record Credentials(string Username, string Password);
public sealed record RecoveryCredentials(string Code, string Username, string Password);
public sealed record PasswordChange(string CurrentPassword, string NewPassword);
public sealed record RandomAccess(bool Anonymous);
public sealed record AdminAccount
{
    public string Username { get; init; } = "";
    public string PasswordHash { get; init; } = "";
    public bool AnonymousRandom { get; init; }
}

public sealed class AdminAuth(Database database, IConfiguration configuration, IHostEnvironment environment, TimeProvider clock)
{
    private static string CookieName(HttpContext context) => context.Request.IsHttps ? "__Host-luma_session" : "luma_session";
    private static readonly TimeSpan SessionLifetime = TimeSpan.FromDays(7);
    private readonly PasswordHasher<string> hasher = new(Microsoft.Extensions.Options.Options.Create(
        new PasswordHasherOptions { IterationCount = 600_000 }));
    private readonly SemaphoreSlim gate = new(1, 1);
    private readonly ConcurrentDictionary<string, DateTimeOffset> sessions = new();
    private readonly Queue<DateTimeOffset> attempts = new();
    private readonly Queue<DateTimeOffset> basicAttempts = new();
    private volatile AdminAccount? account;
    private string? recoveryHash;
    private DateTimeOffset recoveryExpiry;
    private DateTimeOffset lastRecovery;
    private int recoveryAttempts;
    public bool TestBypass => environment.IsEnvironment("Testing") && configuration.GetValue<bool>("Luma:Auth:TestBypass");

    public async Task InitializeAsync(CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        account = await db.QuerySingleOrDefaultAsync<AdminAccount>(new CommandDefinition(
            "SELECT Username, PasswordHash, AnonymousRandom FROM AdminAccount WHERE Id=1", cancellationToken: ct));
        if (account is null && !TestBypass) IssueRecovery();
    }

    public bool IsAuthenticated(HttpContext context)
    {
        if (TestBypass) return true;
        if (!context.Request.Cookies.TryGetValue(CookieName(context), out var token) || token.Length != 64) return false;
        return sessions.TryGetValue(Hash(token), out var expiry) && expiry > clock.GetUtcNow();
    }

    public AdminProfile Profile(HttpContext context)
    {
        var signedIn = IsAuthenticated(context);
        var current = account;
        return new(signedIn, current is null && !TestBypass,
            signedIn ? current?.Username ?? "test" : null, signedIn && current?.AnonymousRandom == true);
    }

    public bool AnonymousRandom => account?.AnonymousRandom == true;

    public bool IsSecureTransport(HttpContext context) =>
        context.Request.IsHttps || configuration.GetValue<bool>("Luma:Auth:AllowInsecureHttp") ||
        (System.Net.IPAddress.IsLoopback(context.Connection.RemoteIpAddress ?? System.Net.IPAddress.None) &&
         (context.Request.Host.Host is "localhost" or "127.0.0.1" or "[::1]" or "::1"));

    public async Task LoginAsync(HttpContext context, Credentials credentials, CancellationToken ct)
    {
        await gate.WaitAsync(ct);
        try
        {
            Limit(attempts, 10);
            if (!Verify(credentials)) throw Unauthorized();
            SignIn(context);
        }
        finally { gate.Release(); }
    }

    public async Task<bool> BasicAsync(string header, CancellationToken ct)
    {
        if (!header.StartsWith("Basic ", StringComparison.OrdinalIgnoreCase) || header.Length > 4096) return false;
        await gate.WaitAsync(ct);
        try
        {
            Limit(basicAttempts, 60);
            try
            {
                var decoded = Encoding.UTF8.GetString(Convert.FromBase64String(header[6..]));
                var split = decoded.IndexOf(':');
                return split > 0 && Verify(new(decoded[..split], decoded[(split + 1)..]));
            }
            catch (FormatException) { return false; }
        }
        finally { gate.Release(); }
    }

    public async Task RequestRecoveryAsync(CancellationToken ct)
    {
        await gate.WaitAsync(ct);
        try
        {
            if (clock.GetUtcNow() - lastRecovery < TimeSpan.FromMinutes(1)) return;
            IssueRecovery();
        }
        finally { gate.Release(); }
    }

    private void IssueRecovery()
    {
        // Exactly 16 base64url characters, 96 bits of entropy. Never returned in HTTP or persisted.
        var code = Convert.ToBase64String(RandomNumberGenerator.GetBytes(12)).Replace('+', '-').Replace('/', '_');
        recoveryHash = Hash(code);
        lastRecovery = clock.GetUtcNow();
        recoveryExpiry = lastRecovery.AddMinutes(10);
        recoveryAttempts = 0;
        Console.WriteLine($"Luma {(account is null ? "administrator setup" : "password reset")} code (expires in 10 minutes): {code}");
    }

    public async Task RecoverAsync(HttpContext context, RecoveryCredentials input, CancellationToken ct)
    {
        await gate.WaitAsync(ct);
        try
        {
            Limit(attempts, 10);
            if (recoveryHash is null || recoveryExpiry <= clock.GetUtcNow() || recoveryAttempts >= 5)
                throw new ApiRequestException(400, "invalid_recovery", "Request a new recovery code from the server.");
            recoveryAttempts++;
            if (input.Code is not { Length: 16 } || !CryptographicOperations.FixedTimeEquals(
                Convert.FromHexString(recoveryHash), Convert.FromHexString(Hash(input.Code))))
                throw new ApiRequestException(400, "invalid_recovery", "The recovery code is invalid or expired.");
            Validate(input.Username, input.Password);
            await SaveAccountAsync(new AdminAccount
            {
                Username = input.Username.Trim(),
                PasswordHash = hasher.HashPassword(input.Username.Trim(), input.Password),
                AnonymousRandom = account?.AnonymousRandom ?? false
            }, ct);
            recoveryHash = null;
            sessions.Clear();
            SignIn(context);
        }
        finally { gate.Release(); }
    }

    public async Task ChangePasswordAsync(HttpContext context, PasswordChange input, CancellationToken ct)
    {
        await gate.WaitAsync(ct);
        try
        {
            Limit(attempts, 10);
            var current = account;
            if (!IsAuthenticated(context) || current is null || !Verify(new(current.Username, input.CurrentPassword)))
                throw Unauthorized();
            Validate(current.Username, input.NewPassword);
            await SaveAccountAsync(current with { PasswordHash = hasher.HashPassword(current.Username, input.NewPassword) }, ct);
            recoveryHash = null;
            sessions.Clear();
            SignIn(context);
        }
        finally { gate.Release(); }
    }

    public async Task SetRandomAccessAsync(HttpContext context, bool anonymous, CancellationToken ct)
    {
        await gate.WaitAsync(ct);
        try
        {
            if (!IsAuthenticated(context) || account is not { } current) throw Unauthorized();
            await SaveAccountAsync(current with { AnonymousRandom = anonymous }, ct);
        }
        finally { gate.Release(); }
    }

    private async Task SaveAccountAsync(AdminAccount value, CancellationToken ct)
    {
        await using var db = await database.OpenAsync(ct);
        await db.ExecuteAsync(new CommandDefinition("""
            INSERT INTO AdminAccount(Id,Username,PasswordHash,AnonymousRandom)
            VALUES(1,@Username,@PasswordHash,@AnonymousRandom)
            ON CONFLICT(Id) DO UPDATE SET Username=excluded.Username,PasswordHash=excluded.PasswordHash,
                AnonymousRandom=excluded.AnonymousRandom
            """, value, cancellationToken: ct));
        account = value;
    }

    private bool Verify(Credentials input)
    {
        var current = account;
        return current is not null && input.Username is { Length: > 0 and <= 254 } &&
            input.Password is { Length: > 0 and <= 256 } &&
            hasher.VerifyHashedPassword(current.Username, current.PasswordHash, input.Password) != PasswordVerificationResult.Failed &&
            string.Equals(current.Username, input.Username.Trim(), StringComparison.OrdinalIgnoreCase);
    }

    private static void Validate(string username, string password)
    {
        if (string.IsNullOrWhiteSpace(username) || username.Trim().Length > 254 || username.Any(c => char.IsControl(c) || c == ':'))
            throw new ApiRequestException(400, "invalid_username", "Enter a username or email (no colon, up to 254 characters).");
        if (password is null || password.Length is < 8 or > 256 ||
            !password.Any(char.IsLetter) || !password.Any(char.IsDigit) ||
            !password.Any(c => !char.IsLetterOrDigit(c) && !char.IsWhiteSpace(c) && !char.IsControl(c)))
            throw new ApiRequestException(400, "invalid_password", "Use 8–256 characters, including a letter, a number and a special character.");
    }

    private static string Hash(string value) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    private static ApiRequestException Unauthorized() => new(401, "invalid_credentials", "Invalid credentials or session. Please sign in again.");

    private void Limit(Queue<DateTimeOffset> queue, int maximum)
    {
        var now = clock.GetUtcNow();
        while (queue.TryPeek(out var oldest) && oldest < now.AddMinutes(-1)) queue.Dequeue();
        if (queue.Count >= maximum) throw new ApiRequestException(429, "auth_rate_limited", "Too many attempts. Try again in a minute.");
        queue.Enqueue(now);
    }

    private void SignIn(HttpContext context)
    {
        SignOut(context);
        var now = clock.GetUtcNow();
        foreach (var entry in sessions)
            if (entry.Value <= now) sessions.TryRemove(entry.Key, out _);
        if (sessions.Count >= 1024)
            sessions.TryRemove(sessions.MinBy(entry => entry.Value).Key, out _);
        var token = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        var expiry = now.Add(SessionLifetime);
        sessions[Hash(token)] = expiry;
        context.Response.Cookies.Append(CookieName(context), token, CookieOptions(context, expiry));
    }

    public void SignOut(HttpContext context)
    {
        if (context.Request.Cookies.TryGetValue(CookieName(context), out var token) && token.Length == 64)
            sessions.TryRemove(Hash(token), out _);
        context.Response.Cookies.Delete(CookieName(context), CookieOptions(context, null));
    }

    private static CookieOptions CookieOptions(HttpContext context, DateTimeOffset? expiry) => new()
    {
        HttpOnly = true,
        Secure = context.Request.IsHttps,
        SameSite = SameSiteMode.Strict,
        Path = "/",
        Expires = expiry,
        IsEssential = true
    };
}
