'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useI18n } from '@/components/i18n/I18nProvider'
import { retrySeconds } from '@/lib/retry-seconds'

export function LoginForm() {
  const { t } = useI18n()
  const router = useRouter()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setLoading(true)

    try {
      let res: Response
      try {
        res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
        })
      } catch {
        // No connection, or the server is down.
        setError(t('login.network'))
        return
      }
      // A body that isn't JSON is never read on success, and on an error only the 429 reads it,
      // tolerating that.
      if (!res.ok) {
        // Use the localized message rather than the server's (pt-BR) text. Only a 401 means a
        // wrong username or password: a 5xx (or the proxy's empty 502 when the server is down)
        // or a refused body is not the user's mistake.
        if (res.status === 401) {
          setError(t('login.invalid'))
        } else if (res.status === 429) {
          const data: unknown = await res.json().catch(() => null)
          setError(t('login.tooMany', { n: retrySeconds(res, data) }))
        } else {
          setError(t('login.unavailable'))
        }
        return
      }

      router.push('/')
      router.refresh()
    } finally {
      setLoading(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-0">
      <h2 className="font-display mb-1.5 text-3xl" style={{ color: 'var(--text)' }}>{t('login.heading')}</h2>
      <p className="mb-8 text-sm" style={{ color: 'var(--text-muted)' }}>
        {t('login.subtitle')}
      </p>

      {error && (
        <div className="mb-4 rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-2.5 text-sm admin-error-text">
          {error}
        </div>
      )}

      <div className="mb-5">
        <label className="mb-2 block text-sm font-medium text-[var(--text-muted)]">
          {t('login.username')}
        </label>
        <input
          type="text"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          required
          autoComplete="username"
          className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-4 py-3 text-base text-[var(--text)] outline-none transition focus:border-[var(--accent)] focus:bg-[var(--accent-bg)]"
        />
      </div>

      <div className="mb-5">
        <label className="mb-2 block text-sm font-medium text-[var(--text-muted)]">
          {t('login.password')}
        </label>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          autoComplete="current-password"
          className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-4 py-3 text-base text-[var(--text)] outline-none transition focus:border-[var(--accent)] focus:bg-[var(--accent-bg)]"
        />
      </div>

      <button
        type="submit"
        disabled={loading}
        className="mt-2 w-full rounded-lg bg-[var(--accent-strong)] py-3.5 text-base font-semibold text-[var(--on-accent)] transition hover:brightness-110 disabled:opacity-60"
      >
        {loading ? t('login.submitting') : t('login.submit')}
      </button>
    </form>
  )
}
