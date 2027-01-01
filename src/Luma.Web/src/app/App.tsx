import { SelectionTranscode } from '../features/transcoding/TranscodeForm'
import { Administration } from '../features/auth/Auth'
import { StreamLinkSettings } from '../features/transcoding/StreamLinkSettings'
import { TranscodeSettings } from '../features/transcoding/TranscodeSettings'
import { flickFilters } from '../features/browse/flickFilters'
import { bytes } from '../features/storage/chart'
import { startUploadRecovery } from '../features/uploads/uploadQueue'
import { clipboardSnapshot, subscribeClipboard } from '../features/files/clipboard'
import { t } from '../lib/i18n'
import { FileConflictDialog } from '../features/files/FileConflictDialog'
import type { components } from '../lib/api/generated'
import { ApplicationSettings } from './ApplicationSettings'
import { readSetting } from './uiDefaults'
import { StorageWarning } from '../features/files/StorageWarning'
import { useAppearance, AppearanceBackdrop, AppearanceSettings, AppIntroduction } from './appearance/Appearance'
import { AppSwitcher, type Experience } from './navigation/AppSwitcher'
import { readExperience, saveExperience, sectionPath } from './navigation/experienceState'
import { FileAccess } from '../features/files/FileAccess'
import { FileToolbar, FileManagementButton } from '../features/files/FileToolbar'
import { SettingsSection } from '../components/ui/SettingsSection'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Bookmark,
  ChartPie,
  Check,
  ChevronRight,
  CircleHelp,
  CopyCheck,
  FolderOpen,
  GitFork,
  Images,
  LayoutGrid,
  List,
  ListChecks,
  LoaderCircle,
  Search,
  Tag,
  X,
} from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { BottomNavigation, type NavigationItem } from '../components/ui/BottomNavigation'

import { Checkbox, IconButton, QuietButton, QuietLink } from '../components/ui/Controls'
import { Modal, isModalHistoryClosing } from '../components/ui/Modal'
import { SearchHeader, type SearchSuggestion } from '../components/ui/SearchHeader'
import { Toast, useToast } from '../components/ui/Toast'
import { ThemePicker } from '../components/ui/ThemePicker'
import { themeManifest, themes, type Theme } from './themes'
import { BackgroundJobsButton } from '../features/status/BackgroundJobs'
import { UpdateNotice, UpdateSettings, WhatsNew, unseenRelease } from '../features/status/UpdateNotice'
import { FolderActions } from '../features/browse/FolderActions'
import { AlbumCover, AlbumCoverSettings } from '../features/browse/AlbumCover'
import { shuffleSeed } from '../features/browse/shuffleSeed'
import { FilterForm } from '../features/browse/FilterForm'
import { Collections } from '../features/browse/Collections'
import { GalleryActions } from '../features/browse/GalleryActions'
import { ActiveFilters } from '../features/browse/ActiveFilters'
import { RandomUrls } from '../features/browse/RandomUrls'
import { Gallery } from '../features/browse/Gallery'
import { ReelsSortSettings } from '../features/browse/ReelsSortSettings'
import { reelsSort, reelsSortFields } from '../features/browse/reelsSort'
import { Viewer } from '../features/browse/Viewer'
import { HiddenFolders } from '../features/browse/HiddenFolders'
import { LibrarySettings, LibrarySetup } from '../features/browse/LibrarySetup'
import { MetadataExchange } from '../features/tags/MetadataExchange'
import { TagEditor } from '../features/tags/TagEditor'
import { Help } from '../features/help/Help'
import {
  errorMessage,
  queryString,
  request,
  type Filters,
  type FolderPage,
  type Library,
  type Media,
  type MediaPage,
} from '../features/browse/api'
import packageJson from '../../package.json'

const Storage = lazy(() => import('../features/storage/Storage'))
const Panels = lazy(() => import('../features/panels/Panels').then(module => ({ default: module.Panels })))
const Reels = lazy(() => import('../features/browse/Reels').then(module => ({ default: module.Reels })))

type Section = 'library' | 'reels' | 'search' | 'collections' | 'storage' | 'settings' | 'help' | 'panels'
const sections: Section[] = ['library', 'reels', 'search', 'storage', 'collections', 'settings', 'help', 'panels']
// Help is opened from another destination and returns to it; `from` keeps that across a refresh.
type HelpOrigin = Exclude<Section, 'help'>
const helpOrigins: HelpOrigin[] = ['library', 'reels', 'search', 'storage', 'collections', 'settings']
type HistorySnapshot = {
  filters?: Filters
  section?: Section
  settingsOrigin?: Experience
  helpOrigin?: HelpOrigin
  scrollTop?: number
  mediaId?: number
  returnToViewer?: boolean
  lumaModal?: string
}
type PersistedView = Pick<HistorySnapshot, 'filters' | 'section' | 'helpOrigin' | 'mediaId' | 'settingsOrigin'>
const persistedViewKey = 'luma-last-view-v1'

// Reels play everything that moves: videos and animated GIFs.
const reelsMediaType = 'motion'

// Tag grouping repeats an item under each of its tags, which reads as a repeat in Reels and the
// slideshow because they play one item after another. Both browse those filters ungrouped instead.
const ungroupTags = (value: Filters): Filters => (value.groupBy === 'tag' ? { ...value, groupBy: 'none' } : value)

function readFilters(): Filters {
  if (window.location.pathname.startsWith('/panels')) return {}
  const params = new URLSearchParams(window.location.search)
  const numeric = new Set([
    'libraryId',
    'folderId',
    'fileId',
    'minDurationSeconds',
    'maxDurationSeconds',
    'minSizeBytes',
    'maxSizeBytes',
    'minWidth',
    'minHeight',
    'width',
    'height',
    'minAspectRatio',
    'maxAspectRatio',
  ])
  const result: Record<string, unknown> = {}
  for (const [key, value] of params) {
    if (key === 'cursor' || key === 'limit' || key === 'media' || key === 'view' || key === 'from') continue
    result[key] =
      key === 'folders'
        ? params.getAll(key).map(Number)
        : key === 'tag' || key === 'extension'
          ? params.getAll(key)
          : numeric.has(key)
            ? Number(value)
            : key === 'recursive' || key === 'tagged'
              ? value === 'true'
              : value
  }
  if (result.sort === 'shuffle' && !result.seed) result.seed = shuffleSeed()
  return result as Filters
}

function readSection(): Section {
  const params = new URLSearchParams(window.location.search)
  const view = params.get('view')
  const route = window.location.pathname
  const direct: Section =
    route === '/flick'
      ? 'reels'
      : route.startsWith('/panels')
        ? 'panels'
        : route === '/settings'
          ? 'settings'
          : route === '/help'
            ? 'help'
            : route === '/gallery/storage'
              ? 'storage'
              : route === '/gallery/collections'
                ? 'collections'
                : route === '/gallery/search'
                  ? 'search'
                  : params.get('q') || params.has('folders') || params.has('fileId')
                    ? 'search'
                    : 'library'
  return sections.find(section => section === view) ?? direct
}

function readHelpOrigin(): HelpOrigin {
  const from = new URLSearchParams(window.location.search).get('from')
  return helpOrigins.find(origin => origin === from) ?? 'library'
}

function readPersistedView(): PersistedView | null {
  if (window.location.search || window.location.pathname !== '/') return null
  try {
    const value = JSON.parse(readSetting(persistedViewKey) ?? 'null') as PersistedView | null
    if (!value || !value.filters || !value.section || !sections.includes(value.section)) return null
    return value
  } catch {
    return null
  }
}

