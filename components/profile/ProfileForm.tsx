'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useI18n } from '@/components/i18n/I18nProvider'
import { useBusyOptions } from '@/components/shared/useBusyOptions'
import { DISPLAY_NAME_MAX } from '@/lib/display-name'
import { saveDisplayName } from '@/lib/profile-client'

const LABEL = 'mb-1.5 block text-[0.72rem] font-semibold uppercase tracking-widest text-[var(--text-muted)]'
const INPUT = 'w-full rounded-md border border-[var(--border)] px-3 py-2 text-[0.9rem] outline-none focus:border-[var(--accent)]'
const HELP = 'mt-1 text-[0.72rem] text-[var(--text-muted)]'

interface Props {
  username: string
  displayName: string | null
}

export function ProfileForm({ username, displayName }: Props) {
  const { t } = useI18n()
  const router = useRouter()
  const busyOptions = useBusyOptions()
  const [value, setValue] = useState(displayName ?? '')
  const [saving, setSaving] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const [saved, setSaved] = useState(false)
  const [errorKey, setErrorKey] = useState<string | null>(null)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (saving) return
    setSaving(true)
    setSaved(false)
    setErrorKey(null)
    const busy = busyOptions(setWaiting)
    const result = await saveDisplayName(value, busy)
    if (busy.signal.aborted) return
    setSaving(false)
    if (!result.ok) {
      setErrorKey(result.errorKey)
      return
    }
    setValue(result.displayName ?? '')
    setSaved(true)
    router.refresh()
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="flex flex-col gap-5 rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] p-5 md:p-6"
    >
      <div>
        <label htmlFor="profile-username" className={LABEL}>{t('profile.username')}</label>
        <input
          id="profile-username"
          value={username}
          readOnly
          autoComplete="username"
          aria-describedby="profile-username-help"
          className={`${INPUT} bg-transparent text-[var(--text-muted)]`}
        />
        <p id="profile-username-help" className={HELP}>{t('profile.usernameHelp')}</p>
      </div>
      <div>
        <label htmlFor="profile-display-name" className={LABEL}>{t('profile.displayName')}</label>
        {/* Só leitura durante o envio: a resposta troca o valor e engoliria o que fosse digitado */}
        <input
          id="profile-display-name"
          value={value}
          maxLength={DISPLAY_NAME_MAX}
          readOnly={saving}
          autoComplete="name"
          aria-describedby="profile-display-name-help"
          onChange={(e) => {
            setValue(e.target.value)
            setSaved(false)
            setErrorKey(null)
          }}
          className={`${INPUT} bg-[var(--bg)] text-[var(--text)]`}
        />
        <p id="profile-display-name-help" className={HELP}>{t('profile.displayNameHelp')}</p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {/* `aria-disabled` e não `disabled`: o botão desabilitado perde o foco para o body */}
        <button
          type="submit"
          aria-disabled={saving || undefined}
          className="rounded-md bg-[var(--accent-strong)] px-4 py-1.5 text-[0.88rem] font-semibold text-[var(--on-accent)] transition not-aria-disabled:hover:brightness-110 aria-disabled:opacity-60"
        >
          {saving ? t('common.saving') : t('common.save')}
        </button>
        {/* As duas regiões ficam sempre no DOM, para o leitor de tela anunciar o que entra nelas */}
        <p role="status" className={`text-sm ${waiting ? 'text-[var(--text-muted)]' : 'admin-ok-text'}`}>
          {waiting ? t('profile.waiting') : saved ? t('profile.saved') : ''}
        </p>
        <p role="alert" className="admin-error-text text-sm">
          {errorKey ? t(errorKey) : ''}
        </p>
      </div>
    </form>
  )
}
