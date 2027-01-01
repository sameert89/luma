
# Luma Architecture

## Purpose

Luma is a lightweight, self-hosted photo and video browser for large personal media libraries.

It is designed to provide:

- fast browsing of hundreds of thousands or potentially millions of media records
- excellent desktop and mobile usability
- first-class photo and video support
- fast tag search and editing
- gallery and reels-style browsing
- low resource usage
- simple self-hosting
- a pretty and user friendly UI

Luma is not intended to become a full digital asset management platform.

## Architectural philosophy

Luma should be architecture-wise deliberately boring.

The preferred solution is usually the simplest architecture that satisfies the performance requirements.

The application should remain understandable by one developer.

Complex distributed infrastructure is considered a cost, not a feature.

## Deployment model

The intended deployment model is a single Luma instance.

Conceptually:

```text
Browser
   |
   v
Luma
   |
   +---- SQLite database
   |
   +---- generated cache
   |
   +---- source media filesystem
```

The application will be as a Docker container.

A typical deployment should resemble:

```text
/media    source media, preferably read-only
/data     database and generated application data
```

## Core invariant

The most important architectural rule is:

> Already-indexed browsing must not depend on accessing original media files.

After indexing, Luma should be able to answer gallery and search requests using only:

- SQLite
- generated cache files

Original media may be accessed for:

- initial indexing
- incremental re-indexing
- explicit original-file viewing or downloading
- video streaming
- explicit, opt-in caption discovery and SRT extraction/conversion during playback
- metadata import/export
- explicit administrative operations

## Major components

### Web frontend

Responsible for:

- gallery browsing
- media viewing
- reels mode
- searching
- filtering
- tag editing
- responsive desktop/mobile UX

Technology:

React
TypeScript
Vite

Tailwind CSS

Radix UI primitives
    Dialog
    Popover
    Dropdown Menu
    Tooltip
    Select
    Tabs
    etc.

TanStack Query
TanStack Virtual

eslint-plugin-jsx-a11y

### ASP.NET Core server

Responsible for:

- HTTP API
- media query execution
- tag operations
- streaming media
- index coordination
- cache lookup
- thumbnail generation coordination
- application configuration

Technology:

- .NET 10
- ASP.NET Core
- Dapper

### SQLite database

Stores application state including:

- indexed media
- extracted metadata
- tags
- media/tag relationships
- index state
- cache state where useful

SQLite is the authoritative application database.

### Indexer

Responsible for discovering media files and extracting metadata.

The indexer may inspect source files.

Indexing is explicitly separated from request-time browsing.

### Media cache

Stores generated representations such as:

- thumbnails
- preview images
- video poster frames

Cache entries are disposable and may be regenerated.

Original media is not disposable.

## Media identity

Every indexed media item receives a stable integer application ID.

Filesystem paths are attributes, not primary identifiers.

Example conceptual model:

```text
MediaItem
---------
Id
Path
FileName
MediaType
SizeBytes
ModifiedAt
CapturedAt
Width
Height
DurationMs
MimeType
IndexedAt
```

URLs should use media IDs rather than filesystem paths.

Preferred:

```text
/api/media/184921
```

Avoid exposing paths in public API contracts.

## Query model

Gallery, reels and future slideshow-style interfaces should operate on the same logical media query.

Conceptually:

```text
MediaQuery
----------
MediaType
Tags
DateFrom
DateTo
Sort
Orientation
```

Presentation modes are views over a query result.

Gallery and Flick reuse the same query contract, filter components and sort semantics, but each experience owns its active filters and navigation state. Switching applications restores that application's state; it does not copy the other application's active query. Explicit contextual actions (such as playing a selected item in Flick) may supply a scope. A viewer navigates within the query of the experience that opened it.

Share search/filter implementation, not active state. Panels maintains comic-specific indexed queries.

## Pagination

Large media collections use cursor/keyset pagination.

Offset-based pagination must not be used for deep traversal of large collections.

Preferred concept:

```sql
WHERE captured_at < @cursorCapturedAt
   OR (
       captured_at = @cursorCapturedAt
       AND id < @cursorId
   )
ORDER BY captured_at DESC, id DESC
LIMIT @limit;
```

The cursor exposed by the HTTP API should be opaque to clients.

## Tag authority

Luma stores application tags in SQLite.

The SQLite representation is authoritative during normal application use.

