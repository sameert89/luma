import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Film } from 'lucide-react'
import { Button } from '../../components/ui/Button'
import { Checkbox, Field, Input, QuietButton, Select } from '../../components/ui/Controls'
import { Modal } from '../../components/ui/Modal'
import { t } from '../../lib/i18n'
import type { components } from '../../lib/api/generated'
import { errorMessage, request } from '../browse/api'
import { useCapabilities } from '../files/FileToolbar'
import { bytes } from '../storage/chart'

type Options = components['schemas']['TranscodeOptions']
type JobRequest = components['schemas']['TranscodeJobRequest']
type Preview = components['schemas']['TranscodePreview']
type Accepted = components['schemas']['TranscodeBatchAccepted']
type Encoder = components['schemas']['EncoderCapability']
export type TranscodeSelection = { mediaIds: number[] } | { folderId: number }
type Preset = 'web' | 'space' | 'target' | 'custom'
const defaults = (preset: Preset): Options => ({
  preset,
  encoder: 'auto',
  audioBitrateKbps: 128,
  speed: 'balanced',
  deinterlace: false,
  toneMap: false,
  preserveMetadata: true,
  skipIfLarger: preset === 'space',
  allowTrackLoss: false,
  ...(preset === 'target' ? { targetSizeMb: 50 } : {}),
})

export const failureCodes = new Set([
  'not_video',
  'source_unavailable',
  'already_queued',
  'read_only_library',
  'file_management_disabled',
  'extra_tracks',
  'destination_exists',
  'indexed_destination_exists',
  'source_changed',
  'not_smaller',
  'encoder_unavailable',
  'invalid_media',
  'probe_failed',
  'missing_mp4_index',
  'encode_failed',
  'tool_unavailable',
  'invalid_transcode',
  'invalid_request',
  'path_busy',
  'transcode_cache_full',
  'transcode_destination_full',
  'filesystem_unavailable',
  'transcode_failed',
  'probe_timeout',
  'validation_timeout',
  'library_busy',
])
export function transcodeFailure(code: string) {
  return failureCodes.has(code) ? t(`app:conversion.failures.${code}`) : t('app:conversion.failure', { code })
}

export function TranscodeAction({
  libraryId,
  onClick,
  compact,
  enabled = true,
}: {
  libraryId?: number
  onClick: () => void
  compact?: boolean
  enabled?: boolean
}) {
  const access = useCapabilities().data
  if (
    !access?.accessConfigured ||
    !access.libraries?.some(library => library.writable && (!libraryId || library.libraryId === libraryId))
  )
    return null
  return (
    <QuietButton compact={compact} disabled={!enabled} onClick={onClick}>
      <Film className="size-4" />
      {t('app:conversion.action')}
    </QuietButton>
  )
}

export function SelectionTranscode({ mediaIds, libraryId }: { mediaIds: number[]; libraryId?: number }) {
  const [selection, setSelection] = useState<number[] | null>(null)
  return (
    <>
      <TranscodeAction
        libraryId={libraryId}
        enabled={mediaIds.length > 0}
        onClick={() => setSelection([...mediaIds])}
      />
      <Modal
        open={selection !== null}
        onOpenChange={open => {
          if (!open) setSelection(null)
        }}
        title={t('app:conversion.title')}
        description={t('app:conversion.selected', { count: selection?.length ?? 0 })}
      >
        {selection && <TranscodeForm selection={{ mediaIds: selection }} onDone={() => setSelection(null)} />}
      </Modal>
    </>
  )
}

