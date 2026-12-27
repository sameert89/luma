# Indexing contract

## Folder-demand discovery

Opening an incompletely indexed folder queues direct-folder discovery through a separate POST while the library is idle. For an indexed folder with refresh-on-open enabled, that POST reads one directory timestamp and queues the same shallow scan only when it changed. During a full-library scan, the POST instead hands bounded advisory priority to the owning worker while retaining its 409 response. The worker discovers direct media and child-folder entries using the existing bounds. Successful standalone reconciliation is restricted to that folder; unrelated folders remain untouched. Paused pending previews can resume on a later visit. See [the API contract](API-FOLDER-INDEXING.md), [original decision](adr/0007-folder-demand-indexing.md), [active-scan priority decision](adr/0008-active-scan-folder-priority.md), and [automatic refresh decision](adr/0011-automatic-library-refresh.md).

## Automatic discovery

Each library exposes three change-detection modes: filesystem watcher (default), periodic full scan, and manual only. Watcher events are coalesced per affected folder, debounced, checked for stable size/mtime and persisted as dirty-folder hints before the existing scan worker handles them. A new or moved directory is discovered from its parent and then only that subtree is recursively indexed. The periodic mode is an alternative for mounts whose event forwarding is unreliable; it does not run alongside the watcher. Refresh-on-open, watcher debounce, file-stability wait and periodic interval are independently configurable in Settings → Libraries.

Watcher events may be missed while Luma is stopped, when a platform notification buffer overflows, or when a Docker/network sharing layer fails to forward them. Refresh-on-open catches changes in visited folders; Rescan library remains the definitive reconciliation operation. Watchers perform no polling and no disk reads while the filesystem is idle.

Implemented in stage 3; see [verification](STAGE-3-VERIFICATION.md). The server coordinates discovery and processing in background workers, never in browse handlers. Originals are opened read-only.

## Roots, folders and identity

Multiple roots have stable integer IDs and configured absolute paths, never public path identifiers. Reject overlapping roots and duplicate canonical roots. Do not follow symlinks/reparse points; remain within the root. Persist folder IDs and parent relationships, including empty folders; folder navigation reads SQLite. Folder queries default to direct children; `recursive=true` includes descendants via a materialized folder ancestry table indexed in both directions. Root availability is separate from media presence.

An integer media ID is allocated once for a `(rootId, relativePathKey)` entry. Preserve original path spelling; path keys follow the root filesystem's case sensitivity, recorded when configuring the root. Changed size or modification timestamp at the same path is a replacement: retain ID, tags and preferences, increment source revision, clear extracted metadata and invalidate cache. This deliberately cannot detect same-size/same-timestamp edits; an explicit forced scan reprocesses them. No content hashing in routine scans.

Moves/renames create a new ID and leave the former record missing. Do not guess identity or transfer tags from matching names/sizes. Reappearing paths reuse their existing ID. Missing records retain tags and state; hide them by default, allow `availability=missing|all`. No automatic record or original deletion.

## Scan lifecycle and recovery

Persist run ID, root, state, counters, timestamps and per-file failures. One active run per root; duplicate start returns 409. Enumerate lazily into a bounded channel; stamp discovered records with the run ID in small transactions (at most 200 records). Only a successfully completed traversal may mark unseen entries missing. Any directory enumeration failure, root loss, cancellation or crash prevents missing reconciliation for the entire root. Metadata failures for individual discovered files do not make traversal incomplete.

On restart mark running scans interrupted and schedule a fresh traversal; idempotent upserts converge without duplicates. Reconcile missing rows and mark the run complete in one transaction, checking the run still owns the root. Background jobs are durable SQLite state; channels contain only bounded ready work. A persisted job claim has a lease, returned to pending after expiry/restart. Commit outcomes before acknowledging work.

