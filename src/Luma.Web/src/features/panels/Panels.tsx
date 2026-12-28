import { t } from '../../lib/i18n'
import { ComicFolderCard } from './ComicFolderCard'
import { ComicCard } from './ComicCard'
import { BackgroundJobsButton } from '../status/BackgroundJobs'
import { fetchBackgroundTasks } from '../status/taskActivity'
import { SearchHeader } from '../../components/ui/SearchHeader'
import type { components } from '../../lib/api/generated'
import { ComicLocations } from './ComicLocations'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { BookOpen, FolderPlus, FolderCog, ArrowUp, LoaderCircle } from 'lucide-react'
import { QuietButton } from '../../components/ui/Controls'
import { Modal } from '../../components/ui/Modal'
import { errorMessage, request, type Library } from '../browse/api'
import type { Comic, ComicList, ReadingStatistics } from './api'
import { ComicReader } from './ComicReader'
import { ComicDetails } from './ComicDetails'
import { PanelFilters, type PanelFilterValue } from './PanelFilters'

type ComicSorting = Pick<PanelFilterValue, 'sort' | 'order'>
function savedSorting(): ComicSorting {
  try {
    const value = JSON.parse(localStorage.getItem('luma-panels-sort') ?? '{}')
    return {
      sort: ['title', 'added', 'modified'].includes(value?.sort) ? value.sort : 'title',
      order: value?.order === 'desc' ? 'desc' : 'asc',
    }
  } catch {
    return { sort: 'title', order: 'asc' }
  }
}

type BrowsePosition = { cursors: number[]; page: number; folderAfter?: string; scrollTop: number }
const firstPosition = (): BrowsePosition => ({ cursors: [], page: 0, scrollTop: 0 })
function savedPosition(): BrowsePosition {
  return window.history.state?.panelsPosition ?? firstPosition()
}

