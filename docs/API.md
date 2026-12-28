# HTTP API contract

Gate 7 implements status, indexing/scans, library/folder navigation, media queries/detail/neighbors/cache/original streaming, tags/preferences, custom folder/library covers, cached random image content, Collections tag pages, and metadata jobs. Development OpenAPI and generated `contracts/luma.json` describe implemented HTTP shapes. Same-origin JSON uses camelCase, UTC ISO 8601 timestamps, integer IDs within JavaScript's safe range, and no source paths except the explicit dislike export.

## Foundation and errors

`GET /api/status` returns 200 `{ "status": "ready", "schemaVersion": 11, "version": "1.0.6" }` after a successful SQLite query. `version` is the running build's release, which a browser tab compares with its own to offer a refresh after the server is updated; it never changes what the API accepts or returns. Database failure returns 503 `database_unavailable`. Migration failure prevents startup. No root scan or source access is performed.

Errors use `application/problem+json`: `{ "type": "about:blank", "title": "...", "status": 400, "code": "invalid_request", "traceId": "..." }`. Optional `errors` maps field names to message arrays. Never return stack traces, SQL, absolute paths or exception messages. Codes: 400 `invalid_request`/`invalid_cursor`, 404 `not_found`, 409 `conflict`, 413 `request_too_large`, 429 `rate_limited`, 503 `database_unavailable`/`cache_unavailable`, 500 `internal_error`. A future explicit expired cursor returns 410 `cursor_expired`. Unsupported methods return 405 `method_not_allowed`. Unknown API routes remain JSON 404, never the frontend shell.

## Shared media query (stages 4–7)

`GET /api/media` returns `{ items, nextCursor, previousCursor }`. Default page size 60, maximum 200, minimum 1; invalid limits return 400. Do not return an implicit total count. Summary fields: id, fileName, mediaType, dimensions, durationMs, effectiveDate, preference, availability and versioned cache URLs/status. Tags on a page use one batched query, never N+1.

All predicates combine with AND, except alternatives within a repeated field. Unknown parameters/enums and contradictory ranges return 400. Empty filters are omitted. Normalize searchable text to NFC/invariant uppercase like tag keys; literal `%` and `_` are escaped. Parameters:

| Parameter | Meaning |
| --- | --- |
| libraryId, folderId | Optional root/folder ID; folder must belong to specified root |
| folders | Repeat up to 50 positive folder IDs to include files from any of them. Omit folderId when using folders. libraryId still limits results. |
| fileId | Match a single indexed file by ID, even when names repeat. Other filters still apply. |
| recursive | Include descendants of each selected folder. Defaults to false. Overlapping folders return each match once before grouping. |
| q | Whitespace-separated partial words, maximum 200 characters. Every word must occur in the normalized filename, root-relative path or assigned tags, in any order; punctuation remains literal. No typo correction |
| path | Literal substring of stored root-relative path, never a source read |
| startsWith, endsWith | Literal filename prefix/suffix, maximum 200 characters |
| tag | Repeated normalized tag names, at most 50; unknown tag means empty result |
| tagMode | all (default) or any; applies only to tag predicates |
| tagged | true/false; false with tag values is invalid |
| mediaType | image/video/gif/motion; omitted means everything. GIFs are indexed as images, so `image` includes them; `gif` selects `.gif` only and `motion` selects videos plus GIFs (the Reels default) |
| extension | Repeated lowercase extension without dot, at most 20 |
| dateFrom, dateTo | Inclusive start/exclusive end UTC, over effectiveDate |
| minSizeBytes, maxSizeBytes | Inclusive nonnegative byte bounds |
| orientation | landscape/portrait/square; exact stored width/height comparison |
| minWidth, width, minHeight, height | Inclusive minimum/exact positive dimensions; unknown dimensions do not match |
| minAspectRatio, maxAspectRatio | Inclusive positive finite bounds over width/height; unknown dimensions excluded |
| preference | neutral/liked/disliked; omitted means all |
| availability | present (default)/missing/all; root unavailability does not itself mark files missing |
| sort, order | modified (default), captured, name, type, size, shuffle; asc/desc (default desc) |
| seed | Required for repeatable shuffle; server supplies one if absent and returns it with query state |
| groupBy | none/folder/date/type/tag; presentation headers within paginated results, no full-result materialization |

`effectiveDate = capturedAt ?? modifiedAt ?? indexedAt`, persisted on indexing. The captured sort and date filter use effectiveDate; modified uses `modifiedAt ?? indexedAt`. Group date means UTC day of effectiveDate. Grouping orders group keys ascending and applies the chosen sort direction and ID tie-breaker within each group; folder grouping uses folder ID, type grouping image before video, tag grouping tag name then tag ID. Tag grouping traverses one group per tag that has a matching item, listing a multi-tag item once under each of its tags and leaving untagged items out; its cursor tuple carries the tag ID of the group being read. Unknown dimensions and metadata sort last where applicable. String ordering is normalized binary ordering; ties always use ID in the chosen direction. Group headers may repeat across page boundaries and clients merge adjacent identical headers.

Opaque base64url cursors encode a versioned payload signed with a persisted server key: canonical filter/sort/group fingerprint, seed, direction, last composite sort tuple and ID. Limits and direction may change, filters/order may not. Bad encoding/signature/fingerprint returns 400. No offset pagination. Previous page uses the inverse seek/order and reverses the returned page. Cursors are not snapshots: concurrent inserts before a cursor are seen after refresh; edits to ordering/filter fields can cause omission/repetition. Clients deduplicate IDs; a refreshed query restarts traversal. Fixed datasets must traverse without gaps or duplicates. Signing-key reset invalidates existing cursors.

