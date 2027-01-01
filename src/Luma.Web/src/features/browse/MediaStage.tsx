import { createPortal } from 'react-dom'
import { actionButton } from './MediaActions'
import { TranscodeAction, TranscodeForm } from '../transcoding/TranscodeForm'
import { t } from '../../lib/i18n'
import { containWheelZoom, zoomPan, type ZoomPoint } from '../../lib/zoom'
import { readSetting } from '../../app/uiDefaults'
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import {
  ChevronsLeft,
  ChevronsRight,
  Download,
  EllipsisVertical,
  FastForward,
  Heart,
  HeartCrack,
  LoaderCircle,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  Repeat,
  RotateCw,
} from 'lucide-react'
import { Button } from '../../components/ui/Button'
import { Field, IconButton, Input, QuietButton, QuietLink, Range, Select } from '../../components/ui/Controls'
import { CachedImage } from '../../components/ui/CachedImage'
import { Modal } from '../../components/ui/Modal'
import { useFullscreen } from './useFullscreen'
import { useIdle } from './useIdle'
import { useWatchProgress } from './useWatchProgress'
import { ReelsSeek, ViewerVideoControls, formatTime } from './VideoControls'
import { errorMessage, isGif, originalStandsIn, request, type Media } from './api'
import type { components } from '../../lib/api/generated'
import { CaptionControls, useCaptions } from './useCaptions'
import { compatibilityIssue } from '../transcoding/compatibility'
import { attachLiveVideo, useLiveTranscode, type LiveQuality } from '../transcoding/useLiveTranscode'

const loopKey = 'luma-video-loop'
const fillKeys = { viewer: 'luma-viewer-fill', reels: 'luma-reels-fill' }

// Reels gestures: the strip that holds the seek control, and how long a second tap may take.
const seekStripHeight = 140
const flickVolumePercent = 10
const doubleTapMs = 280
// Pressing and holding a playing video runs it at double speed until release.
const holdMs = 450
const skipSeconds = 10
// Short stalls resolve on their own; only a real wait shows the spinner.
const bufferingDelayMs = 300

type WebkitVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void
  webkitSetPresentationMode?: (mode: string) => void
  webkitPresentationMode?: string
}
const pictureInPictureAvailable =
  typeof document !== 'undefined' &&
  (document.pictureInPictureEnabled === true ||
    (typeof HTMLVideoElement !== 'undefined' && 'webkitSetPresentationMode' in HTMLVideoElement.prototype))