function initialParams() {
  const current = new URLSearchParams(window.location.search)
  if (['comic', 'state', 'q', 'series', 'favourite', 'libraryId', 'path', 'tag'].some(key => current.has(key)))
    return current
  try {
    return new URLSearchParams(localStorage.getItem('luma-panels-query') ?? '')
  } catch {
    return current
  }
}
export function Panels({
  logo,
  onSettings,
  onAdministration,
  showJobs = true,
}: {
  logo: ReactNode
  onSettings: () => void
  onAdministration?: () => void
  showJobs?: boolean
}) {
  const client = useQueryClient()
  const libraries = useQuery({
    queryKey: ['libraries'],
    queryFn: ({ signal }) => request<Library[]>('/api/libraries', signal),
  })
  const [params, setParams] = useState(initialParams)
  const [sorting, setSorting] = useState<ComicSorting>(() => window.history.state?.panelsSorting ?? savedSorting())
  const [position, setPosition] = useState(savedPosition)
  const bookshelf = useRef<HTMLDivElement>(null)
  const folderAfter = position.folderAfter
  const cursor = position.page > 0 ? position.cursors[position.page - 1] : undefined
  function rememberPosition() {
    const current = { ...position, scrollTop: bookshelf.current?.scrollTop ?? position.scrollTop }
    window.history.replaceState({ ...window.history.state, panelsPosition: current, panelsSorting: sorting }, '')
    return current
  }
  const [search, setSearch] = useState(params.get('q') ?? '')
  const [filtersOpen, setFiltersOpen] = useState(false)
  useEffect(() => setSearch(params.get('q') ?? ''), [params])
  const sources = useQuery({
    queryKey: ['comic-sources'],
    queryFn: ({ signal }) => request<components['schemas']['PanelSourceConfiguration']>('/api/panels/sources', signal),
  })
  const tasks = useQuery({
    queryKey: ['tasks'],
    queryFn: ({ signal }) => fetchBackgroundTasks(signal),
    retry: false,
    refetchOnWindowFocus: 'always',
    refetchInterval: 3000,
  })
  const discovery =
    tasks.data?.filter(task => task.kind === 'comics' && ['queued', 'running'].includes(task.state)) ?? []
  const discovering = discovery.length > 0
  const comicCheckpoint = JSON.stringify(tasks.data?.filter(task => task.kind === 'comics'))
  useEffect(() => {
    void client.invalidateQueries({ queryKey: ['comics'] })
    void client.invalidateQueries({ queryKey: ['comic-folders'] })
    void client.invalidateQueries({ queryKey: ['comic-sources'] })
    void client.invalidateQueries({ queryKey: ['recently-added-comics'] })
    void client.invalidateQueries({ queryKey: ['continue-reading'] })
  }, [comicCheckpoint, client])
  const configured = sources.data?.configured === true && (sources.data.locations?.length ?? 0) > 0
  const [manage, setManage] = useState(false)
  const [details, setDetails] = useState<number | null>(null)
  const comicId = Number(params.get('comic'))
  const libraryId = Number(params.get('libraryId')) || undefined
  const path = params.get('path') ?? ''
  const searching = !!(
    params.get('q') ||
    params.get('series') ||
    params.get('state') ||
    params.get('favourite') ||
    params.get('tag')
  )
  const refreshLocations =
    configured && !comicId && !searching
      ? libraryId
        ? [{ libraryId, relativePath: path }]
        : (sources.data?.locations ?? [])
      : []
  const refreshScope = JSON.stringify(
    refreshLocations.map(({ libraryId, relativePath }) => ({ libraryId, relativePath })),
  )
  useEffect(() => {
    const controller = new AbortController()
    const locations = JSON.parse(refreshScope) as { libraryId: number; relativePath: string }[]
    void (async () => {
      for (const location of locations) {
        if (controller.signal.aborted) return
        try {
          await request('/api/panels/refresh', controller.signal, 'POST', location)
        } catch {
          // Indexed browsing remains available when a source is offline.
        }
      }
      if (!controller.signal.aborted && locations.length) void client.invalidateQueries({ queryKey: ['tasks'] })
    })()
    return () => controller.abort()
  }, [refreshScope, client])
  const folders = useQuery({
    queryKey: ['comic-folders', libraryId, path, folderAfter, sorting.order],
    queryFn: ({ signal }) =>
      request<components['schemas']['ComicFolderPage']>(
        `/api/panels/folders?${new URLSearchParams({ libraryId: String(libraryId), path, ...(folderAfter ? { after: folderAfter } : {}), order: sorting.order })}`,
        signal,
      ),
    enabled: !!libraryId && !searching,
    refetchInterval: discovering ? 3000 : false,
  })
  useEffect(() => {
    try {
      localStorage.setItem('luma-panels-sort', JSON.stringify(sorting))
    } catch {
      /* Keep the choice for this session. */
    }
  }, [sorting])
  function applyFilters(value: PanelFilterValue) {
    const next = new URLSearchParams(params)
    for (const key of ['state', 'series', 'tag'] as const) {
      if (value[key].trim()) next.set(key, value[key].trim())
      else next.delete(key)
    }
    if (value.favourite) next.set('favourite', 'true')
    else next.delete('favourite')
    const nextPosition = firstPosition()
    setPosition(nextPosition)
    setSorting({ sort: value.sort, order: value.order })
    window.history[window.history.state?.lumaModal ? 'replaceState' : 'pushState'](
      {
        ...window.history.state,
        lumaModal: undefined,
        section: 'panels',
        panelsPosition: nextPosition,
        panelsSorting: { sort: value.sort, order: value.order },
      },
      '',
      `/panels${next.size ? `?${next}` : ''}`,
    )
    setParams(next)
    setFiltersOpen(false)
  }
  function visit(id?: number, nextPath = '') {
    const next = new URLSearchParams()
    if (id) {
      next.set('libraryId', String(id))
      next.set('path', nextPath)
    }
    rememberPosition()
    const nextPosition = firstPosition()
    setPosition(nextPosition)
    window.history.pushState(
      { ...window.history.state, section: 'panels', panelsPosition: nextPosition },
      '',
      `/panels${next.size ? `?${next}` : ''}`,
    )
    setParams(next)
  }
  const library = useQuery({
    queryKey: [
      'comics',
      sorting.sort,
      sorting.order,
      libraryId,
      path,
      params.get('tag'),
      params.get('q'),
      params.get('state'),
      params.get('series'),
      params.get('favourite'),
      cursor,
    ],
    queryFn: ({ signal }) =>
      request<ComicList>(
        `/api/panels/comics?${new URLSearchParams({ ...(params.get('q') ? { q: params.get('q')! } : {}), ...(params.get('state') ? { state: params.get('state')! } : {}), ...(params.get('series') ? { series: params.get('series')! } : {}), ...(params.get('favourite') === 'true' ? { favourite: 'true' } : {}), ...(libraryId ? { libraryId: String(libraryId) } : {}), ...(!searching && libraryId ? { path } : {}), ...(params.get('tag') ? { tag: params.get('tag')! } : {}), ...(cursor ? { cursor: String(cursor) } : {}), sort: sorting.sort, order: sorting.order })}`,
        signal,
      ),
    enabled: !comicId && configured && (!!libraryId || searching),
    refetchInterval: discovering ? 3000 : false,
  })
  const reading = useQuery({
    queryKey: ['comic', comicId],
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }) => request<Comic>(`/api/panels/comics/${comicId}`, signal),
    enabled: Number.isSafeInteger(comicId) && comicId > 0,
  })
  const continuing = useQuery({
    queryKey: ['continue-reading'],
    queryFn: ({ signal }) => request<Comic[]>('/api/panels/continue-reading', signal),
    enabled: !comicId && configured,
  })
  const recent = useQuery({
    queryKey: ['recently-added-comics'],
    queryFn: ({ signal }) => request<Comic[]>('/api/panels/recently-added', signal),
    enabled: !comicId && configured,
  })
  const initialLoading =
    sources.isPending ||
    (comicId > 0
      ? reading.isFetching && !reading.isFetchedAfterMount
      : configured &&
        (!!libraryId || searching) &&
        ((library.data === undefined && library.isFetching) ||
          (!searching && folders.data === undefined && folders.isFetching)))
  useLayoutEffect(() => {
    if (!comicId && !initialLoading && bookshelf.current) bookshelf.current.scrollTop = position.scrollTop
  }, [comicId, initialLoading, position])
  const stats = useQuery({
    queryKey: ['reading-statistics'],
    queryFn: ({ signal }) => request<ReadingStatistics>('/api/panels/statistics', signal),
    enabled: !comicId && configured,
  })
  useEffect(() => {
    const query = params.toString()
    window.history.replaceState(
      { ...window.history.state, section: 'panels', panelsSorting: sorting },
      '',
      `/panels${query ? `?${query}` : ''}`,
    )
    try {
      localStorage.setItem('luma-panels-query', query)
    } catch {
      /* URL remains authoritative. */
    }
  }, [params, sorting])
  useEffect(() => {
    const back = () => {
      if (!window.history.state?.lumaModal && window.location.pathname.startsWith('/panels')) {
        setPosition(savedPosition())
        if (window.history.state?.panelsSorting) setSorting(window.history.state.panelsSorting)
        setParams(new URLSearchParams(window.location.search))
      }
    }
    window.addEventListener('popstate', back)
    return () => window.removeEventListener('popstate', back)
  }, [])
  function change(key: string, value: string) {
    const next = new URLSearchParams(params)
    if (value) next.set(key, value)
    else next.delete(key)
    const nextPosition = key === 'comic' ? (comicId ? savedPosition() : rememberPosition()) : firstPosition()
    if (key !== 'comic') rememberPosition()
    setPosition(nextPosition)
    window.history.pushState(
      { ...window.history.state, section: 'panels', panelsPosition: nextPosition },
      '',
      `/panels${next.size ? `?${next}` : ''}`,
    )
    setParams(next)
  }
  function turnPage(page: number) {
    if (library.isFetching || page < 0) return
    const cursors = position.cursors.slice(0, position.page)
    if (page > position.page) {
      if (!library.data?.nextCursor) return
      cursors.push(library.data.nextCursor)
    }
    rememberPosition()
    const nextPosition = { ...position, cursors, page, scrollTop: 0 }
    window.history.pushState({ ...window.history.state, panelsPosition: nextPosition, section: 'panels' }, '')
    setPosition(nextPosition)
  }
  function exit() {
    change('comic', '')
    for (const key of ['comics', 'comic', 'reading-statistics', 'continue-reading', 'recently-added-comics'])
      void client.invalidateQueries({ queryKey: [key] })
  }
  if (comicId && reading.data && reading.isFetchedAfterMount)
    return <ComicReader key={reading.data.id} comic={reading.data} onExit={exit} />
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SearchHeader
        logo={logo}
        value={search}
        onChange={setSearch}
        onSearch={() => change('q', search.trim())}
        onSuggestion={suggestion => change('comic', String(suggestion.id))}
        suggestionsUrl="/api/panels/suggestions"
        searchLabel={t('panels:panels.searchComics')}
        placeholder={t('panels:panels.searchComicTitlesOrSeries')}
        onHome={() => visit()}
        onFilters={() => setFiltersOpen(value => !value)}
        onSettings={onSettings}
        onAdministration={onAdministration}
        actions={showJobs ? <BackgroundJobsButton compact /> : undefined}
        searchRequested={false}
        scope={params.toString()}
      />
      <div className="flex items-center justify-between gap-3 p-4">
        <h1 className="min-w-0 flex-1 truncate text-xl font-semibold">{t('panels:panels.comicLibrary')}</h1>
        {configured && (
          <QuietButton className="shrink-0" onClick={() => setManage(true)}>
            <FolderCog className="size-4" aria-hidden="true" />
            {t('panels:panels.comicLocations')}
          </QuietButton>
        )}
      </div>
      {!configured && !sources.isPending && (
        <section aria-label={t('panels:panels.setUpComicLibrary')} className="space-y-4 p-5">
          <h2 className="text-lg font-semibold">{t('panels:panels.chooseWhereYourComicsLive')}</h2>
          <QuietButton variant="accent" onClick={() => setManage(true)}>
            <FolderPlus className="size-4" aria-hidden="true" />
            {t('panels:panels.addComicLocation')}
          </QuietButton>
        </section>
      )}
      <Modal
        open={filtersOpen}
        onOpenChange={setFiltersOpen}
        title={t('app:app.filtersAndSorting')}
        description={t('panels:panels.chooseComicFilters')}
        sheet
      >
        {filtersOpen && (
          <PanelFilters
            value={{
              ...sorting,
              state: params.get('state') ?? '',
              series: params.get('series') ?? '',
              tag: params.get('tag') ?? '',
              favourite: params.get('favourite') === 'true',
            }}
            onApply={applyFilters}
          />
        )}
      </Modal>
      <div className="flex flex-wrap items-center gap-2 px-4 pb-3">
        {libraryId && (
          <QuietButton onClick={() => visit()}>
            <BookOpen className="size-4" aria-hidden="true" />
            {t('panels:panels.bookshelf')}
          </QuietButton>
        )}
        {libraryId && path && (
          <QuietButton onClick={() => visit(libraryId, path.split('/').slice(0, -1).join('/'))}>
            <ArrowUp className="size-4" aria-hidden="true" />
            {t('panels:panels.up')}
          </QuietButton>
        )}
        {libraryId && <span className="break-words text-sm text-muted">{path || t('panels:panels.libraryRoot')}</span>}
      </div>
      {stats.data && (
        <p className="px-4 pb-3 text-sm text-muted">
          {t('panels:panels.startedCompletedMinutesReading', {
            started: stats.data.started,
            completed: stats.data.completed,
            minutes: Math.floor(stats.data.readingSeconds / 60),
          })}
        </p>
      )}
      {comicId > 0 && reading.isError && <QuietButton onClick={exit}>{t('panels:panels.backToBookshelf')}</QuietButton>}
      {(library.error || reading.error || folders.error) && (
        <p role="alert" className="px-4 text-danger">
          {errorMessage(library.error || reading.error || folders.error)}
        </p>
      )}
      <div
        ref={bookshelf}
        onScroll={() => {
          if (!comicId && !initialLoading) rememberPosition()
        }}
        className={`min-h-0 flex-1 overflow-auto p-4 ${!configured && !sources.isPending ? 'hidden' : ''}`}
      >
        {initialLoading ? (
          <div role="status" className="grid h-full min-h-48 place-items-center text-muted">
            <span className="flex items-center gap-2">
              <LoaderCircle className="size-5 motion-safe:animate-spin" aria-hidden="true" />
              {t('panels:panels.loadingComics')}
            </span>
          </div>
        ) : (
          <>
            {!libraryId && !searching && !!continuing.data?.length && (
              <section aria-label={t('panels:panels.continueReading')} className="mb-6">
                <h2 className="mb-3 text-lg font-semibold">{t('panels:panels.continueReading')}</h2>
                <div className="flex gap-3 overflow-x-auto pb-3">
                  {continuing.data.slice(0, 5).map(comic => (
                    <div key={comic.id} className="w-32 shrink-0 sm:w-40">
                      <ComicCard
                        comic={comic}
                        onOpen={() => change('comic', String(comic.id))}
                        onDetails={() => setDetails(comic.id)}
                      />
                    </div>
                  ))}
                </div>
              </section>
            )}
            {!libraryId && !searching && !!recent.data?.length && (
              <section aria-label={t('panels:panels.recentlyAdded')} className="mb-6">
                <h2 className="mb-3 text-lg font-semibold">{t('panels:panels.recentlyAdded')}</h2>
                <div className="flex items-stretch gap-3 overflow-x-auto pb-3">
                  {recent.data.slice(0, 10).map(comic => (
                    <div key={comic.id} className="w-32 shrink-0 sm:w-40">
                      <ComicCard
                        comic={comic}
                        onOpen={() => change('comic', String(comic.id))}
                        onDetails={() => setDetails(comic.id)}
                      />
                    </div>
                  ))}
                </div>
              </section>
            )}
            <section
              aria-label={t('panels:panels.comicFolders')}
              className="grid grid-cols-[repeat(auto-fill,minmax(9rem,24rem))] gap-3 pb-4"
            >
              {!libraryId &&
                !searching &&
                sources.data?.locations
                  ?.slice()
                  .sort((a, b) => {
                    const name = (location: typeof a) =>
                      location.relativePath ||
                      libraries.data?.find(item => item.id === location.libraryId)?.name ||
                      String(location.libraryId)
                    return (
                      name(a).localeCompare(name(b), undefined, { numeric: true, sensitivity: 'base' }) *
                      (sorting.order === 'desc' ? -1 : 1)
                    )
                  })
                  .map(location => (
                    <ComicFolderCard
                      key={`${location.libraryId}:${location.relativePath}`}
                      name={
                        location.relativePath ||
                        libraries.data?.find(item => item.id === location.libraryId)?.name ||
                        `Library ${location.libraryId}`
                      }
                      covers={location.coverUrls}
                      onOpen={() => visit(location.libraryId, location.relativePath)}
                    />
                  ))}
              {!searching &&
                folders.data?.items.map(folder => (
                  <ComicFolderCard
                    key={folder.relativePath}
                    name={folder.name}
                    covers={folder.coverUrls}
                    onOpen={() => visit(libraryId, folder.relativePath)}
                  />
                ))}
            </section>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
              {library.data?.items.map(comic => (
                <ComicCard
                  key={comic.id}
                  comic={comic}
                  onOpen={() => change('comic', String(comic.id))}
                  onDetails={() => setDetails(comic.id)}
                />
              ))}
            </div>
          </>
        )}
        {discovering && (
          <p role="status" className="py-4 text-center text-sm text-accent">
            {t('panels:panels.discoveringComicsProcessedFollowProgressInBackgroundJobs', {
              count: discovery.reduce((sum, task) => sum + task.processed, 0),
            })}
          </p>
        )}
        {library.data?.items.length === 0 &&
          !discovering &&
          !library.isFetching &&
          !folders.isFetching &&
          !folders.data?.items.length && (
            <p className="text-muted">{t('panels:panels.noComicsMatchAddArchivesOrExplicitlyClassifyAn')}</p>
          )}
        {folders.data?.nextCursor && (
          <QuietButton
            onClick={() => {
              rememberPosition()
              const nextPosition = { ...position, folderAfter: folders.data!.nextCursor!, scrollTop: 0 }
              window.history.pushState({ ...window.history.state, panelsPosition: nextPosition }, '')
              setPosition(nextPosition)
            }}
          >
            {t('panels:panels.moreFolders')}
          </QuietButton>
        )}
        {(position.page > 0 || library.data?.nextCursor) && (
          <nav aria-label={t('panels:panels.comicPages')} className="mt-4 flex items-center justify-center gap-3">
            <QuietButton
              disabled={position.page === 0 || library.isFetching}
              onClick={() => turnPage(position.page - 1)}
            >
              {t('panels:panels.previousPage')}
            </QuietButton>
            <span role="status" className="text-sm text-muted">
              {t('panels:panels.pageNumber', { number: position.page + 1 })}
            </span>
            <QuietButton
              disabled={!library.data?.nextCursor || library.isFetching}
              onClick={() => turnPage(position.page + 1)}
            >
              {t('panels:panels.nextPage')}
            </QuietButton>
          </nav>
        )}
      </div>
      <Modal
        open={details !== null}
        onOpenChange={open => {
          if (!open) setDetails(null)
        }}
        title={t('panels:panels.comicDetails')}
        description={t('panels:panels.editLibraryMetadataFavouriteStatusAndCoverSelection')}
        sheet
      >
        {details !== null && <ComicDetails id={details} onSaved={() => setDetails(null)} />}
      </Modal>
      <Modal
        open={manage}
        onOpenChange={setManage}
        title={t('panels:panels.comicLocations')}
        description={t('panels:panels.saveRecursiveComicSourcesWithinYourLibrariesImageFolders')}
        sheet
      >
        {manage && (
          <ComicLocations
            onSaved={() => {
              setManage(false)
              visit()
            }}
          />
        )}
      </Modal>
    </div>
  )
}
