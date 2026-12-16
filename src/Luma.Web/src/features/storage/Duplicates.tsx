import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { FolderOpen } from 'lucide-react'
import { Button } from '../../components/ui/Button'
import { IconButton, QuietButton, Checkbox } from '../../components/ui/Controls'
import { Modal } from '../../components/ui/Modal'
import { t } from '../../lib/i18n'
import type { components } from '../../lib/api/generated'
import { request, errorMessage } from '../browse/api'
import { bytes } from './chart'

type Group = components['schemas']['DuplicateGroup']
type Batch = components['schemas']['ScanBatch']
type Props = {
  libraryId: number
  kind: string
  writable: boolean
  preview: (id: number) => void
  locate: (library: number, folder: number, id: number, name: string, size: number) => void
}
type Review = { key: string; pages: string[]; selected: number[]; keep: Record<string, number>; expanded: string[] }

export function Duplicates({ libraryId, kind, writable, preview, locate }: Props) {
  const key = libraryId + kind
  const [review, setReview] = useState<Review>(() =>
    history.state?.review?.key === key
      ? history.state.review
      : { key, pages: [], selected: [], keep: {}, expanded: [] },
  )
  const { selected, pages, keep, expanded } = review
  const [message, setMessage] = useState('')
  const [scanning, setScanning] = useState(false)
  const [dialog, setDialog] = useState(false)
  const [busy, setBusy] = useState(false)
  const [permanent, setPermanent] = useState(false)
  const abort = useRef<AbortController | null>(null)
  const client = useQueryClient()
  useEffect(() => () => abort.current?.abort(), [])
  useEffect(() => {
    if (!history.state?.lumaModal) history.replaceState({ ...history.state, review }, '')
  }, [review])
  const cursor = pages.at(-1) ?? ''
  const query = useQuery({
    queryKey: ['storage', libraryId, 'duplicates', kind, cursor],
    queryFn: ({ signal }) =>
      request<Group[]>('/api/storage/duplicates?libraryId=' + libraryId + '&kind=' + kind + cursor, signal),
    enabled: kind !== 'other',
  })
  const groups = query.data ?? []
  const retained = (g: Group) => g.copies.find(x => x.id === keep[g.hash]) ?? g.copies[0]
  const removals = groups.flatMap(g =>
    g.copies
      .filter(x => x.id !== retained(g).id && selected.includes(x.id))
      .map(copy => ({ copy, keeper: retained(g), hash: g.hash })),
  )
  const summary = t('app:storage.selected', {
    n: removals.length,
    size: bytes(removals.reduce((n, x) => n + x.copy.sizeBytes, 0)),
  })
  function extras(list: Group[]) {
    const ids = list.flatMap(g => g.copies.filter(x => x.id !== retained(g).id).map(x => x.id))
    setReview({ ...review, selected: Array.from(new Set([...selected, ...ids])).slice(0, 500) })
  }
  async function scan() {
    const controller = new AbortController()
    abort.current = controller
    setScanning(true)
    let after = 0,
      checked = 0,
      skipped = 0
    try {
      setMessage(t('app:storage.scanning'))
      while (true) {
        const batch = await request<Batch>(
          '/api/storage/scan?libraryId=' + libraryId + '&after=' + after,
          controller.signal,
          'POST',
        )
        checked += batch.checked
        skipped += batch.skipped
        after = batch.next
        setMessage(t('app:storage.progress', { checked, skipped }))
        if (!batch.more) break
      }
      setReview({ ...review, pages: [], selected: [] })
      setMessage(t('app:storage.finished', { checked, skipped }))
    } catch (e) {
      setMessage(controller.signal.aborted ? t('app:storage.stopped') : errorMessage(e))
    } finally {
      setScanning(false)
      void client.invalidateQueries({ queryKey: ['storage', libraryId, 'duplicates'] })
    }
  }
  async function clean() {
    setBusy(true)
    let queued = 0
    try {
      for (const { copy, keeper, hash } of removals) {
        const body: components['schemas']['Cleanup'] = {
          libraryId,
          removeId: copy.id,
          keepId: keeper.id,
          hash,
          permanent,
        }
        await request('/api/storage/cleanup', undefined, 'POST', body)
        queued++
      }
      setMessage(t('app:storage.queued'))
    } catch (e) {
      setMessage(t('app:storage.partialQueue', { queued }) + ' ' + errorMessage(e))
    } finally {
      setBusy(false)
      setReview({ ...review, selected: [] })
      setDialog(false)
      void client.invalidateQueries({ queryKey: ['tasks'] })
    }
  }
  return (
    <section id="duplicates" className="space-y-4 border-t border-line pt-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{t('app:storage.duplicates')}</h2>
        {kind !== 'other' && (
          <QuietButton onClick={() => (scanning ? abort.current?.abort() : void scan())}>
            {t(scanning ? 'app:storage.stop' : 'app:storage.scan')}
          </QuietButton>
        )}
      </div>
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
      {query.error && <p role="alert">{errorMessage(query.error)}</p>}
      {kind === 'other' ? (
        <p>{t('app:storage.unsupported')}</p>
      ) : !groups.length ? (
        <p className="text-muted">{t(query.isPending ? 'app:storage.loading' : 'app:storage.none')}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span>{t('app:storage.extra', { size: bytes(groups.reduce((n, g) => n + g.extraBytes, 0)) })}</span>
            {writable && <QuietButton onClick={() => extras(groups)}>{t('app:storage.selectPage')}</QuietButton>}
          </div>
          {groups.map(g => {
            const first = g.copies[0],
              keeper = retained(g)
            const isOpen = expanded.includes(g.hash)
            return (
              <div key={g.hash} className="rounded-xl bg-surface p-3">
                <button
                  type="button"
                  className="flex w-full items-center gap-3 text-left"
                  aria-expanded={isOpen}
                  onClick={() =>
                    setReview({
                      ...review,
                      expanded: isOpen ? expanded.filter(h => h !== g.hash) : [...expanded, g.hash],
                    })
                  }
                >
                  <img
                    loading="lazy"
                    className="size-14 rounded-lg object-cover"
                    src={'/api/media/' + first.id + '/cache/' + first.sourceRevision + '/thumbnail'}
                    alt=""
                  />
                  <span className="min-w-0 flex-1">
                    <strong className="block truncate">{first.relativePath.split('/').pop()}</strong>
                    <span className="text-sm text-muted">
                      {t('app:storage.copies', { n: g.count, size: bytes(first.sizeBytes) })}
                    </span>
                  </span>
                  <span className="text-sm font-semibold text-accent">
                    {t('app:storage.savings', { size: bytes(g.extraBytes) })}
                  </span>
                </button>
                {isOpen && (
                  <div className="mt-3 space-y-2">
                    {g.copies.map(copy => (
                      <div
                        key={copy.id}
                        className="flex flex-wrap items-center gap-2 border-t border-line pt-2 text-sm"
                      >
                        {writable && (
                          <Checkbox
                            aria-label={t('app:storage.select', { name: copy.relativePath })}
                            checked={copy.id !== keeper.id && selected.includes(copy.id)}
                            disabled={copy.id === keeper.id || (!selected.includes(copy.id) && selected.length >= 500)}
                            onChange={e =>
                              setReview({
                                ...review,
                                selected: e.target.checked
                                  ? [...selected, copy.id]
                                  : selected.filter(id => id !== copy.id),
                              })
                            }
                          />
                        )}
                        <button className="min-w-20 flex-1 break-all text-left" onClick={() => preview(copy.id)}>
                          {copy.relativePath}
                        </button>
                        {writable && (
                          <QuietButton
                            compact
                            aria-pressed={keeper.id === copy.id}
                            className={keeper.id === copy.id ? 'text-positive' : ''}
                            onClick={() =>
                              setReview({
                                ...review,
                                keep: { ...keep, [g.hash]: copy.id },
                                selected: selected.filter(id => id !== copy.id),
                              })
                            }
                          >
                            {t(keeper.id === copy.id ? 'app:storage.kept' : 'app:storage.keep')}
                          </QuietButton>
                        )}
                        <IconButton
                          label={t('app:storage.locate')}
                          onClick={() => locate(libraryId, copy.folderId, copy.id, copy.relativePath, copy.sizeBytes)}
                        >
                          <FolderOpen className="size-4" />
                        </IconButton>
                      </div>
                    ))}
                    {g.count > g.copies.length && <p className="text-sm">{t('app:storage.limit')}</p>}
                    {writable && (
                      <QuietButton compact onClick={() => extras([g])}>
                        {t('app:storage.selectGroup')}
                      </QuietButton>
                    )}
                  </div>
                )}
              </div>
            )
          })}
          <div className="flex gap-2">
            {cursor && (
              <QuietButton
                disabled={!!removals.length}
                onClick={() => setReview({ ...review, pages: pages.slice(0, -1) })}
              >
                {t('app:storage.previous')}
              </QuietButton>
            )}
            {groups.length === 10 && (
              <QuietButton
                disabled={!!removals.length}
                onClick={() => {
                  const last = groups.at(-1)!
                  setReview({ ...review, pages: [...pages, '&extra=' + last.extraBytes + '&hash=' + last.hash] })
                }}
              >
                {t('app:storage.next')}
              </QuietButton>
            )}
          </div>
          {writable && removals.length > 0 && (
            <div className="sticky bottom-2 flex flex-wrap items-center gap-2 rounded-xl border border-line bg-canvas p-3 text-sm">
              <span className="mr-auto">{summary}</span>
              <QuietButton onClick={() => setReview({ ...review, selected: [] })}>{t('app:storage.clear')}</QuietButton>
              <Button
                disabled={scanning}
                onClick={() => {
                  setDialog(true)
                  setPermanent(false)
                }}
              >
                {t('app:storage.review')}
              </Button>
            </div>
          )}
        </>
      )}
      <Modal
        sheet
        open={dialog}
        onOpenChange={v => {
          if (!busy) setDialog(v)
        }}
        title={t(permanent ? 'app:storage.deleteConfirm' : 'app:storage.review')}
        description={summary}
      >
        <div className="space-y-3 p-5 text-sm">
          {removals.map(({ copy, keeper }) => (
            <div key={copy.id} className="break-all border-b border-line pb-2">
              <p className="text-positive">{t('app:storage.retain', { name: keeper.relativePath })}</p>
              <p>{t('app:storage.remove', { name: copy.relativePath })}</p>
            </div>
          ))}
          {!permanent && (
            <QuietButton disabled={busy} className="text-danger" onClick={() => setPermanent(true)}>
              {t('app:storage.delete')}
            </QuietButton>
          )}
          <Button className="w-full" disabled={busy || !removals.length || !writable} onClick={() => void clean()}>
            {t(permanent ? 'app:storage.delete' : 'app:storage.trash')}
          </Button>
        </div>
      </Modal>
    </section>
  )
}