## Query and index candidates

All tables/indexes below are introduced with the owning feature's migration and checked with `EXPLAIN QUERY PLAN` on 120k and 1m fixtures. Use parameterized SQL; allowlist order clauses.

| Query | Candidate strategy |
| --- | --- |
| modified/captured/name/type/size | Persist non-null sort keys; B-tree `(availability, key, id)`, root/folder-scoped `(rootId, availability, key, id)`/`(folderId, availability, key, id)` only for measured common sorts. Seek `(key,id) >/< (@key,@id)`; no OFFSET |
| folders/recursive | `(parentId,id)` folder index; ancestry `(ancestorId,descendantId)` joins indexed `(folderId,id)` media |
| tags all/any, tagged | `(tagId,mediaId)` semi-joins or grouped matching IDs with count = tag count; `(mediaId,tagId)` EXISTS/NOT EXISTS |
| keyword/path/endsWith | FTS5 trigram candidate index for substrings of 3+ characters, then exact literal verification; reversed normalized filename B-tree for suffix. Short substrings scan narrowed SQL candidates, bounded by query deadline |
| startsWith/name | Binary normalized key range, with escaped literal prefix verification |
| library/type/extension/preference | Equality predicates, measured leading equality + sort composites; extension/type/preference each have ID lookup indexes |
| dates/size/dimensions/aspect/orientation | Persist effective date, aspect ratio and orientation; range B-trees for selective candidate IDs, intersect with query, residual predicates for combinations. Avoid an index for every combination |
| grouping | Persist date-day key; `(groupKey,sortKey,id)` for measured combinations. Rare combinations may sort the narrowed SQLite result under deadline; benchmark before release. Tag groups walk `Tags` in normalized-name order, one `(tagId,mediaId)` EXISTS per candidate tag, and read each group's media through that same semi-join |
| shuffle | Persist a uniformly generated 63-bit random key and `(availability,randomKey,id)` index. Seed maps to a pivot; seek from pivot then wrap once, cursor records segment/key/ID. Seed rotates a fixed random permutation, not an independent permutation; filters apply before page limit. Grouping + shuffle rotates within each group |
| random image | Same filtered random-key pivot with wrap, LIMIT 1, cache-ready images only. Unequal key gaps create selection bias: acceptable for decoration, not statistical sampling. No `ORDER BY random()` over a full result |

Media queries run until they complete or the caller cancels the request. Cancellation interrupts SQLite promptly. Query plans and indexes must keep common requests within the performance budgets; the API does not turn slower valid requests into `503 query_timeout` responses.

## Remaining endpoint behavior

| Endpoint | Behavior / stage |
| --- | --- |
| GET /api/libraries; GET /api/folders?parentId=… | ID/name/root availability and paginated direct folders, max 200, SQLite only; stage 4 |
| POST /api/libraries/{id}/scans; GET /api/scans/{id}; POST /api/scans/{id}/cancel | Start 202 with Location; inspect counters/failures; idempotent cancel 202, conflict if active scan exists; stage 3 |
| GET /api/media/{id} | Metadata detail, 404 unknown; no filesystem access; stage 4 |
| GET /api/media/{id}/cache/{revision}/{variant} | Generated content, ETag/304; see MEDIA-CACHE.md; stage 4 |
| GET /api/media/{id}/original | Explicit original download/stream; single range 206, unsatisfiable 416, unavailable source 503 `source_unavailable`; stage 6 |
| GET /api/tags?prefix=… | Bounded autocomplete; stage 5 |
| POST /api/media/priority | `{ids}`, 1–200 distinct positive IDs in display order, 204; see MEDIA-CACHE.md; stage 6 |
| POST /api/tags | Create or return existing normalized tag, 201 new/200 existing; stage 5 |
| PUT /api/tags/{id} | `{name}` renames, or merges into an existing same-key tag; 200 with the resulting tag, 404 unknown; Gate 7 feedback |
| DELETE /api/tags/{id} | Removes the tag and every assignment; 204, 404 unknown; Gate 7 feedback |
| POST /api/media/tags | Atomic bulk `{mediaIds, addTagIds, removeTagIds}`, 204; limits in TAGGING.md; stage 5 |
| PUT /api/media/{id}/preference | `{preference}` neutral/liked/disliked; 204; stage 5 |
| PUT /api/folders/{id}/hidden; GET /api/folders/hidden | `{hidden}` hides or shows a non-root folder and its descendants (204; root 400; unknown 404). Lists hidden folders with library name and relative path (max 500) |
| PUT /api/folders/{id}/cover | `{mediaId}` or null for default; must be present descendant in same root; 204; stage 7 |
| GET /api/random | Same filters, forces images; conflicting video filter 400; returns cached preview content, no match 404, cache pressure 503; no-store; stage 7 |
| POST /api/exports/dislikes; POST /api/exports/xmp; POST /api/imports/tags | Explicit bounded jobs, 202 with Location; inspect via GET /api/jobs/{id}, download finished exports via GET /api/jobs/{id}/content; stage 7 |

`POST /api/imports/tags` accepts either an explicit `mediaIds` selection (1–500) or, with `mediaIds` omitted, a `query` scoping every present item to import — unbounded in count, walked one item at a time; see TAGGING.md.

