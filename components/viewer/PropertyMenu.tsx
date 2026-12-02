'use client'

// Menu de uma propriedade, aberto pelo nome dela (só para quem edita, com `manageProperties`, numa
// nota de base suportada): renomear (Enter no nome), Tipo, Visibilidade, Duplicar e Excluir.
// Renomear, tipo, duplicar e excluir passam por uma prévia e uma confirmação dentro do menu; a
// visibilidade grava na hora. Item que não pode agora fica apagado, com o motivo escrito.

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { PageProperty } from '@/builder/types'
import type { CreatableFormat, PropertyOp } from '@/lib/property-ops'
import { previewOp, startOp } from '@/lib/property-ops-client'
import {
  CREATABLE_FORMATS, OpConfirm, failureText, keyEntry, operationBlock, sameBase, useOpFlow, type BaseOps,
} from '@/components/viewer/PropertyOperation'

export type Visibility = 'always' | 'hide-empty' | 'hide'
const VISIBILITIES: readonly Visibility[] = ['always', 'hide-empty', 'hide']

// O formato que a linha mostra, como o ícone: relação, seleção, o formato declarado ou o tipo.
function rowFormat(p: PageProperty): string {
  if (p.relation) return 'relation'
  if (p.select) return 'select'
  if (p.format) return p.format
  return p.type === 'multitext' || p.type === 'tags' || p.type === 'aliases' ? 'multi-select' : p.type
}

// Foco do menu: o campo do nome e os itens, na ordem da tela.
const NAV = 'input.vault-prop-keymenu-name, [role="menuitem"], [role="menuitemradio"]'

function MenuItem({ label, reason, onSelect, radio, checked, className }: {
  label: string
  reason?: string | null
  onSelect: () => void
  radio?: boolean
  checked?: boolean
  className?: string
}) {
  const disabled = reason !== undefined && reason !== null
  return (
    <button
      type="button"
      role={radio ? 'menuitemradio' : 'menuitem'}
      aria-checked={radio ? checked === true : undefined}
      aria-disabled={disabled ? 'true' : undefined}
      className={'vault-prop-keymenu-item' + (className ? ' ' + className : '')}
      onClick={() => {
        if (!disabled) onSelect()
      }}
    >
      {label}
      {disabled ? <span className="vault-prop-keymenu-why">{reason}</span> : null}
    </button>
  )
}