Unsupported files are counted as skipped, without media rows. Discovery records their folder, name, size and scan ID in StorageOthers. A successful scan reconciles these records only inside its scope. Corrupt supported files retain a media row with processing status failed and a bounded diagnostic code; continue scanning. Do not expose absolute paths or tool stderr in public errors. Three retries with 5 s, 30 s and 5 min delay for transient processing failures; permanent unsupported/corrupt failures await explicit retry or source revision change. Missing/unavailable sources await the next scan. Retry is idempotent for `(mediaId, sourceRevision, variantVersion)`.

## Initial formats

Photos: JPEG/JPG, PNG, WebP, GIF (first frame), BMP and TIFF (first page). Apply orientation when generating representations. Videos: MP4/M4V, MOV, MKV, WebM and AVI, subject to bundled ffprobe/ffmpeg codec support. A supported container does not guarantee browser playback; stream the original or offer an external-player URL, never automatically transcode. HEIC/HEIF, AVIF, camera RAW and other formats are initially skipped; add support explicitly with fixtures and decoder resource measurements.

## Limits

Defaults: discovery workers 1, image workers one fewer than the aggregate (3), external video processes 1, aggregate processing workers 4, ready queue capacity 128. Decoder child processes (image workers, FFmpeg, FFprobe) run at below-normal OS priority, so they use idle cores while browse requests are scheduled first. Keyword reads use the same pooled image workers rather than a process per file. Configuration ranges: workers 1–4, queue 16–1024, never exceed aggregate limit. Producers await capacity; never spawn a task per file. Database writes use batches of at most 200. Metadata/image work has a 30 s deadline; video probing/posters 60 s. Reject decoding above 100 megapixels and tool output above 1 MiB. Kill child processes on deadline or cancellation. Cancellation propagates to all async operations and drains/stops within 10 s (forced child-process termination if needed). Persistent pending work may exceed channel capacity without being loaded in memory. Browse work has priority; pause processing under cache quota pressure or repeated SQLite busy failures.

## Stage 3 operational details

Roots are local `Luma:Indexing:Libraries` configuration with explicit stable IDs. Case sensitivity defaults to false on Windows and true elsewhere; configure it to match the actual source filesystem. Root configuration does not create or write into media directories. Removed roots are disabled and retained. A root ID cannot silently change path/case semantics.

Traversal is depth-first and retains at most 128 directory enumerators plus the configured bounded channel. Exceeding this depth fails traversal safely. An unsupported extension is skipped. Discovery batches contain at most 32 entries and stop after 25 ms of work, with a yield between transactions. `completed` in scan status means traversal/reconciliation succeeded, not that all cache work succeeded. Processing counts and paginated historical failures are separate. A new traversal may adopt pending/ready work from the preceding scan.

Captured EXIF `DateTimeOriginal` uses `OffsetTimeOriginal` when available. Without an offset, Luma consistently interprets that wall time as UTC; malformed dates remain null and fall back to modification time. Image dimensions reflect applied EXIF orientation. Video dimensions reflect display rotation reported by FFprobe.

ImageSharp runs in bounded reusable child processes, recycled after 128 requests; FFprobe/FFmpeg are used for videos. The 30/60-second deadlines cover the whole processing job, including generated-output validation. See [the media pipeline ADR](adr/0002-bounded-media-pipeline.md) and [throughput and presence checks](adr/0005-indexing-feedback.md). Encoder-version changes schedule a fresh traversal. A waiting source or cancelled scan is retried when a later scan discovers the path; no browse request accesses the source.

## Cancelling and shutting down

Cancel is safe: originals are never modified, prepared previews and tags remain, and uncommitted discovery work rolls back. Workers stop claiming the cancelled scan; active decoders are cancelled. Incomplete traversal never marks undiscovered records missing. Start a normal scan to resume: it walks folders again but reuses unchanged ready work. A forced scan deliberately regenerates everything.

On graceful shutdown, active processing returns to the durable queue and incomplete traversal becomes interrupted. On restart, interrupted scans get a fresh traversal and expired claims recover. Initial indexing is opt-in: `ScanOnStartup=false` is the default. Set it to true only when every configured library should begin scanning at startup. Opening an unindexed library from Luma offers an explicit start action; it does not scan unrelated configured libraries. Do not delete the persistent data volume when restarting.

