import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import type { Media } from '../browse/api'
import { CompatibilityBadge } from './CompatibilityBadge'

it('explains incompatibility on a focusable badge and lets the user try playback', async () => {
  const probe = vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('')
  const onOpen = vi.fn()
  try {
    const item = { mediaType: 'video', extension: '.mkv', videoPlayback: { videoCodec: 'hevc' } } as Media
    render(<CompatibilityBadge item={item} onOpen={onOpen} />)
    await userEvent.click(
      screen.getByRole('button', { name: 'This browser reports no support for the MKV container.' }),
    )
    expect(screen.getByRole('dialog', { name: 'Video playback' })).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Open video' }))
    expect(onOpen).toHaveBeenCalledOnce()
  } finally {
    probe.mockRestore()
  }
})

it('warns about a failed preview without assuming a codec failure', async () => {
  const item = { mediaType: 'video', thumbnail: { status: 'failed' }, videoPlayback: null } as Media
  render(<CompatibilityBadge item={item} onOpen={vi.fn()} />)
  await userEvent.click(screen.getByRole('button', { name: /couldn’t prepare this video/ }))
  expect(screen.getByRole('dialog')).toHaveTextContent(/couldn’t prepare this video/)
})
