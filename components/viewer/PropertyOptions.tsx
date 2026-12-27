'use client'

// As opções de uma propriedade de seleção (única ou múltipla), num painel do menu de propriedades:
// a lista compacta (criar uma, reordenar pela alça, abrir uma) e a edição de uma opção, que abre por
// cima da lista, ancorada na linha (`OptionPopover` com `OptionEditor`). Clicar noutra opção troca
// a edição direto; clicar na aberta, Esc ou um clique fora a fecham, e o foco volta à linha. Criar,
// reordenar e a cor só mexem na configuração da base e gravam na hora; renomear e excluir mudam as
// notas e passam pela prévia e pela confirmação, dentro da edição. Nomes de opção entram sempre
// como texto.

import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { PageProperty } from '@/builder/types'
import type { ChipColor } from '@/lib/property-color'
import type { CustomColor } from '@/lib/custom-color'
import { movedNames, optionNameProblem } from '@/lib/property-options'
import { nfc } from '@/lib/nfc'
import { MenuIcon, handleIcon } from '@/components/viewer/MenuIcon'
import type { BaseOps } from '@/components/viewer/PropertyOperation'
import { OptionChip, OptionEditor } from '@/components/viewer/OptionEditor'
import { OptionPopover, type OptionPopoverClose } from '@/components/viewer/OptionPopover'
// O id de uma opção na reordenação leva o prefixo que a separa das chaves que o bloco reordena: a
// lista fica dentro de uma linha dele.
import { OPTION_ID_PREFIX as ID_PREFIX, dropMark, useDragReorder } from '@/components/viewer/useDragReorder'
import { useOptionEdits } from '@/components/viewer/useOptionEdits'

/** Onde a edição de uma opção é desenhada: fora da lista que rola, no bloco de contenção dela. */
export interface EditLayer {
  /** O elemento onde a camada entra (irmã do menu, dentro do invólucro que confere o foco). */
  host: HTMLElement
  /** O ancestral posicionado da camada. */
  container: HTMLElement
}

/** A opção aberta: o nome, o botão dela (a âncora) e onde a camada é desenhada. */
interface OpenOption {
  name: string
  anchor: HTMLElement
  layer: EditLayer
}

