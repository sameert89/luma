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
    expect(screen.getByRole('dialog', { name: 'This video may need conversion' })).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Open video' }))
    expect(onOpen).toHaveBeenCalledOnce()
  } finally {
    probe.mockRestore()
  }
})