export function TranscodeForm({
  selection,
  initialPreset = 'web',
  onDone,
}: {
  selection: TranscodeSelection
  initialPreset?: Preset
  onDone: () => void
}) {
  const [options, setOptions] = useState<Options>(() => defaults(initialPreset))
  const [mode, setMode] = useState('copy')
  const [recursive, setRecursive] = useState(false)
  const [suffix, setSuffix] = useState('.transcoded')
  const [confirmed, setConfirmed] = useState(false)
  const [page, setPage] = useState(0)
  const [advanced, setAdvanced] = useState(initialPreset === 'custom')
  const client = useQueryClient()
  const payload: JobRequest = { ...selection, options, outputMode: mode, recursive, suffix, confirmReplace: confirmed }
  const preview = useMutation({
    mutationFn: (value: JobRequest) => request<Preview>('/api/transcodes/preview', undefined, 'POST', value),
    onSuccess: () => setPage(0),
  })
  const submit = useMutation({
    mutationKey: ['background-task'],
    mutationFn: (value: JobRequest) => request<Accepted>('/api/transcodes/jobs', undefined, 'POST', value),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['tasks'] }),
  })
  const detect = useMutation({ mutationFn: (codec: string) => request<Encoder[]>(`/api/transcodes/encoders/${codec}`) })
  const busy = preview.isPending || submit.isPending
  function resetReview() {
    preview.reset()
    submit.reset()
    setConfirmed(false)
  }
  function patch(value: Partial<Options>) {
    setOptions(previous => ({ ...previous, ...value }))
    resetReview()
  }
  const preset = options.preset as Preset
  const container = options.container ?? 'mp4'
  const video = options.videoCodec ?? (preset === 'space' ? 'hevc' : 'h264')
  const audio = options.audioCodec ?? (container === 'webm' ? 'opus' : 'aac')
  const rate = options.rateControl ?? (preset === 'target' ? 'target' : 'quality')
  const quality = options.quality ?? (video === 'av1' || video === 'vp9' ? 32 : preset === 'space' ? 28 : 23)
  const valid =
    /^[.A-Za-z0-9_-]{1,40}$/.test(suffix) &&
    (rate !== 'target' || ((options.targetSizeMb ?? 0) >= 1 && (options.targetSizeMb ?? 0) <= 102400)) &&
    (rate !== 'bitrate' || ((options.videoBitrateKbps ?? 0) >= 64 && (options.videoBitrateKbps ?? 0) <= 200000))
  const data = preview.data
  const result = submit.data
  if (result)
    return (
      <div className="space-y-4 p-5">
        <p role="status" className="font-medium text-positive">
          {t('app:conversion.queued', { count: result.queued })}
        </p>
        {result.skipped > 0 && (
          <p className="text-sm text-muted">{t('app:conversion.skipped', { count: result.skipped })}</p>
        )}
        <p className="text-sm text-muted">{t('app:conversion.queueHint')}</p>
        <Button onClick={onDone}>{t('app:conversion.done')}</Button>
      </div>
    )
  return (
    <form
      className="space-y-4 p-5"
      onSubmit={event => {
        event.preventDefault()
        if (busy || !valid) return
        if (data) {
          if (data.eligible && (mode !== 'replace' || confirmed)) submit.mutate(payload)
        } else preview.mutate(payload)
      }}
    >
      <fieldset disabled={busy} className="space-y-4">
        <div className="grid grid-cols-2 gap-2">
          {(['web', 'space', 'target', 'custom'] as const).map(value => (
            <button
              key={value}
              type="button"
              aria-pressed={preset === value}
              className={`rounded-xl border p-3 text-left text-sm disabled:opacity-50 ${preset === value ? 'border-accent bg-surface' : 'border-line hover:bg-surface'}`}
              onClick={() => {
                setOptions(defaults(value))
                setAdvanced(value === 'custom')
                detect.reset()
                resetReview()
              }}
            >
              <span className="block font-semibold">{t(`app:conversion.presets.${value}`)}</span>
              <span className="mt-1 block text-xs text-muted">{t(`app:conversion.presetDescriptions.${value}`)}</span>
            </button>
          ))}
        </div>
        {rate === 'target' && (
          <Field label={t('app:conversion.targetSize')}>
            <Input
              type="number"
              min={1}
              max={102400}
              value={options.targetSizeMb ?? ''}
              onChange={e => patch({ targetSizeMb: e.target.value === '' ? null : Number(e.target.value) })}
            />
          </Field>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('app:conversion.output')}>
            <Select
              value={mode}
              onChange={event => {
                setMode(event.target.value)
                resetReview()
              }}
            >
              <option value="copy">{t('app:conversion.copy')}</option>
              <option value="replace">{t('app:conversion.replace')}</option>
            </Select>
          </Field>
          {mode === 'copy' && (
            <Field label={t('app:conversion.suffix')}>
              <Input
                maxLength={40}
                value={suffix}
                onChange={event => {
                  setSuffix(event.target.value)
                  resetReview()
                }}
              />
            </Field>
          )}
        </div>
        {mode === 'replace' && (
          <p className="rounded-lg border border-line p-3 text-sm text-muted">
            {t('app:conversion.replacementWarning')}
          </p>
        )}
        {'folderId' in selection && (
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={recursive}
              onChange={event => {
                setRecursive(event.target.checked)
                resetReview()
              }}
            />
            {t('app:conversion.recursive')}
          </label>
        )}
        <p className="text-sm text-muted">{t('app:conversion.trackWarning')}</p>
        <QuietButton aria-expanded={advanced} type="button" onClick={() => setAdvanced(!advanced)}>
          {t(advanced ? 'app:conversion.hideAdvanced' : 'app:conversion.advanced')}
        </QuietButton>
        {advanced && (
          <div className="space-y-3 rounded-xl border border-line p-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('app:conversion.container')}>
                <Select
                  value={container}
                  onChange={e => {
                    const next = e.target.value
                    detect.reset()
                    patch({
                      container: next,
                      videoCodec: next === 'webm' ? 'vp9' : null,
                      audioCodec: next === 'webm' ? 'opus' : null,
                      encoder: 'auto',
                      quality: null,
                    })
                  }}
                >
                  <option value="mp4">{'MP4'}</option>
                  <option value="mkv">{'MKV'}</option>
                  <option value="webm">{'WebM'}</option>
                </Select>
              </Field>
              <Field label={t('app:conversion.videoCodec')}>
                <Select
                  value={video}
                  onChange={e => {
                    detect.reset()
                    patch({
                      videoCodec: e.target.value,
                      encoder: 'auto',
                      quality: null,
                      ...(e.target.value === 'copy'
                        ? {
                            rateControl: 'quality',
                            maxWidth: null,
                            maxHeight: null,
                            maxFps: null,
                            deinterlace: false,
                            toneMap: false,
                          }
                        : {}),
                    })
                  }}
                >
                  {(container === 'webm'
                    ? ['vp9', 'av1', 'copy']
                    : container === 'mp4'
                      ? ['h264', 'hevc', 'av1', 'copy']
                      : ['h264', 'hevc', 'av1', 'vp9', 'copy']
                  ).map(codec => (
                    <option key={codec} value={codec}>
                      {t(`app:conversion.codecs.${codec}`)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={t('app:conversion.encoder')}>
                <Select
                  disabled={video === 'copy'}
                  value={options.encoder}
                  onChange={e => patch({ encoder: e.target.value })}
                >
                  {['auto', 'hardware', 'software'].map(encoder => (
                    <option key={encoder} value={encoder}>
                      {t(`app:conversion.encoders.${encoder}`)}
                    </option>
                  ))}
                  {[...new Set(detect.data?.map(e => e.name))].map(encoder => (
                    <option key={encoder} value={encoder}>
                      {encoder}
                    </option>
                  ))}
                </Select>
              </Field>
              <div className="flex min-w-0 flex-col justify-end gap-2">
                <QuietButton disabled={detect.isPending || video === 'copy'} onClick={() => detect.mutate(video)}>
                  {t(detect.isPending ? 'app:transcodes.checking' : 'app:transcodes.check')}
                </QuietButton>
                {detect.error && (
                  <p role="alert" className="text-sm text-danger">
                    {errorMessage(detect.error)}
                  </p>
                )}
                {detect.data && (
                  <div role="status" className="space-y-1 text-sm">
                    {detect.data.length
                      ? detect.data.map(e => (
                          <p key={e.name + e.device}>
                            <strong>{e.name}</strong> ·{' '}
                            {t(e.hardware ? 'app:transcodes.hardware' : 'app:transcodes.software')} {e.device}
                          </p>
                        ))
                      : t('app:transcodes.none')}
                  </div>
                )}
              </div>
              <Field label={t('app:conversion.rate')}>
                <Select
                  disabled={video === 'copy'}
                  value={rate}
                  onChange={e =>
                    patch({
                      rateControl: e.target.value,
                      ...(e.target.value === 'target'
                        ? {
                            targetSizeMb: options.targetSizeMb ?? 50,
                            audioCodec: audio === 'copy' ? (container === 'webm' ? 'opus' : 'aac') : audio,
                          }
                        : {}),
                      ...(e.target.value === 'bitrate' ? { videoBitrateKbps: options.videoBitrateKbps ?? 2000 } : {}),
                    })
                  }
                >
                  {['quality', 'bitrate', 'target'].map(value => (
                    <option key={value} value={value}>
                      {t(`app:conversion.rates.${value}`)}
                    </option>
                  ))}
                </Select>
              </Field>
              {rate === 'quality' && (
                <Field label={t('app:conversion.quality')}>
                  <Input
                    type="number"
                    disabled={video === 'copy'}
                    min={0}
                    max={video === 'vp9' || video === 'av1' ? 63 : 51}
                    value={quality}
                    onChange={e => patch({ quality: Number(e.target.value) })}
                  />
                </Field>
              )}
              {rate === 'bitrate' && (
                <Field label={t('app:conversion.bitrate')}>
                  <Input
                    type="number"
                    min={64}
                    max={200000}
                    value={options.videoBitrateKbps ?? ''}
                    onChange={e => patch({ videoBitrateKbps: e.target.value ? Number(e.target.value) : null })}
                  />
                </Field>
              )}
              <Field label={t('app:conversion.speed')}>
                <Select
                  disabled={video === 'copy'}
                  value={options.speed}
                  onChange={e => patch({ speed: e.target.value })}
                >
                  {['fast', 'balanced', 'quality'].map(value => (
                    <option key={value} value={value}>
                      {t(`app:conversion.speeds.${value}`)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={t('app:conversion.resolution')}>
                <Select
                  disabled={video === 'copy'}
                  value={options.maxHeight ?? ''}
                  onChange={e => patch({ maxHeight: e.target.value ? Number(e.target.value) : null })}
                >
                  <option value="">{t('app:conversion.original')}</option>
                  {[480, 720, 1080, 1440, 2160].map(height => (
                    <option key={height} value={height}>
                      {`${height}p`}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={t('app:conversion.maxWidth')}>
                <Input
                  disabled={video === 'copy'}
                  type="number"
                  min={16}
                  max={7680}
                  value={options.maxWidth ?? ''}
                  placeholder={t('app:conversion.original')}
                  onChange={e => patch({ maxWidth: e.target.value ? Number(e.target.value) : null })}
                />
              </Field>
              <Field label={t('app:conversion.frameRate')}>
                <Select
                  disabled={video === 'copy'}
                  value={options.maxFps ?? ''}
                  onChange={e => patch({ maxFps: e.target.value ? Number(e.target.value) : null })}
                >
                  <option value="">{t('app:conversion.original')}</option>
                  {[24, 25, 30, 50, 60].map(fps => (
                    <option key={fps} value={fps}>
                      {fps}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={t('app:conversion.audioCodec')}>
                <Select
                  value={audio}
                  onChange={e =>
                    patch({
                      audioCodec: e.target.value,
                      ...(e.target.value === 'copy' || e.target.value === 'none' ? { audioChannels: null } : {}),
                    })
                  }
                >
                  {(container === 'webm'
                    ? ['opus', 'copy', 'none']
                    : container === 'mp4'
                      ? ['aac', 'copy', 'none']
                      : ['aac', 'opus', 'copy', 'none']
                  )
                    .filter(value => rate !== 'target' || value !== 'copy')
                    .map(value => (
                      <option key={value} value={value}>
                        {t(`app:conversion.codecs.${value}`)}
                      </option>
                    ))}
                </Select>
              </Field>
              <Field label={t('app:conversion.audioBitrate')}>
                <Select
                  disabled={audio === 'copy' || audio === 'none'}
                  value={options.audioBitrateKbps}
                  onChange={e => patch({ audioBitrateKbps: Number(e.target.value) })}
                >
                  {[64, 96, 128, 160, 192, 256, 320, 512].map(bitrate => (
                    <option key={bitrate} value={bitrate}>
                      {bitrate}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={t('app:conversion.channels')}>
                <Select
                  disabled={audio === 'copy' || audio === 'none'}
                  value={options.audioChannels ?? ''}
                  onChange={e => patch({ audioChannels: e.target.value ? Number(e.target.value) : null })}
                >
                  <option value="">{t('app:conversion.original')}</option>
                  <option value="1">{t('app:conversion.mono')}</option>
                  <option value="2">{t('app:conversion.stereo')}</option>
                  <option value="6">{'5.1'}</option>
                </Select>
              </Field>
            </div>
            {(['toneMap', 'deinterlace', 'preserveMetadata', 'skipIfLarger', 'allowTrackLoss'] as const)
              .filter(key => key !== 'allowTrackLoss' || mode === 'replace')
              .map(key => (
                <label className="flex items-center gap-2 text-sm" key={key}>
                  <Checkbox
                    disabled={
                      ((key === 'toneMap' || key === 'deinterlace') && video === 'copy') ||
                      (key === 'skipIfLarger' && preset === 'space')
                    }
                    checked={options[key]}
                    onChange={e => patch({ [key]: e.target.checked })}
                  />
                  {t(`app:conversion.${key}`)}
                </label>
              ))}
          </div>
        )}
      </fieldset>
      {data && (
        <section className="space-y-3 rounded-xl border border-line p-3" aria-label={t('app:conversion.review')}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong>{t('app:conversion.eligible', { eligible: data.eligible, selected: data.selected })}</strong>
            <span className="text-sm text-muted">
              {t('app:conversion.sourceSize', { size: bytes(data.sourceBytes) })}
            </span>
          </div>
          <p className="text-sm text-muted">
            {data.estimatedBytes == null
              ? t('app:conversion.unknownEstimate')
              : t('app:conversion.estimate', { size: bytes(data.estimatedBytes) })}
          </p>
          <ul className="divide-y divide-line text-sm">
            {data.items.slice(page * 10, page * 10 + 10).map(item => (
              <li key={item.mediaId} className="space-y-1 py-2">
                <p className="break-all font-medium">{item.fileName}</p>
                {item.failureCode ? (
                  <p className="text-danger">{transcodeFailure(item.failureCode)}</p>
                ) : (
                  <p className="break-all text-muted">
                    {item.target}
                    {item.estimatedBytes != null && ` · ${bytes(item.estimatedBytes)}`}
                  </p>
                )}
              </li>
            ))}
          </ul>
          {data.items.length > 10 && (
            <div className="flex items-center justify-between gap-2">
              <QuietButton disabled={page === 0} onClick={() => setPage(page - 1)}>
                {t('app:storage.previous')}
              </QuietButton>
              <span className="text-xs text-muted">
                {t('app:conversion.page', { page: page + 1, total: Math.ceil(data.items.length / 10) })}
              </span>
              <QuietButton disabled={(page + 1) * 10 >= data.items.length} onClick={() => setPage(page + 1)}>
                {t('app:conversion.next')}
              </QuietButton>
            </div>
          )}
          {mode === 'replace' && data.eligible > 0 && (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox disabled={busy} checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
              {t('app:conversion.confirm')}
            </label>
          )}
        </section>
      )}
      {(preview.error || submit.error) && (
        <p role="alert" className="text-sm text-danger">
          {errorMessage(preview.error || submit.error)}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          disabled={busy || !valid || (!!data && (!data.eligible || (mode === 'replace' && !confirmed)))}
        >
          {t(busy ? 'app:conversion.working' : data ? 'app:conversion.queue' : 'app:conversion.review')}
        </Button>
        <QuietButton disabled={busy} onClick={onDone}>
          {t('app:conversion.cancel')}
        </QuietButton>
      </div>
    </form>
  )
}
