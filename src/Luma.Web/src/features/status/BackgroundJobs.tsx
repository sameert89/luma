import { t } from '../../lib/i18n'
import { useIsMutating, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { IconButton } from '../../components/ui/Controls'
import { Modal } from '../../components/ui/Modal'
import { request, type IndexingStatus, type Scan } from '../browse/api'
import { scanCheckpoint } from '../browse/scanCheckpoint'
import { fetchBackgroundTasks, isTaskRunning } from './taskActivity'
import { TaskQueue } from './TaskQueue'

export function BackgroundJobsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t('status:backgroundJobs.backgroundJobs')}
      description={t('status:backgroundJobs.uploadsFileOperationsIndexingAndMetadataJobsRescanA')}
      sheet
    >
      <div className="p-5">
        <TaskQueue />
      </div>
    </Modal>
  )
}

/**
 * Opens Background jobs; the icon turns while any job runs. With a library open it also keeps the
 * gallery current as that library's latest scan finds media and prepares previews.
 */
export function BackgroundJobsButton({ libraryId, compact = false }: { libraryId?: number; compact?: boolean }) {
  const [open, setOpen] = useState(false)
  const starting = useIsMutating({ predicate: mutation => mutation.options.mutationKey?.[0] === 'background-task' })
  const tasks = useQuery({
    queryKey: ['tasks'],
    queryFn: ({ signal }) => fetchBackgroundTasks(signal),
    refetchInterval: 3000,
    refetchOnWindowFocus: 'always',
    refetchOnReconnect: 'always',
    retry: false,
  })
  const client = useQueryClient()
  const previous = useRef<Map<string, string> | null>(null)
  useEffect(() => {
    if (!tasks.data) return
    const changed = tasks.data.some(
      task =>
        ['copy', 'move', 'mkdir', 'recycle', 'delete', 'restore', 'purge', 'upload', 'transcode'].includes(task.kind) &&
        task.state === 'completed' &&
        previous.current !== null &&
        previous.current.get(task.id) !== 'completed',
    )
    previous.current = new Map(tasks.data.map(task => [task.id, task.state]))
    if (changed)
      for (const key of ['media', 'folders', 'libraries', 'trash', 'detail', 'neighbors', 'storage'])
        void client.invalidateQueries({ queryKey: [key] }, { cancelRefetch: false })
  }, [client, tasks.data])
  const busy = !tasks.isError && !!tasks.data?.some(isTaskRunning)
  const attention = !tasks.isError && tasks.data?.some(task => task.state === 'needsAttention')
  useScanRefresh(libraryId)
  const icon = tasks.isError ? (
    <AlertCircle className="size-6 text-danger" aria-hidden="true" />
  ) : (
    <span className="relative inline-flex">
      <RefreshCw
        className={`size-6 ${attention ? 'text-danger' : busy || starting ? 'text-accent' : ''} ${busy ? 'motion-safe:animate-spin' : ''}`}
        aria-hidden="true"
      />
      {(busy || !!starting) && (
        <span
          className="absolute right-0 top-0 size-2 rounded-full border border-canvas bg-accent"
          aria-hidden="true"
        />
      )}
    </span>
  )
  return (
    <>
      <IconButton
        size={compact ? 'default' : 'large'}
        className={compact ? 'bg-canvas' : 'bg-canvas shadow-lg'}
        label={
          tasks.isError
            ? t('status:backgroundJobs.backgroundJobsUnavailable')
            : attention
              ? t('status:backgroundJobs.backgroundJobsNeedsAttention')
              : busy
                ? t('status:backgroundJobs.backgroundJobsRunning')
                : starting
                  ? t('status:backgroundJobs.backgroundJobsSubmitting')
                  : t('status:backgroundJobs.backgroundJobs')
        }
        onClick={() => setOpen(true)}
      >
        {icon}
      </IconButton>
      <BackgroundJobsDialog open={open} onOpenChange={setOpen} />
    </>
  )
}

function useScanRefresh(libraryId?: number) {
  const client = useQueryClient()
  const status = useQuery({
    queryKey: ['indexing'],
    queryFn: ({ signal }) => request<IndexingStatus>('/api/indexing', signal),
    refetchInterval: 5000,
    enabled: !!libraryId,
  })
  const id = status.data?.libraries.find(item => item.id === libraryId)?.latestScanId
  const scan = useQuery({
    queryKey: ['scan', id],
    queryFn: ({ signal }) => request<Scan>(`/api/scans/${id}`, signal),
    enabled: !!id,
    gcTime: 0,
    refetchInterval: query => {
      const data = query.state.data
      return !data || data.state === 'queued' || data.state === 'running' || data.pending + data.processing > 0
        ? 3000
        : false
    },
  }).data
  const checkpoint = scanCheckpoint(scan)
  const previous = useRef<{ libraryId?: number; checkpoint: string | null }>({ checkpoint: null })
  useEffect(() => {
    // A historical scan is the baseline on app launch, not a new indexing event.
    // Initial gallery requests already load current SQLite data. Immediately invalidating
    // them again can restart slow queries just as the restored page is becoming usable.
    if (previous.current.libraryId !== libraryId) previous.current = { libraryId, checkpoint: null }
    if (!status.isSuccess || (id && !checkpoint)) return
    const next = checkpoint ?? 'no-scan'
    const baseline = previous.current.checkpoint
    previous.current = { libraryId, checkpoint: next }
    if (!checkpoint || baseline === null || baseline === next) return
    for (const key of ['media', 'folders', 'libraries', 'storage']) void client.invalidateQueries({ queryKey: [key] })
  }, [client, checkpoint, libraryId, status.isSuccess, id])
}
