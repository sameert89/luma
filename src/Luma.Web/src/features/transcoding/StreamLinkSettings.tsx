import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button } from '../../components/ui/Button'
import { Field, QuietButton, Select } from '../../components/ui/Controls'
import { SettingsSection } from '../../components/ui/SettingsSection'
import { Modal } from '../../components/ui/Modal'
import { t } from '../../lib/i18n'
import type { components } from '../../lib/api/generated'
import { errorMessage, request } from '../browse/api'

type Settings = components['schemas']['StreamLinkSettings']
const route = '/api/stream-links/settings'
const key = ['stream-link-settings']

export function StreamLinkSettings() {
  const client = useQueryClient()
  const settings = useQuery({ queryKey: key, queryFn: ({ signal }) => request<Settings>(route, signal) })
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const update = async (expiryHours: number) => {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      await request(route, undefined, 'PUT', { expiryHours })
      client.setQueryData<Settings>(key, { expiryHours })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  const revoke = async () => {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      await request('/api/stream-links', undefined, 'DELETE')
      setConfirm(false)
      setMessage(t('app:streamLinks.revoked'))
    } catch (err) {
      setError(errorMessage(err))
      setConfirm(false)
    } finally {
      setBusy(false)
    }
  }
  return (
    <SettingsSection title={t('app:streamLinks.title')} description={t('app:streamLinks.description')}>
      {settings.data && (
        <div className="max-w-md space-y-3">
          <Field label={t('app:streamLinks.expiry')}>
            <Select
              value={settings.data.expiryHours}
              disabled={busy}
              onChange={event => void update(Number(event.target.value))}
            >
              {Array.from(new Set([1, 6, 12, 24, 48, 72, 168, settings.data.expiryHours]))
                .sort((a, b) => a - b)
                .map(hours => (
                  <option key={hours} value={hours}>
                    {t('app:streamLinks.hours', { count: hours })}
                  </option>
                ))}
            </Select>
          </Field>
          <p className="text-sm text-muted">{t('app:streamLinks.newLinksOnly')}</p>
          <QuietButton disabled={busy} onClick={() => setConfirm(true)}>
            {t('app:streamLinks.revokeAll')}
          </QuietButton>
        </div>
      )}
      {(error || settings.error) && (
        <p role="alert" className="text-sm text-danger">
          {error || errorMessage(settings.error)}
        </p>
      )}
      {message && (
        <p role="status" className="text-sm text-positive">
          {message}
        </p>
      )}
      <Modal
        open={confirm}
        onOpenChange={setConfirm}
        title={t('app:streamLinks.revokeAll')}
        description={t('app:streamLinks.revokeDescription')}
      >
        <div className="flex flex-wrap justify-end gap-2 p-5">
          <QuietButton disabled={busy} onClick={() => setConfirm(false)}>
            {t('app:streamLinks.cancel')}
          </QuietButton>
          <Button disabled={busy} onClick={() => void revoke()}>
            {t('app:streamLinks.revokeAll')}
          </Button>
        </div>
      </Modal>
    </SettingsSection>
  )
}
