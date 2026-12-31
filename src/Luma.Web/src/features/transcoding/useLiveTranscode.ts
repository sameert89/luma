import { useEffect, useRef, useState } from 'react'
import type { components } from '../../lib/api/generated'
import { errorMessage, request } from '../browse/api'
import { ApiError } from '../../lib/api/client'
import { failureCodes, transcodeFailure } from './TranscodeForm'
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
      if (generation.current !== requestGeneration) return
      const problem = err instanceof ApiError ? err.problem : undefined
      const reason =
        problem && failureCodes.has(problem.code) && problem.code !== 'invalid_request'
          ? transcodeFailure(problem.code)
          : errorMessage(err)
      setError(problem?.traceId ? reason + ' ' + t('browse:liveTranscode.traceId', { id: problem.traceId }) : reason)
    } finally {
      if (generation.current === requestGeneration) setPending(false)
    }
  }
  // A disabled React Query observer still creates a cache entry for every mounted
  // viewer stage. Poll only an actual live session; ordinary Reels navigation
  // must have exactly the same cache footprint as direct playback.
  const [status, setStatus] = useState<Status>()
  const sessionId = session?.session.id
  useEffect(() => {
    setStatus(undefined)
    if (!sessionId) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const next = await request<Status>(`/api/transcodes/live/${sessionId}/status`, controller.signal)
        if (!controller.signal.aborted) setStatus(next)
      } catch {
        // Segment loading reports playback errors; a transient status failure
        // should not interrupt playback.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, 2000)
      }
    }
    void poll()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [sessionId])
  const stage = status?.id === sessionId ? status?.progress.stage : undefined
  const segmentError = stage && failureCodes.has(stage) ? transcodeFailure(stage) : ''
  return { session, pending, error, status, segmentError, start, stop }
}

type PlaybackFailure = components['schemas']['PlaybackFailure']

function playbackMessage({ reason, httpStatus, segment }: PlaybackFailure) {
  let message: string
  if (httpStatus === 401 || httpStatus === 403) message = t('browse:liveTranscode.denied')
  else if (httpStatus === 404 || httpStatus === 410) message = t('browse:liveTranscode.expired')
  else if (reason === 'unsupported') message = t('browse:liveTranscode.unsupported')
  else if (reason === 'playerLoad') message = t('browse:liveTranscode.playerLoad')
  else if (reason === 'media3' || reason.startsWith('mediaError_')) message = t('browse:liveTranscode.decode')
  else if (reason === 'media4') message = t('browse:liveTranscode.format')
  else if (reason === 'media1') message = t('browse:liveTranscode.aborted')
  else if (reason === 'media2' || reason.startsWith('networkError_')) message = t('browse:liveTranscode.network')
  else message = t('browse:liveTranscode.failed')
  const details = [
    reason,
    httpStatus && `HTTP ${httpStatus}`,
    segment != null && t('browse:liveTranscode.segment', { index: segment }),
  ]
  return message + ' (' + details.filter(Boolean).join(' · ') + ')'
}

export function attachLiveVideo(
  video: HTMLVideoElement,
  active: NonNullable<ReturnType<typeof useLiveTranscode>['session']>,
  onError: (message: string, initial?: boolean) => void,
  shouldPlay: () => boolean,
) {
  let disposed = false
  let destroy: (() => void) | undefined
  let reported = false
  function fail(problem: PlaybackFailure) {
    if (disposed || reported) return
    reported = true
    const message = playbackMessage(problem)
    onError(message, true)
    // A fatal player error may precede the next poll, or occur entirely in the browser.
    void request<Status>(
      `/api/transcodes/live/${active.session.id}/failure`,
      AbortSignal.timeout(8000),
      'POST',
      problem,
    )
      .then(snapshot => {
        if (disposed || !snapshot) return
        const stage = snapshot.progress.stage
        if (failureCodes.has(stage)) onError(transcodeFailure(stage) + ' ' + message)
        else if (snapshot.cachedSegments > 0)
          onError(
            message +
              ' ' +
              t('browse:liveTranscode.produced', {
                encoder: snapshot.progress.encoder,
                count: snapshot.cachedSegments,
              }),
          )
      })
      .catch(err => {
        if (!disposed && err instanceof ApiError && err.status === 404)
          onError(t('browse:liveTranscode.expired') + ' ' + message)
      })
  }
  function mediaError() {
    fail({ reason: 'media' + (video.error?.code ?? 0) })
  }
  video.addEventListener('error', mediaError)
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
  const nativeHls = video.canPlayType('application/vnd.apple.mpegurl')
  function playNative() {
    video.addEventListener('loadedmetadata', begin, { once: true })
    video.src = active.session.playlistUrl
    destroy = () => video.removeEventListener('loadedmetadata', begin)
  }
  // Prefer HLS.js for same-origin requests and segment diagnostics when MSE is available.
  if (nativeHls && typeof MediaSource === 'undefined') playNative()
  else {
    void import('hls.js')
      .then(({ default: Hls }) => {
        if (disposed) return
        if (!Hls.isSupported()) {
          if (nativeHls) playNative()
          else fail({ reason: 'unsupported' })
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
          if (!data.fatal || disposed) return
          const code = data.response?.code
          const sn = data.frag?.sn
          fail({
            reason: (data.type + '_' + data.details).replace(/[^a-zA-Z0-9_]/g, '').slice(0, 64),
            httpStatus: code && code >= 100 && code <= 599 ? code : undefined,
            segment: typeof sn === 'number' && sn >= 0 ? sn : undefined,
          })
        })
        player.attachMedia(video)
        player.loadSource(active.session.playlistUrl)
      })
      .catch(() => {
        if (!disposed) fail({ reason: 'playerLoad' })
      })
  }
  return () => {
    disposed = true
    video.removeEventListener('error', mediaError)
    destroy?.()
  }
}
