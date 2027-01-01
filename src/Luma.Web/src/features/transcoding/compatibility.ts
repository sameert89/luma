import type { Media } from '../browse/api'

// Type support is a prediction. Native playback may still fail for a particular profile,
// driver, malformed file or decoder resource limit. An unprobed video stays unknown.
type PlaybackMedia = Pick<Media, 'extension' | 'mediaType' | 'videoPlayback'>
export type CompatibilityIssue = { kind: 'container' | 'video' | 'audio'; format: string }
type CanPlay = (type: string) => string
const containers: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
}
let player: HTMLVideoElement | undefined
const cache = new Map<string, string>()
function browserCanPlay(type: string) {
  if (!cache.has(type)) {
    player ??= document.createElement('video')
    cache.set(type, player.canPlayType(type))
  }
  return cache.get(type)!
}

export function compatibilityIssue(item: PlaybackMedia, canPlay: CanPlay = browserCanPlay): CompatibilityIssue | null {
  if (item.mediaType !== 'video' || !item.videoPlayback || !item.extension) return null
  const info = item.videoPlayback
  if (info.container === 'mpegts') return { kind: 'container', format: 'MPEG-TS' }
  const mime = containers[item.extension.toLowerCase()]
  if (!mime) return null
  if (!canPlay(mime)) return { kind: 'container', format: item.extension.toUpperCase().replace(/^\./, '') }
  // Use standardized codec strings for known formats. Unknown profile details remain a
  // possibility rather than being falsely labelled unsupported by an invented codec string.
  const video: Record<string, string> = {
    vp8: 'vp8',
    vp9: 'vp9',
    av1: 'av01.0.00M.08',
    mpeg4: 'mp4v.20.9',
    hevc: info.videoCodecTag === 'hev1' ? 'hev1.1.6.L93.B0' : 'hvc1.1.6.L93.B0',
  }
  const audio: Record<string, string> = {
    aac: 'mp4a.40.2',
    ac3: 'ac-3',
    eac3: 'ec-3',
    dts: 'dtsc',
    opus: 'opus',
    vorbis: 'vorbis',
    flac: 'flac',
    mp3: 'mp3',
  }
  // canPlayType on generic H.264 is not reliable for all browsers. Probe known profiles only.
  if (info.videoCodec === 'h264' && info.videoLevel && info.videoLevel > 0 && info.videoLevel <= 255) {
    const profiles: Record<string, string> = {
      Baseline: '4200',
      'Constrained Baseline': '42E0',
      Main: '4D00',
      High: '6400',
    }
    const profile = profiles[info.videoProfile ?? '']
    if (profile) video.h264 = `avc1.${profile}${info.videoLevel.toString(16).padStart(2, '0')}`
  }
  const codec = info.videoCodec && video[info.videoCodec]
  if (codec && !canPlay(`${mime}; codecs="${codec}"`)) return { kind: 'video', format: info.videoCodec! }
  const sound = info.audioCodec && audio[info.audioCodec]
  if (sound && !canPlay(`${mime}; codecs="${sound}"`)) return { kind: 'audio', format: info.audioCodec! }
  return null
}
