import { ChevronRight } from 'lucide-react'
import { removeFolder, useSelection } from './searchScope'
import type { SearchSuggestion } from '../../components/ui/SearchHeader'
import { t } from '../../lib/i18n'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { shuffleSeed } from './shuffleSeed'
import { Button } from '../../components/ui/Button'
import { Checkbox, Field, Input, QuietButton, Select } from '../../components/ui/Controls'
import { tagTone } from '../../components/ui/TagTone'
import { queryString, request, type Filters, type Tag, type Library } from './api'

// Order-independent: two filter sets are the same when they browse to the same place.
const fingerprint = (value: Filters) =>
  [...new URLSearchParams(queryString(value))]
    .map(([key, item]) => `${key}=${item}`)
    .sort()
    .join('&')

function FilterSection({
  title,
  active,
  summary,
  children,
}: {
  title: string
  active: boolean
  summary?: string
  children: ReactNode
}) {
  return (
    <details open={active} className="group border-b border-line">
      <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 py-2 text-sm font-semibold text-ink">
        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted group-open:rotate-90" />
        <span className="shrink-0">{title}</span>
        {summary && <span className="truncate text-xs font-normal text-muted group-open:hidden">{summary}</span>}
      </summary>
      <div className="space-y-3 pb-4">{children}</div>
    </details>
  )
}

