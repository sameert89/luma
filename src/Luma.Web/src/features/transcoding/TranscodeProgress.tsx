import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { components } from '../../lib/api/generated'
import { QuietButton } from '../../components/ui/Controls'
import { Modal } from '../../components/ui/Modal'
import { t } from '../../lib/i18n'
import { errorMessage, request } from '../browse/api'
import { formatTime } from '../browse/VideoControls'
import { bytes } from '../storage/chart'
import { transcodeFailure } from './TranscodeForm'

type Job = components['schemas']['TranscodeJob']
const activeStates = new Set(['queued', 'running', 'cancelling', 'publishing'])
const stageLabels = new Set([
  'queued',
  'probing',
  'encoding',
  'validating',
  'fallback',
  'publishing',
  'needsAttention',
  'completed',
  'failed',
  'cancelled',
  'skipped',
])
function stage(job: Job) {
  const key = job.state === 'cancelling' ? 'cancelling' : (job.stage ?? job.state ?? '')
  return stageLabels.has(key) || key === 'cancelling' ? t(`app:conversion.stages.${key}`) : key
}
export function TranscodeProgress({ job }: { job: Job }) {
  const stats = [
    job.encoder,
    job.fps != null && job.fps > 0 ? t('app:conversion.fps', { fps: Math.round(job.fps) }) : null,
    job.speed != null && job.speed > 0 ? t('app:conversion.speedValue', { speed: job.speed.toFixed(2) }) : null,
    job.etaSeconds != null && job.state === 'running'
      ? t('app:conversion.eta', { time: formatTime(job.etaSeconds) })
      : null,
    job.bytesWritten != null && job.state === 'running' ? bytes(job.bytesWritten) : null,
  ].filter(Boolean)
  const active = activeStates.has(job.state ?? '')
  const percent = job.percent != null ? Math.min(100, Math.max(0, job.percent)) : null
  return (
    <div className="space-y-1 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 text-muted">
        <span>{stage(job)}</span>
        {active && percent != null && <span className="tabular-nums">{Math.floor(percent)}%</span>}
      </div>
      {active && job.state !== 'queued' && job.stage !== 'needsAttention' && (
        <progress
          aria-label={t('app:conversion.progress')}
          max={100}
          value={percent ?? undefined}
          className="block h-2 w-full accent-accent"
        />
      )}
      {stats.length > 0 && <p className="text-xs text-muted">{stats.join(' · ')}</p>}
      {job.outputBytes != null && job.sourceBytes != null && (
        <p className="text-sm text-muted">
          {t('app:conversion.sizeResult', { source: bytes(job.sourceBytes), output: bytes(job.outputBytes) })}
          {job.outputBytes < job.sourceBytes && job.state === 'completed' && (
            <span className="text-positive">
              {' · '}
              {t('app:conversion.smaller', { percent: Math.round(100 * (1 - job.outputBytes / job.sourceBytes)) })}
            </span>
          )}
        </p>
      )}
      {job.state === 'completed' && job.target && <p className="break-all text-xs text-muted">{job.target}</p>}
      {job.failureCode && (
        <p className={job.state === 'skipped' ? 'text-muted' : 'text-danger'}>
          {transcodeFailure(job.failureCode)}
          {job.state === 'failed' && (
            <span className="block select-text break-all text-xs text-muted">
              {t('app:conversion.jobId', { id: job.id })}
            </span>
          )}
        </p>
      )}
    </div>
  )
}

