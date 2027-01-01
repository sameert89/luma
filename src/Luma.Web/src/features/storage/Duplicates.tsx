import { useEffect, useRef, useState } from 'react'
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, FolderOpen, Trash2 } from 'lucide-react'
import { Button } from '../../components/ui/Button'
import { IconButton, QuietButton, Checkbox } from '../../components/ui/Controls'
import { Modal } from '../../components/ui/Modal'
import { t } from '../../lib/i18n'
import type { components } from '../../lib/api/generated'
import { request, errorMessage } from '../browse/api'
import { bytes } from './chart'

type Group = components['schemas']['DuplicateGroup']
type QueueProgress = { done: number; total: number; controller?: AbortController; error?: string }
type Candidate = components['schemas']['DuplicateCandidate']

function DuplicateThumbnail({ group, preview }: { group: Group; preview: (id: number) => void }) {
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!failed || attempt >= 5) return
    const timer = setTimeout(
      () => {
        setAttempt(n => n + 1)
        setFailed(false)
      },
      attempt < 2 ? 2000 : 10000,
    )
    return () => clearTimeout(timer)
  }, [failed, attempt])
  const item = group.copies[attempt % group.copies.length]
  return (
    <IconButton label={t('app:storage.missingThumb')} onClick={() => preview(item.id)}>
      {failed ? (
        <FolderOpen className="size-5" />
      ) : (
        <img
          loading="lazy"
          className="size-11 rounded-lg object-cover"
          src={'/api/media/' + item.id + '/cache/' + item.sourceRevision + '/thumbnail?retry=' + attempt}
          alt=""
          onError={() => setFailed(true)}
        />
      )}
    </IconButton>
  )
}

type Scan = components['schemas']['DuplicateScan']
type CleanupStatus = components['schemas']['DuplicateCleanupStatus']
type CleanupResult = components['schemas']['CleanupResult']
const pageSize = 50
const isPending = (operation: CleanupStatus) => !['completed', 'cancelled', 'failed'].includes(operation.state)
const isProcessing = (operation: CleanupStatus) => isPending(operation) && operation.state !== 'needsAttention'
const active = (scan?: Scan) => scan?.state === 'queued' || scan?.state === 'running'
type Props = {
  libraryName?: string
  libraryId: number
  kind: string
  writable: boolean
  preview: (id: number) => void
  locate: (library: number, folder: number, id: number, name: string, size: number) => void
}
type Review = { key: string; pages: string[]; selected: number[]; keep: Record<string, number>; expanded: string[] }

