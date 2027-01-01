import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { Duplicates } from './Duplicates'

it('starts once, reconnects after navigation and only stops on explicit cancellation', async () => {
  const posts: string[] = []
  let state = ''
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      posts.push(url)
      state = url.endsWith('/cancel') ? 'cancelled' : 'running'
    }
    const job = { id: 7, libraryId: 1, state, processed: 64, skipped: 1 }
    return Response.json(init.method === 'POST' ? job : url.includes('duplicate-scan') && state ? [job] : [])
  })
  const open = () =>
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })}>
        <Duplicates libraryId={1} kind="all" writable={false} preview={vi.fn()} locate={vi.fn()} />
      </QueryClientProvider>,
    )
  const user = userEvent.setup()
  const view = open()
  await screen.findByText(/No matches in the index/)
  await user.click(screen.getByRole('button', { name: 'Scan library' }))
  await screen.findByText(/Checked 64 candidates/)
  view.unmount()
  open()
  await screen.findByText(/Checked 64 candidates/)
  expect(posts).toEqual(['/api/storage/duplicate-scan?libraryId=1'])
  await user.click(screen.getByRole('button', { name: 'Stop scan' }))
  await screen.findByText(/Scan stopped/)
  expect(posts.at(-1)).toBe('/api/tasks/duplicate-7/cancel')
})

it('shows paths and keeper by default, queues selected extras together, and refreshes after completion', async () => {
  history.replaceState({}, '')
  const group = {
    hash: 'ABC',
    extraBytes: 20,
    count: 3,
    copies: ['Original.jpg', 'Copy/Two.jpg', 'Copy/Three.jpg'].map((relativePath, i) => ({
      id: i + 1,
      folderId: 1,
      relativePath,
      sizeBytes: 10,
      sourceRevision: 1,
    })),
  }
  let submitted: unknown
  let done = false
  const urls: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    urls.push(url)
    if (url.includes('cleanup-batch')) {
      submitted = JSON.parse(String(init.body))
      return Response.json([
        { removeId: 2, operationId: 'a', error: null },
        { removeId: 3, operationId: 'b', error: null },
      ])
    }
    if (url.includes('cleanup-status'))
      return Response.json(
        submitted
          ? ['Copy/Two.jpg', 'Copy/Three.jpg'].map((source, index) => ({
              id: index === 0 ? 'a' : 'b',
              source,
              state: done ? 'completed' : 'queued',
            }))
          : [],
      )
    return Response.json(url.includes('duplicates?') && !done ? [group] : [])
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <Duplicates libraryId={1} kind="all" writable preview={vi.fn()} locate={vi.fn()} />
    </QueryClientProvider>,
  )
  const user = userEvent.setup()
  await screen.findByRole('button', { name: 'Original.jpg' })
  expect(screen.getByText('Keeping', { exact: true })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Copy/Two.jpg' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Copy/Three.jpg' })).toBeVisible()
  expect(urls.some(url => url.includes('duplicates?') && url.includes('limit=51'))).toBe(true)
  await user.click(screen.getByRole('button', { name: 'Select extras on this page' }))
  expect(screen.getAllByText('Will remove', { exact: true })).toHaveLength(2)
  await user.click(screen.getByRole('button', { name: 'Review cleanup' }))
  await user.click(screen.getByRole('button', { name: 'Move to recycle bin' }))
  await screen.findAllByText('Removal queued')
  expect(submitted).toEqual(
    [2, 3].map(removeId => ({ libraryId: 1, removeId, keepId: 1, hash: 'ABC', permanent: false })),
  )
  done = true
  await client.invalidateQueries({ queryKey: ['duplicate-cleanup', 1] })
  await screen.findByText(/2 completed/)
  await screen.findByText(/No matches in the index/)
  expect(screen.queryByRole('button', { name: 'Copy/Two.jpg' })).not.toBeInTheDocument()
})

it.each([false, true])('keeps queueing across navigation unless explicitly stopped (stop=%s)', async stop => {
  history.replaceState({}, '')
  let release!: () => void
  const firstBatch = new Promise<void>(resolve => {
    release = resolve
  })
  const candidates = Array.from({ length: 502 }, (_, i) => ({ id: i + 1, keepId: 1, hash: 'ABC', sizeBytes: 10 }))
  const batches: { removeId: number; keepId: number; permanent: boolean }[][] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.includes('duplicate-candidates'))
      return Response.json(url.endsWith('after=0') ? candidates.slice(0, 500) : candidates.slice(500))
    if (url.includes('cleanup-batch')) {
      const batch = JSON.parse(String(init.body))
      batches.push(batch)
      if (batches.length === 1) await firstBatch
      return Response.json(
        batch.map(({ removeId }: { removeId: number }) => ({ removeId, operationId: String(removeId) })),
      )
    }
    if (url.includes('duplicates?'))
      return Response.json([
        {
          hash: 'ABC',
          extraBytes: 5010,
          count: 502,
          copies: candidates.slice(0, 2).map(x => ({ ...x, relativePath: x.id + '.jpg', sourceRevision: 1 })),
        },
      ])
    return Response.json([])
  })
  const client = new QueryClient()
  const open = () =>
    render(
      <QueryClientProvider client={client}>
        <Duplicates libraryName="Trips" libraryId={1} kind="all" writable preview={vi.fn()} locate={vi.fn()} />
      </QueryClientProvider>,
    )
  const view = open()
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Remove all duplicates' }))
  await screen.findAllByText(/501 selected/)
  expect(batches).toHaveLength(0)
  await user.click(screen.getByRole('button', { name: 'Move to recycle bin' }))
  await screen.findByRole('button', { name: 'Stop adding batches' })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  view.unmount()
  open()
  expect(await screen.findByRole('button', { name: 'Remove all duplicates' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Stop adding batches' })).toBeVisible()
  if (stop) await user.click(screen.getByRole('button', { name: 'Stop adding batches' }))
  release()
  if (stop) {
    await screen.findByText('Queued 100 of 501. Check Background jobs before retrying.')
    expect(batches).toHaveLength(1)
    return
  }
  await screen.findByText('Queued 501 of 501 copies.')
  expect(batches.map(x => x.length)).toEqual([100, 100, 100, 100, 100, 1])
  expect(batches.flat().every(x => x.keepId === 1 && x.removeId !== 1 && x.permanent === false)).toBe(true)
})
