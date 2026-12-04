'use client'

// Menu de uma propriedade, aberto pelo nome dela (só para quem edita, com `manageProperties`, numa
// nota de base suportada): renomear (Enter no nome), Tipo, Opções (só numa seleção), Visibilidade,
// Duplicar e Excluir. Renomear, tipo, duplicar, excluir e renomear ou excluir uma opção passam por
// uma prévia e uma confirmação dentro do menu; a visibilidade e as mudanças de opção que só mexem
// na configuração (criar, ordem, cor) gravam na hora. Item que não pode agora fica apagado, com o
// motivo escrito.

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { PageProperty } from '@/builder/types'
import type { CreatableFormat, PropertyOp } from '@/lib/property-ops'
import type { ChipColor } from '@/lib/property-color'
import type { CustomColor } from '@/lib/custom-color'
import { previewOp, startOp } from '@/lib/property-ops-client'
import {
  CREATABLE_FORMATS, OpConfirm, failureText, keyEntry, operationBlock, sameBase, useOpFlow, type BaseOps,
} from '@/components/viewer/PropertyOperation'
import { PropertyOptions } from '@/components/viewer/PropertyOptions'

export type Visibility = 'always' | 'hide-empty' | 'hide'
const VISIBILITIES: readonly Visibility[] = ['always', 'hide-empty', 'hide']

// O formato que a linha mostra, como o ícone: relação, seleção, o formato declarado ou o tipo.
function rowFormat(p: PageProperty): string {
  if (p.relation) return 'relation'
  if (p.select) return 'select'
  if (p.format) return p.format
  return p.type === 'multitext' || p.type === 'tags' || p.type === 'aliases' ? 'multi-select' : p.type
}

// Foco do menu: os campos e os itens, na ordem da tela; de um grupo de cores, só a marcada (as
// setas do lado andam dentro dele).
const NAV = 'input.vault-prop-keymenu-name, input.vault-prop-keymenu-field, input.vault-prop-picker-native, '
  + '.vault-prop-keymenu-item, [role="radio"][tabindex="0"]'

// Folga entre o menu e a borda da janela, e a altura mínima dele.
const FIT_MARGIN = 8
const FIT_MIN = 120

/**
 * Onde começa, de cima, a parte da janela que o menu pode ocupar: embaixo da barra presa no alto
 * (a do app é um `header` `sticky`, por cima do conteúdo), que cobriria o topo do menu que sobe e o
 * campo que recebe o foco. Uma barra que não está presa não conta.
 */
function topInset(): number {
  let inset = 0
  for (const bar of document.querySelectorAll<HTMLElement>('header')) {
    const position = getComputedStyle(bar).position
    if (position !== 'sticky' && position !== 'fixed') continue
    const r = bar.getBoundingClientRect()
    if (r.top <= 0 && r.bottom > inset) inset = r.bottom
  }
  return inset
}

/**
 * Faz o menu caber na janela: abre para cima (`is-up`) quando não cabe embaixo da linha e há mais
 * espaço em cima (o que fica embaixo da barra presa no alto), e limita a altura ao espaço do lado
 * escolhido (e a 70% da janela). A altura natural vem do `scrollHeight`, que não depende do limite
 * já posto.
 */
function fitPopup(el: HTMLElement) {
  const anchor = el.parentElement?.closest<HTMLElement>('.vault-prop') ?? el.parentElement
  if (!anchor) return
  const a = anchor.getBoundingClientRect()
  const natural = Math.max(el.getBoundingClientRect().height, el.scrollHeight + el.offsetHeight - el.clientHeight)
  const below = window.innerHeight - a.bottom - FIT_MARGIN
  const above = a.top - topInset() - FIT_MARGIN
  const up = natural > below && above > below
  el.classList.toggle('is-up', up)
  el.style.maxHeight = Math.round(Math.max(FIT_MIN, Math.min(up ? above : below, window.innerHeight * 0.7))) + 'px'
}

type Panel = 'main' | 'type' | 'visibility' | 'options'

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

