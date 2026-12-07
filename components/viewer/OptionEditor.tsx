'use client'

// A edição de uma opção de seleção, dentro de `OptionPopover`, por cima da lista de opções (no menu
// da propriedade e no seletor de valor de uma nota): o nome (Enter renomeia), Excluir e as cores em
// lista, cada uma com a amostra, o nome e o ✓ na atual, na ordem do Notion, e "Cor personalizada…"
// no fim, que abre o seletor no lugar das cores. A cor grava na hora e a edição continua aberta
// (`useOptionEdits`); renomear e excluir mudam as notas e passam pela prévia e pela confirmação
// aqui dentro (`useOpFlow`). A edição trata as próprias teclas: cima e baixo andam pelos controles
// dela, esquerda e direita andam pelas cores. Nomes de opção entram sempre como texto, e a cor
// personalizada só por objeto de estilo, calculada de valores validados.

import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { PageProperty } from '@/builder/types'
import type { OptionItem } from '@/lib/property-config'
import { PROPERTY_COLORS, type ChipColor } from '@/lib/property-color'
import { CHIP_PURE, DEFAULT_CUSTOM_OPACITY, customChipVars, type CustomColor } from '@/lib/custom-color'
import { optionNameProblem } from '@/lib/property-options'
import { arrowFocus } from '@/lib/menu-dom'
import { truncatedTitle } from '@/lib/truncated-title'
import { nfc } from '@/lib/nfc'
import { MenuIcon } from '@/components/viewer/MenuIcon'
import { OpConfirm, opFlowSpec, useOpFlow, type BaseOps } from '@/components/viewer/PropertyOperation'
import { ColorPicker } from '@/components/viewer/ColorPicker'
import type { Look, OptionEdits } from '@/components/viewer/useOptionEdits'

/** As cores na ordem do Notion: Padrão primeiro. */
const COLOR_ORDER: readonly ChipColor[] = ['default', ...PROPERTY_COLORS]

// O que as setas de cima e de baixo alcançam: os campos, os itens e, das cores, só a que recebe o Tab.
const NAV = 'input.vault-prop-keymenu-field, input.vault-prop-picker-native, .vault-prop-keymenu-item, [role="radio"][tabindex="0"]'

/**
 * O chip de uma opção na cor dela; a personalizada vai só como variáveis calculadas, num objeto. Com
 * `fitTitle` (o CSS o corta numa linha só), o nome inteiro vai para o `title` no hover, só quando está
 * cortado, como os chips do seletor de valor.
 */
export function OptionChip({ look, className, fitTitle, children }: {
  look: Look; className?: string; fitTitle?: boolean; children: ReactNode
}) {
  const vars = look.custom ? customChipVars(look.custom.hex, look.custom.opacity) : null
  return (
    <span
      className={'vault-prop-chip' + (className ? ' ' + className : '')}
      data-color={vars ? 'custom' : look.color}
      style={(vars ?? undefined) as CSSProperties | undefined}
      onMouseEnter={fitTitle ? e => truncatedTitle(e.currentTarget) : undefined}
    >
      {children}
    </span>
  )
}

