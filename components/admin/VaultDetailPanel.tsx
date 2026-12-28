'use client'

import { useState, useEffect, useRef } from 'react'
import { slugify } from '@/lib/slugify'
import { useI18n } from '@/components/i18n/I18nProvider'
import { useReturnFocus } from './useReturnFocus'
import { CoverPicker } from './CoverPicker'
import { DeleteConfirm, useDeleteConfirm } from './DeleteConfirm'
import { LeaveConfirm, PendingNotice, useLeaveGuard, usePanelRequest, type PendingKind } from './LeaveGuard'
import { lastOutputLine, summaryReason } from '@/lib/build-failure'
import { retrySeconds } from '@/lib/retry-seconds'
import type { VaultRow } from '@/lib/vault-admin'

interface Props {
  vault: VaultRow | null // null = new vault
  onClose: () => void
  onSaved: () => void
  // Recarrega a lista sem fechar o painel: o build que acabou, ou o pedido de um painel já deixado.
  onRefresh?: () => void
  // Liga e desliga com o pedido em andamento: a página trava a troca de item.
  onBusyChange?: (busy: boolean) => void
  // Abre as notas apagadas do vault do painel. Recebe o botão, para o foco voltar a ele.
  onOpenDeleted?: (opener: HTMLElement) => void
}

const labelCls = 'mb-1.5 block text-[0.72rem] font-semibold uppercase tracking-widest text-[var(--text-muted)]'
const inputCls = 'w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-[0.9rem] text-[var(--text)] outline-none focus:border-[var(--accent)]'
const helperCls = 'mt-1 text-[0.72rem] text-[var(--text-muted)]'