export function PropertyMenu({ row, ops, onVisibility, onOptionColor, onFailure }: {
  row: PageProperty
  ops: BaseOps
  /** Aplica a visibilidade na tela na hora (e a desfaz numa falha, com `row` nulo). */
  onVisibility: (key: string, visibility: Visibility, rowEl: HTMLElement | null) => void
  /** Mostra a cor nova de uma opção na página na hora; devolve como desfazê-la. */
  onOptionColor: (key: string, name: string, color: ChipColor, custom?: CustomColor) => () => void
  /** Falha que chega depois de o menu sumir (a linha foi para trás do "mais", o menu fechou). */
  onFailure: (key: string, errorKey: string) => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [panel, setPanel] = useState<Panel>('main')
  // No painel de opções: a opção aberta, ou null (a lista).
  const [option, setOption] = useState<string | null>(null)
  // A opção de onde se voltou para a lista, para o foco voltar a ela.
  const lastOption = useRef<string | null>(null)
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
    setOption(null)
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
  // primeiro controle do que está à mostra; na confirmação, para o Cancelar; de volta à lista de
  // opções, para a opção de onde se saiu.
  const showing = !open ? 'closed' : flow ? 'confirm:' + flow.phase : loading ? 'loading'
    : panel === 'options' && option !== null ? 'option:' + option : panel
  useEffect(() => {
    const el = popupRef.current
    if (!el || showing === 'loading') return
    let target: HTMLElement | null | undefined
    if (showing.startsWith('confirm:')) {
      target = el.querySelector<HTMLElement>('.vault-prop-op-actions .vault-prop-btn:not(.is-primary)')
    } else if (showing === 'options' && lastOption.current !== null) {
      const back = lastOption.current
      target = Array.from(el.querySelectorAll<HTMLElement>('.vault-prop-option-open')).find(b => b.dataset.option === back)
    }
    lastOption.current = null
    ;(target ?? el.querySelector<HTMLElement>(NAV))?.focus()
  }, [showing])

  // O menu cabe na janela: medido depois de cada render com ele aberto (o painel e o conteúdo
  // mudam a altura) e quando a janela muda de tamanho. Mexe só no DOM: a classe e o estilo não
  // vêm de props, e o React não os reescreve.
  useLayoutEffect(() => {
    if (popupRef.current) fitPopup(popupRef.current)
  })
  useEffect(() => {
    if (!open) return
    const onResize = () => {
      if (popupRef.current) fitPopup(popupRef.current)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [open])

  const config = ops.config
  const lock = config ? keyEntry(config.locks, row.key) ?? null : null
  const blocked = operationBlock(ops.status)
  const lockReason = lock ? t('propertyOps.refusal.' + lock) : null
  const opReason = blocked ? t(blocked) : null
  const renameReason = opReason ?? lockReason
  // Renomear e excluir uma opção têm travas próprias (`optionLocks`: tags, aliases, título e capa
  // aceitam); um servidor de antes não as manda, e valem as da chave.
  const optionLock = config
    ? (config.optionLocks === undefined ? lock : keyEntry(config.optionLocks, row.key) ?? null)
    : null
  const optionReason = opReason ?? (optionLock ? t('propertyOps.refusal.' + optionLock) : null)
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
  // Criar, ordenar e a cor das opções só mexem na configuração da base: a regra da visibilidade,
  // sem a da chave reservada (uma chave protegida também pode).
  const optionConfigReason = ops.status?.state === 'running' ? t('propertyOps.refusal.running')
    : ops.status?.state === 'incomplete' && sameBase(ops.status.base, ops.base) ? t('propertyOps.error.operation')
      : config?.orphan ? t('propertyOps.refusal.orphan')
        : null
  const current = rowFormat(row)
  const hasOptions = current === 'select' || current === 'multi-select'
  const visibility: Visibility = row.visibility ?? 'always'

  function run(op: PropertyOp, title: string, option = false) {
    void ask({
      title,
      option,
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
    // Uma seta que um controle já usou (a alça de uma opção move a opção) não anda pelo menu.
    if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || e.defaultPrevented || flow || !popupRef.current) return
    const list = Array.from(popupRef.current.querySelectorAll<HTMLElement>(NAV))
    if (list.length === 0) return
    e.preventDefault()
    // Numa cor do grupo, a posição é a do grupo (só a marcada está na lista).
    let active = document.activeElement as HTMLElement | null
    if (active?.getAttribute('role') === 'radio') {
      active = active.parentElement?.querySelector<HTMLElement>('[role="radio"][tabindex="0"]') ?? active
    }
    const i = list.indexOf(active as HTMLElement)
    const next = e.key === 'ArrowDown' ? (i + 1) % list.length : i <= 0 ? list.length - 1 : i - 1
    list[next].focus()
  }

  let body: ReactNode
  if (flow) {
    // Cancelar volta ao painel principal do menu, não ao submenu de onde a operação saiu; numa
    // operação de opção, volta ao painel da opção.
    body = (
      <OpConfirm
        flow={flow} onConfirm={() => void confirm()}
        onCancel={() => {
          cancel()
          if (panel !== 'options' || option === null) setPanel('main')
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
  } else if (panel === 'options') {
    body = (
      <PropertyOptions
        row={row} ops={ops} option={option}
        onOpen={name => {
          if (name === null) lastOption.current = option
          setOption(name)
        }}
        onBack={() => {
          setOption(null)
          setPanel('main')
        }}
        onRun={(op, title) => run(op, title, true)}
        onColor={(name, color, custom) => onOptionColor(row.key, name, color, custom)}
        onFailure={errorKey => onFailure(row.key, errorKey)}
        configReason={optionConfigReason}
        opReason={optionReason}
      />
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
          {hasOptions ? (
            <MenuItem
              label={t('propertyOps.menu.options')} className="has-sub"
              onSelect={() => {
                setOption(null)
                setPanel('options')
              }}
            />
          ) : null}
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