## Deleted originals

An opt-in background worker checks 100 known paths every 10 seconds without enumerating directories. It is disabled by default and can be enabled under Settings → Missing-file checks. While enabled, missing paths under accessible roots are hidden by default and retain their tags/cache. Active scans and disabled roots are skipped; unavailable roots are not treated as deleted. At 177,000 records, a complete pass takes roughly five hours plus I/O time. Configure `Luma:Indexing:SourceVerificationIntervalSeconds` to change the interval. Explicit scans discover additions, replacements and restored paths and reconcile deletions regardless of this setting. Normal browsing remains SQLite/cache-only.

## Stage 8 metadata stage

Initial indexing and rescans expose **do not import tags**, **tags embedded in media**, and **embedded tags plus adjacent XMP sidecars**. These choices affect tag import only; indexing, technical metadata, thumbnails, video posters and on-demand previews are unchanged. Embedded tags are the default; the library retains the choice for demand/startup/automatic scans, and Settings → Libraries shows and changes it without starting work. A new library can instead be set up to index folders only as they are opened. Opening an already indexed folder queues a direct-only tag import for media no import has attempted yet, when the library's mode imports tags. Discovery and metadata queue creation are atomic but extraction is asynchronous after discovery. Restart retains per-file checkpoints/counters and resumes after the durable ID checkpoint; only unfinished selected files are retried. Tags, fingerprint and checkpoint commit together. Automatic passes compare indexed source revision and source/XMP size/mtime (including missing sidecars); manual imports bypass the revision skip. Changed sources during extraction do not get a successful revision. The existing keyword extraction scope is unchanged; this stage imports tags rather than unrelated camera properties.

Cache and metadata workers share ProcessingWorkers as their aggregate decoder limit. Metadata waits behind pending viewport preparation and yields between file transactions. An already running child may finish within its bounded deadline. Browse reads continue through WAL using SQLite/generated cache only. Global tasks combine traversal, cache and metadata stages without treating discovery completion as completed preview generation.

## Work left behind by a restart

A scan discovers media and queues a processing job per file, stamped with the scan
that found it. The processing worker claims only jobs whose scan is `running` or
`completed`, so a job whose scan ended in any other state is invisible to every
worker.

That is deliberate — work belonging to a scan the person stopped should not carry
on — but it makes the scan's terminal state responsible for the jobs it leaves
behind. Stopping or failing a scan parks its pending jobs as `waiting`
(`FinishFailedAsync`); cancelling one mid-flight parks the job the same way
(`MonitorScanAsync`); and a restart, which marks a running scan `interrupted`,
must do it too (`IndexingSetup.InitializeAsync`).

Missing that last one strands the jobs: they stay `pending`, so they count as
outstanding in the queue and in the background jobs list, but no worker will ever
claim them. They are not self-healing either, because a job row is only rewritten
when a scan re-persists its media row, which an ordinary rescan skips for files
that have not changed. One install carried 7,663 such jobs, unchanged across days,
with the workers spinning over them. Migration 0023 parks jobs already stranded
this way, including those orphaned by a cancelled or failed scan.

`waiting` is the right home for deferred work: showing an item adopts its own job,
and a scan that rediscovers the media promotes the rest back to `pending`.


Pulling down inside a Gallery folder explicitly requests a shallow scan through
`POST /api/folders/{id}/scans` with `shallow: true` and `prioritize: true`,
using that library’s saved tag-import mode. This works with refresh-on-open
disabled. A library root stays a single-directory scan; existing covering scans
are prioritized instead of duplicated. Background scan checkpoints update the
view as discovery finishes. Search and other unscoped views only reload their
indexed results, as does the separate Refresh collection menu action.

After a successful traversal, missing child folders and their descendants are hidden from browsing while retaining their IDs and metadata. A shallow refresh detects removal of immediate child folders without walking their old contents; folders elsewhere stay untouched. Rediscovered folders keep their identity. Failed or interrupted scans never reconcile missing folders.