Default covers select the first cache-ready descendant using modified-descending order; stale custom covers fall back without reading originals. Covers refer to IDs and retain preference when a source is temporarily unavailable.

Mutation JSON is limited to 64 KiB except streamed import/export jobs; invalid bodies return common 400/413. No request accepts an arbitrary source path for streaming. Library paths are private local configuration. Export retention defaults to 24 hours and counts against a separate 1 GiB job quota; jobs fail visibly on quota exhaustion. Only implemented endpoints are generated into frontend contracts.

## Stage 3 indexing administration

`GET /api/indexing` returns `{ libraries, cachePressure, cacheBytes, discoveryWorkers, processingWorkers, imageWorkers, videoWorkers, queueCapacity }`. Each library has `id`, `name`, `availability` (`unknown|available|unavailable`) and nullable `latestScanId`. It reads SQLite/configuration only; it does not inspect source roots.

`GET /api/settings/source-verification` returns `{ "enabled": false }`. `PUT /api/settings/source-verification` accepts the same shape and persists the server-wide preference. The setting defaults to disabled. Enabling it allows the bounded source-presence worker to check known paths between scans; disabling it prevents those batches from querying SQLite or touching source paths. Explicit scans continue to reconcile missing media.

`POST /api/libraries/{id}/scans` accepts `{ "force": false, "retryFailures": false }` (both fields optional; an empty JSON object is valid). It returns 202 `{ "id": scanId }` with `Location: /api/scans/{scanId}`; an unknown/disabled library returns 404 and an existing queued/running traversal returns 409.

`GET /api/scans/{id}?afterFailureId=0` returns the ID, library ID, traversal state, discovered/skipped counts, start/finish timestamps, nullable traversal `failureCode`, processing counts (`pending`, `processing`, `ready`, `failed`), `failures` and nullable `nextFailureId`. States are `queued|running|completed|cancelled|interrupted|failed`. `completed` describes a successful traversal; processing may continue. Pending includes jobs waiting for the next scan/source availability. Processing counts describe jobs currently associated with that scan; later scans can adopt unchanged work. Failure history remains attached to the scan that recorded it.

Failure entries contain `{ id, mediaId, code, occurredAt }`, at most 100 per response. Pass `nextFailureId` as `afterFailureId` to continue; no offsets or implicit unbounded history. A negative value returns 400. Unknown scan IDs return 404.

`POST /api/scans/{id}/cancel` returns 202 `{ "id": scanId }` with Location, including repeated cancellation. It stops traversal and outstanding processing. If traversal already succeeded, cancellation does not undo its completed reconciliation; otherwise unseen rows are not marked missing. A finished scan with no outstanding work is a no-op; unknown IDs return 404.

Failure codes include `source_unavailable`, `source_changed`, `invalid_media`, `dimensions_exceeded`, `memory_limit`, `invalid_generated_media`, `tool_unavailable`, `tool_output_exceeded`, `cache_io`, `processing_timeout`, `database_busy`, `indexing_failed` and `interrupted`. `cache_pressure` pauses a job and appears in administrative status without exposing a file path. Stage 3 introduced these administration endpoints; subsequent stages add the remaining endpoints above.

## Stage 6 original access

`GET /api/media/{id}/original` is implemented as explicit source access, separate from indexed browse/detail/cache requests. Inline streaming is the default; optional `download=true` uses attachment disposition with the indexed filename. The server validates the stored relative path against the configured enabled library root and rejects links and paths outside it. Single-byte-range requests return 206; unsatisfiable ranges return 416. Open-ended streaming ranges (`bytes=N-`) are answered with at most 8 MiB so abandoned requests end promptly and connections are reused; media elements request the next chunk themselves. Downloads (`download=true`) are never chunked. Responses carry a strong `ETag`, `Last-Modified` and `Cache-Control: private, max-age=86400`, so browsers revalidate (304) and reuse cached byte ranges across seeks and preloaded reels. ASP.NET Core handles range processing without buffering the whole original. Unknown/disabled records return 404; missing/unreadable source files return 503 `source_unavailable` using the common error contract. Cancellation flows through database lookup and HTTP streaming. Files are opened read-only; there is no decoding or transcoding.

Unsupported browser codecs: copy the absolute original stream URL from the viewer, then paste it into an external player's network-stream command (for example VLC's Open Network Stream). The player must be able to reach this server. The browser can also explicitly open or download the original. There is no server-side player launch or codec conversion.

## Gate 7 implementation details

Media summaries include nullable `groupKey` and `groupLabel`. Clients merge adjacent equal keys across page boundaries. Date grouping uses the stored UTC effective-date day; type grouping puts images before videos; tag grouping uses `tag:{id}` keys with the tag name as the label. Sort direction applies within each group. Name sorting uses normalized binary keys; captured sorting uses effective date with its documented fallback.

Shuffle seeks ascending random key from a seed-derived pivot and wraps once, including within each group. `order` does not change that permutation. `MediaPage.seed` returns the server-generated seed when absent: send it on subsequent page/neighbor requests. Changed seeds, filters, sorts or grouping invalidate cursors. No query uses full-result random sorting. UI reshuffle creates a new seed.

`GET /api/collections/tags?cursor=...` returns `{ items, nextCursor, previousCursor }`, at most 50 tags in stable creation-ID order with opaque forward/backward cursors. Prefix autocomplete remains separate.