export function App() {
  useEffect(startUploadRecovery, [])
  const appearance = useAppearance()
  // An installed PWA can be relaunched at its start URL after Android closes it. History state and
  // the previous query string are then gone, so keep the last real destination independently.
  // An explicit URL always wins, preserving shared links and browser history semantics.
  const [persistedView] = useState(readPersistedView)
  const [filters, setFilters] = useState<Filters>(() => {
    const value = persistedView?.filters ?? readFilters()
    if ((persistedView?.section ?? readSection()) !== 'reels') return value
    const saved = persistedView || new URLSearchParams(location.search).get('view') === 'reels'
    return flickFilters(saved ? value : { mediaType: reelsMediaType, ...value })
  })
  const [section, setSection] = useState<Section>(() => persistedView?.section ?? readSection())
  const [settingsOrigin, setSettingsOrigin] = useState<Experience>(
    () =>
      persistedView?.settingsOrigin ??
      (new URLSearchParams(location.search).get('from') === 'flick'
        ? 'flick'
        : new URLSearchParams(location.search).get('from') === 'panels'
          ? 'panels'
          : 'gallery'),
  )
  const [settingsAnchor, setSettingsAnchor] = useState<string | null>(null)
  const configuration = useQuery({
    queryKey: ['ui-configuration'],
    queryFn: ({ signal }) => request<components['schemas']['UiConfigurationResponse']>('/api/ui-configuration', signal),
    staleTime: Infinity,
  })
  const applications = configuration.data?.applications
  const [experience, setExperience] = useState<Experience>(() =>
    section === 'reels'
      ? 'flick'
      : section === 'panels'
        ? 'panels'
        : section === 'settings'
          ? settingsOrigin
          : 'gallery',
  )
  useEffect(() => {
    if (section === 'reels') setExperience('flick')
    else if (section === 'panels') setExperience('panels')
    else if (['library', 'search', 'storage', 'collections'].includes(section)) setExperience('gallery')
  }, [section])
  const gallerySnapshot = useRef(
    readExperience('gallery', {
      filters: section === 'reels' || section === 'panels' ? {} : filters,
      section: 'library',
    }),
  )
  // Storage has its own ranking scope. Keep the last browsing scope separately,
  // including across a reload or a change of application while in Storage.
  const galleryBrowseSnapshot = useRef(
    readExperience(
      'gallery-browse',
      gallerySnapshot.current.section === 'storage'
        ? { filters: { libraryId: gallerySnapshot.current.filters.libraryId }, section: 'library' }
        : gallerySnapshot.current,
    ),
  )
  const flickSnapshot = useRef(readExperience('flick', { filters: { mediaType: reelsMediaType }, section: 'reels' }))
  useEffect(() => {
    if (section === 'reels') {
      flickSnapshot.current = { filters, section }
      saveExperience('flick', flickSnapshot.current)
    } else if (['library', 'search', 'storage', 'collections'].includes(section)) {
      gallerySnapshot.current = { filters, section }
      saveExperience('gallery', gallerySnapshot.current)
      if (section === 'library' || section === 'search') {
        galleryBrowseSnapshot.current = { filters, section }
        saveExperience('gallery-browse', galleryBrowseSnapshot.current)
      }
    }
  }, [section, filters])
  const [helpOrigin, setHelpOrigin] = useState<HelpOrigin>(() => persistedView?.helpOrigin ?? readHelpOrigin())
  const [search, setSearch] = useState(filters.q ?? '')
  const [searchFocusRequested, setSearchFocusRequested] = useState(false)
  const [filterOpen, setFilterOpen] = useState(false)
  // Reels keeps its own filter-row visibility; Library, Search and Collections share one.
  const [detailsView, setDetailsView] = useState(() => readSetting('luma-gallery-view') === 'details')
  const [filtersVisible, setFiltersVisible] = useState(() => readSetting('luma-show-filters') !== '0')
  const [reelsFiltersVisible, setReelsFiltersVisible] = useState(() => readSetting('luma-reels-show-filters') !== '0')
  function toggleFilters() {
    setFiltersVisible(value => {
      localStorage.setItem('luma-show-filters', value ? '0' : '1')
      return !value
    })
  }
  function toggleReelsFilters() {
    setReelsFiltersVisible(value => {
      localStorage.setItem('luma-reels-show-filters', value ? '0' : '1')
      return !value
    })
  }
  const filterRowVisible = section === 'reels' ? reelsFiltersVisible : filtersVisible
  const [bulkOpen, setBulkOpen] = useState(false)
  // A tab that just loaded a release it has not shown before opens What's new once.
  const [whatsNewOpen, setWhatsNewOpen] = useState(false)
  useEffect(() => {
    if (unseenRelease()) setWhatsNewOpen(true)
  }, [])
  const [fileManaging, setFileManaging] = useState(false)
  const clipboard = useSyncExternalStore(subscribeClipboard, clipboardSnapshot)
  const [selectedFolders, setSelectedFolders] = useState(new Set<number>())
  const [selecting, setSelecting] = useState(false)
  const [selectingAll, setSelectingAll] = useState(false)
  const [selected, setSelected] = useState(new Set<number>())
  // Selection limits and refresh failures are passing news, not part of the view: they say
  // their piece in a toast instead of staying pinned above the collection for the rest of the session.
  const { toast, show: showToast, dismiss: dismissToast } = useToast()
  const [active, setActive] = useState<Media | null>(null)
  const activeRef = useRef<Media | null>(null)
  activeRef.current = active
  const [restoreId] = useState(() => {
    const id = Number(new URLSearchParams(window.location.search).get('media') ?? persistedView?.mediaId)
    return Number.isSafeInteger(id) && id > 0 ? id : null
  })
  const [restoreViewer] = useState(() => section !== 'reels')
  const restored = useQuery({
    queryKey: ['restore-media', restoreId],
    queryFn: ({ signal }) => request<Media>(`/api/media/${restoreId}`, signal),
    enabled: !!restoreId && restoreViewer,
    gcTime: 0,
  })
  const restoredOnce = useRef(!restoreViewer)
  useEffect(() => {
    if (restored.data && !restoredOnce.current) {
      restoredOnce.current = true
      triggerId.current = restored.data.id
      setActive(restored.data)
    }
  }, [restored.data])
  const [slideshowStart, setSlideshowStart] = useState(false)
  // A slideshow of a folder with only subfolders plays everything inside it instead.
  const [slideshowFilters, setSlideshowFilters] = useState<Filters | null>(null)
  const [reelsStart, setReelsStart] = useState<number | null>(() =>
    new URLSearchParams(window.location.search).get('view') === 'reels' ? restoreId : null,
  )
  const [reelId, setReelId] = useState<number | null>(restoreViewer ? null : restoreId)
  const [folderCursor, setFolderCursor] = useState<string | undefined>()
  const [refresh, setRefresh] = useState(0)
  const [theme, setTheme] = useState<Theme>(
    () => themes.find(theme => theme.id === readSetting('luma-theme'))?.id ?? 'obsidian',
  )
  const scroll = useRef<HTMLDivElement>(null)
  const scrollPositions = useRef(new Map<string, number>())
  const [restoreScrollTop, setRestoreScrollTop] = useState(() =>
    typeof window.history.state?.scrollTop === 'number' ? window.history.state.scrollTop : 0,
  )
  const libraryMemory = useRef<Filters>(filters.q ? {} : filters)
  const searchOrigin = useRef<'library' | 'search'>('search')
  const triggerId = useRef<number | null>(null)
  const viewerStartId = useRef<number | null>(null)
  const [revealMediaId, setRevealMediaId] = useState<number | null>(null)
  const finishReveal = useCallback(() => setRevealMediaId(null), [])
  const viewerScrollTop = useRef(0)
  const client = useQueryClient()
  const libraries = useQuery({
    queryKey: ['libraries'],
    queryFn: ({ signal }) => request<Library[]>('/api/libraries', signal),
  })
  const library = libraries.data?.find(item => item.id === filters.libraryId)
  const folderOrder = filters.order ?? 'desc'
  const folderSort =
    filters.sort === 'size'
      ? 'size'
      : (filters.sort ?? 'modified') === 'modified' || filters.sort === 'captured'
        ? 'modified'
        : 'name'
  const located =
    section === 'library'
      ? (window.history.state?.storageTarget as { id?: number; name: string; size: number } | undefined)
      : undefined
  // A root page can represent the entire library. Return its navigable cards before
  // ranking thumbnails, and reuse both pages when coming back from a child folder.
  const folderKey = ['folders', filters.libraryId, filters.folderId, folderCursor, folderSort, folderOrder]
  const folderUrl = `/api/folders?${new URLSearchParams({ ...(filters.libraryId ? { libraryId: String(filters.libraryId) } : {}), ...(filters.folderId ? { parentId: String(filters.folderId) } : {}), ...(folderCursor ? { cursor: folderCursor } : {}), limit: '48', sort: folderSort, order: folderOrder })}`
  const folderCache = { staleTime: 30_000, gcTime: 5 * 60_000 }
  const folders = useQuery({
    ...folderCache,
    queryKey: folderKey,
    queryFn: ({ signal }) => request<FolderPage>(`${folderUrl}&covers=false`, signal),
    enabled: section !== 'storage' && !filters.folders?.length && !!(filters.folderId || library?.rootFolderId),
  })
  const covers = useQuery({
    ...folderCache,
    queryKey: [...folderKey, 'covers', folders.data?.items.map(folder => folder.id)],
    queryFn: ({ signal }) => request<FolderPage>(folderUrl, signal),
    enabled: section === 'library' && !!folders.data?.items.length,
    retry: 1,
  })
  // A scan can reorder siblings between requests. Never attach a cover by position.
  const coversById = new Map(covers.data?.items.map(folder => [folder.id, folder.coverImages]))
  const [initialLibrary, setInitialLibrary] = useState<Library | null>(null)
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('luma-theme', theme)
    // Mobile browsers tint their own chrome from the meta colour as soon as this changes. An
    // installed app reads its manifest instead, so the page also points at the one built for this
    // theme; the app picks that up on one of its next launches, when the browser refreshes it.
    const canvas = themes.find(item => item.id === theme)?.canvas
    if (canvas) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', canvas)
    document.querySelector('link[rel="manifest"]')?.setAttribute('href', themeManifest(theme))
  }, [theme])
  useEffect(() => {
    if (section === 'library' && !filters.q) libraryMemory.current = filters
  }, [section, filters])
  const scrollKey = (target: Section, value: Filters) => `${target}:${queryString(value)}`
  function visibleScroller() {
    return scroll.current ?? document.querySelector<HTMLElement>('[data-scroll-restore]')
  }
  function rememberScroll() {
    const top = visibleScroller()?.scrollTop ?? scrollPositions.current.get(scrollKey(section, filters)) ?? 0
    scrollPositions.current.set(scrollKey(section, filters), top)
    window.history.replaceState(
      { ...(window.history.state as HistorySnapshot | null), filters, section, helpOrigin, scrollTop: top },
      '',
      window.location.href,
    )
    return top
  }
  function destinationScroll(target: Section, value: Filters, saved?: number) {
    const top = typeof saved === 'number' ? saved : (scrollPositions.current.get(scrollKey(target, value)) ?? 0)
    scrollPositions.current.set(scrollKey(target, value), top)
    setRestoreScrollTop(top)
  }
  function recordScroll(top: number) {
    scrollPositions.current.set(scrollKey(section, filters), top)
    window.history.replaceState(
      { ...(window.history.state as HistorySnapshot | null), filters, section, helpOrigin, scrollTop: top },
      '',
      window.location.href,
    )
  }
  useEffect(() => {
    if (section === 'panels') {
      localStorage.setItem(persistedViewKey, JSON.stringify({ section: 'panels', filters: {} }))
      return
    }
    const params = new URLSearchParams(queryString(filters))
    const mediaId =
      active?.id ?? (section === 'reels' ? reelId : null) ?? (restoreId && !restoredOnce.current ? restoreId : null)
    if (mediaId) params.set('media', String(mediaId))
    if (section === 'reels') params.set('view', 'reels')
    if (section === 'search') params.set('view', 'search')
    if (section === 'storage') params.set('view', 'storage')
    if (section === 'collections') params.set('view', 'collections')
    if (section === 'settings') {
      params.set('view', 'settings')
      if (settingsOrigin !== 'gallery') params.set('from', settingsOrigin)
    }
    if (section === 'help') {
      params.set('view', 'help')
      params.set('from', helpOrigin)
    }
    const current = window.history.state as HistorySnapshot | null
    const state = {
      ...current,
      filters,
      section,
      settingsOrigin,
      ...(current?.helpOrigin ? { helpOrigin } : {}),
      ...(mediaId ? { mediaId } : {}),
    }
    if (!mediaId) delete state.mediaId
    window.history.replaceState(state, '', `${sectionPath(section)}${params.size ? `?${params}` : ''}`)
    localStorage.setItem(
      persistedViewKey,
      JSON.stringify({ filters, section, helpOrigin, settingsOrigin, ...(mediaId ? { mediaId } : {}) }),
    )
  }, [filters, active?.id, section, restoreId, reelId, helpOrigin, settingsOrigin])
  useEffect(() => {
    if (!window.history.state)
      window.history.replaceState(
        { filters: readFilters(), section: readSection(), scrollTop: 0 },
        '',
        window.location.href,
      )
    function back(event: PopStateEvent) {
      // Modal owns this traversal. Handling it here as page navigation would reopen a
      // viewer whose URL still contains its media marker while the close is settling.
      if (event.state?.lumaModal || activeRef.current || isModalHistoryClosing()) return
      const target: Section = event.state?.section ?? readSection()
      const restored = event.state?.filters ?? readFilters()
      const value = target === 'reels' ? flickFilters(restored) : restored
      const urlId = Number(new URLSearchParams(window.location.search).get('media'))
      const mediaId =
        Number.isSafeInteger(event.state?.mediaId) && event.state.mediaId > 0
          ? event.state.mediaId
          : Number.isSafeInteger(urlId) && urlId > 0
            ? urlId
            : null
      destinationScroll(target, value, event.state?.scrollTop)
      setFilters(value)
      setSearch(value.q ?? '')
      setSection(target)
      setFolderCursor(undefined)
      if (target === 'reels') {
        setActive(null)
        setReelsStart(mediaId)
        setReelId(mediaId)
      } else {
        setReelsStart(null)
        setReelId(null)
        if (mediaId && event.state?.returnToViewer) {
          // Consume the return marker before reopening the modal. Closing that modal must
          // reveal the gallery entry, not see the marker and immediately reopen it.
          const params = new URLSearchParams(window.location.search)
          params.delete('media')
          const state = { ...(event.state as HistorySnapshot), mediaId: undefined, returnToViewer: undefined }
          delete state.mediaId
          delete state.returnToViewer
          window.history.replaceState(state, '', `${window.location.pathname}${params.size ? `?${params}` : ''}`)
          triggerId.current = mediaId
          void request<Media>(`/api/media/${mediaId}`)
            .then(item => setActive(item))
            .catch(() => setActive(null))
        } else {
          if (mediaId) {
            const params = new URLSearchParams(window.location.search)
            params.delete('media')
            const state = { ...(event.state as HistorySnapshot), mediaId: undefined }
            delete state.mediaId
            window.history.replaceState(state, '', `${window.location.pathname}${params.size ? `?${params}` : ''}`)
          }
          setActive(null)
        }
      }
      if (event.state?.helpOrigin) setHelpOrigin(event.state.helpOrigin)
      if (event.state?.settingsOrigin) setSettingsOrigin(event.state.settingsOrigin)
    }
    window.addEventListener('popstate', back)
    return () => window.removeEventListener('popstate', back)
  }, [])
  function apply(value: Filters, target: Section = 'library', reelStart: number | null = null) {
    if (target === 'library' && (value.folders?.length || value.fileId)) target = 'search'
    if (target === 'reels') value = flickFilters(value)
    rememberScroll()
    destinationScroll(target, value)
    setReelsStart(reelStart)
    setReelId(reelStart)
    window.history[window.history.state?.lumaModal ? 'replaceState' : 'pushState'](
      {
        filters: value,
        section: target,
        scrollTop: scrollPositions.current.get(scrollKey(target, value)) ?? 0,
        ...(reelStart ? { mediaId: reelStart } : {}),
      },
      '',
      `${window.location.pathname}${queryString(value) ? `?${queryString(value)}` : ''}`,
    )
    setFilters(value)
    setSearch(value.q ?? '')
    setSelected(new Set())
    setSelectedFolders(new Set())
    setFolderCursor(undefined)
    setFilterOpen(false)
    setSection(target)
    if (target === 'reels') setExperience('flick')
    else if (target === 'panels') setExperience('panels')
    else if (['library', 'search', 'storage', 'collections'].includes(target)) setExperience('gallery')
  }
  function visitLibrary(item: Library) {
    if (!item.rootFolderId) {
      setInitialLibrary(item)
      return
    }
    apply({ libraryId: item.id, folderId: item.rootFolderId })
  }
  function switchExperience(value: Experience) {
    if (value === 'flick') navigateSection('reels')
    else if (value === 'panels') apply({}, 'panels')
    else apply(gallerySnapshot.current.filters, gallerySnapshot.current.section as Section)
    setExperience(value)
  }
  useEffect(() => {
    if (section === 'settings')
      requestAnimationFrame(() =>
        document
          .getElementById(`settings-${settingsAnchor ?? (settingsOrigin === 'gallery' ? 'general' : settingsOrigin)}`)
          ?.scrollIntoView?.(),
      )
    if (
      (section === 'reels' && applications?.flickEnabled === false) ||
      (section === 'panels' && applications?.panelsEnabled === false)
    )
      apply(gallerySnapshot.current.filters, 'library')
  }, [section, settingsOrigin, settingsAnchor, applications?.flickEnabled, applications?.panelsEnabled])
  function navigateSection(target: Section) {
    if (target === 'settings' && section !== 'settings') {
      setSettingsOrigin(experience)
      setSettingsAnchor(null)
    }
    setSearchFocusRequested(target === 'search')
    if (target === 'search' && section !== 'search') searchOrigin.current = 'search'
    if (target === 'storage') apply({ libraryId: filters.libraryId ?? libraryMemory.current.libraryId }, target)
    else if (target === 'collections') apply({}, target)
    else if (target === 'reels') {
      const saved = flickSnapshot.current.filters
      apply({ ...saved, ...reelsSortFields(reelsSort(), saved) }, target)
    } else if (target === 'library' || target === 'search')
      apply(
        section === 'storage' ||
          (gallerySnapshot.current.section === 'storage' && (experience === 'flick' || experience === 'panels'))
          ? galleryBrowseSnapshot.current.filters
          : experience === 'flick' || experience === 'panels'
            ? gallerySnapshot.current.filters
            : filters,
        target,
      )
    else {
      window.history.pushState({ filters, section: target }, '', window.location.href)
      setSection(target)
    }
    setSelecting(false)
    setSelected(new Set())
    setSelectedFolders(new Set())
  }
  // Help is its own history entry: the origin entry remembers its scroll position, and Back
  // pops to it so its section, filters and folder come back exactly as they were.
  function openHelp() {
    if (section === 'help') return
    rememberScroll()
    destinationScroll('help', filters)
    window.history.pushState({ filters, section: 'help', helpOrigin: section }, '', window.location.href)
    setHelpOrigin(section)
    setSection('help')
  }
  function closeHelp() {
    // Opened directly from a link there is no origin entry to pop, so leave for `from` in place.
    if (window.history.state?.helpOrigin) window.history.back()
    else {
      const value = { libraryId: filters.libraryId, folderId: filters.folderId }
      destinationScroll(helpOrigin, value)
      window.history.replaceState({ filters: value, section: helpOrigin }, '', window.location.href)
      setFilters(value)
      setSearch('')
      setSection(helpOrigin)
    }
  }
  const previousSection = useRef(section)
  useLayoutEffect(() => {
    const leftHelp = previousSection.current === 'help' && section !== 'help'
    previousSection.current = section
    const frame = requestAnimationFrame(() => {
      const scroller = visibleScroller()
      if (scroller) scroller.scrollTop = restoreScrollTop
      if (leftHelp) document.querySelector<HTMLElement>('[data-help-entry]')?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [section, queryString(filters), restoreScrollTop])

  // Typing replaces a previous keyword or exact file. Suggestions and Enter share
  // the same remaining filters, including the current folder and its descendants.
  const searchScope: Filters = {
    ...filters,
    q: undefined,
    fileId: undefined,
    recursive: section === 'library' && filters.folderId ? true : filters.recursive,
  }
  const suggestionParams = queryString(searchScope)
  function submitSearch() {
    if (!search.trim()) {
      clearSearch()
      return
    }
    if (section === 'library') searchOrigin.current = 'library'
    apply({ ...searchScope, q: search.trim() }, section === 'reels' ? 'reels' : 'search')
  }
  function chooseSuggestion(suggestion: SearchSuggestion) {
    if (section === 'library') searchOrigin.current = 'library'
    const target = section === 'reels' ? 'reels' : 'search'
    if (suggestion.kind === 'tag') {
      apply(
        { ...searchScope, tagged: undefined, tag: [...new Set([...(filters.tag ?? []), suggestion.label])] },
        target,
      )
      return
    }
    if (suggestion.kind === 'folder') {
      const folder = { libraryId: suggestion.libraryId ?? undefined, folderId: suggestion.id }
      if (section === 'reels') apply({ ...searchScope, folders: undefined, ...folder, recursive: true }, 'reels')
      else apply(folder, 'library')
      return
    }
    apply({ ...searchScope, fileId: suggestion.id }, target, section === 'reels' ? suggestion.id : null)
    if (section === 'reels') return
    void request<Media>(`/api/media/${suggestion.id}`)
      .then(item => openViewer(item))
      .catch(() => {
        /* the results still show the file */
      })
  }
  function clearSearch() {
    if (section === 'reels') {
      apply({ ...filters, q: undefined }, 'reels')
      return
    }
    if (section === 'library' || searchOrigin.current === 'library')
      apply({ ...libraryMemory.current, q: undefined }, 'library')
    else apply({}, 'search')
  }
  // Reset listings to their first page without remounting the pull indicator.
  async function refreshView() {
    await Promise.all([
      client.resetQueries({ queryKey: ['media'] }),
      client.resetQueries({ queryKey: ['folders'] }),
      client.invalidateQueries({ queryKey: ['libraries'] }),
    ])
  }
  async function pullRefresh() {
    try {
      const folderId =
        section === 'library' ? (folders.data?.current.id ?? filters.folderId ?? library?.rootFolderId) : undefined
      if (folderId) {
        const settings = libraries.data?.find(
          item => item.id === (folders.data?.current.libraryId ?? filters.libraryId),
        )
        await request<components['schemas']['ScanAccepted']>(`/api/folders/${folderId}/scans`, undefined, 'POST', {
          metadataMode: settings?.metadataMode ?? 'embedded',
          prioritize: true,
          shallow: true,
        })
        // Background scan checkpoints refresh results as discovery finishes.
        await Promise.all(['tasks', 'indexing', 'scan'].map(key => client.invalidateQueries({ queryKey: [key] })))
      }
      await refreshView()
    } catch (error) {
      showToast(errorMessage(error), 'danger')
    }
  }
  function select(id: number) {
    setSelected(old => {
      const next = new Set(old)
      if (next.has(id)) next.delete(id)
      else if (next.size + selectedFolders.size < 500) next.add(id)
      else {
        showToast(t('app:app.selectAtMost500ItemsAtATime'), 'danger')
        return old
      }
      return next
    })
  }
  function selectFolder(id: number) {
    setSelectedFolders(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else if (next.size + selected.size < 500) next.add(id)
      else showToast(t('app:app.selectAtMost500ItemsAtATime'), 'danger')
      return next
    })
  }
  async function selectAll() {
    setSelectingAll(true)
    try {
      const ids = new Set<number>()
      const folderIds = new Set<number>()
      let cursor: string | undefined
      let more = false
      if (section === 'library' && folders.data) {
        do {
          const page = await request<FolderPage>(
            `/api/folders?${new URLSearchParams({
              parentId: String(folders.data.current.id),
              covers: 'false',
              limit: String(Math.min(100, 500 - folderIds.size)),
              sort: folderSort,
              order: folderOrder,
              ...(cursor ? { cursor } : {}),
            })}`,
          )
          for (const folder of page.items) folderIds.add(folder.id)
          cursor = page.nextCursor ?? undefined
          more = !!cursor
        } while (cursor && folderIds.size < 500)
      }
      cursor = undefined
      while (ids.size + folderIds.size < 500) {
        const page: MediaPage = await request<MediaPage>(
          `/api/media?${queryString({ ...galleryFilters, limit: Math.min(200, 500 - folderIds.size - ids.size), cursor })}`,
        )
        for (const item of page.items) {
          ids.add(item.id)
          if (ids.size + folderIds.size === 500) break
        }
        cursor = page.nextCursor ?? undefined
        more ||= !!cursor
        if (!cursor) break
      }
      setSelected(ids)
      setSelectedFolders(folderIds)
      if (ids.size + folderIds.size === 500 && more)
        showToast(t('app:app.selectedTheFirst500MatchingItemsBulkOperationsSupport'))
    } catch (error) {
      showToast(errorMessage(error), 'danger')
    } finally {
      setSelectingAll(false)
    }
  }
  function openViewer(item: Media, slideshow = false) {
    // A closing menu can finish its Back traversal before React commits this selection.
    activeRef.current = item
    triggerId.current = item.id
    viewerStartId.current = item.id
    setRevealMediaId(null)
    viewerScrollTop.current = rememberScroll()
    setSlideshowStart(slideshow)
    setActive(item)
  }
  async function startSlideshow() {
    try {
      const scope = ungroupTags(galleryFilters)
      const first = (value: Filters) =>
        request<MediaPage>(`/api/media?${queryString({ ...value, limit: 1 })}`).then(page => page.items[0])
      let item = await first(scope)
      let nested: Filters | null = null
      if (!item && scope.folderId && !scope.recursive) {
        nested = { ...scope, recursive: true }
        item = await first(nested)
      }
      if (!item) {
        showToast(t('app:app.thereIsNothingHereToShowInASlideshow'), 'danger')
        return
      }
      setSlideshowFilters(nested)
      openViewer(item, true)
    } catch (error) {
      showToast(errorMessage(error), 'danger')
    }
  }
  // Continues the viewer's current place in Reels: same scope and filters, limited to
  // media that moves, starting at this item.
  function watchOnReels(item: Media) {
    const value = flickFilters(filters)
    const top = viewerScrollTop.current
    scrollPositions.current.set(scrollKey(section, filters), top)
    const returnParams = new URLSearchParams(queryString(filters))
    returnParams.set('media', String(item.id))
    const reelParams = new URLSearchParams(queryString(value))
    reelParams.set('media', String(item.id))
    reelParams.set('view', 'reels')
    // Turn the viewer's modal entry into a real return destination, then put Reels after it.
    // This is why browser Back can reopen the same item over the same gallery position.
    window.history.replaceState(
      { filters, section, scrollTop: top, mediaId: item.id, returnToViewer: true },
      '',
      `${window.location.pathname}?${returnParams}`,
    )
    window.history.pushState(
      { filters: value, section: 'reels', scrollTop: 0, mediaId: item.id },
      '',
      `${window.location.pathname}?${reelParams}`,
    )
    destinationScroll('reels', value, 0)
    setActive(null)
    setSlideshowStart(false)
    setSlideshowFilters(null)
    setReelsStart(item.id)
    setReelId(item.id)
    setFilters(value)
    setSearch(value.q ?? '')
    setSelected(new Set())
    setSelectedFolders(new Set())
    setFolderCursor(undefined)
    setFilterOpen(false)
    setSection('reels')
  }
  function restoreViewerPosition() {
    const focused = document.activeElement
    // History disposal can finish after the person has already focused another control.
    // Return focus only while it is still in the closing dialog or its Gallery surface.
    if (
      focused instanceof HTMLElement &&
      focused !== document.body &&
      focused !== scroll.current &&
      !focused.closest('[role="dialog"]') &&
      !scroll.current?.contains(focused)
    )
      return
    if (scroll.current && (triggerId.current === viewerStartId.current || slideshowFilters))
      scroll.current.scrollTop = viewerScrollTop.current
    const button = document.querySelector<HTMLButtonElement>(`button[data-media-id="${triggerId.current}"]`)
    if (button) button.focus({ preventScroll: true })
    else scroll.current?.focus({ preventScroll: true })
  }
  const hasViewOptions = Object.entries(filters).some(
    ([key, val]) =>
      !['q', 'cursor', 'limit'].includes(key) &&
      val !== undefined &&
      val !== '' &&
      !(Array.isArray(val) && !val.length),
  )
  const home = section === 'library' && !filters.q && !hasViewOptions
  const idleSearch = section === 'search' && !filters.q && !hasViewOptions
  const navItems: NavigationItem[] = [
    { id: 'library', label: t('app:app.library'), icon: Images },
    { id: 'collections', label: t('app:app.collections'), icon: Bookmark },
    { id: 'storage', label: t('app:storage.title'), icon: ChartPie },
  ]
  const galleryFilters: Filters = filters
  const showAllMedia = section === 'search' || (!home && !filters.libraryId)
  const galleryTitle =
    section === 'reels'
      ? t('app:app.flick')
      : section === 'collections'
        ? t('app:app.collections')
        : filters.q
          ? t('app:app.resultsFor', { value1: filters.q })
          : (folders.data?.current.name ??
            library?.name ??
            (showAllMedia ? t('app:app.allMedia') : t('app:app.library')))
  const showGallery = section !== 'collections' && (section === 'reels' || (!home && !idleSearch))
  const showBackgroundJobs = true
  // auto-fit/minmax has no equivalent in the fixed column-count scale. Cards still
  // need an explicit maximum so a sparse album row remains easy to scan on desktop.
  const helpParams = new URLSearchParams(queryString(filters))
  helpParams.set('view', 'help')
  helpParams.set('from', section === 'help' ? helpOrigin : section)
  const folderCards =
    section === 'library' && folders.data?.items.length ? (
      <section
        aria-label={t('app:app.folders')}
        className={
          detailsView ? 'flex flex-col gap-1 pb-4' : 'grid grid-cols-[repeat(auto-fill,minmax(9rem,24rem))] gap-3 pb-4'
        }
      >
        {folders.data.items.map(folder => (
          <article
            key={folder.id}
            className={`relative w-full overflow-hidden rounded-xl border border-line bg-surface hover:border-accent ${detailsView ? '' : 'max-w-sm'}`}
          >
            {/* One control opens the folder; its caption sits on the cover over a scrim that keeps white text legible on any photo or theme. */}
            <button
              type="button"
              aria-label={t(selecting ? 'app:app.selectFolder' : 'app:app.open', { value1: folder.name })}
              aria-pressed={selecting ? selectedFolders.has(folder.id) : undefined}
              title={folder.name}
              className="relative block w-full text-left focus-visible:ring-inset"
              onClick={() =>
                selecting
                  ? selectFolder(folder.id)
                  : apply({ ...filters, libraryId: folder.libraryId, folderId: folder.id })
              }
            >
              {detailsView ? (
                <span className="flex min-h-16 items-center gap-3 py-2 pl-3 pr-14">
                  <FolderOpen className="size-8 shrink-0 text-accent" />
                  <span className="min-w-0 break-all text-sm font-semibold">{folder.name}</span>
                </span>
              ) : (
                <>
                  <AlbumCover
                    images={coversById.get(folder.id) ?? folder.coverImages}
                    override={folder.coverOverride}
                    height="h-32 sm:h-36"
                    fallback={
                      <div className="flex h-full items-center justify-center pb-6 text-muted">
                        <FolderOpen className="size-8 sm:size-10" />
                      </div>
                    }
                  />
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center gap-1.5 bg-linear-to-t from-black/85 via-black/50 to-transparent px-3 pt-8 pb-2.5 text-white"
                  >
                    <FolderOpen className="size-3.5 shrink-0 opacity-80" />
                    <span className="truncate text-sm font-semibold [text-shadow:0_1px_2px_rgb(0_0_0/0.6)]">
                      {folder.name}
                    </span>
                  </span>
                </>
              )}
            </button>
            {selecting && (
              <label htmlFor={`folder-selection-${folder.id}`} className="absolute top-1 left-1 rounded-lg bg-canvas">
                <Checkbox
                  id={`folder-selection-${folder.id}`}
                  aria-label={t('app:app.selectFolder', { value1: folder.name })}
                  checked={selectedFolders.has(folder.id)}
                  onChange={() => selectFolder(folder.id)}
                />
              </label>
            )}
            {!selecting && (
              <div className="absolute top-1.5 right-1.5">
                <FolderActions
                  folder={folder}
                  libraryName={library?.name}
                  ancestors={[...folders.data!.ancestors, folders.data!.current]}
                  tone="overlay"
                />
              </div>
            )}
          </article>
        ))}
        {(folders.data.previousCursor || folders.data.nextCursor) && (
          <nav aria-label={t('app:app.folderPages')} className="col-span-full flex items-center justify-center gap-3">
            <QuietButton
              disabled={!folders.data.previousCursor}
              onClick={() => setFolderCursor(folders.data?.previousCursor ?? undefined)}
            >
              {t('app:app.previousFolders')}
            </QuietButton>
            <QuietButton
              disabled={!folders.data.nextCursor}
              onClick={() => setFolderCursor(folders.data?.nextCursor ?? undefined)}
            >
              {t('app:app.nextFolders')}
            </QuietButton>
          </nav>
        )}
      </section>
    ) : undefined
  return (
    <div
      className="luma-shell flex h-dvh min-h-0 flex-col overflow-hidden bg-canvas text-ink"
      data-background={appearance.value.background !== 'none'}
      onScrollCapture={event => {
        const target = event.target
        // Gallery suppresses virtualizer-driven scroll events while it restores itself;
        // every simpler scroll surface can be recorded directly here.
        if (
          target instanceof HTMLElement &&
          target.matches('[data-scroll-restore]') &&
          target.dataset.testid !== 'gallery-scroll'
        )
          recordScroll(target.scrollTop)
      }}
    >
      <AppearanceBackdrop appearance={appearance} />
      <AppIntroduction experience={experience} appearance={appearance.value} />
      <a
        href="#collection"
        className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-accent focus:p-3 focus:text-on-accent"
      >
        {t('app:app.skipToCollection')}
      </a>
      <StorageWarning
        onSettings={() => {
          navigateSection('settings')
          setSettingsAnchor('files')
        }}
      />
      {restored.isError && (
        <p role="alert" className="p-3 text-danger">
          {t('app:app.couldNotRestoreTheOpenItem', { error: errorMessage(restored.error) })}
        </p>
      )}
      {section !== 'panels' && (
        <SearchHeader
          logo={<AppSwitcher active={experience} onSelect={switchExperience} applications={applications} />}
          value={search}
          onChange={setSearch}
          onHome={() => apply({})}
          onFilters={() => setFilterOpen(true)}
          onSearch={submitSearch}
          onSuggestion={chooseSuggestion}
          searchRequested={searchFocusRequested}
          scope={`${section}:${queryString(filters)}`}
          suggestionsUrl={suggestionParams ? '/api/search/suggestions?' + suggestionParams : undefined}
          hideSearch={section === 'storage' || section === 'settings' || section === 'help'}
          onSettings={section !== 'settings' && section !== 'help' ? () => navigateSection('settings') : undefined}
          actions={
            section === 'settings' ? (
              <QuietButton onClick={() => switchExperience(settingsOrigin)}>
                {t('app:app.backTo', {
                  application:
                    settingsOrigin === 'flick'
                      ? t('app:app.flick')
                      : settingsOrigin === 'panels'
                        ? t('app:app.panels')
                        : t('app:app.gallery'),
                })}
              </QuietButton>
            ) : showBackgroundJobs && section !== 'reels' && section !== 'help' ? (
              <BackgroundJobsButton
                compact
                libraryId={
                  section === 'storage'
                    ? (filters.libraryId ?? libraries.data?.[0]?.id)
                    : home
                      ? undefined
                      : (filters.libraryId ?? folders.data?.current.libraryId)
                }
              />
            ) : undefined
          }
        />
      )}
      {filterRowVisible &&
        section !== 'storage' &&
        section !== 'settings' &&
        section !== 'help' &&
        section !== 'panels' && (
          <ActiveFilters libraryName={library?.name} filters={filters} onApply={value => apply(value, section)} />
        )}
      <div className="flex min-h-0 flex-1">
        <aside
          hidden={section === 'reels' || section === 'panels'}
          className={`${section === 'reels' || section === 'panels' ? 'hidden' : 'hidden md:flex'} w-56 shrink-0 flex-col border-r border-line p-3`}
        >
          <nav aria-label={t('app:app.primaryNavigation')} className="space-y-2">
            {navItems.map(item => {
              const Icon = item.icon
              const current = section === item.id
              return (
                <QuietButton
                  key={item.id}
                  aria-current={current ? 'page' : undefined}
                  className={`w-full justify-start ${current ? 'border-transparent bg-surface text-accent' : 'border-transparent'}`}
                  onClick={() => navigateSection(item.id as Section)}
                >
                  <Icon className="size-4" />
                  {item.label}
                </QuietButton>
              )
            })}
          </nav>
          <div className="mt-8 border-t border-line pt-4">
            <p className="mb-2 px-3 text-xs font-semibold uppercase tracking-wider text-muted">
              {t('app:app.libraries')}
            </p>
            {libraries.data?.map(item => (
              <QuietButton
                key={item.id}
                className={`mb-1 w-full justify-start border-transparent ${filters.libraryId === item.id && section === 'library' ? 'bg-surface' : ''}`}
                onClick={() => visitLibrary(item)}
              >
                <FolderOpen className="size-4" />
                <span className="truncate">{item.name}</span>
              </QuietButton>
            ))}
          </div>
          <footer data-testid="desktop-version" className="mt-auto px-3 pt-4 text-left text-xs text-muted">
            {t('app:app.lumaV', { version: packageJson.version })}
          </footer>
        </aside>
        <main
          key={`${section}:${queryString(filters)}`}
          id="collection"
          className="motion-page flex min-h-0 min-w-0 flex-1 flex-col"
          tabIndex={-1}
        >
          {section === 'panels' ? (
            <Suspense
              fallback={
                <p role="status" className="p-4">
                  {t('app:app.loadingPanels')}
                </p>
              }
            >
              <Panels
                logo={<AppSwitcher active="panels" onSelect={switchExperience} applications={applications} />}
                onSettings={() => navigateSection('settings')}
                showJobs={showBackgroundJobs}
              />
            </Suspense>
          ) : section === 'settings' ? (
            <div className="overflow-auto scroll-py-2 *:mx-auto *:w-full *:max-w-5xl" data-scroll-restore>
              <div className="flex flex-wrap gap-2 border-b border-line px-5 py-4">
                <QuietLink
                  data-help-entry
                  href={`?${helpParams}`}
                  onClick={event => {
                    event.preventDefault()
                    openHelp()
                  }}
                >
                  <CircleHelp className="size-4" />
                  {t('app:app.openTheHelpGuide')}
                </QuietLink>
              </div>
              <section id="settings-general" className="scroll-mt-4">
                <h2 className="border-b border-line px-5 py-6 text-3xl font-bold text-accent">
                  {t('app:app.general')}
                </h2>
                <UpdateSettings onWhatsNew={() => setWhatsNewOpen(true)} />
                <ThemePicker value={theme} onChange={setTheme} />
                <AppearanceSettings appearance={appearance} />
                <LibrarySettings />
                <div id="settings-files" className="scroll-mt-4">
                  <FileAccess />
                </div>
                <ApplicationSettings />
              </section>
              <Administration />
              <section id="settings-gallery" className="scroll-mt-4">
                <h2 className="border-b border-line px-5 py-6 text-3xl font-bold text-accent">
                  {t('app:app.gallery')}
                </h2>
                <AlbumCoverSettings />
                <StreamLinkSettings />
                <TranscodeSettings />
                <SettingsSection
                  title={t('app:app.randomMediaURL')}
                  description={t('app:app.generateAReusableRandomMediaLinkUsingYourGallery')}
                >
                  <RandomUrls filters={galleryBrowseSnapshot.current.filters} />
                </SettingsSection>
                <SettingsSection
                  title={t('app:app.metadataExchange')}
                  description={t('app:app.downloadMetadataAndDislikedPathsFromYourLibrary')}
                >
                  <MetadataExchange dislikes heading={false} />
                </SettingsSection>
                <HiddenFolders />
              </section>
              {applications?.flickEnabled !== false && (
                <section id="settings-flick" className="scroll-mt-4">
                  <h2 className="border-b border-line px-5 py-6 text-3xl font-bold text-accent">
                    {t('app:app.flick')}
                  </h2>
                  <ReelsSortSettings />
                  <p className="px-5 pb-5 text-sm text-muted">
                    {t('app:app.playbackMuteAndAutoScrollControlsAreInThe')}
                  </p>
                </section>
              )}
              {applications?.panelsEnabled !== false && (
                <section id="settings-panels" className="scroll-mt-4">
                  <h2 className="border-b border-line px-5 py-6 text-3xl font-bold text-accent">
                    {t('app:app.panels')}
                  </h2>
                  <SettingsSection
                    title={t('app:app.comicLocationsAndReader')}
                    description={t('app:app.chooseComicLocationsWithinYourConfiguredLibrariesSavedReading')}
                  >
                    <QuietButton onClick={() => switchExperience('panels')}>
                      {t('app:app.manageComicLocationsInPanels')}
                    </QuietButton>
                  </SettingsSection>
                </section>
              )}
              <SettingsSection
                title={t('app:app.about')}
                description={t('app:app.versionAndProjectInformationForThisLumaInstallation')}
              >
                <div className="flex flex-col items-start gap-2 text-sm">
                  <p>
                    <span className="font-medium">{'Luma'}</span>{' '}
                    <span className="text-muted">{t('app:app.v', { version: packageJson.version })}</span>
                  </p>
                  <p className="text-muted">{t('app:app.createdBySameerTrivedi')}</p>
                  <QuietLink href="https://github.com/sameert89/luma" target="_blank" rel="noreferrer">
                    <GitFork className="size-4" aria-hidden="true" />
                    {t('app:app.gitHub')}
                  </QuietLink>
                </div>
              </SettingsSection>
            </div>
          ) : section === 'storage' ? (
            <Suspense fallback={<LoaderCircle className="m-auto animate-spin" />}>
              <Storage
                libraries={libraries.data ?? []}
                initialLibrary={filters.libraryId}
                folderId={filters.folderId}
                drill={(libraryId, folderId, kind) => {
                  apply({ libraryId, folderId }, 'storage')
                  window.history.replaceState(
                    {
                      ...window.history.state,
                      storageView: { library: libraryId, kind, files: false, expanded: false, cursors: [] },
                    },
                    '',
                  )
                }}
                switchLibrary={id => apply({ libraryId: id }, 'storage')}
                restoreTop={restoreScrollTop}
                open={openViewer}
                locate={(libraryId, folderId, id, name, size) => {
                  apply({ libraryId, folderId })
                  setRevealMediaId(id ?? null)
                  window.history.replaceState(
                    { ...window.history.state, storageTarget: { id, name, size } },
                    '',
                    window.location.href,
                  )
                }}
              />
            </Suspense>
          ) : section === 'help' ? (
            <Help onBack={closeHelp} />
          ) : (
            <>
              {located && (
                <div className="flex shrink-0 items-center gap-3 border-b border-line bg-surface px-4 py-1 text-sm">
                  <QuietButton compact onClick={() => window.history.back()}>
                    {t('app:storage.back')}
                  </QuietButton>
                  <span className="min-w-0 flex-1 truncate" dir="auto" title={located.name}>
                    {located.name.split('/').pop()}
                  </span>
                  <strong className="shrink-0 tabular-nums text-accent">{bytes(located.size)}</strong>
                </div>
              )}
              {section !== 'reels' && (
                <div className="shrink-0 space-y-2 px-4 pb-2 pt-3 sm:px-6 sm:pb-3 sm:pt-4">
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {section === 'library' && filters.folderId && (
                        <FolderOpen className="size-5 shrink-0 text-accent" />
                      )}
                      <h1
                        className="min-w-0 truncate text-xl font-semibold sm:text-2xl"
                        title={home ? t('app:app.yourLibraries') : galleryTitle}
                      >
                        {home ? t('app:app.yourLibraries') : galleryTitle}
                      </h1>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {showGallery && (
                        <>
                          <IconButton
                            label={t(detailsView ? 'browse:gallery.thumbnailView' : 'browse:gallery.detailsView')}
                            aria-pressed={detailsView}
                            onClick={() => {
                              const next = !detailsView
                              setDetailsView(next)
                              localStorage.setItem('luma-gallery-view', next ? 'details' : 'thumbnails')
                            }}
                          >
                            {detailsView ? <LayoutGrid className="size-4" /> : <List className="size-4" />}
                          </IconButton>
                          <IconButton
                            label={selecting ? t('app:app.doneSelecting') : t('app:app.selectMedia')}
                            onClick={() => {
                              setSelecting(!selecting)
                              if (selecting) {
                                setSelected(new Set())
                                setSelectedFolders(new Set())
                              }
                            }}
                          >
                            {selecting ? <Check className="size-4" /> : <CopyCheck className="size-4" />}
                          </IconButton>
                          {!selecting && (section === 'library' || section === 'search') && (
                            <FileManagementButton
                              libraryId={filters.libraryId}
                              active={fileManaging}
                              onToggle={() => setFileManaging(value => !value)}
                            />
                          )}
                          {selecting && (
                            <IconButton
                              label={t('app:app.selectAll')}
                              disabled={selectingAll}
                              onClick={() => void selectAll()}
                            >
                              {selectingAll ? (
                                <LoaderCircle className="size-4 motion-safe:animate-spin" />
                              ) : (
                                <ListChecks className="size-4" />
                              )}
                            </IconButton>
                          )}
                          {!selecting && (
                            <GalleryActions
                              folder={section === 'library' ? folders.data?.current : undefined}
                              libraryName={library?.name}
                              ancestors={folders.data?.ancestors}
                              onHidden={() =>
                                apply({ ...filters, folderId: folders.data?.current.parentId ?? undefined })
                              }
                              onSlideshow={() => void startSlideshow()}
                              onRefresh={() => {
                                setRefresh(value => value + 1)
                                void refreshView()
                              }}
                              filtersVisible={filtersVisible}
                              onToggleFilters={toggleFilters}
                              onFilters={() => setFilterOpen(true)}
                              onClearFilters={() => apply({}, section)}
                            />
                          )}
                        </>
                      )}
                    </div>
                  </div>
                  {showGallery &&
                    (selecting ? selected.size + selectedFolders.size > 0 : fileManaging || clipboard) && (
                      <FileToolbar
                        compact={selecting}
                        libraryId={filters.libraryId}
                        folderId={
                          filters.folders?.length
                            ? undefined
                            : (filters.folderId ?? folders.data?.current.id ?? library?.rootFolderId ?? undefined)
                        }
                        selected={selected}
                        selectedFolders={selectedFolders}
                        onClipboard={() => {
                          setSelected(new Set())
                          setSelectedFolders(new Set())
                          setSelecting(false)
                        }}
                        onQueued={() => {
                          setSelected(new Set())
                          setSelectedFolders(new Set())
                          setSelecting(false)
                        }}
                      />
                    )}
                  {section === 'library' && folders.data && (
                    <>
                      {folders.data.ancestors.length > 0 && (
                        <nav
                          aria-label={t('app:app.folderBreadcrumb')}
                          className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto whitespace-nowrap text-sm text-muted"
                        >
                          {[...folders.data.ancestors, folders.data.current].map((folder, index) => (
                            <span key={folder.id} className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                className="rounded-full px-2 py-1 hover:bg-surface hover:text-ink"
                                disabled={selecting}
                                onClick={() => apply({ ...filters, libraryId: folder.libraryId, folderId: folder.id })}
                              >
                                {folder.name}
                              </button>
                              {index < folders.data.ancestors.length && <ChevronRight className="size-3" />}
                            </span>
                          ))}
                        </nav>
                      )}
                    </>
                  )}
                  {(selected.size > 0 || selectedFolders.size > 0) && (
                    <div className="flex min-w-0 items-center gap-1 rounded-2xl bg-surface px-2 py-1">
                      <p className="mr-auto min-w-0 truncate text-sm">
                        {t('app:app.selected', {
                          count: selected.size + selectedFolders.size,
                        })}
                      </p>
                      <IconButton
                        label={t('app:app.editTags')}
                        disabled={!selected.size}
                        onClick={() => setBulkOpen(true)}
                      >
                        <Tag className="size-4" />
                      </IconButton>
                      {selected.size > 0 && (
                        <SelectionTranscode mediaIds={[...selected]} libraryId={filters.libraryId} />
                      )}
                      <IconButton
                        label={t('app:app.clearSelection')}
                        onClick={() => {
                          setSelected(new Set())
                          setSelectedFolders(new Set())
                        }}
                      >
                        <X className="size-4" />
                      </IconButton>
                    </div>
                  )}
                </div>
              )}
              {section === 'collections' ? (
                <Collections onChoose={value => apply(value, 'search')} />
              ) : libraries.data?.length === 0 ? (
                <section className="mx-auto flex max-w-lg flex-col items-center gap-4 p-10 text-center">
                  <FolderOpen className="size-12 text-accent" />
                  <h2 className="text-xl font-semibold">{t('app:app.connectYourFirstLibrary')}</h2>
                  <p className="leading-relaxed text-muted">
                    {t('app:app.addAMediaFolderInTheServerConfigurationThen')}
                  </p>
                </section>
              ) : idleSearch ? (
                <section className="mx-auto flex max-w-lg flex-col items-center gap-4 p-10 text-center">
                  <Search className="size-12 text-muted" />
                  <h2 className="text-xl font-semibold">{t('app:app.searchYourMedia')}</h2>
                  <p className="text-sm leading-relaxed text-muted">
                    {t('app:app.typeASearchOrOpenFiltersToChooseExactly')}
                  </p>
                </section>
              ) : home ? (
                <div className="overflow-auto p-4 sm:p-6" data-scroll-restore>
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(9rem,24rem))] gap-3">
                    {libraries.data?.map(item => (
                      <article
                        key={item.id}
                        className="relative w-full max-w-sm overflow-hidden rounded-xl border border-line bg-surface hover:border-accent"
                      >
                        <button
                          type="button"
                          aria-label={t('app:app.open', { value1: item.name })}
                          title={item.name}
                          className="relative block w-full text-left focus-visible:ring-inset"
                          onClick={() => visitLibrary(item)}
                        >
                          <AlbumCover
                            images={item.coverImages}
                            override={item.coverOverride}
                            height="h-32 sm:h-36"
                            fallback={
                              <div className="flex h-full items-center justify-center pb-6 text-muted">
                                <Images className="size-8 sm:size-10" />
                              </div>
                            }
                          />
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end gap-1.5 bg-linear-to-t from-black/85 via-black/50 to-transparent px-3 pt-8 pb-2.5 text-white"
                          >
                            <FolderOpen className="mb-0.5 size-3.5 shrink-0 opacity-80" />
                            <span className="min-w-0">
                              <span className="block truncate text-sm font-semibold [text-shadow:0_1px_2px_rgb(0_0_0/0.6)]">
                                {item.name}
                              </span>
                              {!item.rootFolderId && (
                                <span className="block text-xs text-white/80">{t('app:app.startIndexing')}</span>
                              )}
                            </span>
                          </span>
                        </button>
                        {item.rootFolderId && (
                          <div className="absolute top-1.5 right-1.5">
                            <FolderActions
                              folder={{
                                id: item.rootFolderId,
                                libraryId: item.id,
                                parentId: null,
                                name: item.name,
                                coverUrl: item.coverUrl,
                                coverOverride: item.coverOverride,
                                coverImages: item.coverImages,
                              }}
                              libraryName={item.name}
                              tone="overlay"
                            />
                          </div>
                        )}
                      </article>
                    ))}
                  </div>
                </div>
              ) : (
                <>
                  {section === 'reels' ? (
                    <Suspense
                      fallback={
                        <p role="status" className="p-4">
                          {t('app:app.loadingFlick')}
                        </p>
                      }
                    >
                      <Reels
                        key={`${queryString(filters)}:${refresh}:${reelsStart ?? ''}`}
                        filters={filters}
                        startId={reelsStart}
                        viewerOpen={!!active}
                        filtersVisible={reelsFiltersVisible}
                        onToggleFilters={toggleReelsFilters}
                        onItemChange={setReelId}
                        onFilters={() => setFilterOpen(true)}
                        onOpenViewer={item => {
                          triggerId.current = item.id
                          setActive(item)
                        }}
                      />
                    </Suspense>
                  ) : (
                    <Gallery
                      key={`${section}:${queryString(galleryFilters)}:${refresh}`}
                      filters={galleryFilters}
                      detailsView={detailsView}
                      selected={selected}
                      selecting={selecting}
                      onSelect={select}
                      onOpen={item => openViewer(item)}
                      scrollerRef={scroll}
                      leadingContent={folderCards}
                      scopePending={
                        section === 'library' &&
                        (libraries.isPending ||
                          (!filters.folders?.length &&
                            !!(filters.folderId || library?.rootFolderId) &&
                            folders.isPending))
                      }
                      scopeError={section === 'library' ? folders.error : null}
                      restoreScrollTop={restoreScrollTop}
                      locatedId={located?.id}
                      revealMediaId={revealMediaId}
                      onRevealComplete={finishReveal}
                      onScrollPosition={recordScroll}
                      onPullRefresh={pullRefresh}
                    />
                  )}
                </>
              )}
              {libraries.isError && (
                <p role="alert" className="p-5 text-danger">
                  {errorMessage(libraries.error)}
                </p>
              )}
              {folders.isError && (
                <p role="alert" className="px-4 text-sm text-danger">
                  {errorMessage(folders.error)}
                </p>
              )}
            </>
          )}
        </main>
      </div>
      {section !== 'reels' && section !== 'panels' && (
        <BottomNavigation items={navItems} active={section} onChange={id => navigateSection(id as Section)} />
      )}
      <Toast toast={toast} onDismiss={dismissToast} />
      <UpdateNotice />
      <WhatsNew open={whatsNewOpen} onOpenChange={setWhatsNewOpen} />
      <LibrarySetup
        library={initialLibrary}
        onClose={() => setInitialLibrary(null)}
        onReady={(libraryId, rootFolderId) => {
          setInitialLibrary(null)
          apply({ libraryId, ...(rootFolderId ? { folderId: rootFolderId } : {}) })
        }}
      />
      <Modal
        open={filterOpen}
        onOpenChange={setFilterOpen}
        title={t('app:app.filtersAndSorting')}
        description={t('app:app.narrowTheCurrentMediaView')}
        sheet
      >
        <FilterForm
          flick={section === 'reels'}
          value={filters}
          onApply={value =>
            apply(value, section === 'reels' ? 'reels' : section === 'library' && !value.q ? 'library' : 'search')
          }
        />
      </Modal>
      <Modal
        open={bulkOpen}
        onOpenChange={setBulkOpen}
        title={t('app:app.tagItems', { count: selected.size })}
        description={t('app:app.addOrRemoveATagOnEverySelectedItem')}
        sheet
      >
        <div className="overflow-auto p-5">
          <TagEditor mediaIds={[...selected]} bulk />
          <div className="mt-6">
            <MetadataExchange mediaIds={[...selected]} />
          </div>
        </div>
      </Modal>
      <FileConflictDialog />
      {active && (
        <Viewer
          active={active}
          filters={
            section === 'storage'
              ? { libraryId: active.libraryId, folderId: active.folderId }
              : (slideshowFilters ?? galleryFilters)
          }
          startSlideshow={slideshowStart}
          onChange={item => {
            activeRef.current = item
            triggerId.current = item.id
            setActive(item)
          }}
          onRenameQueued={() => showToast(t('app:app.renameQueuedFollowProgressInBackgroundJobs'))}
          onDeleteQueued={fallback => {
            triggerId.current = fallback?.id ?? null
            showToast(t('app:app.deletionQueuedFollowProgressInBackgroundJobs'))
          }}
          onWatchReels={watchOnReels}
          onClose={() => {
            activeRef.current = null
            setActive(null)
            setSlideshowStart(false)
            setSlideshowFilters(null)
          }}
          onExitComplete={() => {
            if (activeRef.current) return
            if (section !== 'reels') {
              const params = new URLSearchParams(window.location.search)
              params.delete('media')
              const state = { ...window.history.state }
              delete state.mediaId
              delete state.returnToViewer
              window.history.replaceState(state, '', `${window.location.pathname}${params.size ? `?${params}` : ''}`)
            }
            if (
              section !== 'reels' &&
              section !== 'storage' &&
              !slideshowFilters &&
              triggerId.current &&
              triggerId.current !== viewerStartId.current
            )
              setRevealMediaId(triggerId.current)
            else requestAnimationFrame(restoreViewerPosition)
          }}
          restoreFocus={restoreViewerPosition}
        />
      )}
    </div>
  )
}
