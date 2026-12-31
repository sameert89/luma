import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { SelectionTranscode, TranscodeForm } from './TranscodeForm'

const preview = {
  selected: 2,
  eligible: 1,
  sourceBytes: 10000000,
  estimatedBytes: 5000000,
  items: [
    {
      mediaId: 1,
      fileName: 'movie.mkv',
      sourceBytes: 10000000,
      estimatedBytes: 5000000,
      target: 'movie.mp4',
      failureCode: null,
    },
    {
      mediaId: 2,
      fileName: 'photo.jpg',
      sourceBytes: 1000,
      estimatedBytes: null,
      target: null,
      failureCode: 'not_video',
    },
  ],
}
function setup(child: React.ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {child}
    </QueryClientProvider>,
  )
}
const response = (data: unknown) =>
  Promise.resolve(new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } }))

it('reviews a mixed selection, requires explicit replacement consent and queues only on confirmation', async () => {
  const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(url =>
    response(url.endsWith('/preview') ? preview : { batchId: 'batch', queued: 1, skipped: 1 }),
  )
  vi.stubGlobal('fetch', fetcher)
  const done = vi.fn()
  setup(<TranscodeForm selection={{ mediaIds: [1, 2] }} onDone={done} />)
  await userEvent.selectOptions(screen.getByLabelText('Output'), 'replace')
  expect(screen.getByText(/Purge it from the recycle bin/)).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Review conversion' }))
  expect(await screen.findByText('1 of 2 eligible')).toBeVisible()
  expect(screen.getByText('Not a video')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Queue conversion' })).toBeDisabled()
  expect(fetcher).toHaveBeenCalledTimes(1)
  await userEvent.click(screen.getByRole('checkbox', { name: 'I confirm replacement of the eligible originals.' }))
  await userEvent.click(screen.getByRole('button', { name: 'Queue conversion' }))
  expect(await screen.findByText('1 conversion queued')).toBeVisible()
  const init = fetcher.mock.calls[1]?.[1] as RequestInit | undefined
  expect(JSON.parse(String(init?.body))).toMatchObject({
    mediaIds: [1, 2],
    outputMode: 'replace',
    confirmReplace: true,
    options: { preset: 'web', encoder: 'auto' },
  })
  await userEvent.click(screen.getByRole('button', { name: 'Done' }))
  expect(done).toHaveBeenCalledOnce()
})

it('defaults to non-destructive copies and resets reviewed options after edits', async () => {
  const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(() => response(preview))
  vi.stubGlobal('fetch', fetcher)
  setup(<TranscodeForm selection={{ folderId: 9 }} initialPreset="space" onDone={vi.fn()} />)
  expect(screen.getByLabelText('Output')).toHaveValue('copy')
  expect(screen.getByRole('button', { name: /Save space/ })).toHaveAttribute('aria-pressed', 'true')
  await userEvent.click(screen.getByRole('checkbox', { name: 'Include subfolders' }))
  await userEvent.click(screen.getByRole('button', { name: 'Review conversion' }))
  await screen.findByText('1 of 2 eligible')
  expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({
    folderId: 9,
    recursive: true,
    options: { preset: 'space', skipIfLarger: true },
  })
  await userEvent.click(screen.getByRole('button', { name: /Target size/ }))
  expect(screen.queryByRole('button', { name: 'Queue conversion' })).not.toBeInTheDocument()
  expect(screen.getByLabelText('Target size per video (MB)')).toHaveValue(50)
})

it('hides permanent conversion actions for read-only libraries', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => response({ accessConfigured: true, libraries: [{ libraryId: 1, writable: false }] })),
  )
  setup(<SelectionTranscode mediaIds={[1]} libraryId={1} />)
  await waitFor(() => expect(fetch).toHaveBeenCalled())
  expect(screen.queryByRole('button', { name: 'Transcode' })).not.toBeInTheDocument()
})

it('displays working encoders beside the check and refreshes on each request', async () => {
  const fetcher = vi
    .fn()
    .mockImplementationOnce(() => response([{ name: 'libx264', hardware: false }]))
    .mockImplementationOnce(() => response([]))
  vi.stubGlobal('fetch', fetcher)
  setup(<TranscodeForm selection={{ mediaIds: [1] }} onDone={vi.fn()} />)
  await userEvent.click(screen.getByRole('button', { name: 'Advanced settings' }))
  const check = screen.getByRole('button', { name: 'Check available encoders' })
  await userEvent.click(check)
  await waitFor(() => expect(check.parentElement).toHaveTextContent('libx264 · Software'))
  await userEvent.click(check)
  expect(await screen.findByText('No working encoders found.')).toBeVisible()
  expect(fetcher).toHaveBeenCalledTimes(2)
})
