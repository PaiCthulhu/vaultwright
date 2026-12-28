'use client'

import { useState, useEffect, useRef } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import { useReturnFocus } from './useReturnFocus'
import { DeleteConfirm, useDeleteConfirm } from './DeleteConfirm'
import { LeaveConfirm, PendingNotice, useLeaveGuard, usePanelRequest, type PendingKind } from './LeaveGuard'
import { USERNAME_ERRORS, USERNAME_MAX, USERNAME_TAKEN } from '@/lib/username'
import { DISPLAY_NAME_INVALID } from '@/lib/display-name'
import type { UserPublic, VaultConfig, VaultLevel } from '@/types'

// Códigos de erro da API com texto próprio nos dicionários
const ERROR_CODES: string[] = [...Object.keys(USERNAME_ERRORS), USERNAME_TAKEN.code, DISPLAY_NAME_INVALID]

// Map e não objeto: um slug como `constructor` ou `__proto__` não pode cair no protótipo
function levelsOf(user: UserPublic | null): Map<string, VaultLevel> {
  return new Map((user?.vaults ?? []).map((v) => [v.slug, v.level]))
}

const LEVEL_OPTIONS: { level: VaultLevel | null; key: string }[] = [
  { level: null, key: 'admin.userDetail.levelNone' },
  { level: 'reader', key: 'admin.userDetail.levelReader' },
  { level: 'editor', key: 'admin.userDetail.levelEditor' },
]

interface Props {
  user: UserPublic | null    // null = new user
  vaults: VaultConfig[]
  onClose: () => void
  onSaved: () => void
  // Recarrega a lista sem fechar o painel: o pedido de um painel que o admin já deixou respondeu.
  onRefresh?: () => void
  // Liga e desliga com o pedido em andamento: a página trava a troca de item.
  onBusyChange?: (busy: boolean) => void
}

