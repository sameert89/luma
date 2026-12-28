import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { LockKeyhole, LogOut, Settings } from 'lucide-react'
import { Button } from '../../components/ui/Button'
import { Checkbox, Field, IconButton, Input, QuietButton } from '../../components/ui/Controls'
import { Modal } from '../../components/ui/Modal'
import { SettingsSection } from '../../components/ui/SettingsSection'
import { configureUiDefaults } from '../../app/uiDefaults'
import { t } from '../../lib/i18n'
import type { components } from '../../lib/api/generated'
import { errorMessage, request } from '../browse/api'

type Profile = components['schemas']['AdminProfile']
type AuthContextValue = { profile: Profile; refresh: () => Promise<void>; logout: () => Promise<void> }
export const AuthContext = createContext<AuthContextValue | null>(null)
export const useAuth = () => useContext(AuthContext)

export function AuthGate({ children }: { children: ReactNode }) {
  const client = useQueryClient()
  const [profile, setProfile] = useState<Profile | null>(null)
  const [failure, setFailure] = useState('')
  const signedIn = useRef(false)
  const refreshVersion = useRef(0)
  const refresh = useCallback(async () => {
    const version = ++refreshVersion.current
    try {
      const next = await request<Profile>('/api/auth/profile', AbortSignal.timeout(5000))
      if (version !== refreshVersion.current) return
      if (next.authenticated && !signedIn.current) {
        // Preferences must be loaded before mounting the application.
        const config = await request<components['schemas']['UiConfigurationResponse']>(
          '/api/ui-configuration',
          AbortSignal.timeout(5000),
        )
        if (version !== refreshVersion.current) return
        configureUiDefaults(config.defaults)
        client.setQueryData(['ui-configuration'], config)
      } else if (!next.authenticated && signedIn.current) {
        void client.cancelQueries()
        client.clear()
      }
      signedIn.current = next.authenticated
      setProfile(next)
      setFailure('')
    } catch (error) {
      if (version === refreshVersion.current && !signedIn.current) setFailure(errorMessage(error))
    }
  }, [client])

  useEffect(() => {
    void refresh()
    const check = () => void refresh()
    const interval = window.setInterval(check, 60_000)
    window.addEventListener('focus', check)
    window.addEventListener('luma-session-expired', check)
    window.addEventListener('storage', check)
    return () => {
      window.clearInterval(interval)
      window.removeEventListener('focus', check)
      window.removeEventListener('luma-session-expired', check)
      window.removeEventListener('storage', check)
    }
  }, [refresh])

  async function logout() {
    await request('/api/auth/logout', undefined, 'POST')
    ++refreshVersion.current
    signedIn.current = false
    void client.cancelQueries()
    client.clear()
    setProfile({ authenticated: false, setupRequired: false, username: null, anonymousRandom: false })
    localStorage.setItem('luma-session-change', String(Date.now()))
  }

  if (!profile)
    return (
      <main className="flex h-full items-center justify-center p-6">
        {failure ? (
          <div className="space-y-4 text-center" role="alert">
            <p>{failure}</p>
            <Button onClick={() => void refresh()}>{t('app:auth.retry')}</Button>
          </div>
        ) : (
          <p role="status">{t('app:auth.checking')}</p>
        )}
      </main>
    )
  if (!profile.authenticated) return <SignIn setup={profile.setupRequired} onSuccess={refresh} />
  return <AuthContext.Provider value={{ profile, refresh, logout }}>{children}</AuthContext.Provider>
}

function PasswordFields({
  password,
  setPassword,
  confirm,
  setConfirm,
}: {
  password: string
  setPassword: (value: string) => void
  confirm: string
  setConfirm: (value: string) => void
}) {
  return (
    <>
      <Field label={t('app:auth.newPassword')}>
        <Input
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={event => setPassword(event.target.value)}
          required
          minLength={8}
          maxLength={256}
          aria-describedby="password-rules"
        />
      </Field>
      <p id="password-rules" className="text-xs text-muted">
        {t('app:auth.passwordRules')}
      </p>
      <Field label={t('app:auth.confirmPassword')}>
        <Input
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={event => setConfirm(event.target.value)}
          required
          minLength={8}
          maxLength={256}
        />
      </Field>
    </>
  )
}

