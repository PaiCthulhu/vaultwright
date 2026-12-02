'use client'

// As opções de uma propriedade de seleção (única ou múltipla), num painel do menu de propriedades:
// a lista (criar uma, reordenar pela alça, abrir uma) e o painel de uma opção (renomear, a cor e
// excluir). Criar, reordenar e a cor (com nome ou personalizada, pelo seletor) só mexem na
// configuração da base e gravam na hora; renomear e excluir mudam as notas, e passam pela prévia e
// pela confirmação do menu (`onRun`). Nomes de opção entram sempre como texto, e a cor
// personalizada só por objeto de estilo, calculada de valores validados.

import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { PageProperty } from '@/builder/types'
import type { ConfigChange, OptionItem } from '@/lib/property-config'
import type { PropertyOp } from '@/lib/property-ops'
import { CHIP_COLORS, chipColor, type ChipColor } from '@/lib/property-color'
import {
  CHIP_PURE, DEFAULT_CUSTOM_OPACITY, customChipVars, nearestChipColor, validCustom, type CustomColor,
} from '@/lib/custom-color'
import { movedNames, optionColors, optionNameProblem, optionsOf } from '@/lib/property-options'
import { nfc } from '@/lib/nfc'
import { failureText, type BaseOps } from '@/components/viewer/PropertyOperation'
import { ColorPicker } from '@/components/viewer/ColorPicker'
import { useDragReorder } from '@/components/viewer/useDragReorder'

/** A cor de uma opção na tela: a com nome e, quando há, a personalizada (que vale no lugar dela). */
interface Look {
  color: ChipColor
  custom?: CustomColor
}

/** O chip de uma opção na cor dela; a personalizada vai só como variáveis calculadas, num objeto. */
function OptionChip({ look, children }: { look: Look; children: ReactNode }) {
  const vars = look.custom ? customChipVars(look.custom.hex, look.custom.opacity) : null
  return (
    <span className="vault-prop-chip" data-color={vars ? 'custom' : look.color} style={(vars ?? undefined) as CSSProperties | undefined}>
      {children}
    </span>
  )
}

// O id de uma opção na reordenação. O prefixo a separa das chaves que o bloco reordena: a lista
// fica dentro de uma linha dele.
const ID_PREFIX = 'option:'

