# Luma

A lightweight, self-hosted media library for large photo, video and comic collections.
Luma runs as a single ASP.NET Core service with SQLite and a responsive React web app.
It is designed for modest hardware, with read-only originals by default.

## Features

- **Gallery** — browse folders, search, filter, tag, favourite and view photos and videos.
- **Flick** — a vertical, swipeable feed for videos and animated images.
- **Panels** — comic bookshelves, PDF/CBZ reading and saved progress.
- **Storage** — interactive usage analysis, largest files and folders, and background duplicate detection.
- Optional file management, uploads, recycle bin, and metadata import/export.
- Incremental indexing, virtualized lists, generated thumbnails and bounded background jobs.
- Installable web app, themes, keyboard shortcuts and mobile layouts.
- Single-administrator authentication, console-based password recovery and opt-in random-media integration.

## Quick start

Requirements: Docker with Compose, a media directory and persistent storage for Luma.

~~~sh
cp .env.example .env
# Set LUMA_MEDIA_PATH in .env to an absolute media directory.
docker compose up --build -d
docker compose logs -f luma
~~~

Open <http://127.0.0.1:5080>. On first launch (including upgrades from a
version without authentication), copy the 16-character administrator setup
code from the server logs, then choose a username or email and password.
No default password or public registration exists.

The supplied .env example binds Compose to loopback only and explicitly permits local
HTTP. Use HTTPS before making Luma accessible from another device. Mount media
read-only and keep the /data volume persistent. Open the library to index folders as
needed, or start a full scan from the library card.

## Authentication

Luma has one administrator account. The username may be a normal username or
email address; it is compared case-insensitively. A password must contain
8–256 characters, at least one letter, one digit and one special character.
Use a unique, preferably longer password.

### Sessions and password management

- Passwords are salted and hashed using ASP.NET Core Identity PBKDF2 (600,000
  iterations). No plaintext password is saved.
- Browser sessions use a 256-bit random opaque token in an HttpOnly,
  SameSite=Strict cookie, marked Secure over HTTPS. Tokens are never stored
  in JavaScript or passed in URLs. The server holds only token hashes.
- Sessions expire after seven days. Logging out revokes the current session;
  changing or recovering a password revokes all previous sessions. Server
  restarts also revoke all sessions.
- Use **User profile** to see the current account or log out. Open **Settings →
  Administration** to change your password using the current password.
- Protected API responses are not cached by browsers or reverse proxies.
  Cross-origin writes are rejected. Authentication and recovery attempts are
  rate-limited.

### Forgotten password or username

1. Open the sign-in page and choose **Forgot password?**.
2. Select **Request a console code** and read the latest code directly from the
   running server shell (for Docker, run `docker compose logs --tail=100 luma`).
3. Paste the 16-character code, enter the administrator username you want to
   use, and choose and confirm a new password.

The code expires after ten minutes, can be used once, and is invalidated after
five incorrect submissions. A new code can be generated once per minute; it
replaces the previous code. Setup and recovery require access to the server
console, not email. Keep server logs private, including container log viewers.
Restarting Luma invalidates outstanding codes.

### Random media integrations

**Settings → Gallery → Random media URL** generates a link using current
Gallery filters. Authentication is required by default. External clients can
send their administrator credentials with HTTP Basic authentication **over HTTPS**:

~~~sh
# curl prompts for the password; do not embed credentials in URLs or scripts.
curl --user 'your-username' 'https://luma.example.com/api/random?mediaType=image' -o random.jpg
~~~

Basic authentication is accepted only by `GET /api/random`. All other protected API
endpoints require a valid session. Enable **Allow random media without
authentication** in the Random media URL dialog only if you intentionally want
any client that can reach Luma to request random media from any library.
Disabling the setting takes effect immediately. This setting is global, not
specific to the generated link.

### HTTPS

HTTPS is required for authenticated requests outside native loopback by
default. For local-only testing the supplied .env example explicitly
allows insecure HTTP; do not expose that listener to the LAN or internet.

For remote access, put Luma behind a trusted HTTPS reverse proxy such as Caddy
or nginx. Keep the backend port private and pass the browser-facing Host and
HTTPS scheme. For a reverse proxy running on the Docker host, set in .env:

~~~dotenv
LUMA_BIND_ADDRESS=127.0.0.1
LUMA_ALLOW_INSECURE_HTTP=false
LUMA_FORWARD_HEADERS=true
LUMA_PUBLIC_ORIGIN=https://luma.example.com
~~~

For example, a Caddyfile on that host could contain:

~~~caddyfile
luma.example.com {
    reverse_proxy 127.0.0.1:5080
}
~~~

Use a DNS name and certificate trusted by your clients. The forwarded-header
setting enables ASP.NET Core forwarded headers for this controlled proxy
network; never allow untrusted clients direct access to the backend when it is
enabled. In other deployments, configure trusted proxy addresses in ASP.NET
Core. Do not cache API responses or buffer video streams at the proxy.

Alternatively, configure Kestrel HTTPS with a trusted certificate and set
`Luma__Https__RedirectHttp=true` if Luma itself handles HTTP redirects.
HTTPS is also needed for full PWA support on mobile devices.

## Configuration

Compose reads the following variables from `.env`:

| Variable | Default | Description |
| --- | --- | --- |
| `LUMA_MEDIA_PATH` | Required | Absolute host media directory |
| `LUMA_BIND_ADDRESS` | `127.0.0.1` | Address to publish the container port on |
| `LUMA_ALLOW_INSECURE_HTTP` | `false` (example opts in) | Permit HTTP for local testing only |
| `LUMA_FORWARD_HEADERS` | `false` | Trust forwarded headers on a private proxy network |
| `LUMA_PUBLIC_ORIGIN` | Empty | External HTTPS origin for write checks |
| `LUMA_CASE_SENSITIVE` | `true` | Use case-sensitive path identity; set false for standard Windows NTFS |
| `LUMA_SCAN_ON_STARTUP` | `false` | Start a full scan at startup |
| `LUMA_FILES_ENABLED` | `false` | Initial file-management preference |
| `LUMA_FLICK_ENABLED` | `true` | Initial Flick preference |
| `LUMA_PANELS_ENABLED` | `true` | Initial Panels preference |

Saved settings take precedence over initial defaults. The server also accepts
standard ASP.NET Core configuration: JSON, command-line arguments or nested
environment variables separated by double underscores. For example:

~~~json
{
  "Luma": {
    "DatabasePath": "/data/luma.db",
    "Indexing": {
      "CachePath": "/data/cache",
      "Libraries": [
        {
          "Id": 1,
          "Name": "Media",
          "Path": "/media",
          "CaseSensitive": true,
          "ScanOnStartup": false,
          "Writable": false
        }
      ],
      "DiscoveryWorkers": 1,
      "ImageWorkers": 1,
      "VideoWorkers": 1,
      "ProcessingWorkers": 2,
      "QueueCapacity": 128
    }
  }
}
~~~

Keep library IDs stable and roots distinct. Keep the database and cache outside
media roots, on local storage. To allow file changes, mount the chosen library
read/write, set Writable=true for it and enable File management in Settings.

## Operations

- **Health:** GET /healthz returns 204 when the HTTP service is available.
  Detailed status, including schema version, requires authentication at /api/status.
- **Backup:** Stop Luma before copying its data volume, including SQLite and
  associated files. Back up original media independently. Cache files can be
  regenerated; account credentials, tags and library state live in SQLite.
- **Upgrade:** Back up data, pull the new revision, rebuild and restart. Schema
  migrations run during startup. Never run two instances against one database.
- **Help:** The in-app Help guide covers browsing, filters, file management,
  playback, Storage and keyboard controls.

## Development

Luma uses .NET 10, Node.js 24, SQLite, Dapper, React, TypeScript and Vite.
Install FFmpeg and Poppler for media-processing and PDF tests.

~~~sh
dotnet restore Luma.slnx --locked-mode
dotnet build Luma.slnx -c Release
dotnet test Luma.slnx -c Release
cd src/Luma.Web
npm ci
npm run build
npm test
npm run lint
npm run test:e2e
~~~

Run the server with `dotnet run --project src/Luma.Server` and the web
development server with `npm run dev` in `src/Luma.Web`. The Vite proxy targets
http://127.0.0.1:5080 by default; override with LUMA_API_URL as needed.
Run `npm run generate:api` after editing HTTP endpoints.

- [Architecture](ARCHITECTURE.md)
- [OpenAPI contract](contracts/luma.json)
- [Issues and feature requests](https://github.com/sameert89/luma/issues)
