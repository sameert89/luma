# Luma

A lightweight, self-hosted media library for large photo, video and comic collections.
Luma runs as a single ASP.NET Core service with SQLite and a responsive React web app.
It is designed for modest hardware, with read-only originals by default.

## Features

- **Gallery** — browse folders, search, filter, tag, favourite and view photos and videos in thumbnail or details view. Video thumbnails warn when the current browser reports an unsupported format.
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
- Use **User profile** to see the current account or log out. Open **User profile → Settings →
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

### Browser playback compatibility

New video indexing records the container, primary video and audio codecs,
profile, pixel format, frame rate, bitrate and HDR transfer function when
available. Existing ready videos are backfilled by at most one idle video
worker, without regenerating thumbnails. The gallery uses only the persisted
metadata and the browser's capability check; an amber caution icon indicates
that the browser reports a format or codec as unsupported. Predictions are
not guarantees, and unprobed videos remain unknown. Normal playback is still
available. A failed backfill can be retried with a forced rescan.

### Live video conversion

Use **Play now (transcode)** in a video’s viewer or Flick options when the
browser cannot play the original. Luma converts requested six-second HLS
segments on the server. Seeking to an unbuffered position encodes that
position directly rather than requiring a full-file conversion. The browser
uses native HLS when available, or a lazy-loaded HLS player otherwise.
The temporary cache is separate from source files and removed when the session
closes or becomes idle. Choose a resolution in the viewer options. Auto
currently selects 720p without upscaling.

**Settings → Gallery → Transcoding** controls the encoder concurrency,
threads, CPU admission threshold, live cache limit and idle timeout. The
encoder check performs small test encodes; hardware encoders require access
to their device inside the container. For live playback, H.264 and AAC are
used for compatibility. The source library can stay read-only.

### Save a converted video or compress a batch

Permanent conversions require **Settings → File management** to be enabled and
a writable library. Use **Transcode** in a video’s menu or viewer options, the
Gallery selection toolbar, or a Storage Manager video/folder menu. Storage
Manager starts with the Save space preset; folder conversions can include
subfolders. Select up to 500 items per batch. Photos, missing entries, read-only
libraries and already queued videos are excluded during review.

- **Web compatible:** MP4, H.264 and AAC, with stream copy when compatible.
- **Save space:** HEVC; an output that is not smaller is skipped. Some browsers
  still need live conversion to play HEVC.
- **Target size:** estimated output size per video using average bitrate.
- **Custom:** codec, format, encoder, rate control, quality, max dimensions and
  frame rate, audio bitrate/channels, HDR tone mapping and deinterlacing.

Review the proposed outputs before queueing. Save a copy beside the original
with a configurable filename suffix, or explicitly confirm replacement.
Replacement publishes a validated output and retains the original in the
recycle bin; purge the recycled original to reclaim disk space. Secondary audio,
subtitle and other streams are not retained by the initial encoder; replacement
is blocked unless loss of additional streams is explicitly permitted. The
original remains untouched if encoding fails or is cancelled before publication.

Follow each video and batch in **Background jobs** for progress, encoder, FPS,
speed, estimated time, measured output size, errors, cancellation, retry and
queue priority. Publication is a recoverable file operation and cannot be
cancelled once journaled. Auto encoder selection prefers tested hardware and
can fall back to software. A container must have access to the GPU devices
and an FFmpeg build supporting the hardware before hardware encoding is
available.

### External player links

In a video viewer's options, choose **Copy stream URL** and paste the temporary
link into VLC or another network player. No Luma login is required to use that
link; anyone holding it can stream the indexed video until it expires. Links
are read-only, support range requests, and expire after 24 hours by default.
Change the lifetime in **Settings → Gallery → External stream links** (1–168
hours). The new lifetime applies to newly created links. Revoke all active
links from the same section or revoke a video's links through its API.

The original media API remains authenticated. Links are invalidated when the
indexed identity or file fingerprint changes. They are stored as token hashes
in SQLite and survive server restarts. Revocation blocks new requests, not an
already-open transfer. Use HTTPS for remote access. Treat the URL like a
password: avoid sharing it publicly, and configure reverse-proxy access logs
and diagnostics not to record the `token` query parameter.

### HTTPS

HTTPS is required for authenticated requests outside native loopback by
default. For local-only testing the supplied .env example explicitly
allows insecure HTTP; do not expose that listener to the LAN or internet.