export function VaultDetailPanel({ vault, onClose, onSaved, onRefresh, onBusyChange, onOpenDeleted }: Props) {
  const { t } = useI18n()
  const panelRef = useRef<HTMLDivElement>(null)
  useReturnFocus(panelRef)
  // Ao abrir, e a cada item novo, o foco vai para o título: abaixo do `md` o painel cobre a tabela,
  // e o foco ficaria escondido atrás dele.
  const titleRef = useRef<HTMLHeadingElement>(null)
  const itemKey = vault?.slug ?? null
  useEffect(() => {
    titleRef.current?.focus()
  }, [itemKey])
  const [name, setName] = useState(vault?.name ?? '')
  const [vaultPath, setVaultPath] = useState(vault?.path ?? '')
  const [description, setDescription] = useState(vault?.description ?? '')
  const [homePage, setHomePage] = useState(vault?.homePage ?? '')
  const [coverImage, setCoverImage] = useState(vault?.coverImage ?? '')
  const [titleProperty, setTitleProperty] = useState(vault?.titleProperty ?? '')
  const [coverProperty, setCoverProperty] = useState(vault?.coverProperty ?? '')
  const [comments, setComments] = useState(vault?.comments === true)
  const [manageProperties, setManageProperties] = useState(vault?.manageProperties === true)
  const [createNotes, setCreateNotes] = useState(vault?.createNotes === true)

  const [saving, setSaving] = useState(false)
  const [rebuilding, setRebuilding] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [rebuildMsg, setRebuildMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const { confirming, openerRef: deleteRef, open: openConfirm, close: closeConfirm } = useDeleteConfirm(vault)
  const closeRef = useRef<HTMLButtonElement>(null)
  const pending: PendingKind | null = deleting ? 'delete' : saving ? 'save' : rebuilding ? 'rebuild' : null
  const { asking, ask, stay, leave } = useLeaveGuard(pending)
  const busy = pending !== null
  const left = usePanelRequest(busy, onBusyChange)

  // Outro item no painel: o formulário recomeça com os dados dele. Ajustado durante o render, e não
  // num efeito, para o painel nunca pintar o item novo com os campos do anterior.
  const [shown, setShown] = useState(vault)
  if (shown !== vault) {
    setShown(vault)
    setName(vault?.name ?? '')
    setVaultPath(vault?.path ?? '')
    setDescription(vault?.description ?? '')
    setHomePage(vault?.homePage ?? '')
    setCoverImage(vault?.coverImage ?? '')
    setTitleProperty(vault?.titleProperty ?? '')
    setCoverProperty(vault?.coverProperty ?? '')
    setComments(vault?.comments === true)
    setManageProperties(vault?.manageProperties === true)
    setCreateNotes(vault?.createNotes === true)
    setError(null)
    setRebuildMsg(null)
  }

  const isNew = vault === null
  const slugPreview = isNew ? slugify(name) || '—' : vault.slug

  async function handleSave() {
    if (busy) return
    setSaving(true)
    setError(null)
    try {
      if (!name.trim() || !vaultPath.trim()) {
        setError(t('admin.vaultDetail.requiredNamePath'))
        return
      }
      const payload = {
        name: name.trim(),
        path: vaultPath.trim(),
        description,
        homePage,
        coverImage,
        titleProperty,
        coverProperty: coverProperty.trim() === '' ? null : coverProperty.trim(),
        comments,
        manageProperties,
        createNotes,
      }
      const res = isNew
        ? await fetch('/api/admin/vaults', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
        : await fetch(`/api/admin/vaults/${vault.slug}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        setError(data.error ?? t('admin.vaultDetail.saveFailed'))
        return
      }
      if (left.current) onRefresh?.()
      else onSaved()
    } catch {
      setError(t('admin.vaultDetail.saveNetworkError'))
    } finally {
      setSaving(false)
    }
  }

  async function handleRebuild() {
    if (isNew || busy) return
    setRebuilding(true)
    setRebuildMsg(null)
    try {
      const res = await fetch(`/api/admin/vaults/${vault.slug}/rebuild`, { method: 'POST' })
      const data = await res.json().catch(() => ({}))
      // Qualquer resposta menos o 429 recarrega a lista: se um build rodou (bem ou mal), "Último build"
      // e as páginas mudaram; nos outros erros (400, 401, 403, 404, 500) recarregar é inofensivo, e o
      // 404 até corrige a lista.
      if (res.status !== 429) onRefresh?.()
      if (res.status === 429) {
        // Nenhum build rodou: o pedido foi recusado antes. Sem "build falhou".
        setRebuildMsg({ kind: 'error', text: t('admin.rebuild.tooMany', { n: retrySeconds(res, data) }) })
      } else if (res.ok && data.ok) {
        const tail = lastOutputLine(data.output)
        setRebuildMsg({ kind: 'ok', text: t('admin.vaultDetail.buildDone', { tail: tail ? ' ' + tail : '' }) })
      } else {
        // O rótulo já diz que o build falhou: da linha de resumo do builder, só o motivo.
        const detail =
          data.error || (summaryReason(data.output) ?? lastOutputLine(data.output)) || t('admin.vaultDetail.buildFailedDefault')
        setRebuildMsg({ kind: 'error', text: t('admin.vaultDetail.buildFailed', { detail }) })
      }
    } catch {
      setRebuildMsg({ kind: 'error', text: t('admin.vaultDetail.buildNetworkError') })
    } finally {
      setRebuilding(false)
    }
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
    if (isNew || deleting) return
    setDeleting(true)
    setError(null)
    try {
      const res = await fetch(`/api/admin/vaults/${vault.slug}`, { method: 'DELETE' })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        setError(data.error ?? t('admin.vaultDetail.deleteFailed'))
        return
      }
      if (left.current) onRefresh?.()
      else onSaved()
    } catch {
      setError(t('admin.vaultDetail.deleteNetworkError'))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div
      ref={panelRef}
      className="absolute inset-0 z-10 flex flex-col border-t-2 border-[var(--accent)] md:top-auto md:h-[46vh]"
      style={{ background: 'var(--bg-secondary)', transition: 'none' }}
    >
      {/* Header */}
      <div className="flex flex-shrink-0 items-center gap-3 border-b px-4 py-3.5 md:px-6" style={{ borderColor: 'var(--border)' }}>
        <h3 ref={titleRef} tabIndex={-1} className="text-[1rem] font-bold text-[var(--text)]">
          {isNew ? t('admin.vaultDetail.newTitle') : t('admin.vaultDetail.editTitle', { name: vault.name })}
        </h3>
        <button
          ref={closeRef}
          onClick={(e) => (pending ? ask(onClose, e.currentTarget) : onClose())}
          className="ml-auto text-lg text-[var(--text-muted)] hover:text-[var(--text)] px-2"
        >
          ✕
        </button>
      </div>

      {/* Body */}
      <div className="grid flex-1 grid-cols-1 gap-x-10 gap-y-4 overflow-auto px-4 py-5 md:grid-cols-2 md:px-6">
        <div>
          <label className={labelCls}>{t('admin.vaultDetail.name')}</label>
          <input value={name} onChange={(e) => setName(e.target.value)} className={inputCls} />
        </div>

        <div>
          <label className={labelCls}>{t('admin.vaultDetail.slug')}</label>
          <input value={slugPreview} readOnly className={`${inputCls} opacity-70`} />
          <p className={helperCls}>
            {isNew ? t('admin.vaultDetail.slugHelpNew') : t('admin.vaultDetail.slugHelpExisting')}
          </p>
        </div>

        <div>
          <label className={labelCls}>{t('admin.vaultDetail.path')}</label>
          <input value={vaultPath} onChange={(e) => setVaultPath(e.target.value)} className={inputCls} />
          <p className={helperCls}>{t('admin.vaultDetail.pathHelp')}</p>
        </div>

        <div>
          <label className={labelCls}>{t('admin.vaultDetail.home')}</label>
          <input value={homePage} onChange={(e) => setHomePage(e.target.value)} className={inputCls} />
          <p className={helperCls}>{t('admin.vaultDetail.homeHelp')}</p>
        </div>

        <div className="md:col-span-2">
          <label className={labelCls}>{t('admin.vaultDetail.description')}</label>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={2}
            className={`${inputCls} resize-none`}
          />
        </div>

        <div>
          <label id="vault-cover-label" htmlFor={isNew ? undefined : 'vault-cover-search'} className={labelCls}>{t('admin.vaultDetail.cover')}</label>
          {/* `key`: ao trocar de vault a busca recomeça vazia e fechada. */}
          <CoverPicker
            key={vault?.slug ?? 'new'}
            slug={isNew ? null : vault.slug}
            value={coverImage}
            onChange={setCoverImage}
            inputId="vault-cover-search"
            labelId="vault-cover-label"
          />
          <p className={helperCls}>{t('admin.vaultDetail.coverHelp')}</p>
        </div>

        <div>
          <label className={labelCls}>{t('admin.vaultDetail.titleProp')}</label>
          <input
            value={titleProperty}
            onChange={(e) => setTitleProperty(e.target.value)}
            placeholder={t('admin.vaultDetail.titlePropPlaceholder')}
            className={inputCls}
          />
          <p className={helperCls}>{t('admin.vaultDetail.titlePropHelp')}</p>
        </div>

        <div>
          <label className={labelCls}>{t('admin.vaultDetail.coverProp')}</label>
          <input
            value={coverProperty}
            onChange={(e) => setCoverProperty(e.target.value)}
            placeholder="cover"
            className={inputCls}
          />
          <p className={helperCls}>{t('admin.vaultDetail.coverPropHelp')}</p>
        </div>

        <div>
          <label className={`${labelCls} flex items-center gap-2`}>
            <input type="checkbox" checked={comments} onChange={(e) => setComments(e.target.checked)} />
            {t('admin.vaultDetail.comments')}
          </label>
          <p className={helperCls}>{t('admin.vaultDetail.commentsHelp')}</p>
        </div>

        <div>
          <label className={`${labelCls} flex items-center gap-2`}>
            <input
              type="checkbox"
              checked={manageProperties}
              onChange={(e) => setManageProperties(e.target.checked)}
            />
            {t('admin.vaultDetail.manageProperties')}
          </label>
          <p className={helperCls}>{t('admin.vaultDetail.managePropertiesHelp')}</p>
        </div>

        <div>
          <label className={`${labelCls} flex items-center gap-2`}>
            <input type="checkbox" checked={createNotes} onChange={(e) => setCreateNotes(e.target.checked)} />
            {t('admin.vaultDetail.createNotes')}
          </label>
          <p className={helperCls}>{t('admin.vaultDetail.createNotesHelp')}</p>
        </div>

        {rebuildMsg && (
          <div className="md:col-span-2">
            <p className={`text-[0.8rem] wrap-anywhere md:wrap-normal ${rebuildMsg.kind === 'ok' ? 'admin-ok-text' : 'admin-error-text'}`}>
              {rebuildMsg.text}
            </p>
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="flex flex-shrink-0 flex-wrap items-center gap-2.5 border-t px-4 py-3 md:flex-nowrap md:px-6" style={{ borderColor: 'var(--border)' }}>
        {asking && pending ? (
          <LeaveConfirm kind={pending} onLeave={leave} onStay={stay} />
        ) : confirming && !isNew ? (
          <DeleteConfirm
            question={t('admin.vaultDetail.deleteConfirm', { name: vault.name, slug: vault.slug })}
            confirmLabel={t('admin.vaultDetail.delete')}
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
            <button
              onClick={handleRebuild}
              disabled={isNew}
              aria-disabled={busy || undefined}
              title={isNew ? t('admin.vaultDetail.rebuildDisabled') : undefined}
              className="flex items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--bg)] px-4 py-1.5 text-[0.88rem] text-[var(--text-muted)] transition not-aria-disabled:hover:bg-[var(--accent-bg)] disabled:opacity-60 aria-disabled:opacity-60"
            >
              {rebuilding && (
                <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-[var(--text-muted)] border-t-transparent" />
              )}
              {rebuilding ? t('admin.vaultDetail.rebuilding') : t('admin.vaultDetail.rebuild')}
            </button>
            {!isNew && onOpenDeleted && (
              <button
                onClick={(e) => onOpenDeleted(e.currentTarget)}
                className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-4 py-1.5 text-[0.88rem] text-[var(--text-muted)] transition hover:bg-[var(--accent-bg)]"
              >
                {t('history.deletedNotes')}
              </button>
            )}
            {/* O foco volta ao ✕: o Cancelar sai do DOM enquanto a pergunta está aberta. */}
            <button
              onClick={() => (pending ? ask(onClose, closeRef.current) : onClose())}
              className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-4 py-1.5 text-[0.88rem] text-[var(--text-muted)] transition hover:bg-[var(--accent-bg)]"
            >
              {t('common.cancel')}
            </button>
            {!isNew && (
              <button
                ref={deleteRef}
                onClick={askDelete}
                aria-disabled={busy || undefined}
                className="ml-auto rounded-md border border-red-500/20 bg-red-500/15 px-4 py-1.5 text-[0.88rem] admin-danger-text transition not-aria-disabled:hover:bg-red-500/25 aria-disabled:opacity-60"
              >
                {t('admin.vaultDetail.delete')}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  )
}
