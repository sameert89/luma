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