export function PropertyMenu({ row, ops, onVisibility, onFailure }: {
  row: PageProperty
  ops: BaseOps
  /** Aplica a visibilidade na tela na hora (e a desfaz numa falha, com `row` nulo). */
  onVisibility: (key: string, visibility: Visibility, rowEl: HTMLElement | null) => void
  /** Falha que chega depois de o menu sumir (a linha foi para trás do "mais"). */
  onFailure: (key: string, errorKey: string) => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [panel, setPanel] = useState<'main' | 'type' | 'visibility'>('main')
  const [name, setName] = useState(row.key)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const whyId = useId()

  // A operação começou: a confirmação já saiu (`useOpFlow`), o menu fecha e o foco volta ao nome.
  const { flow, ask, confirm, cancel } = useOpFlow(ops, () => {
    setOpen(false)
    btnRef.current?.focus()
  })
  const close = () => {
    setOpen(false)
    cancel()
    btnRef.current?.focus()
  }

  function openMenu() {
    setOpen(true)
    setPanel('main')
    setName(row.key)
    setError(null)
    cancel()
    setLoading(true)
    void ops.loadConfig().then(fail => {
      setLoading(false)
      if (fail) setError(failureText(t, fail))
    })
    // Uma parada pode ter sido resolvida em outra aba ou pelo script; a que roda já é acompanhada.
    if (ops.status?.state === 'incomplete') ops.refresh()
  }

  // Clique fora fecha. O foco volta ao nome só depois da ação padrão do mousedown, que o levaria
  // para o body logo em seguida; se o clique caiu num controle focável, o foco fica nele.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (popupRef.current?.contains(target) || btnRef.current?.contains(target)) return
      setOpen(false)
      cancel()
      setTimeout(() => {
        const active = document.activeElement
        if (mounted.current && (!active || active === document.body)) btnRef.current?.focus()
      }, 0)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  })

  // Ao abrir, ao trocar de painel e ao mostrar ou fechar a confirmação, o foco vai para o
  // primeiro controle do que está à mostra; na confirmação, para o Cancelar.
  const showing = !open ? 'closed' : flow ? 'confirm:' + flow.phase : loading ? 'loading' : panel
  useEffect(() => {
    const el = popupRef.current
    if (!el || showing === 'loading') return
    const target = showing.startsWith('confirm:')
      ? el.querySelector<HTMLElement>('.vault-prop-op-actions .vault-prop-btn:not(.is-primary)')
      : el.querySelector<HTMLElement>(NAV)
    target?.focus()
  }, [showing])

  const config = ops.config
  const lock = config ? keyEntry(config.locks, row.key) ?? null : null
  const blocked = operationBlock(ops.status)
  const lockReason = lock ? t('propertyOps.refusal.' + lock) : null
  const opReason = blocked ? t(blocked) : null
  const renameReason = opReason ?? lockReason
  const retypeReason = opReason ?? lockReason ??
    (config && keyEntry(config.otherBase, row.key) !== undefined ? t('propertyOps.refusal.other-base') : null)
  // Reservada que aparece como linha só pode ser `parent` ou `order` numa nota comum (`tags` e
  // `aliases` também dão `reserved`, mas só para as operações): a API recusa a visibilidade delas.
  const reservedRow = lock === 'reserved' && !/^(?:tags|aliases)$/i.test(row.key)
  const visibilityReason = ops.status?.state === 'running' ? t('propertyOps.refusal.running')
    : ops.status?.state === 'incomplete' && sameBase(ops.status.base, ops.base) ? t('propertyOps.error.operation')
      : reservedRow ? lockReason
        : config?.orphan ? t('propertyOps.refusal.orphan')
          : null
  // O motor não duplica chave escondida (`parent`/`order` aparecem como linha só numa nota comum).
  const duplicateReason = opReason ?? (reservedRow ? lockReason : null)
  const current = rowFormat(row)
  const visibility: Visibility = row.visibility ?? 'always'

  function run(op: PropertyOp, title: string) {
    void ask({
      title,
      preview: () => previewOp(ops.slug, ops.base, op),
      start: lost => startOp(ops.slug, ops.base, op, lost),
    })
  }

  function rename() {
    const to = name.trim()
    if (renameReason || to === '' || to === row.key) return
    run({ kind: 'rename', key: row.key, to }, t('propertyOps.confirm.rename', { key: row.key, to }))
  }

  function retype(format: CreatableFormat) {
    if (format === current) {
      setPanel('main')
      return
    }
    run(
      { kind: 'retype', key: row.key, format },
      t('propertyOps.confirm.retype', { key: row.key, type: t('properties.type.' + format) }),
    )
  }

  async function changeVisibility(next: Visibility) {
    setPanel('main')
    if (next === visibility) return
    setError(null)
    const before = visibility
    onVisibility(row.key, next, btnRef.current?.closest<HTMLElement>('.vault-prop') ?? null)
    const fail = await ops.changeConfig({ kind: 'visibility', key: row.key, visibility: next })
    if (!fail) return
    onVisibility(row.key, before, null)
    if (mounted.current) setError(failureText(t, fail))
    else onFailure(row.key, fail.errorKey)
  }

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
      return
    }
    if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || flow || !popupRef.current) return
    const list = Array.from(popupRef.current.querySelectorAll<HTMLElement>(NAV))
    if (list.length === 0) return
    e.preventDefault()
    const i = list.indexOf(document.activeElement as HTMLElement)
    const next = e.key === 'ArrowDown' ? (i + 1) % list.length : i <= 0 ? list.length - 1 : i - 1
    list[next].focus()
  }

  let body: ReactNode
  if (flow) {
    // Cancelar volta ao painel principal do menu, não ao submenu de onde a operação saiu.
    body = (
      <OpConfirm
        flow={flow} onConfirm={() => void confirm()}
        onCancel={() => {
          cancel()
          setPanel('main')
        }}
      />
    )
  } else if (loading) {
    body = <p className="vault-prop-keymenu-status" role="status">{t('propertyOps.menu.loading')}</p>
  } else if (!config) {
    body = null
  } else if (panel === 'type') {
    body = (
      <div role="menu" aria-label={t('propertyOps.menu.type')}>
        {CREATABLE_FORMATS.map(f => (
          <MenuItem
            key={f} radio checked={f === current} label={t('properties.type.' + f)}
            reason={f === current ? null : retypeReason} onSelect={() => retype(f)}
          />
        ))}
        <MenuItem
          radio checked={current === 'relation'} label={t('properties.type.relation')}
          reason={t('propertyOps.menu.relation')} onSelect={() => {}}
        />
        <MenuItem label={t('propertyOps.menu.back')} onSelect={() => setPanel('main')} className="is-back" />
      </div>
    )
  } else if (panel === 'visibility') {
    body = (
      <div role="menu" aria-label={t('propertyOps.menu.visibility')}>
        {VISIBILITIES.map(v => (
          <MenuItem
            key={v} radio checked={v === visibility} label={t('propertyOps.visibility.' + v)}
            reason={visibilityReason} onSelect={() => void changeVisibility(v)}
          />
        ))}
        <MenuItem label={t('propertyOps.menu.back')} onSelect={() => setPanel('main')} className="is-back" />
      </div>
    )
  } else {
    body = (
      <>
        <input
          className="vault-prop-keymenu-name"
          aria-label={t('propertyOps.menu.name')}
          value={name}
          readOnly={renameReason !== null}
          aria-disabled={renameReason !== null ? 'true' : undefined}
          aria-describedby={renameReason !== null ? whyId : undefined}
          onChange={e => setName(e.target.value)}
          onKeyDown={e => {
            if (e.key !== 'Enter') return
            e.preventDefault()
            rename()
          }}
        />
        {renameReason !== null ? <span id={whyId} className="vault-prop-keymenu-why">{renameReason}</span> : null}
        <div role="menu" aria-label={t('propertyOps.menu.label', { key: row.key })}>
          <MenuItem label={t('propertyOps.menu.type')} reason={retypeReason} onSelect={() => setPanel('type')} className="has-sub" />
          <MenuItem label={t('propertyOps.menu.visibility')} reason={visibilityReason} onSelect={() => setPanel('visibility')} className="has-sub" />
          <MenuItem
            label={t('propertyOps.menu.duplicate')} reason={duplicateReason}
            onSelect={() => run({ kind: 'duplicate', key: row.key }, t('propertyOps.kind.duplicate', { key: row.key }))}
          />
          <MenuItem
            label={t('propertyOps.menu.delete')} reason={renameReason} className="is-danger"
            onSelect={() => run({ kind: 'delete', key: row.key }, t('propertyOps.kind.delete', { key: row.key }))}
          />
        </div>
      </>
    )
  }

  return (
    <span
      className="vault-prop-keywrap"
      onBlur={e => {
        // O foco foi para outro controle da página (Tab): o menu fecha, sem puxar o foco de volta.
        const next = e.relatedTarget as Node | null
        if (!open || next === null || e.currentTarget.contains(next)) return
        setOpen(false)
        cancel()
      }}
    >
      <button
        ref={btnRef}
        type="button"
        className="vault-prop-keybtn"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close() : openMenu())}
        onKeyDown={e => {
          if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'ArrowDown') return
          e.preventDefault()
          if (!open) openMenu()
        }}
      >
        {row.key}
      </button>
      {open ? (
        <div
          ref={popupRef}
          className="vault-prop-keymenu is-open"
          role="dialog"
          aria-label={t('propertyOps.menu.label', { key: row.key })}
          onKeyDown={onKey}
        >
          {body}
          {error ? <p className="vault-prop-error" role="alert">{error}</p> : null}
        </div>
      ) : null}
    </span>
  )
}