export function FilterForm({
  value,
  onApply,
  flick = false,
}: {
  flick?: boolean
  value: Filters
  onApply: (filters: Filters) => void
}) {
  const [draft, setDraft] = useState<Filters>(value)
  // Use the applied filters so clearing or editing a field doesn't collapse its section.
  const has = (...keys: (keyof Filters)[]) =>
    keys.some(key => {
      const item = value[key]
      return Array.isArray(item) ? item.length > 0 : item != null && item !== ''
    })
  const [tag, setTag] = useState('')
  const [folderText, setFolderText] = useState('')
  const [findingFolders, setFindingFolders] = useState(false)
  const folderPicker = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!findingFolders) return
    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && !folderPicker.current?.contains(event.target)) setFindingFolders(false)
    }
    document.addEventListener('pointerdown', dismissOutside, true)
    document.addEventListener('focusin', dismissOutside, true)
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true)
      document.removeEventListener('focusin', dismissOutside, true)
    }
  }, [findingFolders])
  const [findingTags, setFindingTags] = useState(false)
  const selection = useSelection(draft)
  const folderChoices = useQuery({
    queryKey: ['search-suggestions', 'folders', draft.libraryId, selection.folders, folderText],
    queryFn: ({ signal }) =>
      request<SearchSuggestion[]>(
        '/api/search/suggestions?foldersOnly=true&' +
          queryString({ libraryId: draft.libraryId, folders: selection.folders, q: folderText, limit: 20 }),
        signal,
      ),
    enabled: findingFolders,
  })
  const choices = folderChoices.data?.filter(item => !selection.folders.includes(item.id)) ?? []
  const singleType = flick && !!draft.mediaType && draft.mediaType !== 'motion'
  const recursiveId = useId()
  const libraries = useQuery({
    queryKey: ['libraries'],
    queryFn: ({ signal }) => request<Library[]>('/api/libraries', signal),
  })
  const atRoot = draft.folderId && libraries.data?.some(item => item.rootFolderId === draft.folderId)
  const suggestions = useQuery({
    queryKey: ['tags', 'filter', tag],
    queryFn: ({ signal }) => request<Tag[]>(`/api/tags?prefix=${encodeURIComponent(tag)}`, signal),
    enabled: findingTags,
    gcTime: 0,
  })
  function set(key: keyof Filters, val: string | number | boolean | undefined) {
    setDraft(old => ({ ...old, [key]: val }))
  }
  const number = (key: keyof Filters, label: string, min = 0, step = '1') => (
    <Field key={key} label={label}>
      <Input
        type="number"
        min={min}
        step={step}
        value={String(draft[key] ?? '')}
        onChange={event => set(key, event.target.value === '' ? undefined : Number(event.target.value))}
      />
    </Field>
  )
  const text = (key: keyof Filters, label: string, placeholder?: string) => (
    <Field key={key} label={label}>
      <Input
        maxLength={200}
        placeholder={placeholder}
        value={String(draft[key] ?? '')}
        onChange={event => set(key, event.target.value || undefined)}
      />
    </Field>
  )
  const twoColumns = 'grid grid-cols-1 gap-3 sm:grid-cols-2'
  // Until something changes the buttons sit at the end of the form. The first edit lifts them
  // to the bottom edge, where they stay in reach until the form is scrolled to its end.
  const changed = fingerprint(draft) !== fingerprint(value)
  return (
    <form
      className="flex min-h-0 min-w-0 flex-col"
      onSubmit={event => {
        event.preventDefault()
        onApply({ ...draft, tagMode: draft.tag?.length ? draft.tagMode : undefined })
      }}
    >
      <div className="min-w-0 p-5">
        <FilterSection title={t('browse:filterForm.orderAndGrouping')} active={has('sort', 'order', 'groupBy')}>
          <div className={twoColumns}>
            <Field label={t('browse:filterForm.sortBy')}>
              <Select
                value={draft.sort ?? 'modified'}
                onChange={event =>
                  setDraft(old => ({
                    ...old,
                    sort: event.target.value,
                    seed: event.target.value === 'shuffle' ? (old.seed ?? shuffleSeed()) : undefined,
                  }))
                }
              >
                <option value="modified">{t('browse:filterForm.modifiedDate')}</option>
                <option value="captured">{t('browse:filterForm.capturedDate')}</option>
                <option value="name">{t('browse:filterForm.name')}</option>
                <option value="type">{t('browse:filterForm.type')}</option>
                <option value="size">{t('browse:filterForm.size')}</option>
                <option value="shuffle">{t('browse:filterForm.shuffle')}</option>
              </Select>
            </Field>
            <Field label={t('browse:filterForm.sortDirection')}>
              <Select
                value={draft.order ?? 'desc'}
                onChange={event => set('order', event.target.value)}
                className="disabled:cursor-not-allowed disabled:bg-surface disabled:opacity-40"
                disabled={draft.sort === 'shuffle'}
              >
                <option value="desc">{t('browse:filterForm.descending')}</option>
                <option value="asc">{t('browse:filterForm.ascending')}</option>
              </Select>
            </Field>
            <Field label={t('browse:filterForm.groupBy')}>
              <Select
                value={singleType && draft.groupBy === 'type' ? 'none' : (draft.groupBy ?? 'none')}
                onChange={event => set('groupBy', event.target.value)}
              >
                <option value="none">{t('browse:filterForm.noGrouping')}</option>
                {!flick && <option value="tag">{t('browse:filterForm.tags')}</option>}
                <option value="folder">{t('browse:filterForm.folder')}</option>
                <option value="date">{t('browse:filterForm.date')}</option>
                {!singleType && <option value="type">{t('browse:filterForm.type')}</option>}
              </Select>
            </Field>
            {draft.sort === 'shuffle' && (
              <QuietButton onClick={() => set('seed', shuffleSeed())}>{t('browse:filterForm.reshuffle')}</QuietButton>
            )}
          </div>
          {draft.sort === 'shuffle' && <p className="text-sm text-muted">{t('browse:filterForm.shuffleDirection')}</p>}
          <p className="mt-2 text-sm text-muted">
            {t(
              flick ? 'browse:filterForm.flickGroups' : 'browse:filterForm.foldersAreSortedByNameAndFollowTheSelected',
            )}
          </p>
        </FilterSection>
        <FilterSection
          title={t('browse:filterForm.media')}
          active={has('mediaType', 'orientation', 'preference', 'availability', 'tagged')}
        >
          <div className={twoColumns}>
            <Field label={t('browse:filterForm.mediaType')}>
              <Select
                value={draft.mediaType ?? ''}
                onChange={event => set('mediaType', event.target.value || undefined)}
              >
                <option value="">{t('browse:filterForm.photosAndVideos')}</option>
                <option value="image">{t('browse:filterForm.photos')}</option>
                <option value="video">{t('browse:filterForm.videos')}</option>
                <option value="gif">{t('browse:filterForm.gIFs')}</option>
                <option value="motion">{t('browse:filterForm.videosAndGIFs')}</option>
              </Select>
            </Field>
            <Field label={t('browse:filterForm.orientation')}>
              <Select
                value={draft.orientation ?? ''}
                onChange={event => set('orientation', event.target.value || undefined)}
              >
                <option value="">{t('browse:filterForm.anyOrientation')}</option>
                <option value="landscape">{t('browse:filterForm.landscape')}</option>
                <option value="portrait">{t('browse:filterForm.portrait')}</option>
                <option value="square">{t('browse:filterForm.square')}</option>
              </Select>
            </Field>
            <Field label={t('browse:filterForm.favouriteState')}>
              <Select
                value={draft.preference ?? ''}
                onChange={event => set('preference', event.target.value || undefined)}
              >
                <option value="">{t('browse:filterForm.anyItem')}</option>
                <option value="liked">{t('browse:filterForm.favourites')}</option>
                <option value="disliked">{t('browse:filterForm.hidden')}</option>
                <option value="neutral">{t('browse:filterForm.unrated')}</option>
              </Select>
            </Field>
            {!flick && (
              <Field label={t('browse:filterForm.availability')}>
                <Select
                  value={draft.availability ?? 'present'}
                  onChange={event => set('availability', event.target.value)}
                >
                  <option value="present">{t('browse:filterForm.present')}</option>
                  <option value="missing">{t('browse:filterForm.missing')}</option>
                  <option value="all">{t('browse:filterForm.allRecords')}</option>
                </Select>
              </Field>
            )}
            <Field label={t('browse:filterForm.tagState')}>
              <Select
                value={draft.tagged === undefined ? '' : String(draft.tagged)}
                onChange={event =>
                  setDraft(old => ({
                    ...old,
                    tagged: event.target.value === '' ? undefined : event.target.value === 'true',
                    ...(event.target.value === 'false'
                      ? { tag: undefined, tagMode: undefined, collectionTag: undefined }
                      : {}),
                  }))
                }
              >
                <option value="">{t('browse:filterForm.anyItem')}</option>
                <option value="true">{t('browse:filterForm.tagged')}</option>
                <option value="false">{t('browse:filterForm.untagged')}</option>
              </Select>
            </Field>
          </div>
        </FilterSection>
        <FilterSection
          title={t('browse:filterForm.locationAndName')}
          active={has('libraryId', 'folderId', 'folders', 'fileId', 'q', 'path', 'startsWith', 'endsWith', 'extension')}
          summary={[draft.q, draft.fileId && selection.fileLabel, ...selection.folders.map(selection.folderLabel)]
            .filter(Boolean)
            .join(' · ')}
        >
          {draft.fileId && (
            <QuietButton
              className="max-w-full"
              onClick={() => set('fileId', undefined)}
              aria-label={t('browse:filterForm.clearFile')}
            >
              <span className="whitespace-normal break-all">
                {t('ui:searchHeader.file')}: {selection.filePath}
              </span>{' '}
              ×
            </QuietButton>
          )}
          <Field label={t('browse:filterForm.keyword')}>
            <Input
              maxLength={200}
              value={draft.q ?? ''}
              onChange={event => setDraft(old => ({ ...old, q: event.target.value || undefined, fileId: undefined }))}
            />
          </Field>
          <Field label={t('browse:filterForm.library')}>
            <Select
              value={draft.libraryId ?? ''}
              onChange={event =>
                setDraft(old => ({
                  ...old,
                  libraryId: event.target.value ? Number(event.target.value) : undefined,
                  folderId: undefined,
                  folders: !event.target.value && !atRoot && selection.folders.length ? selection.folders : undefined,
                  recursive: event.target.value || atRoot ? undefined : old.recursive,
                }))
              }
            >
              <option value="">{t('browse:filterForm.allLibraries')}</option>
              {libraries.data?.map(item => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </Select>
          </Field>
          <div className="flex flex-wrap gap-2">
            {selection.folders.map(id => (
              <QuietButton
                key={id}
                className="max-w-full"
                aria-label={t('browse:filterForm.removeFolder', { name: selection.folderLabel(id) })}
                onClick={() => setDraft(removeFolder(draft, id))}
              >
                <span className="whitespace-normal break-all">{selection.folderLabel(id)}</span> ×
              </QuietButton>
            ))}
            {!!selection.folders.length && (
              <QuietButton
                variant="plain"
                onClick={() => setDraft({ ...draft, folderId: undefined, folders: undefined, recursive: undefined })}
              >
                {t('browse:filterForm.clearFolderScope')}
              </QuietButton>
            )}
          </div>
          <div ref={folderPicker} className="space-y-2">
            <Field label={t('browse:filterForm.addFolder')}>
              <Input
                value={folderText}
                maxLength={200}
                autoComplete="off"
                placeholder={t('browse:filterForm.findFolder')}
                onFocus={() => setFindingFolders(true)}
                onChange={event => {
                  setFolderText(event.target.value)
                  setFindingFolders(true)
                }}
                onKeyDown={event => {
                  if (event.key === 'Enter') event.preventDefault()
                }}
              />
            </Field>
            {findingFolders && (
              <div className="max-h-48 overflow-y-auto overscroll-contain rounded-xl bg-surface">
                {selection.folders.length >= 50 ? (
                  <p className="p-3 text-sm">{t('browse:filterForm.folderLimit')}</p>
                ) : (
                  choices.map(item => (
                    <button
                      key={item.id}
                      className="block min-h-11 w-full px-3 py-2 text-left text-sm hover:bg-canvas"
                      type="button"
                      onClick={() => {
                        setDraft({
                          ...draft,
                          folderId: undefined,
                          folders: atRoot ? [item.id] : [...selection.folders, item.id],
                          recursive: draft.recursive ?? true,
                        })
                        setFolderText('')
                      }}
                    >
                      <span className="block break-all">{item.label}</span>
                      <span className="block break-all text-xs text-muted">{item.detail}</span>
                    </button>
                  ))
                )}
                {!choices.length && !folderChoices.isFetching && (
                  <p className="p-3 text-sm text-muted">{t('browse:filterForm.noFolders')}</p>
                )}
              </div>
            )}
          </div>
          <div className={twoColumns}>
            {text('path', t('browse:filterForm.pathContains'))}
            {text('startsWith', t('browse:filterForm.nameStartsWith'))}
            {text('endsWith', t('browse:filterForm.nameEndsWith'))}
            <Field label={t('browse:filterForm.extensions')}>
              <Input
                value={draft.extension?.join(', ') ?? ''}
                placeholder={t('browse:filterForm.extensionsExample')}
                onChange={event =>
                  setDraft(old => ({
                    ...old,
                    extension: event.target.value
                      .split(',')
                      .map(x => x.trim())
                      .filter(Boolean),
                  }))
                }
              />
            </Field>
          </div>
          {!!selection.folders.length && (
            <label htmlFor={recursiveId} className="flex min-h-11 cursor-pointer items-center gap-3 text-sm text-muted">
              <Checkbox
                id={recursiveId}
                checked={draft.recursive ?? false}
                onChange={event => set('recursive', event.target.checked)}
              />
              {t('browse:filterForm.includeSubfolders')}
            </label>
          )}
        </FilterSection>
        <FilterSection title={t('browse:filterForm.date')} active={has('dateFrom', 'dateTo')}>
          <div className={twoColumns}>
            <Field label={t('browse:filterForm.fromUTC')}>
              <Input
                type="datetime-local"
                value={draft.dateFrom?.slice(0, 16) ?? ''}
                onChange={event => set('dateFrom', event.target.value ? `${event.target.value}:00Z` : undefined)}
              />
            </Field>
            <Field label={t('browse:filterForm.beforeUTC')}>
              <Input
                type="datetime-local"
                value={draft.dateTo?.slice(0, 16) ?? ''}
                onChange={event => set('dateTo', event.target.value ? `${event.target.value}:00Z` : undefined)}
              />
            </Field>
          </div>
        </FilterSection>
        <FilterSection
          title={t('browse:filterForm.sizeAndDimensions')}
          active={has(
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
          )}
        >
          <div className={`mt-4 ${twoColumns}`}>
            {number('minDurationSeconds', t('browse:filterForm.minDuration'))}
            {number('maxDurationSeconds', t('browse:filterForm.maxDuration'))}
            {number('minSizeBytes', t('browse:filterForm.minimumSizeBytes'))}
            {number('maxSizeBytes', t('browse:filterForm.maximumSizeBytes'))}
            {number('minWidth', t('browse:filterForm.minimumWidth'), 1)}
            {number('minHeight', t('browse:filterForm.minimumHeight'), 1)}
            {number('width', t('browse:filterForm.exactWidth'), 1)}
            {number('height', t('browse:filterForm.exactHeight'), 1)}
            {number('minAspectRatio', t('browse:filterForm.minimumAspectRatio'), 0.01, 'any')}
            {number('maxAspectRatio', t('browse:filterForm.maximumAspectRatio'), 0.01, 'any')}
          </div>
        </FilterSection>
        <FilterSection
          title={t('browse:filterForm.tags')}
          active={has('tag', 'tagMode')}
          summary={draft.tag?.join(draft.tagMode === 'any' ? t('browse:filterForm.or') : t('browse:filterForm.and'))}
        >
          <div className="flex flex-wrap gap-2" role="group" aria-label={t('browse:filterForm.matchTags')}>
            {(['all', 'any'] as const).map(mode => {
              const selected = (draft.tagMode ?? 'all') === mode
              return (
                <QuietButton
                  key={mode}
                  aria-pressed={selected}
                  variant={selected ? 'accent' : 'outline'}
                  onClick={() => set('tagMode', mode)}
                >
                  {mode === 'all' ? t('browse:filterForm.allSelectedTags') : t('browse:filterForm.anySelectedTag')}
                </QuietButton>
              )
            })}
          </div>
          <Field label={t('browse:filterForm.findATag')}>
            <Input
              value={tag}
              maxLength={400}
              onFocus={() => setFindingTags(true)}
              onKeyDown={event => {
                if (event.key === 'Enter') event.preventDefault()
              }}
              onChange={event => setTag(event.target.value)}
              placeholder={t('browse:filterForm.searchExistingTags')}
            />
          </Field>
          {findingTags && (
            <ul className="mt-3 flex flex-wrap gap-2" aria-label={t('browse:filterForm.matchingTags')}>
              {suggestions.data
                ?.filter(item => !draft.tag?.includes(item.name))
                .map(item => (
                  <li key={item.id}>
                    <QuietButton
                      className="tag-tone min-h-9"
                      style={tagTone(item.name)}
                      onClick={() => {
                        setDraft(old => ({
                          ...old,
                          tagged: undefined,
                          tag: [...new Set([...(old.tag ?? []), item.name])],
                        }))
                        setTag('')
                      }}
                    >
                      {item.name}
                    </QuietButton>
                  </li>
                ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            {draft.tag?.map(name => (
              <QuietButton
                key={name}
                className="tag-tone min-h-9"
                style={tagTone(name)}
                aria-label={t('browse:filterForm.removeFilterTag', { value1: name })}
                onClick={() =>
                  setDraft(old => ({
                    ...old,
                    tag: old.tag?.filter(x => x !== name),
                    tagMode: old.tag?.length === 1 ? undefined : old.tagMode,
                  }))
                }
              >
                {name} ×
              </QuietButton>
            ))}
          </div>
        </FilterSection>
      </div>
      <div
        data-testid="filter-actions"
        className={`flex shrink-0 gap-3 border-t border-line bg-canvas px-5 py-4 ${changed ? 'motion-rise sticky bottom-0 z-10 shadow-lg' : ''}`}
      >
        <Button type="submit">{t('browse:filterForm.applyFilters')}</Button>
        <QuietButton onClick={() => onApply(flick ? { mediaType: 'motion' } : {})}>
          {t('browse:filterForm.resetFilters')}
        </QuietButton>
      </div>
    </form>
  )
}