export function PropertyOptions({ row, ops, editLayer, onBack, onStarted, onColor, onFailure, configReason, opReason }: {
  row: PageProperty
  ops: BaseOps
  /** Onde desenhar a edição de uma opção, lido ao abri-la. */
  editLayer: () => EditLayer | null
  /** Volta ao menu principal. */
  onBack: () => void
  /**
   * Renomear ou excluir uma opção começou: o menu fecha. Chamado também quando a edição que pediu
   * a operação já fechou ou trocou de opção, e até quando o próprio painel já sumiu.
   */
  onStarted: () => void
  /** Mostra a cor nova na página já (com a personalizada, quando há); devolve como desfazê-la. */
  onColor: (name: string, color: ChipColor, custom?: CustomColor) => () => void
  /** O texto de uma falha que chega depois de o painel sumir (o menu fechou). */
  onFailure: (text: string) => void
  /** Por que criar, reordenar e trocar a cor não podem agora, ou null. */
  configReason: string | null
  /** Por que renomear e excluir uma opção não podem agora, ou null. */
  opReason: string | null
}) {
  const { t } = useI18n()
  const [draft, setDraft] = useState('')
  const [draftError, setDraftError] = useState<string | null>(null)
  const [live, setLive] = useState({ text: '', moved: false })
  const [open, setOpen] = useState<OpenOption | null>(null)
  // A última opção aberta que saiu da lista com a edição aberta.
  const [lost, setLost] = useState<OpenOption | null>(null)
  const whyId = useId()
  const problemId = useId()
  const hintId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  // A ordem das linhas no render anterior: diz onde estava a opção que saiu da lista.
  const shownBefore = useRef<string[]>([])

  const edits = useOptionEdits(row, ops, { configReason, onColor, onFailure })
  const { list, shown, lookOf, error, configOff } = edits
  const names = list.map(o => o.name)

  const item = open === null ? undefined
    : list.find(o => o.name === open.name) ?? list.find(o => nfc(o.name) === nfc(open.name))

  // A opção aberta saiu da lista (outra aba a excluiu ou renomeou, e a configuração foi relida): a
  // edição fecha já neste render, e `lost` guarda qual foi, para o efeito abaixo cuidar do foco.
  if (open !== null && item === undefined) {
    setOpen(null)
    setLost(open)
  }

  // O foco que estava na edição que sumiu não fica no body: vai para a linha da opção, se ela
  // continua lá; senão para a linha que ficou no lugar dela; senão para "Nova opção". Um foco que
  // já está noutro controle fica onde está.
  useLayoutEffect(() => {
    if (lost === null) return
    const active = document.activeElement
    if (active && active !== document.body && active.isConnected) return
    const root = rootRef.current
    if (!root) return
    let target: HTMLElement | null = lost.anchor.isConnected ? lost.anchor : null
    if (!target) {
      const at = shownBefore.current.findIndex(n => n === lost.name || nfc(n) === nfc(lost.name))
      target = at < 0 ? null : root.querySelectorAll<HTMLElement>('[data-option-anchor]')[at] ?? null
    }
    ;(target ?? root.querySelector<HTMLElement>('input.vault-prop-option-new'))?.focus()
  }, [lost])
  // Depois do efeito acima, que precisa da ordem de antes.
  useLayoutEffect(() => {
    shownBefore.current = shown.map(o => o.name)
  })

  const ids = shown.map(o => ID_PREFIX + o.name)
  const reorder = useDragReorder(ids, onMove)

  // O que o arrasto anuncia: pegou, mudou de posição, cancelou (o movimento feito é dito pelo
  // `onMove`). Calculado no render, comparando com o arrasto de antes, como no bloco.
  const [prevDrag, setPrevDrag] = useState<{ id: string | null; over: number | null }>({ id: null, over: null })
  if (prevDrag.id !== reorder.dragging || prevDrag.over !== reorder.over) {
    setPrevDrag({ id: reorder.dragging, over: reorder.over })
    if (reorder.dragging !== null && reorder.over !== null) {
      const phrase = prevDrag.id === reorder.dragging ? 'position' : 'grabbed'
      setLive({
        text: t('propertyOps.options.' + phrase, {
          name: reorder.dragging.slice(ID_PREFIX.length), n: reorder.over + 1, total: ids.length,
        }),
        moved: false,
      })
      if (prevDrag.id === null) edits.clearError()
    } else if (prevDrag.id !== null && !live.moved) {
      const n = ids.indexOf(prevDrag.id) + 1
      if (n > 0) setLive({ text: t('propertyOps.options.cancelled', { name: prevDrag.id.slice(ID_PREFIX.length), n }), moved: false })
    }
  }

  // Soltou a opção noutro lugar: a ordem nova vai inteira para o hook, que a mostra e grava.
  function onMove(from: number, to: number) {
    const before = shown.map(o => o.name)
    if (!edits.move(movedNames(before, from, to))) return
    setLive({ text: t('propertyOps.options.moved', { name: before[from], n: to + 1, total: before.length }), moved: true })
  }

  async function create() {
    if (configReason !== null || edits.busy) return
    // O aviso de nome inválido aparece na hora (o hook também o confere, mas só responde depois).
    const invalid = optionNameProblem(draft, names)
    if (invalid) {
      setDraftError(t('propertyOps.options.problem.' + invalid))
      return
    }
    setDraftError(null)
    const result = await edits.create(draft)
    if (!result.started) return
    setDraftError(result.problem)
    if (result.problem === null) setDraft('')
  }

  // Clicar numa opção abre a edição dela; noutra, troca direto (a confirmação aberta some com a
  // edição de antes); na aberta, fecha.
  function toggle(name: string, anchor: HTMLElement) {
    if (item !== undefined && open?.name === name) {
      close('toggle')
      return
    }
    const layer = editLayer()
    if (layer) setOpen({ name, anchor, layer })
  }

  // O foco volta à linha da opção. Num clique fora, só depois da ação padrão do mousedown, e só
  // se o clique não caiu num controle focável (aí o foco fica nele); sem rolar a lista até a linha,
  // que pode ter saído de vista.
  function close(reason: OptionPopoverClose | 'toggle') {
    const anchor = open?.anchor
    setOpen(null)
    if (!anchor) return
    if (reason !== 'outside') {
      anchor.focus()
      return
    }
    setTimeout(() => {
      const active = document.activeElement
      if (anchor.isConnected && (!active || active === document.body)) anchor.focus({ preventScroll: true })
    }, 0)
  }

  const errorLine = error ? <p className="vault-prop-error vault-prop-option-error" role="alert">{error}</p> : null

  let rows: ReactNode
  if (shown.length === 0) {
    rows = <p className="vault-prop-keymenu-status">{t('propertyOps.options.empty')}</p>
  } else {
    rows = (
      <ul className="vault-prop-optlist" data-reorder-list="" aria-label={t('propertyOps.options.label', { key: row.key })}>
        {shown.map(o => {
          const id = ID_PREFIX + o.name
          const mark = dropMark(reorder, ids, id)
          const expanded = item !== undefined && item.name === o.name
          const label = t('propertyOps.options.handle', { name: o.name })
          return (
            <li key={id} className={'vault-prop-optrow' + (expanded ? ' is-open' : '') + mark} data-reorder-id={id}>
              <button
                type="button" className="vault-prop-option-handle" aria-label={label} aria-describedby={hintId}
                aria-disabled={configOff ? 'true' : undefined} title={configReason ?? label}
                {...(configOff ? {} : reorder.handleProps(id))}
              >
                {handleIcon}
              </button>
              <button
                type="button" className="vault-prop-optrow-btn" data-option-anchor=""
                aria-haspopup="dialog" aria-expanded={expanded}
                onClick={e => toggle(o.name, e.currentTarget)}
              >
                <OptionChip look={lookOf(o)} className="vault-prop-optrow-chip" fitTitle>{o.name}</OptionChip>
                {o.declared ? null : (
                  <span className="vault-prop-optrow-note" title={t('propertyOps.options.undeclared')}>
                    {t('propertyOps.options.undeclared')}
                  </span>
                )}
                <MenuIcon name="chevron" />
              </button>
            </li>
          )
        })}
      </ul>
    )
  }

  return (
    <div
      className="vault-prop-options" ref={rootRef}
      onKeyDown={e => {
        // Esc com a edição aberta e o foco na lista (o Esc dentro da edição é dela, e não chega aqui;
        // o que cancela um arrasto pelo teclado também não): fecha só a edição, e o seguinte, o menu.
        if (e.key !== 'Escape' || e.defaultPrevented || open === null || item === undefined) return
        e.preventDefault()
        e.stopPropagation()
        close('escape')
      }}
    >
      <input
        className="vault-prop-keymenu-field vault-prop-option-new"
        aria-label={t('propertyOps.options.new')}
        placeholder={t('propertyOps.options.new')}
        value={draft}
        readOnly={configReason !== null}
        aria-disabled={configReason !== null ? 'true' : undefined}
        aria-invalid={draftError !== null ? 'true' : undefined}
        aria-describedby={configReason !== null ? whyId : draftError !== null ? problemId : undefined}
        onChange={e => {
          setDraft(e.target.value)
          setDraftError(null)
        }}
        onKeyDown={e => {
          if (e.key !== 'Enter') return
          e.preventDefault()
          void create()
        }}
      />
      {configReason !== null ? <span id={whyId} className="vault-prop-keymenu-why">{configReason}</span> : null}
      {draftError !== null ? <p id={problemId} className="vault-prop-error vault-prop-option-problem" role="alert">{draftError}</p> : null}
      {rows}
      {/* A falha da cor ou da ordem aparece na edição, quando ela está aberta; aqui, só sem ela. */}
      {item === undefined ? errorLine : null}
      <span id={hintId} className="vault-prop-sr">{t('propertyOps.options.hint')}</span>
      <div className="vault-prop-sr vault-prop-option-live" aria-live="assertive" aria-atomic="true">{live.text}</div>
      <button type="button" className="vault-prop-keymenu-item is-back" onClick={onBack}>
        <MenuIcon name="back" />
        <span className="vault-prop-keymenu-text">
          <span className="vault-prop-keymenu-label">{t('propertyOps.menu.back')}</span>
        </span>
      </button>
      {open !== null && item !== undefined ? createPortal(
        <OptionPopover
          anchor={open.anchor} container={open.layer.container} side="below"
          label={t('propertyOps.option.label', { name: item.name })} onClose={close}
        >
          <OptionEditor
            key={item.name} row={row} ops={ops} item={item} edits={edits}
            opReason={opReason} configReason={configReason}
            onDone={() => setOpen(null)}
            onStarted={onStarted}
            onClose={() => close('escape')}
          />
        </OptionPopover>,
        open.layer.host,
      ) : null}
    </div>
  )
}
