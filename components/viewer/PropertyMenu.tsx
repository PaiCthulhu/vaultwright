'use client'

// Menu de uma propriedade, aberto pelo nome dela (só para quem edita, com `manageProperties`, numa
// nota de base suportada): renomear (Enter no nome), Tipo, Opções (só numa seleção), Relacionada a
// e Limite (só numa relação), Visibilidade, Duplicar e Excluir. O tipo Relação pede o alvo antes da
// prévia. Renomear, tipo, duplicar e excluir passam por uma prévia e uma confirmação dentro do
// menu; renomear ou excluir uma opção, dentro da edição dela, que abre por cima da lista de opções,
// fora do menu (a altura máxima dele a cortaria). A visibilidade, o alvo e o limite, e as mudanças
// de opção que só mexem na configuração (criar, ordem, cor) gravam na hora. Item que não pode agora
// fica apagado, com o motivo escrito.

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { PageProperty } from '@/builder/types'
import type { CreatableFormat, PropertyOp } from '@/lib/property-ops'
import type { RelationSetting } from '@/lib/relation-target'
import type { ChipColor } from '@/lib/property-color'
import type { CustomColor } from '@/lib/custom-color'
import { truncatedTitle } from '@/lib/truncated-title'
import { arrowFocus, topInset } from '@/lib/menu-dom'
import {
  CREATABLE_FORMATS, OpConfirm, failureText, keyEntry, opFlowSpec, useOpFlow, type BaseOps,
} from '@/components/viewer/PropertyOperation'
import { propertyReasons } from '@/components/viewer/property-reasons'
import { PropertyOptions } from '@/components/viewer/PropertyOptions'
import { RelationTargetPicker, relationSetting, relationSummary, targetName } from '@/components/viewer/RelationTargetPicker'
import { MenuIcon } from '@/components/viewer/MenuIcon'
import { TypeIconSvg, propertyIconKind, type PropertyIconKind } from '@/components/viewer/PropertyIcon'

export type Visibility = 'always' | 'hide-empty' | 'hide'
const VISIBILITIES: readonly Visibility[] = ['always', 'hide-empty', 'hide']
const VISIBILITY_ICON = { always: 'eye', 'hide-empty': 'empty', hide: 'eye-off' } as const

// O formato que a linha mostra, como o ícone: relação, seleção, o formato declarado ou o tipo.
function rowFormat(p: PageProperty): string {
  if (p.relation) return 'relation'
  if (p.select) return 'select'
  if (p.format) return p.format
  return p.type === 'multitext' || p.type === 'tags' || p.type === 'aliases' ? 'multi-select' : p.type
}

// Foco do menu: os campos, os itens e as opções da lista, na ordem da tela; de um grupo de rádios,
// só o marcado (as setas do lado andam dentro dele).
const NAV = 'input.vault-prop-keymenu-name, input.vault-prop-keymenu-field, input.vault-prop-picker-native, '
  + '.vault-prop-keymenu-item, [data-option-anchor], [role="radio"][tabindex="0"]'

// Folga entre o menu e a borda da janela, e a altura mínima dele.
const FIT_MARGIN = 8
const FIT_MIN = 120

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

type Panel = 'main' | 'type' | 'visibility' | 'options' | 'target' | 'limit'

function MenuItem({ label, reason, onSelect, radio, checked, className, icon, value, valueTitle, sub, showReason = true, reasonId }: {
  label: string
  reason?: string | null
  onSelect: () => void
  radio?: boolean
  checked?: boolean
  className?: string
  /** Ícone à esquerda. */
  icon?: ReactNode
  /** Texto apagado à direita (o valor atual). */
  value?: string
  /** O texto inteiro do valor, quando `value` é uma forma curta dele. */
  valueTitle?: string
  /** Abre um submenu: chevron à direita. */
  sub?: boolean
  /** Falso quando o motivo já está escrito em outro lugar do menu. */
  showReason?: boolean
  /** O id de onde o motivo está escrito, quando não é aqui: o item bloqueado o cita. */
  reasonId?: string
}) {
  const disabled = reason !== undefined && reason !== null
  return (
    <button
      type="button"
      role={radio ? 'menuitemradio' : 'menuitem'}
      aria-checked={radio ? checked === true : undefined}
      aria-disabled={disabled ? 'true' : undefined}
      aria-describedby={disabled && !showReason ? reasonId : undefined}
      className={'vault-prop-keymenu-item' + (disabled ? ' is-off' : '') + (sub ? ' has-sub' : '') + (className ? ' ' + className : '')}
      onClick={() => {
        if (!disabled) onSelect()
      }}
    >
      {icon ?? null}
      <span className="vault-prop-keymenu-text">
        <span className="vault-prop-keymenu-label">{label}</span>
        {disabled && showReason ? <span className="vault-prop-keymenu-why">{reason}</span> : null}
      </span>
      {value ? <span className="vault-prop-keymenu-value" title={valueTitle}>{value}</span> : null}
      {disabled ? <MenuIcon name="lock" /> : sub ? <MenuIcon name="chevron" /> : null}
    </button>
  )
}