export function MediaStage({
  item,
  reels = false,
  scrollNavigation = false,
  muted = false,
  suspended = false,
  preparing = false,
  presented = true,
  onPlaybackStarted,
  onPlaybackFailed,
  playbackSettings,
  onPlaybackSettingsChange,
  onBoostChange,
  loop = false,
  autoPlay = false,
  autoplayNext,
  direction = 'next',
  videoActions,
  optionsOpen: controlledOptionsOpen,
  onOptionsOpenChange,
  onEnded,
  onNavigate,
  fullscreenRoot,
  onOpenViewer,
  onLike,
  onDislike,
  onMutedChange,
  onAutoplayNextChange,
}: {
  item: Media
  reels?: boolean
  scrollNavigation?: boolean
  muted?: boolean
  suspended?: boolean
  preparing?: boolean
  presented?: boolean
  onPlaybackStarted?: () => void
  onPlaybackFailed?: () => void
  playbackSettings?: { volume: number; rate: number }
  onBoostChange?: (boosted: boolean) => void
  onPlaybackSettingsChange?: (value: { volume: number; rate: number }) => void
  loop?: boolean
  autoPlay?: boolean
  autoplayNext?: boolean
  direction?: 'next' | 'previous'
  videoActions?: HTMLElement | null
  optionsOpen?: boolean
  onOptionsOpenChange?: (open: boolean) => void
  onEnded?: () => void
  onNavigate: (direction: 'next' | 'previous') => void
  fullscreenRoot?: RefObject<HTMLElement | null>
  onOpenViewer?: (item: Media) => void
  onLike?: () => void
  onDislike?: () => void
  onMutedChange?: (value: boolean) => void
  onAutoplayNextChange?: (value: boolean) => void
}) {
  const isFullscreen = useFullscreen()
  const host = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const watch = useWatchProgress(item, video, reels || autoPlay)
  const volumeSwipe = useRef<{ y: number; volume: number; active: boolean } | null>(null)
  const [volumeOverlay, setVolumeOverlay] = useState(false)
  const volumeTimer = useRef(0)
  const pinch = useRef<{ distance: number; zoom: number; x: number; y: number; pan: { x: number; y: number } } | null>(
    null,
  )
  const photoTap = useRef(0)
  const zoomRef = useRef(1)
  const panRef = useRef({ x: 0, y: 0 })
  const seekStrip = useRef<HTMLDivElement>(null)
  const resumePlayback = useRef(false)
  const playbackSuspended = useRef(suspended)
  playbackSuspended.current = suspended || preparing
  const playbackStarted = useRef(onPlaybackStarted)
  playbackStarted.current = onPlaybackStarted
  const playbackFailed = useRef(onPlaybackFailed)
  playbackFailed.current = onPlaybackFailed
  const autoPlayRef = useRef(autoPlay)
  autoPlayRef.current = autoPlay
  const navigateRef = useRef(onNavigate)
  navigateRef.current = onNavigate
  const keyRef = useRef<(event: KeyboardEvent) => void>(() => {})
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const lastWheel = useRef(0)
  const gesture = useRef({ x: 0, y: 0, distance: 0 })
  const seekTimer = useRef(0)
  const tapTimer = useRef(0)
  const lastTap = useRef(0)
  const centreTaps = useRef(0)
  const desktopCentreClick = useRef(false)
  // A double-tap like is sent once a third tap can no longer turn it into a dislike.
  const pendingLike = useRef<{ timer: number; commit: () => void } | null>(null)
  const holdTimer = useRef(0)
  const holding = useRef(false)
  const holdArmed = useRef(false)
  const heldGesture = useRef(false)
  const chromeWasHidden = useRef(false)
  const bufferTimer = useRef(0)
  const [zoom, setZoom] = useState(1)
  const [rotation, setRotation] = useState(0)
  const [viewerLoop, setViewerLoop] = useState(() => readSetting(loopKey) === '1')
  const videoLoops = reels ? loop : viewerLoop
  const quarterTurn = rotation % 180 !== 0
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [fill, setFill] = useState(() => {
    const stored = readSetting(reels ? fillKeys.reels : fillKeys.viewer)
    return stored === null ? reels : stored === '1'
  })
  const [originalId, setOriginalId] = useState<number | null>(null)
  const original = originalId === item.id
  const animated = isGif(item)
  // Until its preview is prepared a photo shows its original, and keeps it for this visit even
  // once the preview arrives, so the picture never swaps (or re-decodes) under the viewer.
  const [standInId, setStandInId] = useState<number | null>(null)
  if (standInId !== item.id && originalStandsIn(item)) setStandInId(item.id)
  const standIn = standInId === item.id
  const showOriginal = original || animated || standIn
  const [failure, setFailure] = useState('')
  const [streamLink, setStreamLink] = useState<{ url: string; expiresAt: string } | null>(null)
  const [linkPending, setLinkPending] = useState(false)
  const linkRequest = useRef<AbortController | null>(null)
  const [localOptionsOpen, setLocalOptionsOpen] = useState(false)
  const [conversionOpen, setConversionOpen] = useState(false)
  const optionsOpen = controlledOptionsOpen ?? localOptionsOpen
  const setOptionsOpen = onOptionsOpenChange ?? setLocalOptionsOpen
  useEffect(() => {
    if (!optionsOpen) setConversionOpen(false)
  }, [optionsOpen])
  function openConversion() {
    video.current?.pause()
    setConversionOpen(true)
    setOptionsOpen(true)
  }
  const [playing, setPlaying] = useState(false)
  const [frameReadyId, setFrameReadyId] = useState<number | null>(null)
  const frameReady = frameReadyId === item.id
  const [volume, setVolume] = useState(playbackSettings?.volume ?? 1)
  const [viewerMuted, setViewerMuted] = useState(false)
  const [rate, setRate] = useState(playbackSettings?.rate ?? 1)
  const [seekVisible, setSeekVisible] = useState(false)
  const [burst, setBurst] = useState<{ dislike: boolean; key: number } | null>(null)
  const [buffering, setBuffering] = useState(false)
  const [boosted, setBoosted] = useState(false)
  useLayoutEffect(() => {
    onBoostChange?.(boosted)
  }, [boosted, onBoostChange])
  useEffect(() => () => onBoostChange?.(false), [onBoostChange])
  const [skip, setSkip] = useState<{ forward: boolean; key: number } | null>(null)
  const [flash, setFlash] = useState<{ playing: boolean; key: number } | null>(null)
  const isVideo = item.mediaType === 'video'
  const live = useLiveTranscode(item.id, presented)
  const [videoFailed, setVideoFailed] = useState(false)
  const [liveFailure, setLiveFailure] = useState('')
  const [dismissed, setDismissed] = useState(false)
  const requiresTranscode = isVideo && (videoFailed || !!compatibilityIssue(item))
  const liveSession = live.session
  function startLive(quality: LiveQuality = 'auto') {
    const position = video.current?.currentTime || watch.resume || 0
    setFailure('')
    setLiveFailure('')
    setFrameReadyId(null)
    video.current?.pause()
    setOptionsOpen(false)
    setDismissed(false)
    void live.start(quality, position)
  }
  const captions = useCaptions(item.id, isVideo)
  // Zoom, pan and rotate belong to the viewer. In Reels a photo or GIF keeps Reels' own
  // gestures (double tap likes, swipes move on) instead of picture controls.
  const zoomable = !reels
  useEffect(() => {
    if (zoomable) return containWheelZoom(host.current)
  }, [zoomable])
  // Fullscreen chrome steps aside while media plays; a paused video keeps its controls.
  const chromeHidden = useIdle(isFullscreen && presented && (!isVideo || playing) && !optionsOpen)
  const originalUrl = `/api/media/${item.id}/original`
  useEffect(() => () => linkRequest.current?.abort(), [item.id])
  async function copyStreamLink() {
    const controller = new AbortController()
    linkRequest.current?.abort()
    linkRequest.current = controller
    setLinkPending(true)
    try {
      const link = await request<components['schemas']['StreamLinkResponse']>(
        `/api/media/${item.id}/stream-links`,
        controller.signal,
        'POST',
      )
      controller.signal.throwIfAborted()
      const url = new URL(link.url, window.location.href).href
      try {
        await navigator.clipboard.writeText(url)
        if (!controller.signal.aborted) setFailure(t('browse:mediaStage.streamURLCopiedInVLCChooseOpenNetworkStream'))
      } catch {
        if (!controller.signal.aborted) setStreamLink({ ...link, url })
      }
      if (!controller.signal.aborted) setOptionsOpen(false)
    } catch (err) {
      if (!controller.signal.aborted) {
        setFailure(errorMessage(err))
        setOptionsOpen(false)
      }
    } finally {
      if (!controller.signal.aborted) setLinkPending(false)
    }
  }
  useLayoutEffect(() => {
    setZoom(1)
    setRotation(0)
    setPan({ x: 0, y: 0 })
    setOriginalId(null)
    setFailure('')
    setVideoFailed(false)
    setLiveFailure('')
    setDismissed(false)
    setStreamLink(null)
    setLinkPending(false)
    setPlaying(false)
    setFrameReadyId(null)
    setSeekVisible(false)
    setBurst(null)
    setBuffering(false)
    setBoosted(false)
    setSkip(null)
    setFlash(null)
    pointers.current.clear()
    pinch.current = null
    volumeSwipe.current = null
    photoTap.current = 0
    zoomRef.current = 1
    panRef.current = { x: 0, y: 0 }
    lastTap.current = 0
    centreTaps.current = 0
    lastWheel.current = 0
    holding.current = false
    flushLike()
    window.clearTimeout(seekTimer.current)
    window.clearTimeout(tapTimer.current)
    window.clearTimeout(holdTimer.current)
    window.clearTimeout(bufferTimer.current)
  }, [item.id])
  useLayoutEffect(() => {
    if (presented || !playbackSettings) return
    setVolume(playbackSettings.volume)
    setRate(playbackSettings.rate)
    if (video.current) {
      video.current.volume = playbackSettings.volume
      video.current.playbackRate = playbackSettings.rate
    }
  }, [presented, playbackSettings?.volume, playbackSettings?.rate])
  useEffect(() => {
    if (presented) onPlaybackSettingsChange?.({ volume, rate })
  }, [presented, volume, rate, onPlaybackSettingsChange])
  const displayFill = fill
  zoomRef.current = zoom
  panRef.current = pan
  function boundedPan(value: { x: number; y: number }, level: number) {
    const bounds = host.current?.getBoundingClientRect()
    if (!bounds) return
    const next = {
      x: Math.max((-bounds.width * (level - 1)) / 2, Math.min((bounds.width * (level - 1)) / 2, value.x)),
      y: Math.max((-bounds.height * (level - 1)) / 2, Math.min((bounds.height * (level - 1)) / 2, value.y)),
    }
    panRef.current = next
    setPan(next)
  }
  function scale(value: number, point: ZoomPoint = { x: 0, y: 0 }) {
    const level = Math.max(1, Math.min(8, value))
    const next = zoomPan(panRef.current, zoomRef.current, level, point)
    setZoom(level)
    zoomRef.current = level
    boundedPan(next, level)
  }
  function toggleLoop() {
    const next = !viewerLoop
    setViewerLoop(next)
    try {
      localStorage.setItem(loopKey, next ? '1' : '0')
    } catch {
      /* the choice still applies to this visit */
    }
  }
  function rotateVideo() {
    // Recenter on a new orientation without remounting the player or seeking.
    scale(1)
    setRotation(value => (value + 90) % 360)
  }
  function toggleFill() {
    setFill(value => {
      const next = !value
      localStorage.setItem(reels ? fillKeys.reels : fillKeys.viewer, next ? '1' : '0')
      return next
    })
    scale(1)
  }
  function actualSize() {
    setOriginalId(item.id)
    setFill(false)
    panRef.current = { x: 0, y: 0 }
    setPan(panRef.current)
    const bounds = host.current?.getBoundingClientRect()
    if (bounds && item.width && item.height) scale(Math.max(item.width / bounds.width, item.height / bounds.height))
  }
  async function fullscreen() {
    const target = fullscreenRoot?.current ?? host.current
    const player = video.current as WebkitVideo | null
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else if (target?.requestFullscreen) await target.requestFullscreen()
      // iPhone Safari only offers fullscreen through its native video presentation.
      else if (player?.webkitEnterFullscreen) player.webkitEnterFullscreen()
      else setFailure(t('browse:mediaStage.fullscreenIsUnavailableInThisBrowser'))
    } catch {
      setFailure(t('browse:mediaStage.fullscreenIsUnavailableInThisBrowser'))
    }
  }
  async function pictureInPicture() {
    const player = video.current as WebkitVideo | null
    if (!player) return
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture()
      else if (document.pictureInPictureEnabled) await player.requestPictureInPicture()
      else if (player.webkitSetPresentationMode)
        player.webkitSetPresentationMode(
          player.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture',
        )
      else setFailure(t('browse:mediaStage.pictureInPictureIsUnavailableInThisBrowser'))
    } catch {
      setFailure(t('browse:mediaStage.pictureInPictureIsUnavailableForThisVideo'))
    }
  }
  function togglePlay() {
    const player = video.current
    if (!player || playbackSuspended.current) return
    const starting = player.paused
    if (starting)
      void player
        .play()
        .catch(() => setFailure(current => current || t('browse:mediaStage.autoplayWasBlockedPressPlayToStart')))
    else player.pause()
    return starting
  }
  function skipBy(seconds: number) {
    const player = video.current
    if (!player) return
    const end = Number.isFinite(player.duration) ? player.duration : Infinity
    player.currentTime = Math.max(0, Math.min(end, player.currentTime + seconds))
    setSkip({ forward: seconds > 0, key: Date.now() })
  }
  function changeVolume(value: number) {
    value = Math.max(0, Math.min(1, value))
    setVolume(value)
    setViewerMuted(false)
    if (reels) onMutedChange?.(value === 0)
    if (video.current) video.current.volume = value
  }
  function toggleMute() {
    setViewerMuted(!(viewerMuted || volume === 0))
    if (volume === 0) changeVolume(1)
  }
  function cycleRate() {
    const rates = [1, 1.5, 2, 0.5]
    const next = rates[(rates.indexOf(rate) + 1) % rates.length]
    if (video.current) video.current.playbackRate = next
    setRate(next)
  }
  function revealSeek() {
    setSeekVisible(true)
    window.clearTimeout(seekTimer.current)
    seekTimer.current = window.setTimeout(() => {
      if (!seekStrip.current?.contains(document.activeElement)) setSeekVisible(false)
    }, 3000)
  }
  function waiting() {
    window.clearTimeout(bufferTimer.current)
    bufferTimer.current = window.setTimeout(() => setBuffering(true), bufferingDelayMs)
  }
  function ready() {
    window.clearTimeout(bufferTimer.current)
    setBuffering(false)
  }
  function endHold() {
    window.clearTimeout(holdTimer.current)
    holdArmed.current = false
    if (!holding.current) return
    holding.current = false
    if (video.current) video.current.playbackRate = rate
    setBoosted(false)
  }
  function flushLike() {
    const pending = pendingLike.current
    if (!pending) return
    pendingLike.current = null
    window.clearTimeout(pending.timer)
    pending.commit()
  }
  function tap(event: React.PointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect()
    // A tap on the strip holding the seek control reveals it rather than pausing.
    if (isVideo && reels && event.clientY - bounds.top > bounds.height - seekStripHeight) {
      revealSeek()
      return
    }
    // Double taps on the outer thirds of a video skip, like streaming players. In Reels
    // the centre likes on a double tap and dislikes on a triple tap.
    const x = (event.clientX - bounds.left) / bounds.width
    const side = !isVideo ? 0 : x < 1 / 3 ? -1 : x > 2 / 3 ? 1 : 0
    const desktopClick =
      isVideo &&
      !reels &&
      !side &&
      event.pointerType === 'mouse' &&
      event.button === 0 &&
      window.matchMedia?.('(min-width: 640px) and (hover: hover) and (pointer: fine)').matches
    const now = Date.now()
    if (now - lastTap.current < doubleTapMs) {
      window.clearTimeout(tapTimer.current)
      if (side) {
        desktopCentreClick.current = false
        skipBy(side * skipSeconds)
        lastTap.current = now
        return
      }
      centreTaps.current += 1
      if (!reels) {
        if (desktopClick && desktopCentreClick.current) void fullscreen()
        lastTap.current = 0
        return
      }
      if (centreTaps.current === 2) {
        lastTap.current = now
        setBurst({ dislike: false, key: now })
        const commit = () => onLike?.()
        pendingLike.current = {
          commit,
          timer: window.setTimeout(() => {
            pendingLike.current = null
            commit()
          }, doubleTapMs),
        }
        return
      }
      lastTap.current = 0
      centreTaps.current = 0
      if (pendingLike.current) {
        window.clearTimeout(pendingLike.current.timer)
        pendingLike.current = null
      }
      setBurst({ dislike: true, key: now })
      onDislike?.()
      return
    }
    lastTap.current = now
    desktopCentreClick.current = !!desktopClick
    centreTaps.current = side ? 0 : 1
    // Hold the single-tap action until a second tap can no longer arrive, so liking or
    // skipping never pauses playback on its way through. When fullscreen controls were
    // hidden, the first tap only brings them back.
    const hidden = chromeWasHidden.current
    if (isVideo)
      tapTimer.current = window.setTimeout(() => {
        if (reels) togglePlay()
        else if (!hidden) setFlash({ playing: togglePlay() ?? false, key: Date.now() })
      }, doubleTapMs)
  }
  function pointerUp(event: React.PointerEvent<HTMLDivElement>) {
    if (!pointers.current.has(event.pointerId)) return
    pointers.current.delete(event.pointerId)
    const swiping = volumeSwipe.current?.active
    volumeSwipe.current = null
    if (swiping) {
      heldGesture.current = true
      endHold()
      return
    }
    if (pinch.current) {
      if (!pointers.current.size) pinch.current = null
      return
    }
    if (holding.current) {
      endHold()
      return
    }
    endHold()
    const dx = event.clientX - gesture.current.x
    const dy = event.clientY - gesture.current.y
    const along = reels ? dy : dx
    const across = reels ? dx : dy
    if (
      !(reels && scrollNavigation) &&
      zoom === 1 &&
      !gesture.current.distance &&
      Math.abs(along) > 60 &&
      Math.abs(along) > Math.abs(across)
    )
      onNavigate(along < 0 ? 'next' : 'previous')
    else if (!gesture.current.distance && zoomable && !isVideo && Math.hypot(dx, dy) < 10) {
      const now = Date.now()
      if (now - photoTap.current < doubleTapMs) {
        if (zoomRef.current > 1) {
          scale(1)
          zoomRef.current = 1
          panRef.current = { x: 0, y: 0 }
        } else {
          const bounds = event.currentTarget.getBoundingClientRect()
          const value = 2.5
          scale(value, {
            x: event.clientX - bounds.left - bounds.width / 2,
            y: event.clientY - bounds.top - bounds.height / 2,
          })
        }
        photoTap.current = 0
      } else photoTap.current = now
    } else if ((reels || isVideo) && !gesture.current.distance && Math.hypot(dx, dy) < 10) tap(event)
  }
  useEffect(
    () => () => {
      flushLike()
      window.clearTimeout(seekTimer.current)
      window.clearTimeout(tapTimer.current)
      window.clearTimeout(holdTimer.current)
      window.clearTimeout(bufferTimer.current)
      window.clearTimeout(volumeTimer.current)
    },
    [],
  )
  useEffect(() => {
    if (!skip && !flash) return
    const timer = window.setTimeout(() => {
      setSkip(null)
      setFlash(null)
    }, 600)
    return () => window.clearTimeout(timer)
  }, [skip, flash])
  useEffect(() => {
    const player = video.current
    if (player) {
      player.volume = volume
      player.playbackRate = rate
    }
    const detach =
      player && liveSession
        ? attachLiveVideo(
            player,
            liveSession,
            (message, initial) => {
              setLiveFailure(message)
              if (initial) setDismissed(false)
            },
            () => !playbackSuspended.current,
          )
        : undefined
    if (player && !liveSession && !player.getAttribute('src')) player.src = originalUrl
    return () => {
      detach?.()
      if (player) {
        player.pause()
        player.removeAttribute('src')
        player.load()
      }
    }
  }, [reels, originalUrl, liveSession])
  useEffect(() => {
    const player = video.current
    let disposed = false
    if (!liveSession && (reels || autoPlayRef.current) && player && !playbackSuspended.current)
      void player
        .play()
        .then(() => {
          if (video.current !== player) return
          if (playbackSuspended.current) {
            player.pause()
            return
          }
          if (!disposed) {
            setFrameReadyId(item.id)
            playbackStarted.current?.()
          }
        })
        .catch(error => {
          if (!disposed) {
            playbackFailed.current?.()
            if (!player.error && error instanceof DOMException && error.name === 'NotSupportedError')
              setVideoFailed(true)
            setFailure(
              current =>
                current ||
                (player.error || (error instanceof DOMException && error.name === 'NotSupportedError')
                  ? t('browse:mediaStage.thisVideoCouldNotPlayCopyItsStreamURL')
                  : t('browse:mediaStage.autoplayWasBlockedPressPlayToStart')),
            )
          }
        })
    return () => {
      disposed = true
    }
  }, [reels, originalUrl, preparing, liveSession])
  useEffect(() => {
    // Starting a slideshow on a paused video starts it; later items autoplay on load.
    if (autoPlay && video.current?.paused && !playbackSuspended.current) void video.current.play().catch(() => {})
  }, [autoPlay])
  useEffect(() => {
    const player = video.current
    if (!player) return
    if (suspended || preparing) {
      resumePlayback.current ||= !player.paused
      player.pause()
    } else if (resumePlayback.current) {
      resumePlayback.current = false
      void player.play().catch(() => setFailure(t('browse:mediaStage.pressPlayToResumePlayback')))
    }
  }, [suspended, preparing, item.id])
  // Lock-screen, headset and notification controls, and background playback metadata.
  useEffect(() => {
    if (
      !isVideo ||
      suspended ||
      !presented ||
      typeof navigator === 'undefined' ||
      !('mediaSession' in navigator) ||
      typeof MediaMetadata === 'undefined'
    )
      return
    const session = navigator.mediaSession
    session.metadata = new MediaMetadata({
      title: item.fileName,
      artist: 'Luma',
      artwork: item.preview.status === 'ready' ? [{ src: new URL(item.preview.url, window.location.href).href }] : [],
    })
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', () => void video.current?.play().catch(() => {})],
      ['pause', () => video.current?.pause()],
      ['seekbackward', details => skipBy(-(details.seekOffset ?? skipSeconds))],
      ['seekforward', details => skipBy(details.seekOffset ?? skipSeconds)],
      [
        'seekto',
        details => {
          if (video.current && details.seekTime !== undefined) video.current.currentTime = details.seekTime
        },
      ],
      ['previoustrack', () => navigateRef.current('previous')],
      ['nexttrack', () => navigateRef.current('next')],
    ]
    for (const [action, handler] of handlers) {
      try {
        session.setActionHandler(action, handler)
      } catch {
        /* action unsupported here */
      }
    }
    // A prepared player may already be playing when it becomes the presented clip.
    syncSession()
    return () => {
      for (const [action] of handlers) {
        try {
          session.setActionHandler(action, null)
        } catch {
          /* action unsupported here */
        }
      }
      session.metadata = null
    }
    // skipBy only reads the video ref; handlers need rebinding when the item changes.
  }, [item.id, isVideo, suspended, presented, item.fileName, item.preview.status, item.preview.url])
  function syncSession() {
    const player = video.current
    if (!player || suspended || !presented || !('mediaSession' in navigator)) return
    navigator.mediaSession.playbackState = player.paused ? 'paused' : 'playing'
    try {
      if (Number.isFinite(player.duration) && player.duration > 0)
        navigator.mediaSession.setPositionState({
          duration: player.duration,
          playbackRate: player.playbackRate,
          position: Math.min(player.currentTime, player.duration),
        })
    } catch {
      /* position state is best effort */
    }
  }
  // The listener is added once and reads the latest handler, which closes over this render's state.
  keyRef.current = key
  useEffect(() => {
    const listener = (event: KeyboardEvent) => keyRef.current(event)
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [])
  function key(event: KeyboardEvent) {
    if (!presented || playbackSuspended.current) return
    const dialog = host.current?.closest('[role="dialog"]')
    const dialogs = document.querySelectorAll('[role="dialog"]')
    if (dialogs.length && dialogs[dialogs.length - 1] !== dialog) return
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (
      event.target instanceof HTMLElement &&
      event.target.closest('input,select,textarea,video,button,a,[contenteditable="true"]')
    )
      return
    if (!reels) {
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        scale(zoom * 1.25)
      }
      if (event.key === '-') {
        event.preventDefault()
        scale(zoom / 1.25)
      }
      if (event.key === '1') {
        if (isVideo) scale(1)
        else actualSize()
      }
      if (event.key.toLowerCase() === 'r') {
        if (isVideo) rotateVideo()
        else setRotation(value => (value + 90) % 360)
      }
    }
    if (event.key.toLowerCase() === 'f') void fullscreen()
    if (!isVideo) return
    if (event.key === ' ' || event.key.toLowerCase() === 'k') {
      event.preventDefault()
      togglePlay()
    }
    if (event.key.toLowerCase() === 'j') skipBy(-skipSeconds)
    if (event.key.toLowerCase() === 'l') skipBy(skipSeconds)
    if (event.key.toLowerCase() === 'm' && !reels) toggleMute()
    // Reels move between items vertically, which leaves Left and Right for seeking.
    if (reels && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault()
      skipBy(event.key === 'ArrowLeft' ? -5 : 5)
    }
  }
  const exitVisible = isFullscreen && !(isVideo && !reels)
  return (
    <div className="relative flex h-full min-h-0 w-full flex-col">
      <div
        ref={host}
        className={`relative flex min-h-0 flex-1 ${reels && scrollNavigation ? 'touch-pan-y' : 'touch-none'} select-none items-center justify-center overflow-hidden ${reels ? 'bg-canvas' : 'bg-black'} ${chromeHidden ? 'cursor-none' : ''}`}
        onWheel={event => {
          if (reels && !scrollNavigation && Math.abs(event.deltaY) > 40 && Date.now() - lastWheel.current > 500) {
            lastWheel.current = Date.now()
            onNavigate(event.deltaY > 0 ? 'next' : 'previous')
          } else if (zoomable && !(event.target as HTMLElement).closest('button,input,select,a')) {
            const bounds = event.currentTarget.getBoundingClientRect()
            scale(zoomRef.current * (event.deltaY < 0 ? 1.1 : 1 / 1.1), {
              x: event.clientX - bounds.left - bounds.width / 2,
              y: event.clientY - bounds.top - bounds.height / 2,
            })
          }
        }}
        onContextMenu={event => {
          if (holding.current || holdArmed.current) event.preventDefault()
        }}
        onPointerDown={event => {
          if ((event.target as HTMLElement).closest('button,a,input,select,video')) return
          chromeWasHidden.current = chromeHidden
          event.currentTarget.setPointerCapture(event.pointerId)
          pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
          gesture.current = { x: event.clientX, y: event.clientY, distance: 0 }
          const bounds = event.currentTarget.getBoundingClientRect()
          // Leave room for right-thumb scrolling in Flick. Gallery keeps its wider volume area.
          const volumeWidth = bounds.width * (reels ? flickVolumePercent / 100 : 0.25)
          if (
            isVideo &&
            pointers.current.size === 1 &&
            zoomRef.current === 1 &&
            event.clientX > bounds.left + bounds.width - volumeWidth &&
            event.clientY < bounds.bottom - seekStripHeight
          )
            volumeSwipe.current = { y: event.clientY, volume, active: false }
          if (zoomable && pointers.current.size === 2) {
            volumeSwipe.current = null
            window.clearTimeout(tapTimer.current)
            photoTap.current = 0
            endHold()
            const points = [...pointers.current.values()]
            pinch.current = {
              distance: Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y),
              zoom: zoomRef.current,
              x: (points[0].x + points[1].x) / 2 - bounds.left - bounds.width / 2,
              y: (points[0].y + points[1].y) / 2 - bounds.top - bounds.height / 2,
              pan: panRef.current,
            }
            gesture.current.distance = pinch.current.distance
          }
          window.clearTimeout(holdTimer.current)
          if (isVideo && event.button === 0 && pointers.current.size === 1) {
            heldGesture.current = false
            holdArmed.current = true
            holdTimer.current = window.setTimeout(() => {
              const player = video.current
              if (!player || player.paused || pointers.current.size !== 1) return
              holding.current = true
              heldGesture.current = true
              player.playbackRate = 2
              setBoosted(true)
            }, holdMs)
          }
        }}
        onPointerMove={event => {
          const old = pointers.current.get(event.pointerId)
          if (!old) return
          const dx = event.clientX - gesture.current.x
          const dy = event.clientY - gesture.current.y
          if (Math.hypot(dx, dy) > 10) {
            window.clearTimeout(holdTimer.current)
            endHold()
          }
          pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
          if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) && !volumeSwipe.current?.active)
            volumeSwipe.current = null
          if (Math.hypot(dx, dy) > 10) photoTap.current = 0
          const swipe = volumeSwipe.current
          if (
            isVideo &&
            pointers.current.size === 1 &&
            zoomRef.current === 1 &&
            swipe &&
            (swipe.active || (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)))
          ) {
            swipe.active = true
            heldGesture.current = true
            changeVolume(
              swipe.volume + (swipe.y - event.clientY) / Math.max(160, event.currentTarget.clientHeight * 0.6),
            )
            if (video.current) video.current.muted = false
            setVolumeOverlay(true)
            window.clearTimeout(volumeTimer.current)
            volumeTimer.current = window.setTimeout(() => setVolumeOverlay(false), 1000)
            return
          }
          const points = [...pointers.current.values()]
          const start = pinch.current
          if (zoomable && points.length === 2 && start) {
            const bounds = event.currentTarget.getBoundingClientRect()
            const nextZoom = Math.max(
              1,
              Math.min(
                8,
                (start.zoom * Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y)) /
                  Math.max(1, start.distance),
              ),
            )
            const next = zoomPan(start.pan, start.zoom, nextZoom, start, {
              x: (points[0].x + points[1].x) / 2 - bounds.left - bounds.width / 2,
              y: (points[0].y + points[1].y) / 2 - bounds.top - bounds.height / 2,
            })
            setZoom(nextZoom)
            zoomRef.current = nextZoom
            boundedPan(next, nextZoom)
          } else if (zoomable && zoomRef.current > 1)
            boundedPan(
              { x: panRef.current.x + event.clientX - old.x, y: panRef.current.y + event.clientY - old.y },
              zoomRef.current,
            )
        }}
        onPointerUp={pointerUp}
        onPointerCancel={() => {
          pointers.current.clear()
          pinch.current = null
          volumeSwipe.current = null
          endHold()
        }}
      >
        {isVideo ? (
          <div
            data-axis={reels ? 'vertical' : 'horizontal'}
            data-direction={direction}
            className={`flex h-full w-full items-center justify-center ${!reels ? 'motion-media' : ''}`}
            style={zoomable ? { containerType: 'size' } : undefined}
          >
            {/* eslint-disable-next-line jsx-a11y/media-has-caption -- The real track is inserted by useCaptions only after explicit CC opt-in. */}
            <video
              key={item.id}
              data-axis={reels ? 'vertical' : 'horizontal'}
              data-direction={direction}
              aria-label={item.fileName}
              ref={video}
              src={liveSession ? undefined : originalUrl}
              poster={!reels && item.preview.status === 'ready' ? item.preview.url : undefined}
              playsInline
              loop={videoLoops}
              muted={reels ? muted : viewerMuted || volume === 0}
              controls={false}
              preload="auto"
              onEnded={() => {
                setPlaying(false)
                syncSession()
                if (!videoLoops) onEnded?.()
              }}
              onPlay={() => {
                setPlaying(true)
                syncSession()
              }}
              onPause={() => {
                setPlaying(false)
                endHold()
                syncSession()
              }}
              onWaiting={waiting}
              onSeeking={waiting}
              onSeeked={() => {
                ready()
                syncSession()
              }}
              onLoadedData={event => {
                if (event.currentTarget === video.current) setFrameReadyId(item.id)
              }}
              onCanPlay={event => {
                ready()
                // Keep the prepared frame/buffer without asking for the rest of the file.
                if (preparing) event.currentTarget.preload = 'none'
              }}
              onDurationChange={syncSession}
              onRateChange={syncSession}
              onPlaying={event => {
                if (event.currentTarget !== video.current) return
                // Playing also covers browsers that skip loadeddata in data-saving modes.
                setFrameReadyId(item.id)
                if (!playbackSuspended.current) playbackStarted.current?.()
                ready()
                if (!video.current?.error) setFailure('')
              }}
              onError={async event => {
                ready()
                if (!preparing) playbackFailed.current?.()
                const player = event.currentTarget
                if (liveSession) return // attachLiveVideo reports the native or HLS error.
                // A missing or offline original can surface as MEDIA_ERR_SRC_NOT_SUPPORTED.
                // Verify only failed, unknown sources before offering server conversion.
                if (player.error && !item.videoPlayback) {
                  const response = await fetch(originalUrl, {
                    headers: { Range: 'bytes=0-0' },
                    signal: AbortSignal.timeout(5000),
                  }).catch(() => null)
                  void response?.body?.cancel()
                  if (video.current !== player || !player.error || player.getAttribute('src') !== originalUrl) return
                  if (!response?.ok) {
                    setFailure(t('app:conversion.failures.source_unavailable'))
                    return
                  }
                }
                setVideoFailed(true)
                setDismissed(false)
                setFailure(t('browse:mediaStage.thisVideoCouldNotPlayCopyItsStreamURL'))
              }}
              className={`pointer-events-none h-full w-full max-w-none shrink-0 ${reels && !frameReady ? 'opacity-0' : ''} ${displayFill ? 'object-cover' : 'object-contain'}`}
              style={
                zoomable
                  ? {
                      // At 90/270 degrees, swap the element's available width and height
                      // before rotating so object-fit uses the correct aspect ratio.
                      width: quarterTurn ? '100cqh' : undefined,
                      height: quarterTurn ? '100cqw' : undefined,
                      transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})${rotation ? ` rotate(${rotation}deg)` : ''}`,
                    }
                  : undefined
              }
            >
              {captions.track}
            </video>
          </div>
        ) : (
          <div
            key={item.id}
            data-axis={reels ? 'vertical' : 'horizontal'}
            data-direction={direction}
            className={`${reels && scrollNavigation ? '' : 'motion-media'} flex h-full w-full items-center justify-center`}
          >
            <div
              className="flex h-full w-full items-center justify-center"
              style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom}) rotate(${rotation}deg)` }}
            >
              <CachedImage
                url={showOriginal ? originalUrl : item.preview.url}
                status={
                  showOriginal
                    ? 'ready'
                    : item.preview.status === 'failed'
                      ? 'failed'
                      : item.preview.status === 'ready'
                        ? 'ready'
                        : 'pending'
                }
                placeholder={standIn && item.thumbnail.status === 'ready' ? item.thumbnail.url : undefined}
                alt={item.fileName}
                preview
                className={`h-full w-full select-none ${displayFill ? 'object-cover' : 'object-contain'}`}
              />
            </div>
          </div>
        )}
        {isVideo && reels && scrollNavigation && (
          // touch-action is decided at touch-down. This hit area reserves the same
          // edge as the gesture handler before native scrolling can claim it.
          <div
            aria-hidden="true"
            data-volume-lane
            className="absolute right-0 top-0 touch-none"
            style={{ bottom: seekStripHeight, width: `${flickVolumePercent}%` }}
          />
        )}
        {isVideo && volumeOverlay && (
          <span
            role="status"
            className="pointer-events-none absolute right-8 top-1/2 rounded-lg bg-canvas/85 px-4 py-3 text-ink"
          >
            {t('browse:mediaStage.volume', { volume: Math.round(volume * 100) })}
          </span>
        )}
        {/* Two buttons on the video itself: continuing is the accented one, starting over carries
          the same frosted backing as every other control that sits on media. */}
        {isVideo && watch.resume !== null && (
          <div data-chrome className="absolute top-16 flex flex-wrap gap-3">
            <Button onClick={() => watch.choose(false)}>
              {t('browse:mediaStage.resumeFrom', { position: formatTime(watch.resume) })}
            </Button>
            <QuietButton variant="overlay" className="min-h-11" onClick={() => watch.choose(true)}>
              {t('browse:mediaStage.startFromBeginning')}
            </QuietButton>
          </div>
        )}
        {isVideo && buffering && !reels && (
          <div
            className="pointer-events-none absolute flex size-16 items-center justify-center rounded-full bg-canvas/60"
            data-testid="buffering"
          >
            <LoaderCircle aria-hidden="true" className="size-8 text-ink motion-safe:animate-spin" />
            <span className="sr-only">{t('browse:mediaStage.buffering')}</span>
          </div>
        )}
        {isVideo && reels && presented && !playing && !buffering && (frameReady || failure) && (
          <IconButton
            label={t('browse:mediaStage.playVideo')}
            className="absolute border-transparent bg-canvas/85"
            onClick={togglePlay}
          >
            <Play className="size-6" />
          </IconButton>
        )}
        {flash && (
          <span
            key={flash.key}
            aria-hidden="true"
            className="motion-flash pointer-events-none absolute flex size-16 items-center justify-center rounded-full bg-canvas/60 text-ink"
          >
            {flash.playing ? <Play className="size-7" /> : <Pause className="size-7" />}
          </span>
        )}
        {skip && (
          <span
            key={skip.key}
            aria-hidden="true"
            className={`motion-flash pointer-events-none absolute top-1/2 flex -translate-y-1/2 flex-col items-center gap-1 rounded-full bg-canvas/60 px-4 py-3 text-xs font-semibold text-ink ${skip.forward ? 'right-8' : 'left-8'}`}
          >
            {skip.forward ? <ChevronsRight className="size-6" /> : <ChevronsLeft className="size-6" />}
            {skipSeconds} {t('browse:mediaStage.s')}
          </span>
        )}
        {boosted && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-1/2 top-4 flex -translate-x-1/2 items-center gap-1 rounded-full bg-canvas/80 px-3 py-1 text-sm font-semibold text-ink sm:top-6"
          >
            <FastForward className="size-4" />
            2×
          </span>
        )}
        {isVideo && !reels && (
          <ViewerVideoControls
            video={video}
            mediaId={item.id}
            playing={playing}
            muted={viewerMuted || volume === 0}
            volume={volume}
            rate={rate}
            hidden={chromeHidden}
            fullscreen={isFullscreen}
            pictureInPicture={pictureInPictureAvailable}
            autoplay={autoplayNext}
            onAutoplay={onAutoplayNextChange && (() => onAutoplayNextChange(!autoplayNext))}
            onTogglePlay={togglePlay}
            onToggleMute={toggleMute}
            onVolume={changeVolume}
            onRate={cycleRate}
            onFullscreen={() => void fullscreen()}
            onPictureInPicture={() => void pictureInPicture()}
            captions={<CaptionControls captions={captions} />}
          />
        )}
        {isVideo && reels && presented && (
          <>
            <div data-chrome className="absolute bottom-14 left-3 flex gap-2">
              <CaptionControls captions={captions} />
            </div>
            <ReelsSeek
              video={video}
              mediaId={item.id}
              visible={seekVisible}
              stripRef={seekStrip}
              onReveal={revealSeek}
            />
          </>
        )}
        {isVideo && captions.enabled && captions.message && (
          <p
            role="status"
            className="pointer-events-none absolute inset-x-4 bottom-28 rounded-lg bg-canvas/90 p-2 text-center text-sm text-ink"
          >
            {captions.message}
          </p>
        )}
        {/* Liking is a universal, brand-independent gesture: it stays red in every theme,
          like the persistent Liked heart elsewhere would if it needed the same emphasis. */}
        {burst && !burst.dislike && (
          <Heart
            key={burst.key}
            aria-hidden="true"
            onAnimationEnd={() => setBurst(null)}
            className="motion-like pointer-events-none absolute size-24 fill-red-500 text-red-500"
          />
        )}
        {burst?.dislike && (
          <HeartCrack
            key={burst.key}
            aria-hidden="true"
            onAnimationEnd={() => setBurst(null)}
            className="motion-like pointer-events-none absolute size-24 text-red-500"
          />
        )}
        {!isFullscreen && controlledOptionsOpen === undefined && (
          <IconButton
            label={t('browse:mediaStage.moreOptions')}
            className={`absolute right-3 border-transparent bg-canvas/85 sm:right-5 ${reels ? 'bottom-16' : 'top-28'}`}
            onClick={() => setOptionsOpen(true)}
          >
            <EllipsisVertical className="size-5" />
          </IconButton>
        )}
        {/* Fullscreen hides the page chrome, including Back; a visible exit is always offered. */}
        {exitVisible && (
          <IconButton
            data-chrome
            label={t('browse:mediaStage.exitFullscreen')}
            className={`absolute right-3 top-3 z-10 border-transparent bg-canvas/85 transition-opacity duration-200 sm:right-5 sm:top-5 ${chromeHidden ? 'pointer-events-none opacity-0' : ''}`}
            onClick={() => void fullscreen()}
          >
            <Minimize className="size-5" />
          </IconButton>
        )}
      </div>
      {presented &&
      isVideo &&
      !dismissed &&
      !optionsOpen &&
      !streamLink &&
      (live.pending || live.error || (requiresTranscode && !liveSession) || (liveSession && liveFailure)) ? (
        <Modal
          open
          onOpenChange={open => {
            if (!open) setDismissed(true)
          }}
          title={t('browse:compatibility.title')}
          description={item.fileName}
          portalContainer={isFullscreen ? (host.current ?? undefined) : undefined}
        >
          <div className="grid min-w-0 grid-cols-1 gap-3 p-5 text-sm">
            <p role="status" className="select-text [overflow-wrap:anywhere]">
              {live.pending
                ? t('browse:liveTranscode.starting')
                : live.error || (liveSession && liveFailure) || failure || t('browse:liveTranscode.incompatible')}
              {liveFailure && liveSession && live.segmentError && !liveFailure.includes(live.segmentError) && (
                <span className="block">{live.segmentError}</span>
              )}
              {liveFailure && liveSession && (
                <span className="block text-xs text-muted">
                  {t('browse:liveTranscode.sessionId', { id: liveSession.session.id })}
                </span>
              )}
            </p>
            <Button disabled={live.pending} onClick={() => startLive()}>
              {t('browse:liveTranscode.playNow')}
            </Button>
            <TranscodeAction
              libraryId={item.libraryId}
              enabled={!live.pending}
              onClick={() => {
                setDismissed(true)
                openConversion()
              }}
            />
            <QuietButton disabled={linkPending || live.pending} onClick={() => void copyStreamLink()}>
              {t('browse:mediaStage.copyStreamURL')}
            </QuietButton>
          </div>
        </Modal>
      ) : (
        presented &&
        failure &&
        !videoFailed &&
        !requiresTranscode && (
          <p
            role="status"
            className="pointer-events-none absolute inset-x-6 top-1/2 z-10 -translate-y-1/2 rounded-2xl bg-canvas/90 p-4 text-center text-sm text-ink"
          >
            {failure}
          </p>
        )
      )}
      {isVideo &&
        !reels &&
        videoActions &&
        createPortal(
          <>
            <IconButton
              className={actionButton}
              label={t('browse:videoControls.loopVideo')}
              aria-pressed={viewerLoop}
              onClick={toggleLoop}
            >
              <Repeat className={`size-4 ${viewerLoop ? 'text-accent' : ''}`} />
            </IconButton>
            <IconButton className={actionButton} label={t('browse:videoControls.rotateVideo')} onClick={rotateVideo}>
              <RotateCw className="size-4" />
            </IconButton>
          </>,
          videoActions,
        )}
      <Modal
        open={optionsOpen}
        onOpenChange={setOptionsOpen}
        title={t(conversionOpen ? 'app:conversion.title' : 'browse:mediaStage.viewOptions')}
        description={t('browse:mediaStage.fitPlaybackAndDownloadActionsForThisItem')}
        sheet
      >
        {conversionOpen ? (
          <TranscodeForm selection={{ mediaIds: [item.id] }} onDone={() => setOptionsOpen(false)} />
        ) : (
          <>
            {/* Labeled settings sit in their own row: mixed into the button row, their taller
          label + control stack stretched every pill beside them to the same height. */}
            {isVideo && (
              <div className="grid gap-4 px-5 pt-5 sm:grid-cols-2">
                {liveSession && (
                  <Field label={t('browse:liveTranscode.quality')}>
                    <Select
                      value={liveSession.session.quality}
                      onChange={event => startLive(event.target.value as LiveQuality)}
                    >
                      {(['auto', 'original', '1080p', '720p', '480p'] as const).map(quality => (
                        <option key={quality} value={quality}>
                          {t(`browse:liveTranscode.qualityOptions.${quality}`)}
                        </option>
                      ))}
                    </Select>
                    {live.status && (
                      <p className="text-xs text-muted">
                        {t('browse:liveTranscode.status', {
                          encoder: live.status.progress.encoder,
                          count: live.status.cachedSegments,
                        })}
                      </p>
                    )}
                  </Field>
                )}
                {reels && (
                  <Field label={t('browse:mediaStage.volume2')}>
                    <Range
                      min={0}
                      max={1}
                      step={0.05}
                      value={volume}
                      className="w-full"
                      onChange={event => changeVolume(Number(event.target.value))}
                    />
                  </Field>
                )}
                <Field label={t('browse:mediaStage.playbackSpeed')}>
                  <Select
                    value={rate}
                    onChange={event => {
                      const value = Number(event.target.value)
                      setRate(value)
                      if (video.current) video.current.playbackRate = value
                    }}
                  >
                    <option value="0.5">0.5×</option>
                    <option value="1">1×</option>
                    <option value="1.5">1.5×</option>
                    <option value="2">2×</option>
                  </Select>
                </Field>
              </div>
            )}
            {zoomable && (
              <div className="px-5 pt-5">
                <Field label={t('browse:mediaStage.zoom')}>
                  <Range
                    aria-label={t('browse:mediaStage.zoom')}
                    min={1}
                    max={8}
                    step={0.01}
                    value={zoom}
                    onChange={event => scale(Number(event.target.value))}
                  />
                </Field>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2 p-5">
              <QuietButton
                onClick={() => {
                  toggleFill()
                }}
              >
                {fill ? t('browse:mediaStage.fit') : t('browse:mediaStage.fill')}
              </QuietButton>
              {zoomable && (
                <>
                  <QuietButton aria-label={t('browse:mediaStage.zoomOut')} onClick={() => scale(zoom / 1.25)}>
                    −
                  </QuietButton>
                  <QuietButton aria-label={t('browse:mediaStage.resetZoom')} onClick={() => scale(1)}>
                    {Math.round(zoom * 100)}%
                  </QuietButton>
                  <QuietButton aria-label={t('browse:mediaStage.zoomIn')} onClick={() => scale(zoom * 1.25)}>
                    +
                  </QuietButton>
                  {!isVideo && (
                    <>
                      <QuietButton onClick={actualSize}>{t('browse:mediaStage.actualSize')}</QuietButton>
                      <QuietButton onClick={() => setRotation(value => (value + 90) % 360)}>
                        {t('browse:mediaStage.rotate')}
                      </QuietButton>
                    </>
                  )}
                </>
              )}
              {reels && onOpenViewer && (
                <QuietButton
                  onClick={() => {
                    const player = video.current
                    if (player) {
                      resumePlayback.current ||= !player.paused
                      player.pause()
                    }
                    onOpenViewer(item)
                    setOptionsOpen(false)
                  }}
                >
                  {t('browse:mediaStage.openInViewer')}
                </QuietButton>
              )}
              {isVideo && pictureInPictureAvailable && (
                <QuietButton
                  onClick={() => {
                    void pictureInPicture()
                    setOptionsOpen(false)
                  }}
                >
                  <PictureInPicture2 className="size-4" />
                  {t('browse:mediaStage.pictureInPicture')}
                </QuietButton>
              )}
              <QuietButton
                onClick={() => {
                  void fullscreen()
                  setOptionsOpen(false)
                }}
              >
                <Maximize className="size-4" />
                {t('browse:mediaStage.fullscreen')}
              </QuietButton>
              <QuietLink href={`${originalUrl}?download=true`}>
                <Download className="size-4" />
                {t('browse:mediaStage.download')}
              </QuietLink>
              {isVideo &&
                (liveSession ? (
                  <QuietButton
                    onClick={() => {
                      live.stop()
                      setOptionsOpen(false)
                    }}
                  >
                    {t('browse:liveTranscode.stop')}
                  </QuietButton>
                ) : (
                  <QuietButton disabled={live.pending} onClick={() => startLive()}>
                    {t('browse:liveTranscode.playNow')}
                  </QuietButton>
                ))}
              {optionsOpen && isVideo && <TranscodeAction libraryId={item.libraryId} onClick={openConversion} />}
              {isVideo && (
                <QuietButton disabled={linkPending} onClick={() => void copyStreamLink()}>
                  {t('browse:mediaStage.copyStreamURL')}
                </QuietButton>
              )}
            </div>
          </>
        )}
      </Modal>
      <Modal
        open={streamLink !== null}
        onOpenChange={open => {
          if (!open) setStreamLink(null)
        }}
        title={t('browse:mediaStage.copyStreamURL')}
        description={t('browse:mediaStage.streamLinkDescription')}
      >
        {streamLink && (
          <div className="space-y-3 p-5">
            <Field label={t('browse:mediaStage.copyStreamURL')}>
              <Input readOnly value={streamLink.url} onFocus={event => event.target.select()} />
            </Field>
            <p className="text-sm text-muted">
              {t('browse:mediaStage.streamLinkExpiry', { expiry: new Date(streamLink.expiresAt).toLocaleString() })}
            </p>
            <Button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(streamLink.url)
                  setStreamLink(null)
                  setFailure(t('browse:mediaStage.streamURLCopiedInVLCChooseOpenNetworkStream'))
                } catch {
                  /* The selectable field remains available for manual copying. */
                }
              }}
            >
              {t('browse:mediaStage.copyStreamURL')}
            </Button>
          </div>
        )}
      </Modal>
    </div>
  )
}