### Short folder refresh transactions

Refresh-on-open reads the stored folder row and probes its directory timestamp before taking any write transaction. An unchanged folder with no missing processing or metadata work returns without acquiring SQLite's writer lock. Admission rechecks the folder after the probe so a concurrent rename is retried. Slow USB/network timestamp reads therefore cannot hold the database writer. Scan completion and file-operation parent timestamp observations also happen before their write transactions.

Shallow reconciliation seeks `Media` by `FolderId` using `IX_Media_Folder`. It covers the selected directory plus the known descendants of missing immediate children, rather than rechecking unrelated media/missing folders/processing jobs across the library. Recursive and full-library scans retain their respective scopes. Idle file-operation polls use a read-only existence check, yield to foreground requests before claiming actual work, and treat transient writer contention as waiting.

Folder modified ordering uses the latest observed directory time or committed Luma activity. Renaming/moving a folder updates the folder and affected ancestors; content uploads, moves, renames, copies and deletions update affected parents and ancestors. Copies do not modify the source folder; purging an already recycled item does not modify its old public parent. Source checkpoints remain separate, so a later scan cannot erase a move/rename timestamp. Migration 37 repairs stored checkpoint dates and reconstructs known directory move/restore activity from immutable operation snapshots. All browse ordering remains database-only and uses the existing modified-date index.

## Panels discovery

Panels uses the same per-library watcher/manual/periodic policy, debounce and file
stability wait as Gallery. The existing watcher atomically persists a separate
`ComicDirtyFolders` hint before Gallery consumes its own hint. Panels' single
worker turns these into durable `ComicJobs`; changes arriving during an active
job remain pending. Events are clipped to configured comic sources, including
sources excluded from Gallery or absent from Gallery's folder index. Periodic
comic passes have per-source timestamps independent of Gallery's periodic pass.

The bookshelf issues a separate `POST /api/panels/refresh` for its saved source
folders, or the visited folder. With Refresh on open enabled this probes one
directory timestamp outside a write transaction. A changed/unindexed folder gets
shallow discovery; only new/uncheckpointed child folders expand recursively.
Browse GETs, pagination, search and covers remain database/cache-only. Existing
folders have their own timestamp checkpoints, so missed events in deeper folders
are caught when those folders are opened. Watcher/periodic limitations are the
same as Gallery; saving locations and scanning remains a full reconciliation.

Automatic jobs compare archive/PDF size and mtime before inspection, reusing
unchanged pages/covers. Image folders additionally fingerprint bounded page and
ComicInfo filename/size/mtime metadata (not content) to invalidate in-place image
edits without depending on the folder timestamp. Manual discovery still inspects
sources. Replacements retain comic IDs, tags and reading progress, advancing the
cache revision. Successful discovery reconciles missing books within its scope,
including descendants of removed immediate folders; failed/cancelled/inaccessible
traversals never reconcile missing entries. Removed books retain metadata and
progress and recover the same identity when the path reappears. Interrupted jobs
resume after restart; durable dirty hints wait behind active comic/file jobs.

## Storage analysis

StorageTotals records direct bytes by folder and kind. SQLite triggers maintain the counters for discovery and file operations. The storage query joins visible folders through FolderAncestry to assign each descendant to one root child. Files directly in the library root have their own bucket. After upgrading, a successful full scan marks coverage of unsupported files complete. The count represents logical bytes and includes separate directory entries for hard links.

The duplicate scan runs only on request. The server advances the media ID cursor in bounded pages of uncached candidates with nonzero sizes shared by other visible media. Leaving Storage or closing the browser does not cancel the job. Interrupted jobs can be queued again in Background jobs. One reader streams XXH3-128 digests into StorageHashes. A digest is reusable only for its source revision. Group queries use the index, including after cancellation.

The file worker reserves the retained path against conflicting operations and compares both files byte for byte before staging a removal. Existing write permissions, recovery and recycle rules apply. Recycle bin contents can still occupy disk space.