`PUT /api/folders/{id}/cover` accepts `{ "mediaId": 123 }` or `{ "mediaId": null }` to reset. A library uses its `rootFolderId`; no duplicated library cover state is stored. Selection must be a present descendant in the same library. Unknown folders are 404; invalid selections 400. Stale cache revisions, moved/missing selections fall back to automatic. Eligible cached selections survive temporarily unavailable sources. Selection never processes originals.

`GET /api/random` returns generated JPEG preview content with `Cache-Control: no-store`. Shared predicates apply; images are forced. Video-only or cursor requests are 400, no matching indexed image is 404, and matches with no ready preview are 503 `cache_unavailable`. Physical cache loss returns 503 and queues recovery. It returns content directly, never original data, JSON descriptors or redirects. Random-key gap bias is acceptable for decoration.

Metadata POST bodies are `{ "mediaIds": [123], "query": { "libraryId": 1 }, "includeSidecars": true }`. All fields are optional. IDs are deduplicated and capped at 500; unknown references are 404 and invalid selections/cursors 400. Imports act on the explicit selection or every matching present item when IDs are omitted. The folder import UI sends only library/folder scope, without gallery filters or IDs, to import all direct indexed photos and videos. Exports without IDs stream all matching records in 100-row ID batches; sort/group/page limit do not restrict the export set. Dislike exports force disliked preference and all availability states, including missing records.

`POST /api/imports/tags`, `/api/exports/xmp`, `/api/exports/dislikes` return 202 `{ "id": jobId }` and `Location: /api/jobs/{id}`. A single in-process worker drains a durable SQLite queue of at most 16 active jobs; a full queue is 429. `GET /api/jobs/{id}?afterMediaId=...` returns kind/state/timestamps, processed/failed counts, failure code/content URL and at most 100 per-item import results; continue with `nextMediaId`. States: queued/running/completed/cancelled/failed/expired. Completed imports may have findings; inspect counts and item codes. Resubmit the selected IDs to retry idempotently.

Imports recognize image XMP `dc:subject`, EXIF `XPKeywords`, and video format/stream `keywords`/`subject`. Optional adjacent `original.ext.xmp` and `original.xmp` files are both unioned. Paths remain server-controlled and root/link checked. Image metadata identification runs in a cancellable child with a 128 MiB managed heap cap and a 32 MiB decoder allocation cap; no pixel decoding is needed. Each item has a 30-second deadline. XMP/tool output is capped at 4 MiB; video probes use one thread, a fixed demuxer and local protocols. Existing tag spelling and assignments survive; valid union merging is atomic and enforces 100 tags/item. Findings include invalid_tags, invalid_metadata, source_unavailable and metadata_timeout.

Export `snapshotAt` identifies a SQLite read snapshot established at processing start, not enqueue time. All media/tag batches use it; later edits require a new export. XMP ZIPs contain media-ID `.xmp` files, `paths.jsonl` (media/library IDs, relative paths and sidecar names), and `MERGE-INSTRUCTIONS.txt`. Only explicit disliked JSON Lines downloads contain absolute configured source paths and availability; reconstructing them never stats originals.

`GET /api/jobs/{id}/content` streams completed exports as attachments. Downloads expire after 24 hours and share a separate 1 GiB quota, checked against uncompressed output and final archive bytes. Quota exhaustion is visible as `job_quota_exceeded`; missing/unfinished/expired downloads are 404. Queued jobs survive restart. Running exports fail as `interrupted` and partial files are discarded. Running imports return to the queue and resume from durable per-file checkpoints with their counts retained. These operations never rewrite embedded metadata, write adjacent source sidecars or delete originals.

## Hidden folders

`Folders.Hidden` (migration 0012) marks a folder the person chose to hide. Every shared media query appends `m.FolderId NOT IN (hidden descendants)`, a non-correlated subquery over the partial index `IX_Folders_Hidden`, so gallery, search, Reels, slideshows, neighbors, random images, exports by filter and automatic covers all exclude the subtree; folder listings omit hidden children. Library scans still see the hidden directory entry but do not descend into it, and completed scans never reconcile hidden media as missing, so showing a folder again is immediate and the next scan refreshes it. Hiding moves pending preparation for the subtree to `waiting`; showing it needs no requeue because visible-item priority adopts waiting work. Nothing on disk is changed or deleted.

## Stage 8 additions (v1.0.2)

`POST /api/libraries/{id}/scans` additionally accepts `metadataMode: none|embedded|xmp` (default embedded). The selected mode is retained for subsequent folder-demand/startup scans. Scan enqueue and metadata-stage enqueue commit together; a full metadata queue returns 429 and rolls back the start. Index-only scans create no metadata job. The metadata worker waits until discovery for the library finishes, then works outside indexing transactions. Startup/recovery scans get a deduplicated durable stage. Metadata stages share the configured aggregate processing semaphore with cache workers and wait behind pending viewport-priority preparation.

Imports now include `found`, `updated`, and `skipped` file counts in job status. `processed` counts checkpointed attempts; `found` counts files with recognized keyword metadata; `updated` counts files gaining tag assignments; `skipped` counts unchanged automatic sources or successful attempts without new assignments. Findings/failures use `failed`, including invalid tags that may still merge valid assignments. These counts can overlap (found is not an outcome); they do not promise that every processed file was updated. Successful item codes include imported, no_metadata, unchanged; source_changed reports a source/XMP mutation during extraction and leaves its revision unfinished for a later import. Manual requests force extraction and can repair removed assignments. Internal automatic requests use `automatic: true` and a nullable scanId. Per-item tags, revision, checkpoint and counters commit atomically. Query imports resume after lastMediaId; selected imports skip existing checkpoints. Automatic revision keys combine indexed source revision, size/mtime and optional adjacent XMP sizes/mtimes, including additions/removals. No fingerprint is refreshed after a failed extraction.

