import { t } from '../../lib/i18n'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { ApiError } from '../../lib/api/client'
import { request, type Scan } from './api'
import { scanCheckpoint } from './scanCheckpoint'
import type { operations } from '../../lib/api/generated'

type Accepted = operations['IndexFolder']['responses'][202]['content']['application/json']

export function useFolderIndexing(folderId?: number, ready = true) {
  const client = useQueryClient()
  const start = useQuery({
    queryKey: ['folder-indexing', folderId],
    enabled: !!folderId && ready,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const result = (await request<Accepted | undefined>(`/api/folders/${folderId}/index`, signal, 'POST')) ?? null
      // An indexed folder can still queue a tag import for files indexed without tags.
      void client.invalidateQueries({ queryKey: ['tasks'] })
      return result
    },
    retry: (count, error) => (error instanceof ApiError && error.status === 409) || count < 2,
    retryDelay: 3000,
    refetchOnWindowFocus: false,
  })
  const scan = useQuery({
    queryKey: ['scan', start.data?.id],
    enabled: !!start.data?.id,
    gcTime: 0,
    queryFn: ({ signal }) => request<Scan>(`/api/scans/${start.data!.id}`, signal),
    refetchInterval: query =>
      !query.state.data ||
      ['queued', 'running'].includes(query.state.data.state) ||
      (query.state.data.state === 'completed' && query.state.data.pending + query.state.data.processing > 0)
        ? 3000
        : false,
  })
  const [refreshed, setRefreshed] = useState<string | null>(null)
  const checkpoint = scanCheckpoint(scan.data)
  useEffect(() => {
    if (!checkpoint) return
    let disposed = false
    void Promise.all(
      ['media', 'folders', 'libraries', 'indexing'].map(key => client.invalidateQueries({ queryKey: [key] })),
    ).then(() => {
      if (!disposed) setRefreshed(checkpoint)
    })
    return () => {
      disposed = true
    }
  }, [client, checkpoint])
  return {
    checking: !!folderId && start.isPending,
    waiting:
      (!!start.data?.id && scan.isPending) ||
      scan.data?.state === 'queued' ||
      scan.data?.state === 'running' ||
      (scan.data?.state === 'completed' && refreshed !== checkpoint),
    error:
      start.error ??
      (scan.data?.state === 'failed'
        ? new Error(t('browse:useFolderIndexing.thisFolderCouldNotBeIndexedCheckThatIts'))
        : scan.error),
  }
}
