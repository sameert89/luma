import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { SettingsSection } from '../../components/ui/SettingsSection'
import { Field, Select, QuietButton } from '../../components/ui/Controls'
import { t } from '../../lib/i18n'
import type { components } from '../../lib/api/generated'
import { errorMessage, request } from '../browse/api'

type Settings = components['schemas']['TranscodingSettings']
type Resources = components['schemas']['TranscodeResourceSettings']
type Encoder = components['schemas']['EncoderCapability']
const route = '/api/transcodes/settings'
const key = ['transcode-settings']

export function TranscodeSettings() {
  const client = useQueryClient()
  const settings = useQuery({ queryKey: key, queryFn: ({ signal }) => request<Settings>(route, signal) })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [codec, setCodec] = useState('h264')
  const [checking, setChecking] = useState(false)
  const [encoders, setEncoders] = useState<Encoder[] | null>(null)
  async function update(value: Settings) {
    setBusy(true)
    setError('')
    try {
      await request(route, undefined, 'PUT', value)
      client.setQueryData(key, value)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  function resources(patch: Partial<Resources>) {
    if (settings.data) void update({ ...settings.data, resources: { ...settings.data.resources, ...patch } })
  }
  async function checkEncoders() {
    setChecking(true)
    setError('')
    setEncoders(null)
    try {
      setEncoders(await request<Encoder[]>(`/api/transcodes/encoders/${codec}`))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setChecking(false)
    }
  }
  const value = settings.data
  function numbers(values: number[], selected: number) {
    return [...new Set([...values, selected])]
      .sort((a, b) => a - b)
      .map(n => (
        <option key={n} value={n}>
          {n}
        </option>
      ))
  }
  return (
    <SettingsSection title={t('app:transcodes.title')} description={t('app:transcodes.description')}>
      {value?.resources && (
        <div className="max-w-2xl space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('app:transcodes.mode')}>
              <Select
                disabled={busy}
                value={value.resources.automatic ? 'auto' : 'manual'}
                onChange={e => resources({ automatic: e.target.value === 'auto' })}
              >
                <option value="auto">{t('app:transcodes.auto')}</option>
                <option value="manual">{t('app:transcodes.manual')}</option>
              </Select>
            </Field>
            <Field label={t('app:transcodes.parallel')}>
              <Select
                disabled={busy}
                value={value.resources.maxParallel}
                onChange={e => resources({ maxParallel: Number(e.target.value) })}
              >
                {numbers([1, 2, 3, 4, 5, 6, 7, 8], value.resources.maxParallel)}
              </Select>
            </Field>
            <Field label={t('app:transcodes.cpu')}>
              <Select
                disabled={busy || !value.resources.automatic}
                value={value.resources.cpuTargetPercent}
                onChange={e => resources({ cpuTargetPercent: Number(e.target.value) })}
              >
                {numbers([25, 50, 65, 75, 85, 95, 100], value.resources.cpuTargetPercent)}
              </Select>
            </Field>
            <Field label={t('app:transcodes.threads')}>
              <Select
                disabled={busy}
                value={value.resources.threadsPerEncode}
                onChange={e => resources({ threadsPerEncode: Number(e.target.value) })}
              >
                {numbers([1, 2, 3, 4, 6, 8, 12, 16], value.resources.threadsPerEncode)}
              </Select>
            </Field>
            <Field label={t('app:transcodes.cache')}>
              <Select
                disabled={busy}
                value={value.liveCacheGb}
                onChange={e => void update({ ...value, liveCacheGb: Number(e.target.value) })}
              >
                {numbers([1, 2, 5, 10, 20, 50, 100], value.liveCacheGb)}
              </Select>
            </Field>
            <Field label={t('app:transcodes.idle')}>
              <Select
                disabled={busy}
                value={value.liveIdleMinutes}
                onChange={e => void update({ ...value, liveIdleMinutes: Number(e.target.value) })}
              >
                {numbers([1, 5, 10, 15, 30, 60], value.liveIdleMinutes)}
              </Select>
            </Field>
          </div>
          <p className="text-sm text-muted">{t('app:transcodes.reserve')}</p>
          <div className="flex flex-wrap items-end gap-2">
            <Field label={t('app:transcodes.codec')}>
              <Select
                value={codec}
                disabled={checking}
                onChange={e => {
                  setCodec(e.target.value)
                  setEncoders(null)
                }}
              >
                <option value="h264">{t('app:transcodes.codecs.h264')}</option>
                <option value="hevc">{t('app:transcodes.codecs.hevc')}</option>
                <option value="av1">{t('app:transcodes.codecs.av1')}</option>
                <option value="vp9">{t('app:transcodes.codecs.vp9')}</option>
              </Select>
            </Field>
            <QuietButton disabled={checking} onClick={() => void checkEncoders()}>
              {t(checking ? 'app:transcodes.checking' : 'app:transcodes.check')}
            </QuietButton>
          </div>
          {encoders && (
            <div role="status" className="space-y-1 text-sm">
              {encoders.length
                ? encoders.map(e => (
                    <p key={`${e.name}-${e.device ?? ''}`}>
                      <strong>{e.name}</strong> ·{' '}
                      {t(e.hardware ? 'app:transcodes.hardware' : 'app:transcodes.software')}
                    </p>
                  ))
                : t('app:transcodes.none')}
            </div>
          )}
        </div>
      )}
      {(error || settings.error) && (
        <p role="alert" className="text-sm text-danger">
          {error || errorMessage(settings.error)}
        </p>
      )}
    </SettingsSection>
  )
}