export function OptionEditor({ row, ops, item, edits, opReason, configReason, onDone, onStarted, onClose }: {
  row: PageProperty
  ops: BaseOps
  item: OptionItem
  edits: OptionEdits
  /** Por que renomear e excluir não podem agora, ou null. */
  opReason: string | null
  /** Por que trocar a cor não pode agora, ou null. */
  configReason: string | null
  /** Renomear ou excluir começou (a confirmação saiu) com esta edição ainda aberta: fecha a edição. */
  onDone: () => void
  /**
   * Renomear ou excluir começou. Chamado sempre, mesmo quando a edição já fechou ou trocou de
   * opção enquanto o início respondia (Esc, outra linha depois do Confirmar): quem a abriu fecha o
   * que estiver em volta (a lista, o menu).
   */
  onStarted: () => void
  /** Fecha a edição sem operação (Enter com o mesmo nome). */
  onClose: () => void
}) {
  const { t } = useI18n()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  // Um início que responde depois de a edição sumir (outra opção abriu) não fecha a que está aberta,
  // mas a operação começou do mesmo jeito: quem abriu a edição fica sabendo.
  const { flow, ask, confirm, cancel } = useOpFlow(ops, () => {
    if (mounted.current) onDone()
    onStarted()
  })

  const [nameDraft, setNameDraft] = useState(item.name)
  const [nameError, setNameError] = useState<string | null>(null)
  // O seletor da cor personalizada, aberto no lugar das cores. Ao fechar, o foco volta ao botão.
  const [picking, setPicking] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const deleteRef = useRef<HTMLButtonElement>(null)
  const customRef = useRef<HTMLButtonElement>(null)
  const refocusCustom = useRef(false)
  useEffect(() => {
    if (picking || !refocusCustom.current) return
    refocusCustom.current = false
    customRef.current?.focus()
  }, [picking])
  const closePicker = () => {
    refocusCustom.current = true
    setPicking(false)
  }
  const whyId = useId()
  const problemId = useId()
  const colorsWhyId = useId()
  // O motivo das cores, quando é o mesmo do nome (uma operação rodando), já está escrito embaixo do
  // nome: aparece uma vez, e as cores citam aquele.
  const colorsWhyShown = configReason !== null && configReason !== opReason
  const colorsWhy = configReason === null ? undefined : colorsWhyShown ? colorsWhyId : whyId

  // Ao abrir, o foco vai para o nome, já selecionado; na confirmação, para o Cancelar; de volta da
  // confirmação, para quem a pediu (o nome ou o Excluir).
  const origin = useRef<'name' | 'delete'>('name')
  const showing = flow ? 'confirm:' + flow.phase : 'edit'
  useEffect(() => {
    if (showing !== 'edit') {
      rootRef.current?.querySelector<HTMLElement>('.vault-prop-op-actions .vault-prop-btn:not(.is-primary)')?.focus()
      return
    }
    if (origin.current === 'delete') {
      deleteRef.current?.focus()
      return
    }
    nameRef.current?.focus()
    nameRef.current?.select()
  }, [showing])

  function rename() {
    if (opReason !== null) return
    const problem = optionNameProblem(nameDraft, edits.list.map(o => o.name), item.name)
    if (problem === 'same') {
      onClose()
      return
    }
    if (problem) {
      setNameError(t('propertyOps.options.problem.' + problem))
      return
    }
    const to = nfc(nameDraft.trim())
    origin.current = 'name'
    void ask(opFlowSpec(
      ops, { kind: 'rename-option', key: row.key, option: item.name, to },
      t('propertyOps.confirm.renameOption', { option: item.name, to }),
    ))
  }

  function remove() {
    if (opReason !== null) return
    origin.current = 'delete'
    void ask(opFlowSpec(
      ops, { kind: 'delete-option', key: row.key, option: item.name },
      t('propertyOps.confirm.deleteOption', { option: item.name, key: row.key }),
    ))
  }

  function pickCustom(c: CustomColor) {
    closePicker()
    edits.pickCustom(item, c)
  }

  // Esquerda e direita andam pelas cores sem marcar (marcar grava; uma gravação por tecla seria
  // demais); Enter, Espaço e o clique marcam. Cima e baixo são da edição.
  function colorKey(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
    e.preventDefault()
    const all = Array.from(e.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])
    const i = all.indexOf(e.currentTarget)
    all[(i + (e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length]?.focus()
  }

  // Cima e baixo andam pelos controles da edição, dando a volta; na confirmação, não.
  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || e.defaultPrevented || flow || !rootRef.current) return
    if (arrowFocus(rootRef.current, NAV, e.key === 'ArrowDown')) e.preventDefault()
  }

  const look = edits.lookOf(item)
  const blocked = opReason !== null
  let colors: ReactNode
  if (picking) {
    // O seletor parte da cor personalizada da opção, ou da cor pura da cor com nome que ela mostra
    // (cinza no lugar de `default`, que não tem cor pura), na opacidade inicial.
    const initial = look.custom
      ?? { hex: CHIP_PURE[look.color === 'default' ? 'gray' : look.color], opacity: DEFAULT_CUSTOM_OPACITY }
    colors = (
      <ColorPicker
        name={item.name} initial={initial} disabled={edits.configOff}
        describedBy={colorsWhy}
        onSave={pickCustom} onCancel={closePicker}
      />
    )
  } else {
    // Com a cor personalizada, nenhuma cor com nome fica marcada; a primeira recebe o Tab.
    const checked = look.custom ? null : look.color
    const tabbable = checked ?? COLOR_ORDER[0]
    colors = (
      <>
        <span className="vault-prop-option-label" aria-hidden="true">{t('propertyOps.option.colors')}</span>
        <div
          className="vault-prop-optcolors" role="radiogroup" aria-label={t('propertyOps.option.color')}
          aria-describedby={colorsWhy}
        >
          {COLOR_ORDER.map(c => (
            <button
              key={c} type="button" role="radio" className="vault-prop-optcolor"
              aria-checked={c === checked} tabIndex={c === tabbable ? 0 : -1}
              aria-disabled={edits.configOff ? 'true' : undefined}
              onClick={() => edits.pickColor(item, c)}
              onKeyDown={colorKey}
            >
              <span className="vault-prop-swatch" data-color={c} aria-hidden="true" />
              <span className="vault-prop-optcolor-name">{t('propertyOps.color.' + c)}</span>
              <span className="vault-prop-optcolor-check" aria-hidden="true" />
            </button>
          ))}
        </div>
        <button
          ref={customRef} type="button" className="vault-prop-keymenu-item has-sub vault-prop-option-custom"
          aria-disabled={edits.configOff ? 'true' : undefined}
          aria-describedby={colorsWhy}
          onClick={() => {
            if (!edits.configOff) setPicking(true)
          }}
        >
          <span className="vault-prop-keymenu-text">
            <span className="vault-prop-keymenu-label">{t('propertyOps.picker.open')}</span>
          </span>
          {look.custom ? <OptionChip look={look}>{t('propertyOps.color.custom')}</OptionChip> : null}
          <MenuIcon name="chevron" />
        </button>
      </>
    )
  }

  return (
    <div className="vault-prop-optedit-body" ref={rootRef} onKeyDown={onKey}>
      {flow ? (
        <OpConfirm flow={flow} onConfirm={() => void confirm()} onCancel={cancel} />
      ) : (
        <>
          <input
            ref={nameRef}
            className="vault-prop-keymenu-field vault-prop-option-name"
            aria-label={t('propertyOps.option.name')}
            value={nameDraft}
            readOnly={blocked}
            aria-disabled={blocked ? 'true' : undefined}
            aria-invalid={nameError !== null ? 'true' : undefined}
            aria-describedby={blocked ? whyId : nameError !== null ? problemId : undefined}
            onChange={e => {
              setNameDraft(e.target.value)
              setNameError(null)
            }}
            onKeyDown={e => {
              if (e.key !== 'Enter') return
              e.preventDefault()
              rename()
            }}
          />
          {/* O motivo aparece uma vez, embaixo do nome; o Excluir, apagado, o cita. */}
          {blocked ? <span id={whyId} className="vault-prop-keymenu-why vault-prop-optedit-why">{opReason}</span> : null}
          {nameError !== null ? <p id={problemId} className="vault-prop-error vault-prop-option-problem" role="alert">{nameError}</p> : null}
          <button
            ref={deleteRef} type="button"
            className={'vault-prop-keymenu-item is-danger' + (blocked ? ' is-off' : '')}
            aria-disabled={blocked ? 'true' : undefined}
            aria-describedby={blocked ? whyId : undefined}
            onClick={remove}
          >
            <MenuIcon name="trash" />
            <span className="vault-prop-keymenu-text">
              <span className="vault-prop-keymenu-label">{t('propertyOps.option.delete')}</span>
            </span>
            {blocked ? <MenuIcon name="lock" /> : null}
          </button>
          <div className="vault-prop-keymenu-sep" role="separator" />
          {colors}
          {colorsWhyShown ? <span id={colorsWhyId} className="vault-prop-keymenu-why vault-prop-option-colors-why">{configReason}</span> : null}
          {edits.error ? <p className="vault-prop-error vault-prop-option-error" role="alert">{edits.error}</p> : null}
        </>
      )}
    </div>
  )
}