export function PropertyMenu({ row, ops, onVisibility, onOptionColor, onOpen, onFailure }: {
  row: PageProperty
  ops: BaseOps
  /** Aplica a visibilidade na tela na hora (e a desfaz numa falha, com `row` nulo). */
  onVisibility: (key: string, visibility: Visibility, rowEl: HTMLElement | null) => void
  /** Mostra a cor nova de uma opção na página na hora; devolve como desfazê-la. */
  onOptionColor: (key: string, name: string, color: ChipColor, custom?: CustomColor) => () => void
  /** O texto de uma falha que chega com o menu fechado (ou a linha já atrás do "mais"): aparece na linha. */
  onFailure: (key: string, text: string) => void
  // O menu abriu: o aviso que uma tentativa anterior deixou na linha já não vale.
  onOpen: (key: string) => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [panel, setPanel] = useState<Panel>('main')
  const [name, setName] = useState(row.key)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  // O invólucro do nome e do menu; a edição de uma opção também entra nele.
  const wrapRef = useRef<HTMLSpanElement>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const whyId = useId()
  // O alvo e o limite pedidos que ainda gravam. Uma mudança espera a anterior: a versão do arquivo é
  // a que a anterior deixou.
  const [pendingRelation, setPendingRelation] = useState<RelationSetting | null>(null)
  const relationQueue = useRef<Promise<unknown>>(Promise.resolve())
  const relationSeq = useRef(0)

  // A operação começou: a confirmação já saiu (`useOpFlow`, a do menu ou a da edição de uma
  // opção), o menu fecha e o foco volta ao nome. O início pedido na edição de uma opção chega
  // mesmo depois de ela fechar, e até depois de o menu fechar: com o foco já fora do menu (num
  // clique fora, no Tab), ele fica onde está.
  const started = () => {
    setOpen(false)
    const active = document.activeElement
    if (!active || active === document.body || !active.isConnected || wrapRef.current?.contains(active)) {
      btnRef.current?.focus()
    }
  }
  const { flow, ask, confirm, cancel } = useOpFlow(ops, started)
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
    onOpen(row.key)
    cancel()
    setLoading(true)
    void ops.loadConfig().then(fail => {
      setLoading(false)
      if (fail) setError(failureText(t, fail))
    })
    // Uma parada pode ter sido resolvida em outra aba ou pelo script; a que roda já é acompanhada.
    if (ops.status?.state === 'incomplete') ops.refresh()
  }

  // Clique fora fecha (no nome, no menu e na edição de uma opção, não). O foco volta ao nome só
  // depois da ação padrão do mousedown, que o levaria para o body logo em seguida; se o clique caiu
  // num controle focável, o foco fica nele.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current?.contains(e.target as Node)) return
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
  // primeiro controle do que está à mostra; na confirmação, para o Cancelar. A edição de uma opção
  // não conta: a lista continua à mostra, e a edição cuida do próprio foco.
  const showing = !open ? 'closed' : flow ? 'confirm:' + flow.phase : loading ? 'loading' : panel
  useEffect(() => {
    const el = popupRef.current
    if (!el || showing === 'loading') return
    const target = showing.startsWith('confirm:')
      ? el.querySelector<HTMLElement>('.vault-prop-op-actions .vault-prop-btn:not(.is-primary)')
      : null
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
  const {
    renameReason, optionReason, retypeReason, visibilityReason, duplicateReason, optionConfigReason, relationReason,
  } = propertyReasons(row, ops, t)
  const current = rowFormat(row)
  const isRelation = current === 'relation'
  // O alvo e o limite que valem: os da mudança que ainda grava, senão os da configuração (o alvo da
  // entrada da base, ou o geral).
  const relation = !isRelation ? null : pendingRelation ?? (config ? keyEntry(config.relations, row.key) ?? null : null)
  const iconKind: PropertyIconKind = propertyIconKind(row)
  const hasOptions = current === 'select' || current === 'multi-select'
  const visibility: Visibility = row.visibility ?? 'always'

  function run(op: PropertyOp, title: string, note?: string) {
    void ask(opFlowSpec(ops, op, title, note))
  }

  function rename() {
    const to = name.trim()
    if (renameReason || to === '' || to === row.key) return
    run({ kind: 'rename', key: row.key, to }, t('propertyOps.confirm.rename', { key: row.key, to }))
  }

  function retype(format: CreatableFormat, setting?: RelationSetting) {
    if (format === current) {
      setPanel('main')
      return
    }
    // Relação: primeiro o alvo.
    if (format === 'relation' && !setting) {
      setPanel('target')
      return
    }
    run(
      { kind: 'retype', key: row.key, format, ...(setting && { relation: setting }) },
      t('propertyOps.confirm.retype', { key: row.key, type: t('properties.type.' + format) }),
      setting && relationSummary(t, setting),
    )
  }

  // O alvo ou o limite de uma relação que já existe: só a configuração, na hora.
  async function changeRelation(next: RelationSetting) {
    setPanel('main')
    if (relation && next.target === relation.target && next.limit === relation.limit) return
    setError(null)
    setPendingRelation(next)
    const seq = ++relationSeq.current
    const turn = relationQueue.current.then(async () => {
      const fail = await ops.changeConfig({ kind: 'relation', key: row.key, ...next })
      // Outra mudança passou na frente (o 409 não traz o alvo que vale), ou não houve resposta e esta
      // pode ter gravado: relê, antes da próxima da fila.
      if (fail && (fail.version !== undefined || fail.status === 0)) await ops.loadConfig()
      return fail
    })
    relationQueue.current = turn.catch(() => {})
    const fail = await turn
    if (seq === relationSeq.current) setPendingRelation(null)
    if (!fail) return
    if (popupRef.current) setError(failureText(t, fail))
    else onFailure(row.key, failureText(t, fail))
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
    if (popupRef.current) setError(failureText(t, fail))
    else onFailure(row.key, failureText(t, fail))
  }

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    // A edição de uma opção trata as próprias teclas (o React traz os eventos dela até aqui).
    if (e.target instanceof Element && e.target.closest('.vault-prop-optedit')) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
      return
    }
    // Uma seta que um controle já usou (a alça de uma opção move a opção) não anda pelo menu.
    if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || e.defaultPrevented || flow || !popupRef.current) return
    if (arrowFocus(popupRef.current, NAV, e.key === 'ArrowDown')) e.preventDefault()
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
            key={f} radio checked={f === current} label={t('properties.type.' + f)} icon={<TypeIconSvg kind={f} />}
            sub={f === 'relation' && f !== current}
            reason={f === current ? null : retypeReason} onSelect={() => retype(f)}
          />
        ))}
        <MenuItem label={t('propertyOps.menu.back')} onSelect={() => setPanel('main')} className="is-back" icon={<MenuIcon name="back" />} />
      </div>
    )
  } else if (panel === 'target') {
    // De uma relação, só muda a configuração; de outro tipo, a escolha leva à prévia da troca.
    body = (
      <RelationTargetPicker
        targets={config.relationTargets} value={relation}
        onChoose={next => (isRelation ? void changeRelation(next) : retype('relation', next))}
        onBack={() => setPanel(isRelation ? 'main' : 'type')}
        busyReason={isRelation ? relationReason : retypeReason}
      />
    )
  } else if (panel === 'limit' && relation) {
    body = (
      <div role="menu" aria-label={t('propertyOps.relation.limit')}>
        {[false, true].map(one => (
          <MenuItem
            key={String(one)} radio checked={one === (relation.limit === 1)} icon={<MenuIcon name={one ? 'page' : 'copy'} />}
            label={t(one ? 'propertyOps.relation.onePage' : 'propertyOps.relation.noLimit')}
            reason={relationReason} onSelect={() => void changeRelation(relationSetting(relation.target, one))}
          />
        ))}
        <MenuItem label={t('propertyOps.menu.back')} onSelect={() => setPanel('main')} className="is-back" icon={<MenuIcon name="back" />} />
      </div>
    )
  } else if (panel === 'options') {
    body = (
      <PropertyOptions
        row={row} ops={ops}
        editLayer={() => {
          // A edição fica irmã do menu dentro do invólucro, absoluta na linha da propriedade (o
          // bloco de contenção do menu aberto).
          const wrap = wrapRef.current
          const container = wrap?.closest<HTMLElement>('.vault-prop') ?? wrap?.parentElement
          return wrap && container ? { host: wrap, container } : null
        }}
        onBack={() => setPanel('main')}
        onStarted={started}
        onColor={(name, color, custom) => onOptionColor(row.key, name, color, custom)}
        onFailure={text => onFailure(row.key, text)}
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
            icon={<MenuIcon name={VISIBILITY_ICON[v]} />}
            reason={visibilityReason} onSelect={() => void changeVisibility(v)}
          />
        ))}
        <MenuItem label={t('propertyOps.menu.back')} onSelect={() => setPanel('main')} className="is-back" icon={<MenuIcon name="back" />} />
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
          <MenuItem
            label={t('propertyOps.menu.type')} reason={retypeReason} onSelect={() => setPanel('type')}
            icon={<TypeIconSvg kind={iconKind} />} value={t('properties.type.' + iconKind)} sub
            showReason={retypeReason !== renameReason} reasonId={whyId}
          />
          {hasOptions ? (
            <MenuItem
              label={t('propertyOps.menu.options')} icon={<MenuIcon name="sliders" />} sub
              onSelect={() => setPanel('options')}
            />
          ) : null}
          {isRelation ? (
            <MenuItem
              label={t('propertyOps.relation.target')} icon={<TypeIconSvg kind="relation" />} sub
              value={relation ? targetName(relation.target) : undefined} valueTitle={relation?.target}
              reason={relationReason} showReason={relationReason !== renameReason} reasonId={whyId}
              onSelect={() => setPanel('target')}
            />
          ) : null}
          {relation ? (
            <MenuItem
              label={t('propertyOps.relation.limit')} icon={<MenuIcon name="page" />} sub
              value={t(relation.limit === 1 ? 'propertyOps.relation.onePage' : 'propertyOps.relation.noLimit')}
              reason={relationReason} showReason={relationReason !== renameReason} reasonId={whyId}
              onSelect={() => setPanel('limit')}
            />
          ) : null}
          <MenuItem
            label={t('propertyOps.menu.visibility')} reason={visibilityReason} onSelect={() => setPanel('visibility')}
            icon={<MenuIcon name="eye" />} value={t('propertyOps.visibility.' + visibility)} sub
            showReason={visibilityReason !== renameReason} reasonId={whyId}
          />
          <div className="vault-prop-keymenu-sep" role="separator" />
          <MenuItem
            label={t('propertyOps.menu.duplicate')} reason={duplicateReason} icon={<MenuIcon name="copy" />}
            showReason={duplicateReason !== renameReason} reasonId={whyId}
            onSelect={() => run({ kind: 'duplicate', key: row.key }, t('propertyOps.kind.duplicate', { key: row.key }))}
          />
          <MenuItem
            label={t('propertyOps.menu.delete')} reason={renameReason} className="is-danger" icon={<MenuIcon name="trash" />}
            showReason={false} reasonId={whyId}
            onSelect={() => run({ kind: 'delete', key: row.key }, t('propertyOps.kind.delete', { key: row.key }))}
          />
        </div>
      </>
    )
  }

  return (
    <span
      ref={wrapRef}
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
        onMouseEnter={e => truncatedTitle(e.currentTarget)}
        onFocus={e => truncatedTitle(e.currentTarget)}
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