export function Duplicates({ libraryName, libraryId, kind, writable, preview, locate }: Props) {
  const key = libraryId + kind
  const [review, setReview] = useState<Review>(() =>
    history.state?.review?.key === key
      ? history.state.review
      : { key, pages: [], selected: [], keep: {}, expanded: [] },
  )
  const { selected, pages, keep, expanded } = review
  const [plan, setPlan] = useState<Candidate[] | null>(null)
  const stop = useRef(false)
  useEffect(() => {
    stop.current = false
    return () => {
      stop.current = true
    }
  }, [])
  const [message, setMessage] = useState('')
  const [dialog, setDialog] = useState(false)
  const [working, setBusy] = useState(false)
  const queueKey = ['duplicate-queue', libraryId]
  const { data: progress } = useQuery<QueueProgress>({ queryKey: queueKey, queryFn: skipToken, gcTime: Infinity })
  const busy = working || !!progress?.controller
  const [permanent, setPermanent] = useState(false)
  const [batchIds, setBatchIds] = useState<string[]>([])
  const previousPending = useRef<Set<string>>(new Set())
  const client = useQueryClient()
  const scanKey = ['duplicate-scan', libraryId]
  const scanUrl = '/api/storage/duplicate-scan?libraryId=' + libraryId
  const status = useQuery({
    queryKey: scanKey,
    queryFn: ({ signal }) => request<Scan[]>(scanUrl, signal),
    enabled: kind !== 'other',
    refetchInterval: query => (active(query.state.data?.[0]) ? 2000 : false),
  })
  const job = status.data?.[0]
  const scanning = active(job)
  const scan = useMutation({
    mutationKey: ['background-task', 'duplicates', libraryId],
    mutationFn: async () => {
      if (job && scanning) {
        await request('/api/tasks/duplicate-' + job.id + '/cancel', undefined, 'POST')
      } else {
        const queued = await request<Scan>(scanUrl, undefined, 'POST')
        client.setQueryData(scanKey, [queued])
      }
    },
    onMutate: () => {
      setMessage('')
      setReview(previous => ({ ...previous, pages: [], selected: [] }))
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: scanKey })
      void client.invalidateQueries({ queryKey: ['tasks'] })
    },
  })
  const scanProgress = job && { checked: job.processed, skipped: job.skipped }
  const report =
    job?.state === 'queued'
      ? t('app:storage.queued')
      : scanning
        ? t('app:storage.progress', scanProgress)
        : job?.state === 'completed'
          ? t('app:storage.finished', scanProgress)
          : job?.state === 'cancelled'
            ? t('app:storage.stopped')
            : job
              ? t('app:storage.scanFailed')
              : ''
  useEffect(() => {
    if (!history.state?.lumaModal) history.replaceState({ ...history.state, review }, '')
  }, [review])
  const cursor = pages.at(-1) ?? ''
  const duplicateKey = ['storage', libraryId, 'duplicates']
  const cleanupKey = ['duplicate-cleanup', libraryId]
  const cleanup = useQuery({
    queryKey: cleanupKey,
    queryFn: ({ signal }) => request<CleanupStatus[]>('/api/storage/cleanup-status?libraryId=' + libraryId, signal),
    enabled: kind !== 'other',
    refetchInterval: query =>
      progress?.controller
        ? false
        : working || query.state.data?.some(isProcessing)
          ? 2000
          : query.state.data?.some(isPending)
            ? 5000
            : false,
  })
  const pending = (cleanup.data ?? []).filter(isPending)
  const pendingPaths = new Map(pending.map(operation => [operation.source, operation]))
  // Only re-read duplicate groups when a previously active operation actually leaves
  // the queue, not on every progress poll. Cancellation and failure remain retryable.
  useEffect(() => {
    if (!cleanup.data) return
    const next = new Set(cleanup.data.filter(isPending).map(operation => operation.id))
    if ([...previousPending.current].some(id => !next.has(id))) {
      const key = ['storage', libraryId]
      void client.invalidateQueries({ queryKey: key }, { cancelRefetch: false }).then(() => {
        // If the last operation finished during an in-flight page request, its
        // snapshot may predate the completion. Refresh once more after it settles.
        if (next.size === 0) void client.invalidateQueries({ queryKey: key }, { cancelRefetch: false })
      })
      void client.invalidateQueries({ queryKey: ['tasks'] })
    }
    previousPending.current = next
  }, [cleanup.data, client, libraryId])
  const pageKey = (after: string) => [...duplicateKey, kind, after, job?.id, scanning ? 'active' : job?.state]
  const pageUrl = (after: string) =>
    '/api/storage/duplicates?libraryId=' + libraryId + '&kind=' + kind + '&limit=' + (pageSize + 1) + after
  const query = useQuery({
    queryKey: pageKey(cursor),
    queryFn: ({ signal }) => request<Group[]>(pageUrl(cursor), signal),
    enabled: kind !== 'other' && status.isSuccess,
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  })
  const groups = (query.data ?? []).slice(0, pageSize)
  const last = groups.at(-1)
  const nextCursor =
    query.data && query.data.length > pageSize && last
      ? '&extra=' + last.extraBytes + '&hash=' + encodeURIComponent(last.hash)
      : ''
  const retained = (g: Group) => g.copies.find(x => x.id === keep[g.hash]) ?? g.copies[0]
  const blocked = (g: Group) => g.copies.some(copy => pendingPaths.has(copy.relativePath))
  const removals = groups.flatMap(g =>
    blocked(g)
      ? []
      : g.copies
          .filter(x => x.id !== retained(g).id && selected.includes(x.id))
          .map(copy => ({ copy, keeper: retained(g), hash: g.hash })),
  )
  const batch = (cleanup.data ?? []).filter(operation => batchIds.includes(operation.id))
  const completed = batch.filter(operation => operation.state === 'completed').length
  const unresolved = batch.filter(operation =>
    ['needsAttention', 'cancelled', 'failed'].includes(operation.state),
  ).length
  // Warm only one bounded page, after the current one has arrived. This is an
  // index-only read, requested when the user approaches the next-page control.
  function warmNext() {
    if (nextCursor && !scanning && !pending.length)
      void client.prefetchQuery({
        queryKey: pageKey(nextCursor),
        queryFn: ({ signal }) => request<Group[]>(pageUrl(nextCursor), signal),
        staleTime: 30_000,
      })
  }
  const summary = t('app:storage.selected', {
    n: removals.length,
    size: bytes(removals.reduce((n, x) => n + x.copy.sizeBytes, 0)),
  })
  function extras(list: Group[]) {
    const ids = list.filter(g => !blocked(g)).flatMap(g => g.copies.filter(x => x.id !== retained(g).id).map(x => x.id))
    setReview({ ...review, selected: Array.from(new Set([...selected, ...ids])).slice(0, 500) })
  }
  async function reviewAll() {
    setBusy(true)
    setMessage('')
    try {
      const byGroup = new Map<string, Candidate[]>()
      let after = 0
      while (!stop.current) {
        const page = await request<Candidate[]>(
          '/api/storage/duplicate-candidates?libraryId=' + libraryId + '&kind=' + kind + '&after=' + after,
        )
        for (const item of page) {
          const key = item.hash + '/' + item.sizeBytes
          const list = byGroup.get(key) ?? []
          list.push(item)
          byGroup.set(key, list)
        }
        if (page.length < 500) break
        after = page[page.length - 1].id
      }
      const extras: Candidate[] = []
      for (const copies of byGroup.values()) {
        const first = copies[0]
        const keeper = copies.find(x => x.id === keep[first.hash]) ?? copies.find(x => x.id === first.keepId)
        if (!keeper) continue
        for (const copy of copies) if (copy.id !== keeper.id) extras.push({ ...copy, keepId: keeper.id })
      }
      if (!extras.length) setMessage(t('app:storage.noMatches'))
      else {
        setPlan(extras)
      }
    } catch (e) {
      setMessage(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  // The mutation outlives the Storage route. Keep only progress in the shared
  // cache and stop submitting work if logout clears the session.
  const queue = useMutation({
    mutationKey: ['background-task', 'duplicate-queue', libraryId],
    gcTime: 0,
    retry: false,
    mutationFn: async ({ items, controller }: { items: Candidate[]; controller: AbortController }) => {
      const total = items.length
      const current = () => client.getQueryData<QueueProgress>(queueKey)?.controller === controller
      const running = () => current() && !controller.signal.aborted
      let done = 0
      let error = ''
      try {
        while (done < total && running()) {
          const batch = items
            .slice(done, done + 100)
            .map(({ id, keepId, hash }) => ({ libraryId, removeId: id, keepId, hash, permanent: false }))
          const results = await request<CleanupResult[]>('/api/storage/cleanup-batch', undefined, 'POST', batch)
          if (!current()) return
          const accepted = results.filter(x => x.operationId)
          done += accepted.length
          client.setQueryData(queueKey, { done, total, controller })
          void client.invalidateQueries({ queryKey: ['tasks'] })
          if (accepted.length !== batch.length) {
            error = results.find(x => x.error)?.error ?? ''
            break
          }
          // Poll independently of the mounted view and drain each chunk.
          const ids = new Set(accepted.map(x => x.operationId))
          while (done < total && running()) {
            const operations = await request<CleanupStatus[]>('/api/storage/cleanup-status?libraryId=' + libraryId)
            if (!current()) return
            client.setQueryData(cleanupKey, operations)
            const activeBatch = operations.filter(x => ids.has(x.id))
            if (activeBatch.some(x => ['failed', 'cancelled', 'needsAttention'].includes(x.state))) {
              controller.abort()
              break
            }
            if (!activeBatch.some(isProcessing)) break
            await new Promise(resolve => setTimeout(resolve, 1500))
          }
        }
      } catch (e) {
        error = errorMessage(e)
      } finally {
        if (current()) {
          client.setQueryData(queueKey, { done, total, error })
          void client.invalidateQueries({ queryKey: cleanupKey })
          void client.invalidateQueries({ queryKey: ['storage', libraryId] })
        }
      }
    },
  })
  function recycleAll(items: Candidate[]) {
    if (client.getQueryData<QueueProgress>(queueKey)?.controller) return
    const controller = new AbortController()
    client.setQueryData(queueKey, { done: 0, total: items.length, controller })
    setPlan(null)
    setReview(previous => ({ ...previous, pages: [], selected: [] }))
    queue.mutate({ items, controller })
  }
  async function clean() {
    setBusy(true)
    try {
      const requested = removals.map(
        ({ copy, keeper, hash }) =>
          ({
            libraryId,
            removeId: copy.id,
            keepId: keeper.id,
            hash,
            permanent,
          }) satisfies components['schemas']['Cleanup'],
      )
      const results = await request<CleanupResult[]>('/api/storage/cleanup-batch', undefined, 'POST', requested)
      const accepted = results.filter(result => result.operationId !== null)
      const acceptedIds = new Set(accepted.map(result => result.removeId))
      const acceptedOperations = accepted.map(result => ({
        id: result.operationId!,
        source: removals.find(item => item.copy.id === result.removeId)!.copy.relativePath,
        state: 'queued',
      }))
      // Show accepted work immediately (not as deleted), even before the first poll.
      await client.cancelQueries({ queryKey: cleanupKey })
      client.setQueryData<CleanupStatus[]>(cleanupKey, old => [
        ...(old ?? []).filter(operation => !acceptedOperations.some(accepted => accepted.id === operation.id)),
        ...acceptedOperations,
      ])
      for (const operation of acceptedOperations) previousPending.current.add(operation.id)
      setBatchIds(acceptedOperations.map(operation => operation.id))
      setReview(previous => ({ ...previous, selected: previous.selected.filter(id => !acceptedIds.has(id)) }))
      const rejected = requested.length - accepted.length
      const error = results.find(result => result.error)?.error
      setMessage(
        rejected
          ? t('app:storage.batchRejected', { queued: accepted.length, rejected }) + (error ? ' ' + error : '')
          : '',
      )
    } catch (e) {
      setMessage(errorMessage(e))
    } finally {
      setBusy(false)
      setDialog(false)
      void client.invalidateQueries({ queryKey: cleanupKey })
      void client.invalidateQueries({ queryKey: ['tasks'] })
    }
  }
  return (
    <section id="duplicates" className="space-y-4 border-t border-line pt-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{t('app:storage.duplicates')}</h2>
        {kind !== 'other' && (
          <QuietButton disabled={busy || scan.isPending || status.isPending} onClick={() => scan.mutate()}>
            {t(scanning ? 'app:storage.stop' : 'app:storage.scan')}
          </QuietButton>
        )}
      </div>
      {(status.error || scan.error) && <p role="alert">{errorMessage(status.error ?? scan.error)}</p>}
      {kind !== 'other' && report && (
        <p role="status" className="text-sm">
          {report}
        </p>
      )}
      {progress && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <p role="status">
            {t(
              progress.controller || progress.done === progress.total
                ? 'app:storage.queuedAll'
                : 'app:storage.partialCleanup',
              { done: progress.done, total: progress.total },
            )}{' '}
            {progress.error}
          </p>
          {progress.controller && (
            <QuietButton onClick={() => progress.controller?.abort()}>{t('app:storage.stopQueue')}</QuietButton>
          )}
        </div>
      )}
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
      {(pending.length > 0 || batchIds.length > 0) && (
        <div role="status" className="rounded-xl border border-line bg-surface p-3 text-sm">
          {t('app:storage.cleanupProgress', {
            pending: pending.filter(isProcessing).length,
            completed,
            failed: Math.max(unresolved, pending.filter(operation => operation.state === 'needsAttention').length),
          })}
          {pending.some(operation => operation.state === 'needsAttention') && (
            <p className="text-danger">{t('app:storage.cleanupAttention')}</p>
          )}
        </div>
      )}
      {cleanup.error && <p role="alert">{errorMessage(cleanup.error)}</p>}
      {query.error && <p role="alert">{errorMessage(query.error)}</p>}
      {kind === 'other' ? (
        <p>{t('app:storage.unsupported')}</p>
      ) : !groups.length ? (
        <p className="text-muted">
          {t(
            query.isPending
              ? 'app:storage.loading'
              : scanning
                ? 'app:storage.scanning'
                : job?.state === 'completed'
                  ? 'app:storage.noMatches'
                  : 'app:storage.none',
          )}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span>{t('app:storage.extra', { size: bytes(groups.reduce((n, g) => n + g.extraBytes, 0)) })}</span>
            {writable && (
              <>
                <QuietButton
                  disabled={busy || scanning || !!pending.length || !cleanup.isSuccess}
                  onClick={() => void reviewAll()}
                >
                  {t(working && !plan && !dialog ? 'app:storage.loadingExtras' : 'app:storage.allExtras')}
                </QuietButton>
                <QuietButton disabled={busy || selected.length >= 500} onClick={() => extras(groups)}>
                  {t('app:storage.selectPage')}
                </QuietButton>
              </>
            )}
          </div>
          {groups.map(g => {
            const keeper = retained(g)
            const isOpen = expanded.includes(g.hash)
            const copies = [keeper, ...g.copies.filter(copy => copy.id !== keeper.id)]
            const shown = isOpen ? copies : copies.slice(0, 3)
            const groupBlocked = blocked(g)
            const groupSelected = groupBlocked
              ? 0
              : g.copies.filter(copy => copy.id !== keeper.id && selected.includes(copy.id)).length
            return (
              <article key={g.hash} className="rounded-xl border border-line bg-surface p-3">
                <div className="flex items-center gap-3 pb-3">
                  <DuplicateThumbnail group={g} preview={preview} />
                  <div className="min-w-0 flex-1">
                    <strong className="block break-all">{keeper.relativePath.split('/').pop()}</strong>
                    <span className="text-sm text-muted">
                      {t('app:storage.copies', { n: g.count, size: bytes(keeper.sizeBytes) })}
                    </span>
                  </div>
                  <span className="shrink-0 text-sm font-semibold text-accent">
                    {t('app:storage.savings', { size: bytes(g.extraBytes) })}
                  </span>
                </div>
                <div className="space-y-1">
                  {shown.map(copy => {
                    const kept = copy.id === keeper.id
                    const operation = pendingPaths.get(copy.relativePath)
                    const marked = !kept && !groupBlocked && selected.includes(copy.id)
                    return (
                      <div
                        key={copy.id}
                        className={`flex items-center gap-2 rounded-lg border p-2 text-sm ${kept ? 'border-positive' : marked ? 'border-danger' : 'border-line'}`}
                      >
                        {writable && !kept && (
                          <Checkbox
                            aria-label={t('app:storage.select', { name: copy.relativePath })}
                            checked={marked}
                            disabled={groupBlocked || busy || (!marked && selected.length >= 500)}
                            onChange={e =>
                              setReview(previous => ({
                                ...previous,
                                selected: e.target.checked
                                  ? [...previous.selected, copy.id]
                                  : previous.selected.filter(id => id !== copy.id),
                              }))
                            }
                          />
                        )}
                        {kept && <Check className="size-5 shrink-0 text-positive" aria-hidden="true" />}
                        <div className="min-w-0 flex-1">
                          <div
                            className={`text-xs font-semibold ${kept ? 'text-positive' : operation?.state === 'needsAttention' || marked ? 'text-danger' : 'text-muted'}`}
                          >
                            {t(
                              operation
                                ? operation.state === 'needsAttention'
                                  ? 'app:storage.attention'
                                  : 'app:storage.removalQueued'
                                : kept
                                  ? 'app:storage.kept'
                                  : marked
                                    ? 'app:storage.willRemove'
                                    : 'app:storage.notSelected',
                            )}
                          </div>
                          <button className="block w-full break-all text-left" onClick={() => preview(copy.id)}>
                            {copy.relativePath}
                          </button>
                        </div>
                        {writable && !kept && (
                          <QuietButton
                            compact
                            disabled={groupBlocked || busy}
                            aria-label={t('app:storage.keepCopy', { name: copy.relativePath })}
                            onClick={() =>
                              setReview(previous => ({
                                ...previous,
                                keep: { ...previous.keep, [g.hash]: copy.id },
                                selected: previous.selected.filter(id => id !== copy.id),
                              }))
                            }
                          >
                            {t('app:storage.keep')}
                          </QuietButton>
                        )}
                        <IconButton
                          label={t('app:storage.locate')}
                          onClick={() => locate(libraryId, copy.folderId, copy.id, copy.relativePath, copy.sizeBytes)}
                        >
                          <FolderOpen className="size-4" />
                        </IconButton>
                      </div>
                    )
                  })}
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-2">
                  {copies.length > 3 && (
                    <QuietButton
                      compact
                      onClick={() =>
                        setReview(previous => ({
                          ...previous,
                          expanded: isOpen
                            ? previous.expanded.filter(h => h !== g.hash)
                            : [...previous.expanded, g.hash],
                        }))
                      }
                    >
                      {t(isOpen ? 'app:storage.less' : 'app:storage.showCopies', { n: copies.length - 3 })}
                    </QuietButton>
                  )}
                  {writable && (
                    <QuietButton
                      compact
                      disabled={groupBlocked || busy || selected.length >= 500}
                      onClick={() => extras([g])}
                    >
                      {t('app:storage.selectGroup')}
                    </QuietButton>
                  )}
                  {groupSelected > 0 && (
                    <span className="text-sm text-danger">{t('app:storage.groupSelected', { n: groupSelected })}</span>
                  )}
                </div>
                {g.count > g.copies.length && <p className="text-sm text-muted">{t('app:storage.limit')}</p>}
              </article>
            )
          })}
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-auto text-sm text-muted">
              {t('app:storage.page', { page: pages.length + 1, count: groups.length })}
            </span>
            {cursor && (
              <QuietButton
                disabled={!!removals.length || busy}
                onClick={() => setReview({ ...review, selected: [], pages: pages.slice(0, -1) })}
              >
                {t('app:storage.previous')}
              </QuietButton>
            )}
            {nextCursor && (
              <QuietButton
                disabled={!!removals.length || busy}
                onPointerEnter={warmNext}
                onFocus={warmNext}
                onClick={() => setReview({ ...review, selected: [], pages: [...pages, nextCursor] })}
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
                disabled={scanning || busy || cleanup.isPending || !!cleanup.error}
                onClick={() => {
                  setDialog(true)
                  setPermanent(false)
                }}
              >
                <Trash2 className="size-4" />
                {t('app:storage.review')}
              </Button>
            </div>
          )}
        </>
      )}
      <Modal
        sheet
        open={!!plan}
        onOpenChange={open => {
          if (!open) setPlan(null)
        }}
        title={t('app:storage.allExtras')}
        description={t('app:storage.selected', {
          n: plan?.length ?? 0,
          size: bytes(plan?.reduce((sum, x) => sum + x.sizeBytes, 0) ?? 0),
        })}
      >
        {plan && (
          <div className="space-y-4 p-5">
            <strong className="block break-words">
              {libraryName} · {t('app:storage.' + kind)}
            </strong>
            <p>
              {t('app:storage.selected', {
                n: plan.length,
                size: bytes(plan.reduce((sum, x) => sum + x.sizeBytes, 0)),
              })}
            </p>
            <p>{t('app:storage.allReview')}</p>
            <Button disabled={busy || !writable || scanning || !!pending.length} onClick={() => recycleAll(plan)}>
              {t('app:storage.trash')}
            </Button>
          </div>
        )}
      </Modal>
      <Modal
        sheet
        open={dialog}
        onOpenChange={v => {
          if (!busy) setDialog(v)
        }}
        title={t(permanent ? 'app:storage.deleteConfirm' : 'app:storage.review')}
        description={summary}
      >
        <div className="min-h-0 overflow-y-auto space-y-3 p-5 text-sm">
          {groups
            .filter(group => removals.some(removal => removal.hash === group.hash))
            .map(group => (
              <div key={group.hash} className="space-y-2 break-all rounded-lg border border-line p-3">
                <div className="text-positive">
                  <strong>{t('app:storage.kept')}</strong>
                  <p>{retained(group).relativePath}</p>
                </div>
                <div className="text-danger">
                  <strong>{t('app:storage.willRemove')}</strong>
                  {removals
                    .filter(removal => removal.hash === group.hash)
                    .map(({ copy }) => (
                      <p key={copy.id}>{copy.relativePath}</p>
                    ))}
                </div>
              </div>
            ))}
        </div>
        <div className="sticky bottom-0 shrink-0 space-y-2 border-t border-line bg-canvas p-4">
          <p className="text-sm">{summary}</p>
          {!permanent && (
            <QuietButton disabled={busy} className="text-danger" onClick={() => setPermanent(true)}>
              {t('app:storage.delete')}
            </QuietButton>
          )}
          <Button className="w-full" disabled={busy || !removals.length || !writable} onClick={() => void clean()}>
            {t(busy ? 'app:storage.queueing' : permanent ? 'app:storage.delete' : 'app:storage.trash')}
          </Button>
        </div>
      </Modal>
    </section>
  )
}
