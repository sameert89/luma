import { MediaFileMenu } from '../files/MediaFileMenu'
import { CompatibilityBadge } from '../transcoding/CompatibilityBadge'
import { t } from '../../lib/i18n'
import { useInfiniteQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Check, Film, Heart, Images, LoaderCircle, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { CachedImage } from '../../components/ui/CachedImage'
import { Checkbox, QuietButton } from '../../components/ui/Controls'
import { tagTone } from '../../components/ui/TagTone'
import {
  errorMessage,
  isGif,
  mediaPage,
  queryString,
  request,
  type Filters,
  type Media,
  type MediaPage,
  type Neighbors,
} from './api'
import { bytes } from '../storage/chart'
import { useFolderIndexing } from './useFolderIndexing'
import { usePreviewPriority } from './usePreviewPriority'
import { pullThreshold, usePullToRefresh } from './usePullToRefresh'

const cellKey = (item: Media) => `${item.groupKey ?? ''}:${item.id}`

export function Gallery({
  filters,
  detailsView = false,
  selected,
  selecting,
  onSelect,
  onOpen,
  scrollerRef,
  leadingContent,
  scopePending = false,
  scopeError,
  restoreScrollTop = 0,
  onScrollPosition,
  locatedId,
  revealMediaId,
  onRevealComplete,
  onPullRefresh,
}: {
  filters: Filters
  detailsView?: boolean
  selected: Set<number>
  selecting: boolean
  onSelect: (id: number) => void
  onOpen: (item: Media) => void
  scrollerRef: React.RefObject<HTMLDivElement | null>
  leadingContent?: ReactNode
  scopePending?: boolean
  scopeError?: Error | null
  restoreScrollTop?: number
  onScrollPosition?: (value: number) => void
  locatedId?: number
  revealMediaId?: number | null
  onRevealComplete?: () => void
  onPullRefresh?: () => Promise<unknown> | void
}) {
  const client = useQueryClient()
  const pull = usePullToRefresh(scrollerRef, onPullRefresh)
  const query = useInfiniteQuery({
    queryKey: ['media', filters],
    queryFn: ({ pageParam, signal }) => mediaPage(filters, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: page => page.nextCursor ?? undefined,
    getPreviousPageParam: page => page.previousCursor ?? undefined,
    // Retaining the five-page window briefly is what makes returning from a child folder or
    // Reels able to restore a deep scroll position without refetching from the first cursor.
    maxPages: 5,
    gcTime: 5 * 60_000,
    retry: 1,
    refetchInterval: state =>
      revealMediaId
        ? false
        : state.state.data?.pages.some(page =>
              page.items.some(item => !['ready', 'failed'].includes(item.thumbnail.status)),
            )
          ? 3000
          : state.state.data?.pages.some(page => page.items.some(item => item.videoProbePending))
            ? 15000
            : false,
  })
  // Load the indexed page before asking the server to probe/refresh the source folder.
  // A resumed PWA must not compete with its own background indexing request.
  const indexing = useFolderIndexing(filters.folderId, query.isFetched)
  // Tag grouping lists an item under each of its tags, so a cell is identified by its group and item,
  // not by the item alone: pages that overlap still collapse, repeats under other headers stay.
  const items = [
    ...new Map((query.data?.pages.flatMap(page => page.items) ?? []).map(item => [cellKey(item), item])).values(),
  ]
  const gridRef = useRef<HTMLDivElement>(null)
  const leadingRef = useRef<HTMLDivElement>(null)
  const [leadingHeight, setLeadingHeight] = useState(0)
  const [width, setWidth] = useState(800)
  useLayoutEffect(() => {
    const element = gridRef.current
    if (!element) return
    setWidth(element.getBoundingClientRect().width || 800)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => setWidth(entries[0].contentRect.width))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const columns = detailsView ? 1 : Math.max(2, Math.min(8, Math.floor(width / 180)))
  // Gap/padding correspond to shared Tailwind gap-3 and the card caption, not per-feature style tokens.
  const rowHeight = detailsView ? 96 : (width - (columns - 1) * 12) / columns + 44
  const gridRows: { items: Media[]; header?: string | null; offset: number }[] = []
  for (const item of items) {
    const last = gridRows.at(-1)
    if (!last || last.items.length === columns || last.items[0].groupKey !== item.groupKey) {
      const header =
        item.groupKey && last?.items[0].groupKey !== item.groupKey ? (item.groupLabel ?? item.groupKey) : undefined
      gridRows.push({ items: [item], header, offset: last ? last.offset + rowHeight + (last.header ? 36 : 0) : 0 })
    } else last.items.push(item)
  }
  const layoutKey = gridRows.map(row => (row.header ? 1 : 0)).join('')
  const rows = gridRows.length
  const virtual = useVirtualizer({
    count: rows,
    getScrollElement: () => scrollerRef.current,
    estimateSize: index => rowHeight + (gridRows[index]?.header ? 36 : 0),
    scrollMargin: leadingHeight,
    overscan: 2,
  })
  useLayoutEffect(() => {
    const element = leadingRef.current
    if (!element) return
    const measure = () => setLeadingHeight(element.offsetHeight)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    virtual.measure()
  }, [columns, rowHeight, layoutKey, virtual])
  const lastLayout = useRef<{ details: boolean; rows: typeof gridRows; height: number } | null>(null)
  useLayoutEffect(() => {
    const previous = lastLayout.current
    const top = scrollerRef.current?.scrollTop ?? 0
    if (previous && previous.details !== detailsView && scrollerRef.current) {
      const item = [...previous.rows].reverse().find(row => row.offset <= top - previous.height)?.items[0]
      const next = item && gridRows.find(row => row.items.some(candidate => cellKey(candidate) === cellKey(item)))
      if (next) scrollerRef.current.scrollTop = leadingHeight + next.offset
    }
    lastLayout.current = { details: detailsView, rows: gridRows, height: leadingHeight }
  })
  const anchor = useRef<{ key: string; offset: number; data: typeof query.data } | null>(null)
  const loading = useRef(false)
  const load = useCallback(
    async (backward: boolean) => {
      if (loading.current || query.isFetching) return
      const top = scrollerRef.current?.scrollTop ?? 0
      const row = [...gridRows].reverse().find(row => row.offset <= top - leadingHeight) ?? gridRows[0]
      if (row)
        anchor.current = { key: cellKey(row.items[0]), offset: top - leadingHeight - row.offset, data: query.data }
      loading.current = true
      try {
        if (backward) await query.fetchPreviousPage()
        else await query.fetchNextPage()
      } finally {
        loading.current = false
      }
    },
    [query, gridRows, leadingHeight, scrollerRef],
  )
  useLayoutEffect(() => {
    if (!anchor.current || !scrollerRef.current || query.data === anchor.current.data) return
    const row = gridRows.find(row => row.items.some(item => cellKey(item) === anchor.current?.key))
    if (row) scrollerRef.current.scrollTop = leadingHeight + row.offset + anchor.current.offset
    anchor.current = null
  }, [query.data, gridRows, leadingHeight, scrollerRef])
  const visible = virtual.getVirtualItems()
  const last = visible.at(-1)?.index ?? -1
  // Keep priority bounded to the rendered viewport and overscan, rather than all loaded pages.
  usePreviewPriority(visible.flatMap(row => gridRows[row.index]?.items ?? []))
  useEffect(() => {
    if (!revealMediaId && items.length && last >= rows - 3 && query.hasNextPage && !query.isFetching) void load(false)
  }, [last, rows, query.hasNextPage, query.isFetching, items.length, load, revealMediaId])
  const restored = useRef(false)
  const restoringScroll = useRef(restoreScrollTop > 0)
  useLayoutEffect(() => {
    if (revealMediaId || restored.current || query.isPending || !scrollerRef.current) return
    const element = scrollerRef.current
    element.scrollTop = restoreScrollTop
    restored.current = true
    const frame = requestAnimationFrame(() => {
      // Virtualizer measurement and cached-page rendering can adjust the scroll container
      // during the same commit. Land once more after both have settled.
      element.scrollTop = restoreScrollTop
      restoringScroll.current = false
    })
    return () => cancelAnimationFrame(frame)
  }, [query.isPending, restoreScrollTop, scrollerRef, revealMediaId])
  const revealFound = !!revealMediaId && items.some(item => item.id === revealMediaId)
  const [revealError, setRevealError] = useState('')
  useEffect(() => {
    if (!revealMediaId || revealFound) return
    const controller = new AbortController()
    let disposed = false
    setRevealError('')
    async function seek() {
      // The viewer may have moved outside the retained five-page window. Seek directly at
      // that item using the signed neighbor cursor; never walk every intervening page.
      const neighbors =
        client.getQueryData<Neighbors>(['neighbors', filters, revealMediaId]) ??
        (await request<Neighbors>(`/api/media/${revealMediaId}/neighbors?${queryString(filters)}`, controller.signal))
      const cursor = neighbors.pageCursor ?? undefined
      const page = await mediaPage(filters, cursor, controller.signal)
      if (disposed) return
      if (!page.items.some(item => item.id === revealMediaId))
        throw new Error(t('browse:gallery.theLastViewedItemIsNoLongerInThese'))
      await client.cancelQueries({ queryKey: ['media', filters], exact: true })
      if (disposed) return
      const before = page.previousCursor ? await mediaPage(filters, page.previousCursor, controller.signal) : null
      if (disposed) return
      anchor.current = null
      client.setQueryData<InfiniteData<MediaPage, string | undefined>>(['media', filters], {
        pages: before ? [before, page] : [page],
        pageParams: before ? [page.previousCursor ?? undefined, cursor] : [cursor],
      })
    }
    void seek().catch(error => {
      if (!disposed) {
        setRevealError(errorMessage(error))
        onRevealComplete?.()
      }
    })
    return () => {
      disposed = true
      controller.abort()
    }
  }, [client, filters, revealMediaId, revealFound, onRevealComplete])
  useLayoutEffect(() => {
    if (!revealMediaId || !revealFound || !scrollerRef.current) return
    const element = scrollerRef.current
    const row = gridRows.find(row => row.items.some(item => item.id === revealMediaId))
    if (!row) return
    restored.current = true
    restoringScroll.current = true
    const height = element.clientHeight || element.getBoundingClientRect().height
    const top = leadingHeight + row.offset
    if (top < element.scrollTop || top + rowHeight > element.scrollTop + height)
      element.scrollTop = Math.max(0, top - Math.max(0, height - rowHeight) / 2)
    onScrollPosition?.(element.scrollTop)
    const frame = requestAnimationFrame(() => {
      const focused = document.activeElement
      if (focused === document.body || focused === element || (focused instanceof Node && element.contains(focused)))
        element
          .querySelector<HTMLButtonElement>(`button[data-media-id="${revealMediaId}"]`)
          ?.focus({ preventScroll: true })
      restoringScroll.current = false
      onRevealComplete?.()
    })
    return () => cancelAnimationFrame(frame)
  }, [revealMediaId, revealFound, gridRows, leadingHeight, rowHeight, scrollerRef, onScrollPosition, onRevealComplete])
  // A folder check can return 204 without ever starting a scan. Once the user can
  // browse, background checks and preview progress belong in Background jobs.
  const empty = !leadingContent && !items.length
  const folderIndexing = empty && indexing.waiting
  const firstLoad = empty && !folderIndexing && (query.isPending || scopePending || indexing.checking)
  const nothingToShow = query.isSuccess && empty && !folderIndexing && !firstLoad && !indexing.error && !scopeError
  return (
    <div
      ref={scrollerRef}
      tabIndex={-1}
      className="relative min-h-0 flex-1 overflow-auto p-4 focus-visible:outline-2 focus-visible:outline-accent"
      data-testid="gallery-scroll"
      data-scroll-restore
      onScroll={event => {
        if (!restoringScroll.current) onScrollPosition?.(event.currentTarget.scrollTop)
        if (!revealMediaId && event.currentTarget.scrollTop < rowHeight && query.hasPreviousPage && !query.isFetching)
          void load(true)
      }}
    >
      {/* The pull indicator floats over the collection instead of pushing it down: a disc that
          turns with the finger and keeps spinning while the folder is checked. */}
      {(pull.distance > 0 || pull.refreshing) && (
        <div
          role="status"
          className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center"
          style={{
            transform: `translateY(${pull.refreshing ? pullThreshold : Math.max(pull.distance, 12)}px)`,
            opacity: pull.refreshing ? 1 : Math.min(1, pull.distance / pullThreshold),
          }}
        >
          <span className="flex size-10 items-center justify-center rounded-full border border-line bg-surface shadow-lg">
            <RefreshCw
              aria-hidden="true"
              className={`size-5 text-accent ${pull.refreshing ? 'motion-safe:animate-spin' : ''}`}
              style={pull.refreshing ? undefined : { transform: `rotate(${(pull.distance / pullThreshold) * 270}deg)` }}
            />
          </span>
          <span className="sr-only">
            {pull.refreshing
              ? t('browse:gallery.refreshing')
              : pull.distance >= pullThreshold
                ? t('browse:gallery.releaseToRefresh')
                : t('browse:gallery.pullToRefresh')}
          </span>
        </div>
      )}
      <div ref={gridRef} className="w-full">
        <div ref={leadingRef}>
          {leadingContent}
          {detailsView && items.length > 0 && (
            <div className="hidden items-center gap-3 border-b border-line px-3 py-2 text-xs font-semibold text-muted lg:flex">
              <span className="w-12 shrink-0" />
              <span className="min-w-0 flex-1">{t('browse:mediaInformation.name')}</span>
              <span className="w-20 shrink-0">{t('browse:gallery.fileType')}</span>
              <span className="w-24 shrink-0">{t('browse:mediaInformation.fileSize')}</span>
              <span className="w-36 shrink-0">{t('browse:mediaInformation.modified')}</span>
              <span className="w-10 shrink-0" />
            </div>
          )}
        </div>
        {folderIndexing && (
          <p role="status" className="flex items-center gap-2 pb-3 text-sm text-muted">
            <LoaderCircle className="size-4 motion-safe:animate-spin" />
            {t('browse:gallery.checkingThisFolderAndPreparingPreviews')}
          </p>
        )}
        {revealMediaId && !revealFound && (
          <p role="status" className="flex items-center gap-2 py-4 text-sm text-muted">
            <LoaderCircle className="size-4 motion-safe:animate-spin" />
            {t('browse:gallery.findingTheLastViewedItem')}
          </p>
        )}
        {revealError && (
          <p role="alert" className="pb-3 text-sm text-danger">
            {revealError}
          </p>
        )}
        {scopeError && (
          <p role="alert" className="pb-3 text-sm text-danger">
            {errorMessage(scopeError)}
          </p>
        )}
        {indexing.error && (
          <p role="alert" className="pb-3 text-sm text-danger">
            {errorMessage(indexing.error)}
          </p>
        )}
        {firstLoad && (
          <div role="status" className="flex items-center justify-center gap-3 py-20 text-muted">
            <LoaderCircle className="size-5 animate-spin" />
            {t('browse:gallery.loadingYourCollection')}
          </div>
        )}
        {query.isError && (
          <div role="alert" className="space-y-3 p-5 text-danger">
            <p>{errorMessage(query.error)}</p>
            <QuietButton onClick={() => void query.refetch()}>{t('browse:gallery.tryAgain')}</QuietButton>
          </div>
        )}
        {nothingToShow && (
          <div className="mx-auto flex max-w-md flex-col items-center gap-4 py-20 text-center">
            <Images className="size-12 text-muted" />
            <h2 className="text-xl font-semibold">{t('browse:gallery.noMediaToShow')}</h2>
            <p className="text-sm leading-relaxed text-muted">
              {t('browse:gallery.tryAnotherFolderOrAdjustYourFiltersIfThis')}
            </p>
          </div>
        )}
        {query.hasPreviousPage && (
          <QuietButton
            className="sr-only focus:not-sr-only focus:absolute focus:z-10"
            onClick={() => void load(true)}
            disabled={query.isFetching}
          >
            {t('browse:gallery.loadEarlierItems')}
          </QuietButton>
        )}
        <div
          className="relative"
          style={{ height: virtual.getTotalSize() }}
          data-testid="gallery-grid"
          data-retained-items={items.length}
        >
          {visible
            .filter(row => gridRows[row.index])
            .map(row => (
              <div
                key={row.index}
                className="absolute left-0 top-0 w-full pb-3"
                style={{ height: row.size, transform: `translateY(${row.start - leadingHeight}px)` }}
              >
                {gridRows[row.index].header && (
                  <h2 className="flex h-9 items-center text-sm font-semibold">
                    {filters.groupBy === 'tag' ? (
                      <span
                        className="tag-tone rounded-full border px-3 py-1"
                        style={tagTone(gridRows[row.index].header!)}
                      >
                        {gridRows[row.index].header}
                      </span>
                    ) : (
                      gridRows[row.index].header
                    )}
                  </h2>
                )}
                <div
                  className="grid w-full gap-3"
                  style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
                >
                  {gridRows[row.index].items.map(item =>
                    detailsView ? (
                      <article
                        key={cellKey(item)}
                        data-testid="media-cell"
                        className={`relative flex h-21 min-w-0 items-center rounded-md border bg-surface ${selected.has(item.id) || item.id === locatedId ? 'border-accent' : 'border-line'}`}
                      >
                        {item.id === locatedId && (
                          <span
                            aria-hidden="true"
                            data-testid="located-media"
                            className="pointer-events-none absolute inset-0 z-20 rounded-md border-4 border-accent ring-2 ring-inset ring-canvas"
                          />
                        )}
                        <button
                          data-media-id={item.id}
                          aria-label={t(selecting ? 'browse:gallery.select' : 'browse:gallery.open', {
                            value1: item.fileName,
                          })}
                          aria-pressed={selecting ? selected.has(item.id) : undefined}
                          onClick={() => (selecting ? onSelect(item.id) : onOpen(item))}
                          className="flex h-full min-w-0 flex-1 items-center gap-3 px-3 text-left"
                        >
                          <CachedImage
                            url={item.thumbnail.url}
                            status={item.thumbnail.status}
                            alt=""
                            className="size-12 shrink-0 rounded object-cover bg-canvas"
                          />
                          <span className="min-w-0 flex-1">
                            <span title={item.fileName} className="line-clamp-3 break-all text-sm font-medium">
                              {item.fileName}
                            </span>
                            <span className="block truncate text-xs text-muted lg:hidden">
                              {item.extension.toUpperCase()} · {bytes(item.sizeBytes)} ·{' '}
                              {new Date(item.modifiedAt).toLocaleDateString()}
                            </span>
                          </span>
                          <span className="hidden w-20 shrink-0 truncate text-sm text-muted lg:block">
                            {item.extension.toUpperCase()}
                          </span>
                          <span className="hidden w-24 shrink-0 text-sm text-muted lg:block">
                            {bytes(item.sizeBytes)}
                          </span>
                          <span className="hidden w-36 shrink-0 text-sm text-muted lg:block">
                            {new Date(item.modifiedAt).toLocaleDateString()}
                          </span>
                        </button>
                        {!selecting && <CompatibilityBadge item={item} onOpen={() => onOpen(item)} />}
                        <div className="flex w-10 shrink-0 justify-center">
                          {selecting ? (
                            <Checkbox
                              aria-label={t('browse:gallery.select', { value1: item.fileName })}
                              checked={selected.has(item.id)}
                              onChange={() => onSelect(item.id)}
                            />
                          ) : (
                            <MediaFileMenu item={item} />
                          )}
                        </div>
                      </article>
                    ) : (
                      <article
                        key={cellKey(item)}
                        className={`relative min-w-0 overflow-hidden rounded-md border ${selected.has(item.id) ? 'border-accent' : 'border-transparent'}`}
                        data-testid="media-cell"
                      >
                        {item.id === locatedId && (
                          <span
                            aria-hidden="true"
                            data-testid="located-media"
                            className="pointer-events-none absolute inset-0 z-20 rounded-md border-4 border-accent ring-2 ring-inset ring-canvas"
                          />
                        )}
                        <button
                          data-media-id={item.id}
                          className="block w-full text-left focus-visible:after:absolute focus-visible:after:inset-0 focus-visible:after:z-10 focus-visible:after:rounded-md focus-visible:after:border-2 focus-visible:after:border-accent focus-visible:after:pointer-events-none"
                          aria-label={t(selecting ? 'browse:gallery.select' : 'browse:gallery.open', {
                            value1: item.fileName,
                          })}
                          aria-pressed={selecting ? selected.has(item.id) : undefined}
                          onClick={() => (selecting ? onSelect(item.id) : onOpen(item))}
                        >
                          <CachedImage
                            key={`${item.thumbnail.url}:${item.thumbnail.status}`}
                            url={item.thumbnail.url}
                            status={item.thumbnail.status}
                            alt=""
                            className="aspect-square w-full bg-surface object-cover"
                          />
                          <span className="block truncate px-1 py-2 text-xs text-muted">{item.fileName}</span>
                        </button>
                        {item.mediaType === 'video' &&
                          item.watchProgress &&
                          item.watchProgress.state !== 'unwatched' && (
                            <span
                              aria-label={
                                item.watchProgress.state === 'completed'
                                  ? t('browse:gallery.watched')
                                  : t('browse:gallery.inProgress')
                              }
                              className="pointer-events-none absolute bottom-9 left-0 h-1 bg-accent"
                              style={{
                                width: `${item.watchProgress.state === 'completed' ? 100 : Math.min(100, (item.watchProgress.positionSeconds / item.watchProgress.durationSeconds) * 100)}%`,
                              }}
                            />
                          )}
                        {item.mediaType === 'video' && (
                          <span className="pointer-events-none absolute bottom-10 right-2 flex items-center gap-1 rounded bg-canvas/90 px-2 py-1 text-xs">
                            <Film className="size-3" aria-hidden="true" />
                            {t('browse:gallery.video')}
                          </span>
                        )}
                        {isGif(item) && (
                          <span className="pointer-events-none absolute bottom-10 right-2 rounded bg-canvas/90 px-2 py-1 text-xs font-semibold">
                            {t('browse:gallery.gIF')}
                          </span>
                        )}
                        {item.preference === 'liked' && (
                          <Heart
                            className="pointer-events-none absolute right-12 top-2 size-4 fill-accent text-accent"
                            aria-label={t('browse:gallery.liked')}
                          />
                        )}
                        {!selecting && !selected.has(item.id) && (
                          <CompatibilityBadge
                            item={item}
                            onOpen={() => onOpen(item)}
                            className="absolute left-1 top-1"
                          />
                        )}
                        {!selecting && (
                          <div className="absolute top-1 right-1">
                            <MediaFileMenu item={item} />
                          </div>
                        )}
                        {selecting && (
                          <span className="absolute left-2 top-2 flex size-11 items-center justify-center rounded-lg bg-canvas/90">
                            <Checkbox
                              aria-label={t('browse:gallery.select', { value1: item.fileName })}
                              checked={selected.has(item.id)}
                              onChange={() => onSelect(item.id)}
                            />
                          </span>
                        )}
                        {selected.has(item.id) && !selecting && (
                          <Check className="pointer-events-none absolute left-2 top-2 size-5 text-accent" />
                        )}
                      </article>
                    ),
                  )}
                </div>
              </div>
            ))}
        </div>
        {query.hasNextPage && (
          <div className="flex justify-center py-4">
            <QuietButton onClick={() => void load(false)} disabled={query.isFetching}>
              {query.isFetching ? t('browse:gallery.loadingMore') : t('browse:gallery.loadMore')}
            </QuietButton>
          </div>
        )}
        {items.length > 0 && !query.hasNextPage && (
          <p className="py-5 text-center text-xs text-muted">{t('browse:gallery.endOfResults')}</p>
        )}
      </div>
    </div>
  )
}
