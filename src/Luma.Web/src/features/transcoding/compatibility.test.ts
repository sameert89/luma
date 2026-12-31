import { describe, expect, it, vi } from 'vitest'
import { compatibilityIssue } from './compatibility'
import type { Media } from '../browse/api'

const video = {
  mediaType: 'video',
  extension: '.mp4',
  videoPlayback: { videoCodec: 'h264', videoProfile: 'High', videoLevel: 40, audioCodec: 'aac' },
} as Media

describe('browser compatibility prediction', () => {
  it('does not claim incompatibility for unprobed media or images', () => {
    const probe = vi.fn(() => '')
    expect(compatibilityIssue({ ...video, videoPlayback: null }, probe)).toBeNull()
    expect(compatibilityIssue({ ...video, mediaType: 'image' }, probe)).toBeNull()
    expect(probe).not.toHaveBeenCalled()
  })
  it('warns about a transport stream even when the filename and codecs suggest MP4', () => {
    expect(
      compatibilityIssue(
        { ...video, videoPlayback: { ...video.videoPlayback, container: 'mpegts' } } as Media,
        () => 'probably',
      ),
    ).toEqual({ kind: 'container', format: 'MPEG-TS' })
  })
  it('identifies an unsupported container before checking codecs', () => {
    const probe = vi.fn(() => '')
    expect(compatibilityIssue({ ...video, extension: '.mkv' }, probe)).toEqual({ kind: 'container', format: 'MKV' })
    expect(probe).toHaveBeenCalledExactlyOnceWith('video/x-matroska')
  })
  it('uses the current browser support for known video and audio codecs', () => {
    expect(compatibilityIssue(video, () => 'probably')).toBeNull()
    expect(compatibilityIssue(video, type => (type.includes('avc1') ? '' : 'maybe'))).toEqual({
      kind: 'video',
      format: 'h264',
    })
    expect(compatibilityIssue(video, type => (type.includes('mp4a') ? '' : 'maybe'))).toEqual({
      kind: 'audio',
      format: 'aac',
    })
  })
})