export function UserDetailPanel({ user, vaults, onClose, onSaved, onRefresh, onBusyChange }: Props) {
  const { t } = useI18n()
  const panelRef = useRef<HTMLDivElement>(null)
  useReturnFocus(panelRef)
  // Ao abrir, e a cada item novo, o foco vai para o título: abaixo do `md` o painel cobre a tabela,
  // e o foco ficaria escondido atrás dele.
  const titleRef = useRef<HTMLHeadingElement>(null)
  const itemKey = user?.id ?? null
  useEffect(() => {
    titleRef.current?.focus()
  }, [itemKey])
  const [username, setUsername] = useState(user?.username ?? '')
  const [displayName, setDisplayName] = useState(user?.displayName ?? '')
  const [password, setPassword] = useState('')
  const [levels, setLevels] = useState<Map<string, VaultLevel>>(() => levelsOf(user))
  // Usuário criado pelo POST cujas permissões falharam: o painel passa a editá-lo
  const [created, setCreated] = useState<{ id: number; username: string } | null>(null)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { confirming, openerRef: deleteRef, open: openConfirm, close: closeConfirm } = useDeleteConfirm(user)
  const closeRef = useRef<HTMLButtonElement>(null)
  const pending: PendingKind | null = deleting ? 'delete' : saving ? 'save' : null
  const { asking, ask, stay, leave } = useLeaveGuard(pending)
  const busy = pending !== null
  const left = usePanelRequest(busy, onBusyChange)

  // Outro item no painel: o formulário recomeça com os dados dele. Ajustado durante o render, e não
  // num efeito, para o painel nunca pintar o item novo com os campos do anterior.
  const [shown, setShown] = useState(user)
  if (shown !== user) {
    setShown(user)
    setUsername(user?.username ?? '')
    setDisplayName(user?.displayName ?? '')
    setPassword('')
    setLevels(levelsOf(user))
    setCreated(null)
    setError(null)
  }

  const editName = user?.username ?? created?.username ?? null

  // Ausente = sem acesso
  function setLevel(slug: string, level: VaultLevel | null) {
    setLevels((prev) => {
      const next = new Map(prev)
      if (level) next.set(slug, level)
      else next.delete(slug)
      return next
    })
  }

  async function errorOf(res: Response): Promise<string> {
    const data = await res.json().catch(() => ({}))
    if (ERROR_CODES.includes(data?.code)) return t(`admin.userDetail.error.${data.code}`, { max: USERNAME_MAX })
    return data?.error ?? String(res.status)
  }

  // Devolve true se gravou; senão mostra o erro (com a mensagem da etapa) e devolve false
  async function savePermissions(id: number, failedKey: string): Promise<boolean> {
    const res = await fetch(`/api/admin/users/${id}/permissions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        vaults: [...levels].map(([slug, level]) => ({ slug, level })),
      }),
    })
    if (res.ok) return true
    setError(t(failedKey, { error: await errorOf(res) }))
    return false
  }

  async function handleSave() {
    if (busy) return
    setSaving(true)
    setError(null)
    // Algo já foi gravado no servidor (o usuário criado, ou o PUT dele): se o painel foi deixado, a
    // lista recarrega mesmo que uma etapa seguinte falhe.
    let wrote = false
    try {
      const editId = user?.id ?? created?.id ?? null
      if (editId !== null) {
        // Usuário existente (ou recém-criado cujas permissões falharam)
        const res = await fetch(`/api/admin/users/${editId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: username || undefined,
            password: password || undefined,
            displayName,
          }),
        })
        if (!res.ok) { setError(await errorOf(res)); return }
        wrote = true
        // O título acompanha o nome que o usuário criado tem agora
        if (!user && username) setCreated({ id: editId, username })
        const failedKey = user ? 'admin.userDetail.permissionsFailed' : 'admin.userDetail.createdPermissionsFailed'
        if (!(await savePermissions(editId, failedKey))) return
      } else {
        // Create new user
        if (!username || !password) { setError(t('admin.userDetail.required')); return }
        const res = await fetch('/api/admin/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password, displayName }),
        })
        if (!res.ok) { setError(await errorOf(res)); return }
        wrote = true
        const { user: newUser } = await res.json()
        setCreated({ id: newUser.id, username: newUser.username ?? username })
        if (!(await savePermissions(newUser.id, 'admin.userDetail.createdPermissionsFailed'))) return
      }
      if (!left.current) onSaved()
    } catch {
      setError(t('admin.userDetail.saveNetworkError'))
    } finally {
      setSaving(false)
      if (wrote && left.current) onRefresh?.()
    }
  }

  // Com usuário já criado, fechar recarrega a lista para ele aparecer
  function handleClose() {
    if (created !== null) onSaved()
    else onClose()
  }

  // A confirmação começa sem a mensagem de antes, e a leva embora ao fechar.
  function askDelete() {
    if (busy) return
    setError(null)
    openConfirm()
  }

  function cancelDelete() {
    setError(null)
    closeConfirm()
  }

  // Uma falha deixa a confirmação na tela, com a mensagem; o sucesso recarrega a lista e fecha o painel.
  async function handleDelete() {
    if (!user || deleting) return
    setDeleting(true)
    setError(null)
    try {
      const res = await fetch(`/api/admin/users/${user.id}`, { method: 'DELETE' })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        setError(data?.error ?? t('admin.userDetail.deleteFailed'))
        return
      }
      if (left.current) onRefresh?.()
      else onSaved()
    } catch {
      setError(t('admin.userDetail.deleteNetworkError'))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div
      ref={panelRef}
      className="absolute inset-0 z-10 flex flex-col border-t-2 border-[var(--accent)] md:top-auto md:h-[40vh]"
      style={{ background: 'var(--bg-secondary)', transition: 'none' }}
    >
      {/* Header */}
      <div className="flex flex-shrink-0 items-center gap-3 border-b px-4 py-3.5 md:px-6" style={{ borderColor: 'var(--border)' }}>
        <h3 ref={titleRef} tabIndex={-1} className="text-[1rem] font-bold text-[var(--text)]">
          {editName !== null ? t('admin.userDetail.editTitle', { name: editName }) : t('admin.userDetail.newTitle')}
        </h3>
        <button
          ref={closeRef}
          onClick={(e) => (pending ? ask(handleClose, e.currentTarget) : handleClose())}
          className="ml-auto text-lg text-[var(--text-muted)] hover:text-[var(--text)] px-2"
        >
          ✕
        </button>
      </div>

      {/* Body */}
      <div className="flex flex-1 flex-col gap-6 overflow-auto px-4 py-5 md:flex-row md:gap-10 md:px-6">
        <div className="flex flex-col gap-4 min-w-[220px]">
          <div>
            <label className="mb-1.5 block text-[0.72rem] font-semibold uppercase tracking-widest text-[var(--text-muted)]">
              {t('admin.userDetail.username')}
            </label>
            <input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full md:w-[220px] rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-[0.9rem] text-[var(--text)] outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div>
            <label className="mb-1.5 block text-[0.72rem] font-semibold uppercase tracking-widest text-[var(--text-muted)]">
              {t('admin.userDetail.displayName')}
            </label>
            <input
              value={displayName}
              maxLength={80}
              onChange={(e) => setDisplayName(e.target.value)}
              className="w-full md:w-[220px] rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-[0.9rem] text-[var(--text)] outline-none focus:border-[var(--accent)]"
            />
            <p className="mt-1 w-full md:w-[220px] text-[0.72rem] text-[var(--text-muted)]">
              {t('admin.userDetail.displayNameHelp')}
            </p>
          </div>
          <div>
            <label className="mb-1.5 block text-[0.72rem] font-semibold uppercase tracking-widest text-[var(--text-muted)]">
              {editName !== null ? t('admin.userDetail.newPassword') : t('admin.userDetail.password')}
            </label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              className="w-full md:w-[220px] rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-[0.9rem] text-[var(--text)] outline-none focus:border-[var(--accent)]"
            />
          </div>
        </div>

        <div className="flex flex-col gap-3 min-w-[220px]">
          <label className="text-[0.72rem] font-semibold uppercase tracking-widest text-[var(--text-muted)]">
            {t('admin.userDetail.vaultsAccess')}
          </label>
          {vaults.map((v) => (
            <div key={v.slug} className="flex flex-wrap items-center gap-3 md:flex-nowrap">
              <span title={v.name} className="w-full truncate md:w-[140px] text-[0.88rem] text-[var(--text)]">{v.name}</span>
              <div
                role="radiogroup"
                aria-label={v.name}
                className="flex w-full overflow-hidden rounded-md border border-[var(--border)] md:inline-flex md:w-auto"
              >
                {LEVEL_OPTIONS.map((o) => {
                  const on = (levels.get(v.slug) ?? null) === o.level
                  return (
                    <button
                      key={o.key}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      onClick={() => setLevel(v.slug, o.level)}
                      className={`flex-1 px-2.5 py-1 text-[0.8rem] transition md:flex-none ${
                        on ? 'bg-[var(--accent-strong)] text-[var(--on-accent)]' : 'bg-[var(--bg)] text-[var(--text-muted)] hover:bg-[var(--accent-bg)]'
                      }`}
                    >
                      {t(o.key)}
                    </button>
                  )
                })}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Footer */}
      <div className="flex flex-shrink-0 flex-wrap items-center gap-2.5 border-t px-4 py-3 md:flex-nowrap md:px-6" style={{ borderColor: 'var(--border)' }}>
        {asking && pending ? (
          <LeaveConfirm kind={pending} onLeave={leave} onStay={stay} />
        ) : confirming && user ? (
          <DeleteConfirm
            question={t('admin.userDetail.deleteConfirm', { name: user.username })}
            confirmLabel={t('admin.userDetail.delete')}
            error={error}
            busy={deleting}
            onConfirm={() => void handleDelete()}
            onCancel={cancelDelete}
          />
        ) : (
          <>
            {pending ? (
              <PendingNotice kind={pending} />
            ) : (
              error && <span className="text-sm admin-error-text wrap-anywhere md:wrap-normal">{error}</span>
            )}
            <button
              onClick={handleSave}
              aria-disabled={busy || undefined}
              className="rounded-md bg-[var(--accent-strong)] px-4 py-1.5 text-[0.88rem] font-semibold text-[var(--on-accent)] transition not-aria-disabled:hover:brightness-110 aria-disabled:opacity-60"
            >
              {saving ? t('common.saving') : t('common.save')}
            </button>
            {/* O foco volta ao ✕: o Cancelar sai do DOM enquanto a pergunta está aberta. */}
            <button
              onClick={() => (pending ? ask(handleClose, closeRef.current) : handleClose())}
              className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-4 py-1.5 text-[0.88rem] text-[var(--text-muted)] transition hover:bg-[var(--accent-bg)]"
            >
              {t('common.cancel')}
            </button>
            {user && !user.isAdmin && (
              <button
                ref={deleteRef}
                onClick={askDelete}
                aria-disabled={busy || undefined}
                className="ml-auto rounded-md border border-red-500/20 bg-red-500/15 px-4 py-1.5 text-[0.88rem] admin-danger-text transition not-aria-disabled:hover:bg-red-500/25 aria-disabled:opacity-60"
              >
                {t('admin.userDetail.delete')}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  )
}