`GET /api/tasks` returns at most 100 recent metadata and scan operations with string ID, kind, state, creation time, scope label, processed/failed/pending counts. Scan traversal completion remains distinct from cache preparation: a completed traversal with pending cache work is reported as running in this task view. Partial import findings appear in failure counts. This read uses only SQLite.

`groupBy=tag` groups `/api/media` results under their tags like every other grouping: one header per tag that has a matching item, in tag-name order, with the group's media following it and a multi-tag item repeated under each of its tags. Because an item can repeat, clients deduplicate by group key and ID together rather than by ID alone. Neighbors place an item in the first of its tags; an untagged item has no neighbors under this grouping. `GET /api/collections/tag-groups` remains available for listing the tags themselves: it accepts shared media filters plus optional nonnegative afterId, returning up to 50 `{id,name}` tags and nullable nextId, each with at least one matching media item. The additive `collectionTag` exact-tag filter narrows results to one tag; it is ANDed with the original predicate, including any/all selected-tag matching.

`GET /api/media/{id}/progress` returns `{mediaId,positionSeconds,durationSeconds,watchedSeconds,state,updatedAt}`, with unwatched defaults for a video without saved progress. Non-video/unknown records return 404. `PUT` accepts finite nonnegative positionSeconds (at most duration), positive durationSeconds, and watchedSeconds as a playback-time increment from 0 to 30 seconds; invalid ranges return 400. In progress requires at least min(5 seconds, 20% duration) of actual playback. Completion requires position >=95% and accumulated playback >=min(30 seconds, 80% duration). Once completed, replaying does not remove completion. Progress is instance-wide since Luma has no per-user account model. The last committed position wins across devices. Media summaries include nullable watchProgress through one bounded batch query. Clients save about every ten seconds and on pause/ended/exit, excluding seeking and buffering time; abrupt process loss can lose the last interval. Seeking alone does not add watch time. Normal viewers offer resume/start-over; Reels shares progress recording without interrupting navigation with a prompt.

The UI stores the open media ID as `media` and Reels presentation as `view=reels` in its browser URL, separately from API query filters. Refresh restores the item and visible query scope. These presentation parameters are never sent to media APIs.

`POST /api/tasks/{id}/cancel` cancels a queued/running operation (`scan-{number}` or `metadata-{number}`). Scan cancellation also cancels its unfinished metadata stage. Prepared previews and imported tags are retained. `POST /api/tasks/{id}/queue` explicitly queues a terminal operation again; active/stopping operations (including a worker still winding down the old one) return 409 and a full metadata queue returns 429. Queue again always creates a new task ID and dismisses the old record, which stays terminal: a worker still stopping the old ID can never advance or finish the new one. Scan requeue preserves its folder, metadata mode and scan options. Cancellation reaches the running worker through its cancellation token and survives restart; it does not automatically restart work. Terminal tasks (completed, cancelled, failed, interrupted, expired) accept no further progress: workers write progress only while their task is running, and a scan's in-flight batch rolls back once its scan has stopped. Metadata exports stopped by a restart are listed as `interrupted`; a stopped scan reports no pending previews.

`POST /api/tasks/{id}/clear` returns 204 and dismisses one terminal task, 409 while it is active, and 404 when unknown.

`POST /api/folders/{id}/scans` accepts `StartScanRequest` and rescans a folder and everything beneath it (a library's root folder: a full library scan). It returns 202 with `ScanAccepted`, 400 for an unknown metadata mode, 404 for an unknown folder or disabled library, and 409 while another scan of the library is queued or running. With `prioritize: true` — what pulling down in a Gallery folder sends — a queued or running scan that already covers the folder (a library scan, that folder's own scan, or a recursive scan of an ancestor) is joined instead: the folder is moved to the front of that scan's discovery, its previews are prepared first, and the response is 202 with the running scan's ID. Anything the running scan will not reach still returns 409, as does a request that does not ask to prioritize. With `shallow: true` — also what pulling down in a Gallery folder sends — the scan reads that one directory and nothing below it, and a library root stays a folder scan instead of becoming a library scan; its tag import and its missing-media reconciliation cover the same single folder. Recursive folder scans (migration 0017, `Scans.Recursive`) reconcile missing media only inside the folder's subtree. Folder-demand indexing (`POST /api/folders/{id}/index`) stays direct-only.

`GET /api/libraries` includes each library's `metadataMode`. `PUT /api/libraries/{id}/metadata-mode` with `{ "metadataMode": "none|embedded|xmp" }` changes it without starting any work: 204, 400 for an unknown mode, 404 for an unknown or disabled library. Scans that start through `POST /api/libraries/{id}/scans` or `POST /api/folders/{id}/scans` still store their mode on the library, as before.

`POST /api/libraries/{id}/root` records a never-scanned library's root folder so it can be browsed without a full scan, and returns 200 `{ "folderId": … }` (the existing root when there is one; 404 for an unknown or disabled library). It starts no work: each folder, the root included, is then indexed direct-only by `POST /api/folders/{id}/index` when first opened.