function SignIn({ setup, onSuccess }: { setup: boolean; onSuccess: () => Promise<void> }) {
  const [recover, setRecover] = useState(setup)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  async function submit() {
    setError('')
    if (recover && password !== confirm) {
      setError(t('app:auth.mismatch'))
      return
    }
    setBusy(true)
    try {
      await request(
        recover ? '/api/auth/recover' : '/api/auth/login',
        undefined,
        'POST',
        recover ? { username, password, code: code.trim() } : { username, password },
      )
      await onSuccess()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  async function requestCode() {
    setError('')
    setBusy(true)
    try {
      await request('/api/auth/recovery-code', undefined, 'POST')
      setNotice(t('app:auth.codeRequested'))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="flex h-full min-h-0 flex-col overflow-auto bg-canvas px-5 py-8 sm:justify-center sm:px-8">
      <div className="mx-auto w-full max-w-md space-y-6">
        <div className="flex items-center gap-3">
          <img src="/favicon.svg" alt="" className="size-10 rounded-xl" />
          <span className="text-2xl font-semibold tracking-tight">Luma</span>
        </div>
        <section className="space-y-5 rounded-2xl border border-line bg-surface p-5 sm:p-8">
          <div className="space-y-2">
            <LockKeyhole aria-hidden="true" className="mb-3 size-6 text-accent" />
            <h1 className="text-2xl font-semibold">
              {t(setup ? 'app:auth.setup' : recover ? 'app:auth.reset' : 'app:auth.signIn')}
            </h1>
            <p className="text-sm text-muted">
              {t(recover ? 'app:auth.recoveryDescription' : 'app:auth.signInDescription')}
            </p>
          </div>
          <form
            className="space-y-4"
            onSubmit={event => {
              event.preventDefault()
              void submit()
            }}
          >
            {recover && (
              <>
                <Field label={t('app:auth.code')}>
                  <Input
                    value={code}
                    onChange={event => setCode(event.target.value)}
                    autoComplete="one-time-code"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    minLength={16}
                    maxLength={16}
                  />
                </Field>
                <QuietButton className="w-full" disabled={busy} onClick={() => void requestCode()}>
                  {t('app:auth.requestCode')}
                </QuietButton>
                {notice && (
                  <p role="status" className="text-sm text-muted">
                    {notice}
                  </p>
                )}
              </>
            )}
            <Field label={t('app:auth.username')}>
              <Input
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                value={username}
                onChange={event => setUsername(event.target.value)}
                required
                maxLength={254}
              />
            </Field>
            {recover ? (
              <PasswordFields {...{ password, setPassword, confirm, setConfirm }} />
            ) : (
              <Field label={t('app:auth.password')}>
                <Input
                  type="password"
                  autoComplete="current-password"
                  required
                  maxLength={256}
                  value={password}
                  onChange={event => setPassword(event.target.value)}
                />
              </Field>
            )}
            {error && (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            )}
            <Button className="w-full" type="submit" disabled={busy}>
              {t(recover ? 'app:auth.savePassword' : 'app:auth.signIn')}
            </Button>
          </form>
          {!setup && (
            <QuietButton
              className="w-full"
              variant="plain"
              disabled={busy}
              onClick={() => {
                setRecover(!recover)
                setPassword('')
                setConfirm('')
                setError('')
                setNotice('')
              }}
            >
              {t(recover ? 'app:auth.backToSignIn' : 'app:auth.forgot')}
            </QuietButton>
          )}
        </section>
      </div>
    </main>
  )
}

// Stable, client-only identicon. The single admin's username is its available account
// identifier; nothing is sent to an avatar service or added to the session contract.
export function AccountAvatar({ username, className }: { username: string; className: string }) {
  let seed = 2166136261
  for (const char of username.toLowerCase()) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619)
  const hue = (seed >>> 0) % 360
  const cells = Array.from({ length: 15 }, (_, index) => {
    seed = Math.imul(seed ^ (seed >>> 13), 1597334677)
    return { x: index % 3, y: Math.floor(index / 3), filled: (seed & 1) === 1 }
  })
  return (
    <svg viewBox="0 0 7 7" aria-hidden="true" className={className}>
      <rect width="7" height="7" rx="1.5" fill={`hsl(${hue} 38% 22%)`} />
      {cells
        .filter(cell => cell.filled)
        .map(({ x, y }) => (
          <g key={`${x}:${y}`} fill={`hsl(${hue} 70% 74%)`}>
            <rect x={x + 1} y={y + 1} width="1" height="1" />
            {x !== 2 && <rect x={5 - x} y={y + 1} width="1" height="1" />}
          </g>
        ))}
    </svg>
  )
}

export function AccountButton({
  onSettings,
  onAdministration,
}: {
  onSettings?: () => void
  onAdministration?: () => void
}) {
  const auth = useAuth()
  const [open, setOpen] = useState(false)
  const afterClose = useRef<(() => void) | undefined>(undefined)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  if (!auth) return null
  return (
    <>
      <IconButton
        label={t('app:auth.profile')}
        onClick={() => {
          setError('')
          setOpen(true)
        }}
      >
        <AccountAvatar username={auth.profile.username ?? 'admin'} className="size-7 rounded-full" />
      </IconButton>
      <Modal
        open={open}
        onOpenChange={setOpen}
        onHistoryClosed={() => {
          const action = afterClose.current
          afterClose.current = undefined
          action?.()
        }}
        title={t('app:auth.profile')}
        description={t('app:auth.profileDescription')}
        sheet
      >
        <div className="space-y-4 p-5">
          <div className="flex items-center gap-3 rounded-xl border border-line p-4">
            <AccountAvatar username={auth.profile.username ?? 'admin'} className="size-12 shrink-0 rounded-full" />
            <div className="min-w-0">
              <p className="break-all font-semibold">{auth.profile.username}</p>
              <p className="text-sm text-muted">{t('app:auth.administrator')}</p>
            </div>
          </div>
          <div className="flex flex-col gap-2">
            {onSettings && (
              <QuietButton
                className="justify-start"
                onClick={() => {
                  afterClose.current = onSettings
                  setOpen(false)
                }}
              >
                <Settings className="size-4" />
                {t('app:auth.settings')}
              </QuietButton>
            )}
            {onAdministration && (
              <QuietButton
                className="justify-start"
                onClick={() => {
                  afterClose.current = onAdministration
                  setOpen(false)
                }}
              >
                <LockKeyhole className="size-4" />
                {t('app:auth.administration')}
              </QuietButton>
            )}
            <QuietButton
              className="justify-start"
              disabled={busy}
              onClick={async () => {
                setBusy(true)
                setError('')
                try {
                  await auth.logout()
                } catch (err) {
                  setError(errorMessage(err))
                  setBusy(false)
                }
              }}
            >
              <LogOut className="size-4" />
              {t('app:auth.logout')}
            </QuietButton>
          </div>
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
        </div>
      </Modal>
    </>
  )
}

export function Administration() {
  const auth = useAuth()
  const [current, setCurrent] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  if (!auth) return null
  return (
    <section id="settings-administration" className="scroll-mt-4">
      <h2 className="border-b border-line px-5 py-6 text-3xl font-bold text-accent">{t('app:auth.administration')}</h2>
      <SettingsSection title={t('app:auth.changePassword')} description={t('app:auth.changeDescription')}>
        <p className="text-sm text-muted">{t('app:auth.signedInAs', { username: auth.profile.username })}</p>
        <form
          className="max-w-md space-y-4"
          onSubmit={async event => {
            event.preventDefault()
            setError('')
            setNotice('')
            if (password !== confirm) {
              setError(t('app:auth.mismatch'))
              return
            }
            setBusy(true)
            try {
              await request('/api/auth/password', undefined, 'PUT', { currentPassword: current, newPassword: password })
              setCurrent('')
              setPassword('')
              setConfirm('')
              setNotice(t('app:auth.changed'))
            } catch (err) {
              setError(errorMessage(err))
            } finally {
              setBusy(false)
            }
          }}
        >
          <Field label={t('app:auth.currentPassword')}>
            <Input
              type="password"
              autoComplete="current-password"
              required
              maxLength={256}
              value={current}
              onChange={event => setCurrent(event.target.value)}
            />
          </Field>
          <PasswordFields {...{ password, setPassword, confirm, setConfirm }} />
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
          {notice && (
            <p role="status" className="text-sm text-positive">
              {notice}
            </p>
          )}
          <Button type="submit" disabled={busy}>
            {t('app:auth.savePassword')}
          </Button>
        </form>
      </SettingsSection>
    </section>
  )
}

export function RandomAuthentication() {
  const auth = useAuth()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!auth) return null
  return (
    <div className="space-y-2 rounded-xl border border-line p-3">
      <label className="flex items-center gap-2 text-sm font-medium">
        <Checkbox
          checked={auth.profile.anonymousRandom}
          disabled={busy}
          onChange={async event => {
            setBusy(true)
            setError('')
            try {
              await request('/api/auth/random-access', undefined, 'PUT', { anonymous: event.target.checked })
              await auth.refresh()
            } catch (err) {
              setError(errorMessage(err))
            } finally {
              setBusy(false)
            }
          }}
        />
        {t('app:auth.anonymousRandom')}
      </label>
      <p className="text-xs text-muted">{t('app:auth.randomDescription')}</p>
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  )
}
