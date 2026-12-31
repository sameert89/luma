import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { BackgroundJobsButton } from './BackgroundJobs'

it('turns while a job runs and opens a jobs-only panel', async () => {
  let tasks = [
    { id: 'scan-1', kind: 'indexing', state: 'running', createdAt: '2026', processed: 3, pending: 1, failed: 0 },
  ]
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockImplementation((url: string) =>
        Promise.resolve(
          new Response(JSON.stringify(url === '/api/tasks' ? tasks : { libraries: [], cachePressure: false })),
        ),
      ),
  )
  const { unmount } = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}>
      <BackgroundJobsButton libraryId={1} />
    </QueryClientProvider>,
  )
  const button = await screen.findByRole('button', { name: 'Background jobs, running' })
  expect(button.querySelector('svg')).toHaveClass('motion-safe:animate-spin')
  await userEvent.click(button)
  const dialog = screen.getByRole('dialog', { name: 'Background jobs' })
  expect(await screen.findByRole('article', { name: 'Indexing, Running' })).toBeVisible()
  expect(dialog).not.toHaveTextContent('Start rescan')
  unmount()
  tasks = []
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}>
      <BackgroundJobsButton />
    </QueryClientProvider>,
  )
  expect((await screen.findByRole('button', { name: 'Background jobs' })).querySelector('svg')).not.toHaveClass(
    'motion-safe:animate-spin',
  )
})

it('refreshes the gallery when a fast file operation first appears already completed', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: Infinity } } })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify([]))),
  )
  render(
    <QueryClientProvider client={client}>
      <BackgroundJobsButton />
    </QueryClientProvider>,
  )
  await screen.findByRole('button', { name: 'Background jobs' })
  await waitFor(() => expect(client.getQueryData(['tasks'])).toEqual([]))
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  await act(async () => {
    client.setQueryData(
      ['tasks'],
      [
        {
          id: 'file-fast',
          kind: 'recycle',
          state: 'completed',
          createdAt: '2026',
          processed: 0,
          pending: 0,
          failed: 0,
        },
      ],
    )
  })
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['media'] }, { cancelRefetch: false }))
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['folders'] }, { cancelRefetch: false })
})

it('does not refresh the gallery for the historical scan on launch, but refreshes on new progress', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: Infinity } } })
  const completed = { id: 7, state: 'completed', discovered: 30, ready: 30, pending: 0, processing: 0 }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      Response.json(
        url === '/api/tasks' ? [] : url === '/api/indexing' ? { libraries: [{ id: 1, latestScanId: 7 }] } : completed,
      ),
    ),
  )
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  render(
    <QueryClientProvider client={client}>
      <BackgroundJobsButton libraryId={1} />
    </QueryClientProvider>,
  )
  await waitFor(() => expect(client.getQueryData(['scan', 7])).toEqual(completed))
  await act(async () => {})
  expect(invalidate).not.toHaveBeenCalled()
  await act(async () => {
    client.setQueryData(['scan', 7], { ...completed, ready: 31, discovered: 31 })
  })
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['media'] }))
})

it('stops spinning on completion without remounting and reports unavailable status instead of stale activity', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const job = { id: 'file-1', kind: 'delete', state: 'running', createdAt: '2026', processed: 0, pending: 1, failed: 0 }
  let tasks = [job]
  let unavailable = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => (unavailable ? new Response(null, { status: 503 }) : Response.json(tasks))),
  )
  render(
    <QueryClientProvider client={client}>
      <BackgroundJobsButton />
    </QueryClientProvider>,
  )
  expect((await screen.findByRole('button', { name: 'Background jobs, running' })).querySelector('svg')).toHaveClass(
    'motion-safe:animate-spin',
  )
  tasks = [{ ...job, state: 'completed', pending: 0 }]
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['tasks'] })
  })
  expect((await screen.findByRole('button', { name: 'Background jobs' })).querySelector('svg')).not.toHaveClass(
    'motion-safe:animate-spin',
  )
  tasks = [job]
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['tasks'] })
  })
  await screen.findByRole('button', { name: 'Background jobs, running' })
  unavailable = true
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['tasks'] })
  })
  expect(
    (await screen.findByRole('button', { name: 'Background jobs, status unavailable' })).querySelector('svg'),
  ).not.toHaveClass('motion-safe:animate-spin')
  unavailable = false
  tasks = []
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['tasks'] })
  })
  await screen.findByRole('button', { name: 'Background jobs' })
})
