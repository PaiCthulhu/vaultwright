'use client'

// As opções de uma propriedade de seleção (única ou múltipla), num painel do menu de propriedades:
// a lista (criar uma, reordenar pela alça, abrir uma) e o painel de uma opção (renomear, a cor e
// excluir). Criar, reordenar e a cor só mexem na configuração da base e gravam na hora; renomear e
// excluir mudam as notas, e passam pela prévia e pela confirmação do menu (`onRun`). Nomes de
// opção entram sempre como texto.

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { PageProperty } from '@/builder/types'
import type { OptionItem } from '@/lib/property-config'
import type { PropertyOp } from '@/lib/property-ops'
import { CHIP_COLORS, chipColor, type ChipColor } from '@/lib/property-color'
import { movedNames, optionColors, optionNameProblem, optionsOf } from '@/lib/property-options'
import { nfc } from '@/lib/nfc'
import { failureText, type BaseOps } from '@/components/viewer/PropertyOperation'
import { useDragReorder } from '@/components/viewer/useDragReorder'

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
  /** Mostra a cor nova na página já; devolve como desfazê-la. */
  onColor: (name: string, color: ChipColor) => () => void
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
  const [pending, setPending] = useState<ReadonlyMap<string, ChipColor>>(() => new Map())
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

  // O nome no painel da opção: o da opção aberta, de novo a cada opção.
  const [seenOption, setSeenOption] = useState(option)
  const [nameDraft, setNameDraft] = useState(option ?? '')
  const [nameError, setNameError] = useState<string | null>(null)
  if (seenOption !== option) {
    setSeenOption(option)
    setNameDraft(option ?? '')
    setNameError(null)
  }

  const list = optionsOf(ops.config, row.key)
  const names = list.map(o => o.name)
  const shown = orderLocal
    ? orderLocal.flatMap(n => list.filter(o => o.name === n).slice(0, 1))
    : list
  const colors = optionColors(list)
  const colorOf = (o: OptionItem): ChipColor => pending.get(nfc(o.name)) ?? chipColor(row.key, o.name, colors)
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

  // A cor nova vale na página e no painel já. A cor já escolhida não grava nada; a do hash, numa
  // opção sem cor escolhida, grava (passa a ser a escolhida).
  async function pickColor(o: OptionItem, color: ChipColor) {
    if (configReason !== null || busyRef.current) return
    const n = nfc(o.name)
    if (color === (pending.get(n) ?? o.color)) return
    setPending(m => new Map(m).set(n, color))
    setError(null)
    setBusy(true)
    const undo = onColor(o.name, color)
    const fail = await ops.changeConfig({ kind: 'color-option', key: row.key, name: o.name, color })
    if (fail) undo()
    if (!mounted.current) {
      if (fail) onFailure(fail.errorKey)
      return
    }
    setBusy(false)
    setPending(m => {
      if (m.get(n) !== color) return m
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

  if (item) {
    const checked = colorOf(item)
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
              aria-checked={c === checked} tabIndex={c === checked ? 0 : -1}
              aria-disabled={configOff ? 'true' : undefined}
              onClick={() => void pickColor(item, c)}
              onKeyDown={colorKey}
            >
              <span className="vault-prop-chip" data-color={c}>{t('propertyOps.color.' + c)}</span>
            </button>
          ))}
        </div>
        {configReason !== null ? <span className="vault-prop-keymenu-why vault-prop-option-colors-why">{configReason}</span> : null}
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
                <span className="vault-prop-chip" data-color={colorOf(o)}>{o.name}</span>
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