export function TranscodeBatchDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const client = useQueryClient()
  const [page, setPage] = useState(0)
  const batchKey = ['transcode-batch', id]
  const query = useQuery({
    queryKey: batchKey,
    queryFn: ({ signal }) => request<Job[]>(`/api/transcodes/batches/${id}`, signal),
    refetchInterval: query =>
      query.state.data?.some(job => activeStates.has(job.state ?? '') && job.stage !== 'needsAttention') ? 2000 : false,
    gcTime: 0,
  })
  const action = useMutation({
    mutationFn: ({ job, action }: { job?: Job; action: 'cancel' | 'prioritize' | 'retry' }) =>
      request(
        job ? `/api/transcodes/jobs/${job.id}/${action}` : `/api/transcodes/batches/${id}/cancel`,
        undefined,
        'POST',
      ),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: batchKey }),
        client.invalidateQueries({ queryKey: ['tasks'] }),
      ])
    },
  })
  const jobs = query.data ?? []
  const running = jobs.filter(
    j =>
      j.state === 'running' || (j.state === 'publishing' && j.stage !== 'needsAttention') || j.state === 'cancelling',
  ).length
  const pending = jobs.filter(j => j.state === 'queued').length
  const completed = jobs.filter(j => j.state === 'completed').length
  const other = jobs.length - running - pending - completed
  const source = jobs.filter(j => j.state === 'completed').reduce((sum, j) => sum + (j.sourceBytes ?? 0), 0)
  const output = jobs.filter(j => j.state === 'completed').reduce((sum, j) => sum + (j.outputBytes ?? 0), 0)
  return (
    <Modal
      open
      onOpenChange={open => {
        if (!open) onClose()
      }}
      title={t('app:conversion.batch')}
      description={t('app:conversion.batchDescription')}
    >
      <div className="space-y-3 p-5">
        {query.isPending && (
          <p role="status" className="text-sm text-muted">
            {t('status:taskQueue.loadingTasks')}
          </p>
        )}
        {(query.error || action.error) && (
          <p role="alert" className="text-sm text-danger">
            {errorMessage(query.error || action.error)}
          </p>
        )}
        {query.data && (
          <>
            <p className="text-sm font-medium">
              {t('app:conversion.batchCounts', { completed, total: jobs.length, running, pending, other })}
            </p>
            {completed > 0 && (
              <p className="text-sm text-muted">
                {t('app:conversion.sizeResult', { source: bytes(source), output: bytes(output) })}
              </p>
            )}
            {jobs.some(j => j.state === 'completed' && j.outputMode === 'replace') && (
              <p className="text-xs text-muted">{t('app:conversion.recycleHint')}</p>
            )}
            {(pending > 0 || jobs.some(j => j.state === 'running')) && (
              <QuietButton disabled={action.isPending} onClick={() => action.mutate({ action: 'cancel' })}>
                {t('app:conversion.cancelBatch')}
              </QuietButton>
            )}
            <ul className="divide-y divide-line">
              {jobs.slice(page * 10, page * 10 + 10).map(job => (
                <li key={job.id} className="space-y-2 py-3">
                  <p className="break-all text-sm font-medium">{job.fileName}</p>
                  <TranscodeProgress job={job} />
                  <div className="flex flex-wrap gap-2">
                    {job.state === 'queued' && (
                      <QuietButton
                        compact
                        disabled={action.isPending}
                        onClick={() => action.mutate({ job, action: 'prioritize' })}
                      >
                        {t('app:conversion.prioritize')}
                      </QuietButton>
                    )}
                    {(job.state === 'queued' || job.state === 'running') && (
                      <QuietButton
                        compact
                        disabled={action.isPending}
                        onClick={() => action.mutate({ job, action: 'cancel' })}
                      >
                        {t('app:conversion.cancel')}
                      </QuietButton>
                    )}
                    {['failed', 'cancelled'].includes(job.state ?? '') && !job.fileOperationId && (
                      <QuietButton
                        compact
                        disabled={action.isPending}
                        onClick={() => action.mutate({ job, action: 'retry' })}
                      >
                        {t('status:taskQueue.queueAgain2')}
                      </QuietButton>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            {jobs.length > 10 && (
              <div className="flex items-center justify-between">
                <QuietButton disabled={!page} onClick={() => setPage(page - 1)}>
                  {t('app:storage.previous')}
                </QuietButton>
                <span className="text-xs text-muted">
                  {t('app:conversion.page', { page: page + 1, total: Math.ceil(jobs.length / 10) })}
                </span>
                <QuietButton disabled={(page + 1) * 10 >= jobs.length} onClick={() => setPage(page + 1)}>
                  {t('app:conversion.next')}
                </QuietButton>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
