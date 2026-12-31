import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { AccountAvatar, AccountButton, AuthGate, RandomAuthentication } from './Auth'

function mount(setup: boolean) {
  let authenticated = false
  let anonymousRandom = false
  const calls: { path: string; body?: unknown }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      calls.push({ path, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
      if (path === '/api/auth/profile')
        return Response.json({
          authenticated,
          setupRequired: setup && !authenticated,
          username: authenticated ? 'admin' : null,
          anonymousRandom,
        })
      if (path === '/api/auth/login' || path === '/api/auth/recover') {
        authenticated = true
        return new Response(null, { status: 204 })
      }
      if (path === '/api/auth/logout') {
        authenticated = false
        return new Response(null, { status: 204 })
      }
      if (path === '/api/auth/random-access') {
        anonymousRandom = JSON.parse(String(init?.body)).anonymous
        return new Response(null, { status: 204 })
      }
      if (path === '/api/ui-configuration') return Response.json({ applications: {}, defaults: {} })
      return new Response(null, { status: 204 })
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <AuthGate>
        <h1>Protected gallery</h1>
        <AccountButton />
        <RandomAuthentication />
      </AuthGate>
    </QueryClientProvider>,
  )
  return calls
}

afterEach(() => vi.unstubAllGlobals())

it('does not mount the gallery before authentication and removes it on logout', async () => {
  const calls = mount(false)
  const user = userEvent.setup()
  await user.type(await screen.findByLabelText('Username or email'), 'admin')
  expect(screen.queryByText('Protected gallery')).not.toBeInTheDocument()
  expect(calls.some(call => call.path === '/api/ui-configuration')).toBe(false)
  await user.type(screen.getByLabelText('Password', { exact: true }), 'Password!1')
  await user.click(screen.getByRole('button', { name: 'Sign in' }))
  await screen.findByText('Protected gallery')
  expect(calls).toContainEqual({ path: '/api/auth/login', body: { username: 'admin', password: 'Password!1' } })
  await user.click(screen.getByRole('checkbox', { name: 'Allow random media without authentication' }))
  await waitFor(() => expect(screen.getByRole('checkbox')).toBeChecked())
  await user.click(screen.getByRole('button', { name: 'User profile' }))
  expect(screen.getByText('admin')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Log out' }))
  await screen.findByRole('heading', { name: 'Sign in' })
  expect(screen.queryByText('Protected gallery')).not.toBeInTheDocument()
})

it('validates confirmation and submits a console recovery code on first setup', async () => {
  const calls = mount(true)
  const user = userEvent.setup()
  await user.type(await screen.findByLabelText('Recovery code'), '1234567890abcdef')
  await user.type(screen.getByLabelText('Username or email'), 'admin')
  await user.type(screen.getByLabelText('New password', { exact: true }), 'Password!1')
  await user.type(screen.getByLabelText('Confirm password'), 'Password!2')
  await user.click(screen.getByRole('button', { name: 'Save password' }))
  expect(screen.getByRole('alert')).toHaveTextContent('Passwords do not match')
  expect(calls.some(call => call.path === '/api/auth/recover')).toBe(false)
  await user.clear(screen.getByLabelText('Confirm password'))
  await user.type(screen.getByLabelText('Confirm password'), 'Password!1')
  await user.click(screen.getByRole('button', { name: 'Save password' }))
  await screen.findByText('Protected gallery')
  expect(calls).toContainEqual({
    path: '/api/auth/recover',
    body: { username: 'admin', password: 'Password!1', code: '1234567890abcdef' },
  })
})

it('uses a deterministic client-side avatar for the account identifier', () => {
  const { container, rerender } = render(<AccountAvatar username="admin" className="size-7" />)
  const avatar = container.innerHTML
  rerender(<AccountAvatar username="ADMIN" className="size-7" />)
  expect(container.innerHTML).toBe(avatar)
  rerender(<AccountAvatar username="other" className="size-7" />)
  expect(container.innerHTML).not.toBe(avatar)
})