The set of media which Luma renders, may already have EXIF/XMP data, the user should have an option to import/export tags if they wish, export would be xmp only and given the user to write it externally and provide merge instructions if they wish to use it with other software.

## Original media policy

Source media should be mountable read-only.

Luma must never require write access to originals for normal browsing or tag editing.

This reduces:

- corruption risk
- accidental modifications
- filesystem permission complexity
- metadata-format inconsistencies

## Concurrency

Background work must be bounded.

Examples:

- indexing workers
- metadata extraction
- thumbnail creation
- video poster extraction

Do not create one task per media file.

Worker concurrency must be configurable.

Low-end hardware should be considered the default deployment environment.

## Failure handling

Failure to process one media file must not terminate an entire library scan.

Errors should be associated with individual media records where practical.

The application should be able to retry failed processing.

Generated-cache corruption should be recoverable by deleting or regenerating the affected cache entry.

## Dependency philosophy

Dependencies are allowed when they solve difficult problems well.

Dependencies should not be added merely to save a small amount of application code.

Infrastructure dependencies receive especially high scrutiny.

Luma should ideally require only:

- the Luma application
- SQLite
- media-processing binaries/libraries packaged with the deployment

## Non-goals

Unless deliberately introduced later, Luma is not initially intended to provide:

- cloud synchronization
- facial recognition
- AI image classification
- multi-node clustering
- public social sharing
- collaborative asset management
- advanced media editing
- replacement for the source filesystem
- automatic organization of the user's media files

These features must not influence the initial architecture.


---

## Authentication

One administrator is stored in SQLite, with a salted ASP.NET Core Identity
password hash. Opaque, cryptographically random session tokens are delivered via
an HttpOnly, SameSite=Strict cookie (Secure over HTTPS); only token hashes are
held in server memory. Restart, password change and recovery revoke sessions.
The API middleware gates every API route, including thumbnails, originals,
streams, writes and administrative operations. The public auth endpoints are
explicitly marked. Random media has an opt-in anonymous mode, and the dedicated
external stream endpoint accepts only a short-lived, video-scoped bearer link.
The original-media endpoint remains protected. See the
README for deployment, TLS, recovery and integration guidance.

## Transcoding (2.1)

Explicitly requested live and permanent conversions share a server-side FFmpeg
planner, capability detector, admission scheduler and output validator. The
planner distinguishes remuxing/audio conversion from video encoding, chooses
codec-specific quality settings, preserves aspect ratio and avoids upscaling.
Capabilities are determined by a real test encode and decode, not simply by
FFmpeg's list of compiled encoders. Auto mode may fall back from a failed
hardware encode to verified software encoding. The scheduler reserves live
capacity when multiple jobs are allowed and uses Linux CPU accounting to
avoid admitting more batch work under load. A single-slot host cannot preempt
an already running conversion. Browsing remains entirely independent of the
encoder; only explicit jobs and indexing can read original video bytes.

Permanent conversion is deliberately separate from live segment generation:
the durable SQLite queue stores a source fingerprint, options, destination,
batch identity, progress and output identity. An explicit preview uses only
indexed metadata and cached library write availability; batches are limited to
500 selected videos, with a global admission cap of 2,000 active conversions.
A fixed number of workers share the live admission controller. Interrupted
encodes return to the queue on restart; a cancellation does not alter the
original. An already-journaled publication cannot be cancelled as an encode.

The encoder writes to an application-owned cache file, probes the result and
checks decodability at representative positions before copying it to a
library-owned staging location. The source fingerprint and destination are
rechecked before publication. A single durable transaction records the staged
output as an upload publication, reserves the original for recycling when
requested, and links the job to the file-operation journal. The existing
file-operation worker publishes without overwriting an unrelated file, retains
the original in the recycle bin for replacement, and indexes only the newly
published path. It copies tags and preference, and transfers watch progress
when replacing; the conversion completes when publication reconciliation
commits. Failed or ambiguous publication is surfaced as a recoverable
operation rather than silently retried. Disk space is reclaimed only when the
recycled original is purged.

The initial permanent encoder maps the primary video and audio streams.
Replacement of a source with extra streams requires explicit track-loss
consent. Estimated target size uses single-pass average bitrate plus an
overhead allowance; output size is verified and measured after encoding, not
guaranteed in advance. The save-space preset skips outputs that are not smaller.