/** Um botão do painel, com o motivo escrito embaixo quando não pode agora. */
function PanelButton({ label, reason, onSelect, className }: {
  label: string
  reason?: string | null
  onSelect: () => void
  className?: string
}) {
  const disabled = reason !== undefined && reason !== null
  return (
    <button
      type="button"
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

const handleIcon = (
  <svg aria-hidden="true" viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor">
    <circle cx="9" cy="6" r="1.6" /><circle cx="15" cy="6" r="1.6" />
    <circle cx="9" cy="12" r="1.6" /><circle cx="15" cy="12" r="1.6" />
    <circle cx="9" cy="18" r="1.6" /><circle cx="15" cy="18" r="1.6" />
  </svg>
)

export function PropertyOptions({ row, ops, option, onOpen, onBack, onRun, onColor, onFailure, configReason, opReason }: {
  row: PageProperty
  ops: BaseOps
  /** A opção aberta (o painel dela), ou null (a lista). */
  option: string | null
  onOpen: (name: string | null) => void
  /** Volta ao menu principal. */
  onBack: () => void
  /** Renomear e excluir: a prévia e a confirmação do menu. */
  onRun: (op: PropertyOp, title: string) => void
  /** Mostra a cor nova na página já (com a personalizada, quando há); devolve como desfazê-la. */
  onColor: (name: string, color: ChipColor, custom?: CustomColor) => () => void
  /** Falha que chega depois de o painel sumir (o menu fechou). */
  onFailure: (errorKey: string) => void
  /** Por que criar, reordenar e trocar a cor não podem agora, ou null. */
  configReason: string | null
  /** Por que renomear e excluir uma opção não podem agora, ou null. */
  opReason: string | null
}) {
  const { t } = useI18n()
  const [draft, setDraft] = useState('')
  const [draftError, setDraftError] = useState<string | null>(null)
  // A mudança de configuração que grava agora: as outras esperam (a versão do arquivo muda a cada
  // uma, e duas ao mesmo tempo dariam conflito).
  const [busy, setBusyState] = useState(false)
  const busyRef = useRef(false)
  const setBusy = (b: boolean) => {
    busyRef.current = b
    setBusyState(b)
  }
  const [orderLocal, setOrderLocal] = useState<string[] | null>(null)
  const [pending, setPending] = useState<ReadonlyMap<string, Look>>(() => new Map())
  // O seletor da cor personalizada, aberto no lugar do painel da opção. Ao fechar, o foco volta ao
  // botão que o abriu.
  const [picking, setPicking] = useState(false)
  const customRef = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)
  useEffect(() => {
    if (picking || !refocus.current) return
    refocus.current = false
    customRef.current?.focus()
  }, [picking])
  const closePicker = () => {
    refocus.current = true
    setPicking(false)
  }
  const [error, setError] = useState<string | null>(null)
  const [live, setLive] = useState({ text: '', moved: false })
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const whyId = useId()
  const problemId = useId()
  const hintId = useId()
  const colorsWhyId = useId()

  // O nome no painel da opção: o da opção aberta, de novo a cada opção.
  const [seenOption, setSeenOption] = useState(option)
  const [nameDraft, setNameDraft] = useState(option ?? '')
  const [nameError, setNameError] = useState<string | null>(null)
  if (seenOption !== option) {
    setSeenOption(option)
    setNameDraft(option ?? '')
    setNameError(null)
    setPicking(false)
  }

  const list = optionsOf(ops.config, row.key)
  const names = list.map(o => o.name)
  const shown = orderLocal
    ? orderLocal.flatMap(n => list.filter(o => o.name === n).slice(0, 1))
    : list
  const colors = optionColors(list)
  // A cor que a opção mostra: a que grava agora, senão a do arquivo (a personalizada só válida, e
  // sempre junto da com nome), senão a do hash.
  const lookOf = (o: OptionItem): Look => {
    const local = pending.get(nfc(o.name))
    if (local) return local
    const custom = validCustom(o.custom)
    const color = chipColor(row.key, o.name, colors)
    return custom ? { color, custom } : { color }
  }
  const configOff = configReason !== null || busy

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
      if (prevDrag.id === null) setError(null)
    } else if (prevDrag.id !== null && !live.moved) {
      const n = ids.indexOf(prevDrag.id) + 1
      if (n > 0) setLive({ text: t('propertyOps.options.cancelled', { name: prevDrag.id.slice(ID_PREFIX.length), n }), moved: false })
    }
  }

  // Soltou a opção noutro lugar: a ordem nova vale na tela já e vai inteira para o servidor. Uma
  // falha põe a de antes de volta, diz por quê e relê a configuração (a lista pode ter mudado).
  function onMove(from: number, to: number) {
    if (configReason !== null || busyRef.current) return
    const before = shown.map(o => o.name)
    const next = movedNames(before, from, to)
    setLive({ text: t('propertyOps.options.moved', { name: before[from], n: to + 1, total: before.length }), moved: true })
    setOrderLocal(next)
    setError(null)
    setBusy(true)
    void (async () => {
      const fail = await ops.changeConfig({ kind: 'order-options', key: row.key, names: next })
      if (!mounted.current) {
        if (fail) onFailure(fail.errorKey)
        return
      }
      setBusy(false)
      setOrderLocal(null)
      if (!fail) return
      setError(t('propertyOps.options.orderFailed', { reason: failureText(t, fail, true) }))
      void ops.loadConfig()
    })()
  }

  async function create() {
    if (configReason !== null || busyRef.current) return
    const problem = optionNameProblem(draft, names)
    if (problem) {
      setDraftError(t('propertyOps.options.problem.' + problem))
      return
    }
    setDraftError(null)
    setError(null)
    setBusy(true)
    const fail = await ops.changeConfig({ kind: 'create-option', key: row.key, name: nfc(draft.trim()) })
    if (!mounted.current) {
      if (fail) onFailure(fail.errorKey)
      return
    }
    setBusy(false)
    if (fail) setDraftError(failureText(t, fail, true))
    else setDraft('')
  }

  // A cor nova vale na página e no painel já. A cor com nome já escolhida não grava nada; a do
  // hash, numa opção sem cor escolhida, grava (passa a ser a escolhida); e numa opção com cor
  // personalizada qualquer cor com nome grava, mesmo a que ela já tinha junto (tira a personalizada).
  function pickColor(o: OptionItem, color: ChipColor) {
    if (configReason !== null || busyRef.current) return
    const local = pending.get(nfc(o.name))
    const custom = local ? local.custom : validCustom(o.custom)
    if (!custom && color === (local ? local.color : o.color)) return
    void applyColor(o, { color }, { kind: 'color-option', key: row.key, name: o.name, color })
  }

  // A cor personalizada do seletor: o arquivo grava junto a cor com nome mais próxima (o servidor a
  // calcula; a tela, a mesma). A mesma de antes não grava nada.
  function pickCustom(o: OptionItem, c: CustomColor) {
    closePicker()
    if (configReason !== null || busyRef.current) return
    const now = lookOf(o).custom
    if (now && now.hex === c.hex && now.opacity === c.opacity) return
    void applyColor(
      o, { color: nearestChipColor(c.hex), custom: c },
      { kind: 'color-option', key: row.key, name: o.name, custom: c },
    )
  }

  async function applyColor(o: OptionItem, look: Look, change: ConfigChange) {
    const n = nfc(o.name)
    setPending(m => new Map(m).set(n, look))
    setError(null)
    setBusy(true)
    const undo = onColor(o.name, look.color, look.custom)
    const fail = await ops.changeConfig(change)
    if (fail) undo()
    if (!mounted.current) {
      if (fail) onFailure(fail.errorKey)
      return
    }
    setBusy(false)
    setPending(m => {
      if (m.get(n) !== look) return m
      const next = new Map(m)
      next.delete(n)
      return next
    })
    if (fail) setError(t('propertyOps.options.colorFailed', { reason: failureText(t, fail, true) }))
  }

  function rename(current: string) {
    if (opReason !== null) return
    const problem = optionNameProblem(nameDraft, names, current)
    if (problem === 'same') {
      onOpen(null)
      return
    }
    if (problem) {
      setNameError(t('propertyOps.options.problem.' + problem))
      return
    }
    const to = nfc(nameDraft.trim())
    onRun(
      { kind: 'rename-option', key: row.key, option: current, to },
      t('propertyOps.confirm.renameOption', { option: current, to }),
    )
  }

  // Esquerda e direita andam pelas cores sem marcar (marcar grava; uma gravação por tecla seria
  // demais); Enter, Espaço e o clique marcam. Para cima e para baixo são do menu.
  function colorKey(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
    e.preventDefault()
    const all = Array.from(e.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])
    const i = all.indexOf(e.currentTarget)
    all[(i + (e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length]?.focus()
  }

  const errorLine = error ? <p className="vault-prop-error vault-prop-option-error" role="alert">{error}</p> : null
  const item = option === null ? undefined
    : list.find(o => o.name === option) ?? list.find(o => nfc(o.name) === nfc(option))

  if (item && picking) {
    const look = lookOf(item)
    // O seletor parte da cor personalizada da opção, ou da cor pura da cor com nome que ela mostra
    // (cinza no lugar de `default`, que não tem cor pura), na opacidade inicial.
    const initial = look.custom
      ?? { hex: CHIP_PURE[look.color === 'default' ? 'gray' : look.color], opacity: DEFAULT_CUSTOM_OPACITY }
    return (
      <div className="vault-prop-option-panel">
        <ColorPicker
          name={item.name} initial={initial} disabled={configOff}
          describedBy={configReason !== null ? colorsWhyId : undefined}
          onSave={c => pickCustom(item, c)} onCancel={closePicker}
        />
        {configReason !== null ? <span id={colorsWhyId} className="vault-prop-keymenu-why vault-prop-option-colors-why">{configReason}</span> : null}
      </div>
    )
  }

  if (item) {
    const look = lookOf(item)
    // Com a cor personalizada, nenhuma cor com nome fica marcada; a primeira recebe o Tab.
    const checked = look.custom ? null : look.color
    const tabbable = checked ?? CHIP_COLORS[0]
    return (
      <div className="vault-prop-option-panel" role="group" aria-label={t('propertyOps.option.label', { name: item.name })}>
        <input
          className="vault-prop-keymenu-field vault-prop-option-name"
          aria-label={t('propertyOps.option.name')}
          value={nameDraft}
          readOnly={opReason !== null}
          aria-disabled={opReason !== null ? 'true' : undefined}
          aria-invalid={nameError !== null ? 'true' : undefined}
          aria-describedby={opReason !== null ? whyId : nameError !== null ? problemId : undefined}
          onChange={e => {
            setNameDraft(e.target.value)
            setNameError(null)
          }}
          onKeyDown={e => {
            if (e.key !== 'Enter') return
            e.preventDefault()
            rename(item.name)
          }}
        />
        {opReason !== null ? <span id={whyId} className="vault-prop-keymenu-why">{opReason}</span> : null}
        {nameError !== null ? <p id={problemId} className="vault-prop-error vault-prop-option-problem" role="alert">{nameError}</p> : null}
        <span className="vault-prop-option-label" aria-hidden="true">{t('propertyOps.option.color')}</span>
        <div className="vault-prop-option-colors" role="radiogroup" aria-label={t('propertyOps.option.color')}>
          {CHIP_COLORS.map(c => (
            <button
              key={c} type="button" role="radio" className="vault-prop-option-color"
              aria-checked={c === checked} tabIndex={c === tabbable ? 0 : -1}
              aria-disabled={configOff ? 'true' : undefined}
              onClick={() => pickColor(item, c)}
              onKeyDown={colorKey}
            >
              <span className="vault-prop-chip" data-color={c}>{t('propertyOps.color.' + c)}</span>
            </button>
          ))}
        </div>
        <button
          ref={customRef} type="button" className="vault-prop-keymenu-item has-sub vault-prop-option-custom"
          aria-disabled={configOff ? 'true' : undefined}
          aria-describedby={configReason !== null ? colorsWhyId : undefined}
          onClick={() => {
            if (!configOff) setPicking(true)
          }}
        >
          {t('propertyOps.picker.open')}
          {look.custom ? <OptionChip look={look}>{t('propertyOps.color.custom')}</OptionChip> : null}
        </button>
        {configReason !== null ? <span id={colorsWhyId} className="vault-prop-keymenu-why vault-prop-option-colors-why">{configReason}</span> : null}
        {errorLine}
        <PanelButton
          label={t('propertyOps.option.delete')} reason={opReason} className="is-danger"
          onSelect={() => onRun(
            { kind: 'delete-option', key: row.key, option: item.name },
            t('propertyOps.confirm.deleteOption', { option: item.name, key: row.key }),
          )}
        />
        <PanelButton label={t('propertyOps.menu.back')} onSelect={() => onOpen(null)} className="is-back" />
      </div>
    )
  }

  let rows: ReactNode
  if (shown.length === 0) {
    rows = <p className="vault-prop-keymenu-status">{t('propertyOps.options.empty')}</p>
  } else {
    rows = (
      <ul className="vault-prop-option-list" data-reorder-list="" aria-label={t('propertyOps.options.label', { key: row.key })}>
        {shown.map(o => {
          const id = ID_PREFIX + o.name
          let mark = ''
          if (reorder.dragging === id) mark = ' is-drag-source'
          else if (reorder.dragging !== null && reorder.over !== null && ids[reorder.over] === id) {
            mark = reorder.over > ids.indexOf(reorder.dragging) ? ' is-drop-after' : ' is-drop-before'
          }
          const label = t('propertyOps.options.handle', { name: o.name })
          return (
            <li key={id} className={'vault-prop-option' + mark} data-reorder-id={id}>
              <button
                type="button" className="vault-prop-option-handle" aria-label={label} aria-describedby={hintId}
                aria-disabled={configOff ? 'true' : undefined} title={configReason ?? label}
                {...(configOff ? {} : reorder.handleProps(id))}
              >
                {handleIcon}
              </button>
              <button
                type="button" className="vault-prop-keymenu-item vault-prop-option-open has-sub" data-option={o.name}
                onClick={() => onOpen(o.name)}
              >
                <OptionChip look={lookOf(o)}>{o.name}</OptionChip>
                {o.declared ? null : <span className="vault-prop-keymenu-why">{t('propertyOps.options.undeclared')}</span>}
              </button>
            </li>
          )
        })}
      </ul>
    )
  }

  return (
    <div className="vault-prop-options">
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
      {errorLine}
      <span id={hintId} className="vault-prop-sr">{t('propertyOps.options.hint')}</span>
      <div className="vault-prop-sr vault-prop-option-live" aria-live="assertive" aria-atomic="true">{live.text}</div>
      <PanelButton label={t('propertyOps.menu.back')} onSelect={onBack} className="is-back" />
    </div>
  )
}
