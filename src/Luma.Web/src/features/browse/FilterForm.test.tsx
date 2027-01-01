import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { FilterForm } from './FilterForm'

it('lifts Apply and Reset to the bottom edge as soon as a filter changes', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } })),
      ),
  )
  const apply = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  render(
    <QueryClientProvider client={client}>
      <FilterForm value={{ sort: 'name' }} onApply={apply} />
    </QueryClientProvider>,
  )

  // Nothing edited yet: the buttons stay at the end of the form.
  const actions = screen.getByTestId('filter-actions')
  expect(actions.className).not.toContain('sticky')

  expect(screen.getByText('Order and grouping').closest('details')).toHaveAttribute('open')
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Sort by' }), 'size')
  expect(actions.className).toContain('sticky')

  // Back to what is already applied, in a different key order: nothing to apply again.
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Sort by' }), 'name')
  expect(actions.className).not.toContain('sticky')

  await userEvent.click(screen.getByRole('button', { name: 'Apply filters' }))
  expect(apply).toHaveBeenCalledWith({ sort: 'name' })
})

it('offers only relevant group and scope choices in Flick', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('[]')),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  render(
    <QueryClientProvider client={client}>
      <FilterForm flick value={{ mediaType: 'motion' }} onApply={vi.fn()} />
    </QueryClientProvider>,
  )
  expect(screen.queryByRole('combobox', { name: 'Availability' })).not.toBeInTheDocument()
  expect(screen.queryByRole('checkbox', { name: 'Include subfolders' })).not.toBeInTheDocument()
  await userEvent.click(screen.getByText('Order and grouping'))
  const groups = screen.getByRole('combobox', { name: 'Group by' }) as HTMLSelectElement
  expect([...groups.options].map(x => x.value)).toEqual(['none', 'folder', 'date', 'type'])
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Media type' }), 'video')
  expect([...groups.options].map(x => x.value)).toEqual(['none', 'folder', 'date'])
})

it('adds suggested folders to the current one and keeps the selection when a section closes', async () => {
  const candidates = [
    { kind: 'folder', label: 'Trips', detail: 'Photos / 2024', id: 2 },
    { kind: 'folder', label: 'Trips', detail: 'Photos / 2025', id: 3 },
    { kind: 'folder', label: 'Home', detail: 'Photos', id: 4 },
  ]
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string) => {
      const url = new URL(path, location.href)
      if (url.pathname === '/api/libraries')
        return new Response(JSON.stringify([{ id: 1, rootFolderId: 1, name: 'Photos' }]))
      const ids = url.searchParams.getAll('folders').map(Number)
      const selected = url.pathname === '/api/search/selection'
      const items = candidates.filter(x => ids.includes(x.id) === selected)
      return new Response(
        JSON.stringify(selected ? items.map(x => ({ ...x, label: x.detail + '/' + x.label })) : items),
      )
    }),
  )
  const apply = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  render(
    <QueryClientProvider client={client}>
      <FilterForm value={{ libraryId: 1, folderId: 2 }} onApply={apply} />
    </QueryClientProvider>,
  )
  const heading = screen.getByText('Search and folders')
  expect(heading.closest('details')).toHaveAttribute('open')
  await userEvent.click(screen.getByLabelText('Add a folder'))
  const choice = await screen.findByRole('button', { name: /Trips.*2025/ })
  await userEvent.tab()
  expect(choice).toHaveFocus()
  await userEvent.tab()
  await userEvent.tab()
  expect(choice).not.toBeInTheDocument()
  await userEvent.click(screen.getByLabelText('Add a folder'))
  await userEvent.click(await screen.findByRole('button', { name: /Trips.*2025/ }))
  await userEvent.click(await screen.findByRole('button', { name: /Home.*Photos/ }))
  await userEvent.click(await screen.findByRole('button', { name: 'Remove folder Photos/Home' }))
  await userEvent.click(heading)
  await screen.findByText('Photos / 2024/Trips · Photos / 2025/Trips')
  expect(heading.parentElement).toHaveTextContent('Photos / 2024/Trips · Photos / 2025/Trips')
  await userEvent.click(screen.getByRole('button', { name: 'Apply filters' }))
  expect(apply).toHaveBeenCalledWith(expect.objectContaining({ folders: [2, 3], recursive: true, folderId: undefined }))
})

it('opens every applied section including zero and false filters and stays open during edits', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('[]')),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const { container } = render(
    <QueryClientProvider client={client}>
      <FilterForm
        value={{ tagged: false, minSizeBytes: 0, dateFrom: '2026-01-01T00:00:00Z', tag: [], q: 'trip' }}
        onApply={vi.fn()}
      />
    </QueryClientProvider>,
  )
  const open = () =>
    Array.from(container.querySelectorAll('details[open] summary span:first-of-type'), el => el.textContent)
  expect(open()).toEqual(['Media', 'Search and folders', 'Date', 'Size, duration and dimensions'])
  await userEvent.clear(screen.getByLabelText('Search text'))
  expect(open()).toContain('Search and folders')
})
