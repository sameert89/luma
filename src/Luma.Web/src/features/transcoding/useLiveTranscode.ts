import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { components } from '../../lib/api/generated'
import { errorMessage, request } from '../browse/api'
import { t } from '../../lib/i18n'

export type LiveQuality = 'auto' | 'original' | '1080p' | '720p' | '480p'
type Session = components['schemas']['LiveTranscodeSession']
type Status = components['schemas']['LiveTranscodeStatus']
type Active = { mediaId: number; session: Session; position: number }

function close(session: Session) {
  void request(`/api/transcodes/live/${session.id}`, undefined, 'DELETE').catch(() => {})
}

export function useLiveTranscode(mediaId: number, presented: boolean) {
  const [active, setActive] = useState<Active | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const current = useRef<Active | null>(null)
  const generation = useRef(0)
  const session = active?.mediaId === mediaId && presented ? active : null
  function stop() {
    generation.current++
    if (current.current) close(current.current.session)
    current.current = null
    setActive(null)
    setPending(false)
    setError('')
  }
  useEffect(() => {
    setActive(null)
    setPending(false)
    setError('')
    if (!presented) return
    // Don't abort the create HTTP request: if the server created a session while the user
    // navigated away, capture its ID and explicitly close it instead of leaving it to expire.
    return () => {
      generation.current++
      if (current.current) close(current.current.session)
      current.current = null
    }
  }, [mediaId, presented])
  async function start(quality: LiveQuality, position: number) {
    stop()
    const requestGeneration = ++generation.current
    setPending(true)
    try {
      const created = await request<Session>(`/api/transcodes/live/${mediaId}`, undefined, 'POST', {
        quality,
        encoder: 'auto',
      })
      if (generation.current !== requestGeneration) {
        close(created)
        return
      }
      const next = { mediaId, session: created, position }
      current.current = next
      setActive(next)
    } catch (err) {
      if (generation.current === requestGeneration) setError(errorMessage(err))
    } finally {
      if (generation.current === requestGeneration) setPending(false)
    }
  }
  const status = useQuery({
    queryKey: ['live-transcode', session?.session.id],
    enabled: !!session,
    queryFn: ({ signal }) => request<Status>(`/api/transcodes/live/${session!.session.id}/status`, signal),
    refetchInterval: 2000,
    gcTime: 0,
  })
  return { session, pending, error, status: status.data, start, stop }
}

// Safari can consume HLS directly; other browsers use Media Source Extensions.
// The large player library is only loaded after the user requests conversion.
export function attachLiveVideo(
  video: HTMLVideoElement,
  active: NonNullable<ReturnType<typeof useLiveTranscode>['session']>,
  onError: (message: string) => void,
  shouldPlay: () => boolean,
) {
  let disposed = false
  let destroy: (() => void) | undefined
  const begin = () => {
    if (disposed) return
    if (active.position > 0) {
      try {
        video.currentTime = active.position
      } catch {
        /* browser metadata is not ready yet */
      }
    }
    if (shouldPlay()) void video.play()?.catch(() => {})
  }
  if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.addEventListener('loadedmetadata', begin, { once: true })
    video.src = active.session.playlistUrl
    destroy = () => video.removeEventListener('loadedmetadata', begin)
  } else {
    void import('hls.js')
      .then(({ default: Hls }) => {
        if (disposed) return
        if (!Hls.isSupported()) {
          onError(t('browse:liveTranscode.unsupported'))
          return
        }
        const player = new Hls({
          maxBufferLength: 18,
          maxMaxBufferLength: 30,
          backBufferLength: 30,
          startPosition: active.position,
          fragLoadPolicy: {
            default: {
              ...Hls.DefaultConfig.fragLoadPolicy.default,
              maxTimeToFirstByteMs: 120000,
              maxLoadTimeMs: 180000,
            },
          },
        })
        destroy = () => player.destroy()
        player.on(Hls.Events.MANIFEST_PARSED, () => {
          if (!disposed && shouldPlay()) void video.play()?.catch(() => {})
        })
        player.on(Hls.Events.ERROR, (_event, data) => {
          if (data.fatal && !disposed) onError(t('browse:liveTranscode.failed'))
        })
        player.attachMedia(video)
        player.loadSource(active.session.playlistUrl)
      })
      .catch(() => {
        if (!disposed) onError(t('browse:liveTranscode.failed'))
      })
  }
  return () => {
    disposed = true
    destroy?.()
  }
}