When `POST /api/folders/{id}/index` finds the folder already indexed (204) and the library's mode is not `none`, it also queues a direct-only automatic tag import for the folder if any present media directly inside has never been attempted by an import with at least the library's sidecar setting (no `MetadataRevisions` row and no `MetadataJobItems` row from such an import; migration 0019 indexes `MetadataJobItems(MediaId)` for this check). It queues nothing when a queued/running import already covers the folder, and skips silently when the metadata queue is full instead of returning 429. This fills in tags for folders indexed while the library imported none, or whose scan's metadata stage was cancelled.

`GET /api/search/suggestions?q=&limit=` (limit 1–20, default 8) returns `[{kind,label,id,detail,libraryId}]`: up to four `tag` completions by prefix on the tag key (only tags that label media), up to three `folder` completions (prefix on `IX_Folders_Name`, then from three characters substring over at most 200 `FolderSearch` trigram candidates; `detail` is the library and parent path, `libraryId` is set; library roots and hidden folders are excluded), then `file` completions by indexed name prefix and, from three characters, by name substring over at most 200 trigram-index candidates. `detail` is a file's folder path. Suggestions use the media query filters, including folder scope and availability. Typing replaces any exact file selection. Hidden folders are excluded. An empty `q` normally returns `[]`. A query longer than 200 characters or a limit outside the allowed range returns 400.

Use `foldersOnly=true` for the folder picker. It accepts an empty search, respects `libraryId` and excludes folders already listed in `folders`. It can suggest folders outside the current search.

`GET /api/search/selection?folders=12&folders=18&fileId=34` resolves selected IDs in a single indexed lookup. Folder labels include the library and relative path. File labels use the file name and include the full library-relative location in `detail`. Both parameters are optional. Hidden folders and disabled libraries are excluded. Neither search endpoint reads the original files.

Every mutating API request is an interactive write. Background workers (indexing, preview publishing, metadata jobs, presence checks) keep each write transaction short, do file and metadata work outside it, and defer their next transaction while an interactive write is waiting. An interactive write that still finds the database locked is retried with short bounded backoff (50/150/400 ms) before the 503 `database_busy` problem is returned; the web client retries that response twice more before showing an error.

`GET /api/folders` includes covers by default. Pass `covers=false` to skip thumbnail selection while retaining the same folder IDs, visibility, manual cover flags, order and cursors. Gallery uses this for navigation and loads covers separately.

Folder sorting: `GET /api/folders` accepts optional `sort=id|name` and `order=asc|desc`.
Omitting both retains the existing ID-ascending API contract. `sort=modified` (migration 0018) orders by the directory's own modified time, which scans record from the traversal that already lists each directory (no extra file access). Folders not yet rescanned carry the newest direct file's time instead, and 0 when that is unknown. Name sorting now uses a stored natural sort key (`SortKey`: case and accent insensitive, digit runs by value) on `IX_Folders_Parent_Sort`; modified sorting uses `IX_Folders_Parent_Modified`. Name cursors issued before migration 0018 are rejected with `invalid_cursor`. The UI requests `modified` for the date sorts (modified, captured) and `name` for every other media sort. Name sorting uses SQLite
NOCASE over sibling paths with an ID tie-breaker and an indexed composite cursor; no
original-directory stats or enumeration occurs. Cursors bind parent, sort and direction;
changing those invalidates the cursor. The UI requests name sorting and shares the
visible sort direction (default descending) with media. Date, type, size and shuffle
remain media-only sorts; folder timestamps and recursive folder sizes are not stored.
Migration 0014 adds the parent/visibility/name/ID index.

`POST /api/tasks/clear-finished` returns 204 and dismisses every terminal task:
completed/cancelled/failed/interrupted/expired metadata operations and
completed/cancelled/failed/interrupted scans. Active scans and completed traversals still
preparing previews remain visible. Dismissal persists in SQLite (migration 0015), without
deleting scan dependencies, imported tags, checkpoints or export downloads.

Queueing a task also dismisses finished tasks beyond the ten most recent of its kind
(migration 0021), so the queue cannot grow without bound between manual clears. Active
tasks, completed traversals still preparing previews, and the underlying scan and job rows
are never touched.

## Opt-in SRT captions (2.0)

`POST /api/media/{id}/captions` discovers same-folder/same-basename `.srt` (or `.SRT`)
and embedded SubRip tracks only after the viewer turns CC on. It returns
`CaptionList { sourceKey, tracks: [{ id, label, language, kind }], warning }`.
This explicit playback request may inspect originals and invoke ffprobe; normal
browse, detail, indexing and video requests do not discover captions. Cross-origin
requests are rejected. Caption access follows existing read/playback access and
works with a read-only media mount; administrator file-management unlock is not needed.

`GET /api/media/{id}/captions/{trackId}?key={sourceKey}` returns plain `text/vtt`
for a discovered track. It extracts only the selected embedded SRT, or reads the
matching sidecar, then strips author styling and converts timestamps to WebVTT.
Unsupported tracks are absent from discovery. The original video is not transcoded.
The source key binds the selection to indexed revision, source location/size/mtime
and sidecar size/mtime; changed sources return `409 captions_changed`.

