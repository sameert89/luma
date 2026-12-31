import { TranscodeForm } from '../transcoding/TranscodeForm'
import { useState, useEffect, useRef, useLayoutEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, ArrowUp, Copy, Ellipsis, Folder, File, RefreshCw } from 'lucide-react'
import type { components } from '../../lib/api/generated'
import { t } from '../../lib/i18n'
import { IconButton, QuietButton, Select } from '../../components/ui/Controls'
import { Button } from '../../components/ui/Button'
import { Modal } from '../../components/ui/Modal'
import { useCapabilities } from '../files/FileToolbar'
import { request, errorMessage, type Library, type Media } from '../browse/api'
import { Duplicates } from './Duplicates'
import { bytes, slices } from './chart'

type Row = components['schemas']['StorageEntry']
type Page = components['schemas']['StoragePage']
type Props = {
  libraries: Library[]
  initialLibrary?: number
  folderId?: number
  drill: (library: number, folder: number | undefined, kind: string) => void
  switchLibrary: (id: number) => void
  restoreTop: number
  open: (item: Media) => void
  locate: (library: number, folder: number, id: number | undefined, name: string, size: number) => void
}
const label = (row: Row) => (row.kind === 'root' ? t('app:storage.root') : row.name)
const kinds = ['all', 'image', 'video', 'other'] as const
const colors = [
  'text-accent',
  'text-positive',
  'text-danger',
  'text-muted',
  'text-accent/60',
  'text-positive/60',
  'text-danger/60',
  'text-ink',
  'text-line',
]
type View = {
  library?: number
  kind: string
  files: boolean
  direct?: boolean
  expanded: boolean
  cursors: string[]
  highlight?: number
}
export default function Storage({
  libraries,
  initialLibrary,
  folderId,
  drill,
  switchLibrary,
  open,
  locate,
  restoreTop,
}: Props) {
  const [view, setView] = useState<View>(
    () =>
      history.state?.storageView ?? {
        library: initialLibrary,
        kind: 'all',
        files: false,
        expanded: false,
        cursors: [],
      },
  )
  const { kind, files, expanded, cursors, highlight } = view
  const library = libraries.find(l => l.id === view.library) ?? libraries[0]
  const libraryId = library?.id
  const client = useQueryClient()
  const permissions = useCapabilities().data
  const writable =
    permissions?.accessConfigured && permissions.libraries.some(l => l.libraryId === libraryId && l.writable)
  const [menu, setMenu] = useState<Row | null>(null)
  const [action, setAction] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const jump = useRef<Row | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const restored = useRef(false)
  useEffect(() => {
    if (!history.state?.lumaModal) history.replaceState({ ...history.state, storageView: view }, '')
  }, [view])
  const scope = (folderId ? '&folderId=' + folderId : '') + (view.direct ? '&direct=true' : '')
  const query = (cursor: string) => ({
    queryKey: ['storage', libraryId, kind, files, scope, cursor],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      request<Page>(
        '/api/storage?libraryId=' + libraryId + '&kind=' + kind + '&files=' + files + scope + cursor,
        signal,
      ),
    enabled: !!libraryId,
    staleTime: 15000,
  })
  const first = useQuery(query(''))
  const cursor = cursors.at(-1) ?? ''
  const details = useQuery(query(cursor))
  const page = details.data
  useLayoutEffect(() => {
    if (page && !restored.current && scroller.current) {
      scroller.current.scrollTop = restoreTop
      restored.current = true
    }
  }, [page, restoreTop])
  const total = first.data?.total ?? 0
  const chart = slices(first.data?.items ?? [], files, total)
  const rows = page?.items.slice(0, expanded ? 25 : 3) ?? []
  function change(patch: Partial<View>) {
    setView({ ...view, expanded: false, cursors: [], highlight: undefined, ...patch })
    setMessage('')
  }
  async function preview(id: number) {
    try {
      open(await request<Media>('/api/media/' + id))
    } catch (error) {
      setMessage(errorMessage(error))
    }
  }
  async function remove() {
    if (!menu || busy) return
    setBusy(true)
    try {
      await request('/api/files/items', undefined, 'POST', { libraryId, mediaId: menu.id, kind: action })
      void client.invalidateQueries({ queryKey: ['tasks'] })
      setMessage(t('app:storage.queued'))
    } catch (error) {
      setMessage(errorMessage(error))
    } finally {
      setBusy(false)
      setMenu(null)
    }
  }
  function inspect(row: Row) {
    if (row.kind === 'folder') return drill(libraryId, row.folderId, kind)
    if (row.kind === 'root') return change({ files: true, direct: true })
    focusRow(row.id)
  }
  function focusRow(id: number) {
    setView({ ...view, expanded: true, cursors: [], highlight: id })
    requestAnimationFrame(() => document.getElementById('entry-' + id)?.scrollIntoView({ block: 'nearest' }))
  }
  if (!library) return <p className="p-6">{t('app:app.connectYourFirstLibrary')}</p>
  return (
    <div ref={scroller} data-scroll-restore className="min-h-0 flex-1 overflow-auto">
      <div className="mx-auto max-w-4xl space-y-6 p-4 pb-20 sm:p-6">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="mr-auto text-2xl font-semibold">{t('app:storage.title')}</h1>
          <Select
            className="w-auto"
            aria-label={t('app:app.library')}
            value={libraryId}
            onChange={e => switchLibrary(Number(e.target.value))}
          >
            {libraries.map(l => (
              <option value={l.id} key={l.id}>
                {l.name}
              </option>
            ))}
          </Select>
          {kind !== 'other' && (
            <IconButton
              label={t('app:storage.jump')}
              onClick={() => document.getElementById('duplicates')?.scrollIntoView()}
            >
              <Copy className="size-4" />
            </IconButton>
          )}
          <IconButton
            label={t('app:storage.refresh')}
            onClick={() => void client.invalidateQueries({ queryKey: ['storage'] })}
          >
            <RefreshCw className="size-4" />
          </IconButton>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-1">
            {kinds.map(k => (
              <QuietButton
                className={kind === k ? 'bg-surface text-accent' : ''}
                key={k}
                aria-pressed={kind === k}
                onClick={() => change({ kind: k })}
              >
                {t('app:storage.' + k)}
              </QuietButton>
            ))}
          </div>
          <div className="flex gap-1">
            {[false, true].map(v => (
              <QuietButton
                key={String(v)}
                aria-pressed={v === files}
                className={files === v ? 'bg-surface text-accent' : ''}
                onClick={() => change({ files: v, direct: false })}
              >
                {t(v ? 'app:storage.files' : 'app:app.folders')}
              </QuietButton>
            ))}
          </div>
        </div>
        {(folderId || view.direct) && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <QuietButton
              compact
              onClick={() => (folderId ? drill(libraryId, undefined, kind) : change({ direct: false, files: false }))}
            >
              {library.name}
            </QuietButton>
            {folderId && (
              <>
                <QuietButton compact onClick={() => drill(libraryId, first.data?.parentId ?? undefined, kind)}>
                  <ArrowUp className="size-4" />
                  {t('app:storage.up')}
                </QuietButton>
                <span className="break-all">{first.data?.folderPath}</span>
              </>
            )}
            {view.direct && (
              <QuietButton compact onClick={() => change({ direct: false })}>
                {t('app:storage.direct')}
              </QuietButton>
            )}
          </div>
        )}
        {first.data && !first.data.scanned && <p className="text-sm text-muted">{t('app:storage.partial')}</p>}
        {first.isPending ? (
          <p role="status">{t('app:storage.loading')}</p>
        ) : first.error ? (
          <p role="alert">{errorMessage(first.error)}</p>
        ) : (
          <section className="flex flex-col items-center gap-6 sm:flex-row sm:gap-10">
            <div className="relative size-48 shrink-0 sm:size-60">
              <svg viewBox="0 0 100 100" className="size-full -rotate-90" aria-hidden="true">
                <circle
                  cx="50"
                  cy="50"
                  r="41"
                  fill="none"
                  strokeWidth="13"
                  stroke="currentColor"
                  className="text-line"
                />
                {chart.map((slice, i) => (
                  <circle
                    key={i}
                    cx="50"
                    cy="50"
                    r="41"
                    fill="none"
                    pathLength="100"
                    strokeWidth={slice.row && highlight === slice.row.id ? 16 : 13}
                    stroke="currentColor"
                    className={colors[slice.row ? i : 8]}
                    strokeDasharray={slice.percent + ' 100'}
                    strokeDashoffset={-slice.start}
                    onClick={() => slice.row && inspect(slice.row)}
                  />
                ))}
              </svg>
              <div className="pointer-events-none absolute inset-0 grid content-center text-center">
                <strong className="text-xl">{bytes(total)}</strong>
                <span className="text-sm text-muted">{t('app:storage.indexed')}</span>
              </div>
            </div>
            <div className="w-full min-w-0 flex-1">
              {chart.map(({ row, percent, size }, i) => (
                <button
                  key={i}
                  type="button"
                  disabled={!row}
                  onClick={() => row && inspect(row)}
                  className="flex min-h-10 w-full items-center gap-3 rounded-lg px-2 text-sm enabled:hover:bg-surface"
                >
                  <span className={'size-3 shrink-0 rounded-full bg-current ' + colors[row ? i : 8]} />
                  <span className="mr-auto truncate">{row ? label(row) : t('app:storage.remaining')}</span>
                  <span className="text-muted">{percent.toFixed(1)}%</span>
                  <strong className="whitespace-nowrap">{bytes(size)}</strong>
                </button>
              ))}
              {files && <p className="pt-2 text-xs text-muted">{t('app:storage.threshold')}</p>}
            </div>
          </section>
        )}
        <section className="space-y-2 border-t border-line pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-semibold">
              {t(files ? 'app:storage.largestFiles' : 'app:storage.largestFolders')}
            </h2>
          </div>
          {message && <p role="status">{message}</p>}
          {details.error && <p role="alert">{errorMessage(details.error)}</p>}
          {page && !rows.length && <p>{t('app:storage.empty')}</p>}
          {rows.map(row => {
            const playable = row.kind === 'video' || row.kind === 'image'
            return (
              <div
                id={'entry-' + row.id}
                key={row.id}
                className={
                  'flex min-h-14 items-center gap-3 rounded-xl px-2 text-sm ' +
                  (row.id === highlight ? 'bg-surface text-accent' : '')
                }
              >
                {files ? <File className="size-4 shrink-0" /> : <Folder className="size-4 shrink-0" />}
                {row.kind === 'folder' || row.kind === 'root' ? (
                  <button
                    className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left hover:text-accent"
                    onClick={() => inspect(row)}
                  >
                    <span className="break-all">{label(row).split('/').pop()}</span>
                    <ChevronRight className="size-4 shrink-0 text-muted" />
                  </button>
                ) : playable ? (
                  <button
                    className="min-w-0 flex-1 break-all text-left hover:text-accent"
                    onClick={() => void preview(row.id)}
                  >
                    {row.name}
                  </button>
                ) : (
                  <span className="min-w-0 flex-1 break-all">{label(row)}</span>
                )}
                <strong className="whitespace-nowrap">{bytes(row.bytes)}</strong>
                {(playable || row.kind === 'folder') && (
                  <IconButton
                    label={t('app:storage.actions', { name: row.name })}
                    onClick={() => {
                      setAction('')
                      setMenu(row)
                    }}
                  >
                    <Ellipsis className="size-4" />
                  </IconButton>
                )}
              </div>
            )
          })}
          <div className="flex gap-2">
            {expanded && (
              <QuietButton onClick={() => setView({ ...view, expanded: !!cursor, cursors: cursors.slice(0, -1) })}>
                {t(cursor ? 'app:storage.previous' : 'app:storage.less')}
              </QuietButton>
            )}
            {page && (!expanded ? page.items.length > 3 : page.more) && (
              <QuietButton
                onClick={() => {
                  const last = page.items.at(-1)!
                  setView({
                    ...view,
                    expanded: true,
                    cursors: expanded ? [...cursors, '&bytes=' + last.bytes + '&id=' + last.id] : [],
                  })
                }}
              >
                {t(expanded ? 'app:storage.next' : 'app:storage.more')}
              </QuietButton>
            )}
          </div>
        </section>
        <Duplicates
          key={libraryId + kind}
          libraryId={libraryId}
          kind={kind}
          writable={!!writable}
          preview={preview}
          locate={locate}
        />
      </div>
      <Modal
        sheet
        open={!!menu}
        onOpenChange={v => {
          if (!v && !busy) setMenu(null)
        }}
        title={
          action === 'transcode'
            ? t('app:conversion.title')
            : action
              ? t(action === 'delete' ? 'app:storage.deleteConfirm' : 'app:storage.trashConfirm')
              : t('app:storage.options')
        }
        description={menu?.name ?? ''}
        onHistoryClosed={() => {
          const item = jump.current
          jump.current = null
          if (item)
            locate(libraryId, item.folderId, item.kind === 'folder' ? undefined : item.id, item.name, item.bytes)
        }}
      >
        {action === 'transcode' && menu ? (
          <TranscodeForm
            selection={menu.kind === 'folder' ? { folderId: menu.folderId } : { mediaIds: [menu.id] }}
            initialPreset="space"
            onDone={() => setMenu(null)}
          />
        ) : (
          <div className="grid gap-3 p-5">
            {action ? (
              <Button disabled={busy} onClick={() => void remove()}>
                {t(action === 'delete' ? 'app:storage.delete' : 'app:storage.trash')}
              </Button>
            ) : (
              <>
                <QuietButton
                  onClick={() => {
                    jump.current = menu
                    setMenu(null)
                  }}
                >
                  {t(menu?.kind === 'folder' ? 'app:storage.folder' : 'app:storage.locate')}
                </QuietButton>
                {writable && (menu?.kind === 'video' || menu?.kind === 'folder') && (
                  <QuietButton onClick={() => setAction('transcode')}>{t('app:conversion.action')}</QuietButton>
                )}
                {writable && menu?.kind !== 'folder' && (
                  <>
                    <QuietButton onClick={() => setAction('recycle')}>{t('app:storage.trash')}</QuietButton>
                    <QuietButton className="text-danger" onClick={() => setAction('delete')}>
                      {t('app:storage.delete')}
                    </QuietButton>
                  </>
                )}
              </>
            )}
          </div>
        )}
      </Modal>
    </div>
  )
}