For remote access, terminate HTTPS at a trusted reverse proxy and keep port
5080 private. Luma accepts only one forwarded hop from loopback or an explicitly
trusted proxy IP/CIDR. It uses that hop's `X-Forwarded-Proto` and
`X-Forwarded-For`; the proxy must preserve the original `Host` and overwrite
client-supplied forwarding headers. Never trust an entire shared or public network.

#### Coolify (Traefik)

Deploy the Dockerfile or Compose service with internal port **5080**, assign an
HTTPS domain in Coolify, and enable its certificate management. Do not publish
5080 to the internet. In Coolify's application environment variables, set:

~~~dotenv
LUMA_FORWARD_HEADERS=true
LUMA_TRUSTED_PROXIES=172.19.0.2
LUMA_PUBLIC_ORIGIN=https://luma.example.com
LUMA_ALLOW_INSECURE_HTTP=false
~~~

Replace `172.19.0.2` with your actual Coolify proxy's IP on the network shared
with Luma. On the Docker host, use `docker inspect coolify-proxy --format
'{{json .NetworkSettings.Networks}}'` (adjust the container name if necessary)
and compare with the Luma container's networks. For a changing address use
the CIDR of a **dedicated isolated proxy network**, obtained with
`docker network inspect <network-name>`. Do not trust the whole Docker address
space. Redeploy after changing environment variables. The same variables work
when supplied directly to a Dockerfile deployment, not just through Compose.
The legacy `ASPNETCORE_FORWARDEDHEADERS_ENABLED=true` switch is still recognized,
but is no longer needed and does not bypass the trusted-address restriction.

#### Standalone Traefik

Attach Traefik and Luma to a dedicated private Docker network and give Traefik
a stable IP (example: `172.30.50.2`); set `LUMA_TRUSTED_PROXIES=172.30.50.2`
and the other environment variables above. Configure your existing HTTPS
entrypoint and certificate resolver; for example, add these labels to Luma:

~~~yaml
labels:
  traefik.enable: "true"
  traefik.http.routers.luma.rule: "Host(`luma.example.com`)"
  traefik.http.routers.luma.entrypoints: "websecure"
  traefik.http.routers.luma.tls: "true"
  traefik.http.routers.luma.tls.certresolver: "letsencrypt"
  traefik.http.services.luma.loadbalancer.server.port: "5080"
~~~

Keep Traefik's insecure forwarded-header trust disabled; it should generate
forwarded headers from the incoming connection.

#### Nginx or Caddy on the Docker host

Set the following in `.env`; replace the example gateway address with the
actual peer IP seen by the Luma container (often the Docker network gateway):

~~~dotenv
LUMA_BIND_ADDRESS=127.0.0.1
LUMA_FORWARD_HEADERS=true
LUMA_TRUSTED_PROXIES=172.18.0.1
LUMA_PUBLIC_ORIGIN=https://luma.example.com
LUMA_ALLOW_INSECURE_HTTP=false
~~~

Example Nginx HTTPS virtual host (use your own valid certificate paths):

~~~nginx
server {
    listen 443 ssl;
    server_name luma.example.com;
    ssl_certificate /etc/letsencrypt/live/luma.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/luma.example.com/privkey.pem;
    location / {
        proxy_pass http://127.0.0.1:5080;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_buffering off;
        proxy_cache off;
    }
}
~~~

Or use a Caddyfile on that host:

~~~caddyfile
luma.example.com {
    reverse_proxy 127.0.0.1:5080
}
~~~

If the proxy runs natively alongside a native Luma process, loopback is already
trusted. Use a DNS name and certificate trusted by your clients.

#### Troubleshooting

A healthy server can still return HTTP 403 with code `https_required` from
`/api/auth/profile` if the proxy's address is not trusted or HTTPS was not
forwarded. Check the startup log for the effective trusted addresses/networks,
verify the proxy's actual address (the rejected profile request logs the effective peer), and ensure it sends `X-Forwarded-Proto: https`.
After redeploying, `curl -i https://luma.example.com/api/auth/profile` should
return 200; accessing `/api/status` without a session should return 401.
Keep `LUMA_ALLOW_INSECURE_HTTP=false` for remote deployments.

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
| `LUMA_FORWARD_HEADERS` | `false` | Enable one-hop forwarded HTTPS/client IP from trusted proxies |
| `LUMA_TRUSTED_PROXIES` | Empty (loopback only) | Comma-separated proxy IPs or isolated network CIDRs |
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
  The runtime image includes curl. In Coolify, use an HTTP GET to
  `http://127.0.0.1:5080/healthz` with expected status `204`.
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