All temporary, extracted SRT and converted VTT files live below the configured
`Luma:Indexing:CachePath/captions` directory. A separate 128 MiB/512-entry LRU bounds
caption assets and manifests; raw cached SRT can regenerate an evicted/missing VTT
without re-extraction. Cache loss triggers on-demand recovery. Source media directories
are never modified. Limits: 16 listed tracks, 4 MiB SRT input, 8 MiB VTT output,
one caption preparation at a time, shared processing slots, a 30-second deadline
and a two-second admission wait. FFmpeg output/logs and allocation sizes are bounded.
Errors leave video playback independent (`422 invalid_srt`/`captions_unavailable`,
`503 captions_busy`/`captions_unavailable`, `504 captions_timeout`). No styled
ASS/SSA, image subtitles, OCR, auto-translation or speech recognition is supported.
UTF-8 and BOM-marked UTF-16 SRT are accepted.

### Media write availability

`POST /api/files/storage-check` (administrator access) updates the in-memory
write availability of each library. `GET /api/files/capabilities` reports
`writable: false` for configured read-only libraries and libraries whose last
check failed, without probing source storage. Until the first check, configured
writability is reported for API compatibility; the web unlock flow runs the check.
A failed check rejects new file operations, upload writes and recovery mutations
with `media_not_writable` (409). A successful recheck restores availability.
The last check resets on server restart. Existing operation recovery and journals
are retained; a mount changing after a successful check can still fail an active
operation through the existing recovery flow.

## File selection and queued mutations (beta.6)

`POST /api/files/clipboard` accepts `{mediaIds: number[], folderIds: number[]}` with 1–500 total IDs and returns indexed `{libraryId, relativePath, mediaId, folderId}` entries. Selecting a folder subsumes selected descendants. Library roots are not clipboard entries. This endpoint requires file management to be enabled and applies the existing same-origin checks; it reads SQLite only.

`POST /api/files/operations` additionally accepts kind `copy`, with the same source/destination rules as `move`. Both return 202 once the intent is journaled; clients must not wait for completion before sending independent work. Queue capacity is 500 active intents per library. Conflicting source/destination subtrees return `path_busy`; folder operations during discovery, comic discovery, or unresolved evidence return `library_busy`; uploads reserve only overlapping source/destination paths. Copy/move defaults to refusing physical or retained indexed destinations. Explicit `replaceExisting: true` journals a dependent recycle operation for the old destination, preserves its metadata and identity under a reserved key, and publishes the incoming item only after that step completes. File/folder type mismatches and overlapping source/destination trees are rejected. `mkdir`, recycle, delete, restore and purge retain their existing contracts. Follow `/api/tasks` or the operation-status endpoint for completion, cancellation or recovery evidence.

Copy publishes only after a flushed private payload becomes complete staging. Partial-copy recovery rebuilds private payload from a verified source. New media receive new IDs and copied database tags; source IDs and bytes are retained. Copy/upload indexing touches only the published path. Moves, recycling and deletion reconcile existing IDs without rescanning sibling files.


`GET /api/media/{id}/neighbors` adds nullable `pageCursor`: a signed forward cursor immediately before the requested item, using the same normalized filters, ordering, grouping and shuffle seed. Passing it to `GET /api/media` starts a bounded page at that item; null means the start of the results. Gallery return restoration can also request that page's previous cursor to retain earlier context. This path uses SQLite/cache only and does not walk intervening pages or original directories.


### Upload and replacement reservations (schema 34)

Distinct upload destinations and file operations can be admitted and finalized concurrently; the mutation worker remains serialized. Overlapping paths return `path_busy`, queue saturation returns `queue_full`, and upload admission limits return `upload_capacity`. Clients can wait and retry these responses with cancellation. They are not destination-existence decisions.

`UploadRequest` accepts optional `replaceExisting: true` after user confirmation. `POST /api/files/uploads/{id}/finalize?replaceExisting=true` explicitly authorizes replacement at publication. By default, existing physical or indexed destinations return a conflict. A skipped session that already has uploaded bytes must be cancelled to release staging and reservations.

`FileOperation.ReplacementId` is the persisted dependent operation for replacement. A replacement's recycle step cannot be claimed independently or cancelled separately; cancelling an unstarted parent also cancels its queued dependent step. Older databases gain this field through migration 34. Recycled identities remain distinct from the incoming file and can be restored to an unused alternative path. Missing media IDs do not serve original content from a reused path.

### File management corrections (schema 35)

`GET /api/files/trash` excludes items already admitted for restoration or permanent deletion. Cancelling the pending operation makes the item available again. The `before` cursor accepts `CreatedAt|Id` for stable paging across identical timestamps; existing timestamp-only cursors still work. The UI queues bulk restoration/deletion in bounded batches and follows completion between items.

A missing original at file-operation admission returns `source_missing` (404), with guidance to refresh its parent. Clipboard response fields and nullable IDs retain their original contract. Successful scans hide missing folder subtrees using a retained `Folders.Missing` flag; rediscovery clears the flag without changing IDs. Ordinary browse requests remain database-only.

Completed and cancelled uploads remove only their validated, empty staging directory. An idle worker retires historical empty upload directories in pages of 16 using the terminal-session index. Active, paused, unknown and nonempty staging directories are retained.

### Pasting visible files during discovery

An item operation using an indexed `mediaId` is journaled immediately even when Gallery discovery is queued or running. The accepted move/copy appears in Background jobs; its worker waits for running discovery to release the library and executes ahead of queued scans. Folder and path-only requests retain their discovery gate because their metadata snapshots may still be growing. Recovery, path reservations and queue limits remain enforced.

