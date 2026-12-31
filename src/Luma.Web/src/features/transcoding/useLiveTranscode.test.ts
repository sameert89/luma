import { expect, it, vi } from 'vitest'
import { attachLiveVideo } from './useLiveTranscode'

it('keeps the fatal HLS reason, HTTP status and segment even when failure reporting is offline', async () => {
  const report = vi.fn().mockRejectedValue(new TypeError('offline'))
  const show = vi.fn()
  vi.stubGlobal('fetch', report)
  vi.doMock('hls.js', () => ({
    default: class {
      static isSupported = () => true
      static DefaultConfig = { fragLoadPolicy: { default: {} } }
      static Events = { ERROR: 'error', MANIFEST_PARSED: 'manifest' }
      on(event: string, handler: (event: string, data: unknown) => void) {
        if (event !== 'error') return
        const data = {
          type: 'networkError',
          details: 'fragLoadError',
          frag: { sn: 0 },
          response: { code: 502, url: 'private-url' },
        }
        handler(event, { ...data, fatal: false })
        handler(event, { ...data, fatal: true })
      }
      attachMedia() {}
      loadSource() {}
      destroy() {}
    },
  }))
  const video = document.createElement('video')
  const detach = attachLiveVideo(
    video,
    {
      mediaId: 1,
      position: 0,
      session: { id: 'test', playlistUrl: '/index.m3u8', quality: 'auto', durationMs: 9000 },
    },
    show,
    () => true,
  )
  try {
    await vi.waitFor(() =>
      expect(show).toHaveBeenCalledWith(
        expect.stringContaining('networkError_fragLoadError · HTTP 502 · segment 0'),
        true,
      ),
    )
    video.dispatchEvent(new Event('error'))
    expect(show).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledTimes(1)
    expect(JSON.parse(report.mock.calls[0][1].body)).toEqual({
      reason: 'networkError_fragLoadError',
      httpStatus: 502,
      segment: 0,
    })
  } finally {
    detach()
    vi.doUnmock('hls.js')
    vi.unstubAllGlobals()
  }
})