Paste admission registers as a background mutation, with a visible pending state and one clipboard-wide in-flight batch across toolbar remounts. Each accepted item refreshes the task list immediately. Cancellation retains only unaccepted cut entries for retry.

### Upload foreground recovery and recycle cleanup (schema 36)

The browser keeps a single two-worker upload queue across folders and closed dialogs. Temporary network failures retry automatically on focus, visibility return, `pageshow`, reconnection and a 30-second foreground check; each attempt queries the authoritative session before sending bytes. Deliberate pauses and permanent API errors are not automatically retried. “Retry failed uploads” is available in both Upload and Background jobs. Reloaded or unreadable source files require reselection; a one-byte readability probe distinguishes an inaccessible provider file after a fetch failure without loading whole files into memory.

Choosing another batch is blocked while preparation or retained, unfinished source files remain, including paused/failed files. The prompt explains that the batch must finish or be cancelled first. This is a conservative workaround for the reported second-picker interruption; the exact browser/provider cause has not been reproduced on the affected device. Inputs retain their selection while in use and clear only before the next permitted picker opening. This does not promise background execution while the OS suspends or terminates the PWA.

Migration 36 adds a partial ID index over completed restore/purge journals. The idle worker revisits these in pages of 16, deleting only their validated empty recycle staging directories. It never enumerates the recycle tree, follows links, recursively removes leftovers, or touches unknown, live, unfinished or nonempty entries. The shared `.luma-trash` root remains available for future operations.

### PDF comics

Panels discovery accepts `.pdf` alongside comic archives and image folders.
`ComicSummary.documentUrl` is set only for PDFs. The revision-pinned
`GET /api/panels/comics/{id}/document?revision=…` endpoint streams the original PDF
with HTTP byte ranges, ETags and source-change validation. It follows the same
configured-library and safe-path rules as other comic content. It is an explicit
original viewing request; shelf listings and covers stay database/cache-only.
PDF pages are rendered by PDF.js inside the existing reader, including virtualized
continuous mode. `/pages/{page}` remains an image-page endpoint and rejects PDFs.
Encrypted PDFs and documents over 1 GiB or 5,000 pages are rejected during discovery.
Only the selected cover page is rendered and cached on the server; selecting a
new cover reuses the normal discovery task. Reading progress uses the existing API.

### Comic sorting

`GET /api/panels/comics` accepts `sort=title|added|modified` and `order=asc|desc`.
Title uses a stored natural key (case/accent folded, digit runs compared by value),
so Comic 2 precedes Comic 120. Schema 38 backfills existing titles and maintains
keys through title-edit triggers. Global and library-scoped ordering indexes
support the three sort fields. The numeric continuation cursor identifies the
last row; ordering uses its selected sort value plus ID as a stable tie-breaker.
Restart paging when changing sort or filters. Clients omitting `sort` retain the
legacy ID-descending order. Panels explicitly requests title ascending by default
and remembers the selected sort/direction on the device. Continue reading keeps
its most-recently-read order. Comic folders use natural name ordering and accept
`order=asc|desc`; date sorts apply to books, while folder names follow the selected
direction. Saved bookshelf locations also follow natural name order/direction.

### Comic folder refresh

`POST /api/panels/refresh` accepts `{ "libraryId": 1, "relativePath": "Comics/Series" }`
and returns `204`. The same-origin discovery request checks the library's saved
Refresh on open preference and probes the selected configured source folder's
mtime outside a writer transaction. A changed or uncheckpointed folder becomes a
durable shallow discovery hint; unchanged, disabled or unavailable sources are
no-ops. New child folders expand into their own subtrees. Requests coalesce and
wait behind active comic/file operations. This does not change `/panels/discover`
semantics or access originals from browse GETs. Completion appears in `/api/tasks`.

### Comic cards, search and newest books

Comic summaries now include `tags` (up to two tags, ordered by normalized name)
and `tagCount` (all assigned comic tags). The existing per-comic tags endpoint
continues to return the full list. These are SQLite-only reads in one query,
using the ComicTags primary key for each bounded preview; no per-card HTTP calls
or archive/metadata reads are involved.

Both `q` on `/api/panels/comics` and `/api/panels/suggestions` match title, author,
series or a substring of a normalized tag name. The existing `tag` parameter
remains an exact tag filter. Tag matching uses an indexed ComicTags existence
check, so books matching multiple tags still appear once.

`GET /api/panels/recently-added` returns at most ten visible comic summaries,
ordered by AddedAt descending then ID descending, including existing reading
progress. It uses the same source/availability/library restrictions as ordinary
listing and the existing added-date sort index. Rediscovery retains AddedAt.

PDF import accepts owner-restricted documents when pdfinfo can open them without
a password. A required user password, invalid page counts or damaged documents
still fail discovery. Reader canvases adapt to CSS size, device pixel ratio and
zoom, capped at eight million pixels / 6144 pixels per edge. Resize/zoom renders
are debounced, cancelled and serialized per visible page; virtual pages release
their canvases and PDF.js resources on exit.

### Duplicate scans

`POST /api/storage/duplicate-scan?libraryId=1` returns 202 and the new or already active job for that library. `GET` on the same URL returns an empty array or the latest job, even after dismissal. Processed counts candidates checked in this run, including skipped files. Use the existing task actions with `duplicate-{id}` to cancel, retry or clear. The older `POST /api/storage/scan` remains available for single-page clients.
