'use client'

// O seletor da cor personalizada de uma opção, no painel dela: o seletor nativo, o hex (com ou sem
// `#`), a opacidade de 0 a 100 e a prévia nos dois temas lado a lado. Salvar devolve
// `{ hex, opacity }` já validado (hex `#rrggbb` minúsculo, opacidade inteira); um hex inválido não
// sai daqui. As cores da prévia vão por objeto de estilo do React, calculadas por
// `customChipVars`: nada do que se digita entra num style.

import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import { DARK_BG, LIGHT_BG, customChipVars, readableText, type CustomColor } from '@/lib/custom-color'

const HEX_INPUT = /^#?([0-9a-fA-F]{6})$/

/** O hex digitado (com ou sem `#`, espaços nas pontas ignorados) como `#rrggbb` minúsculo, ou null. */
export function parseHexInput(text: string): string | null {
  const m = HEX_INPUT.exec(text.trim())
  return m ? '#' + m[1].toLowerCase() : null
}

// As setas de cima e de baixo são do menu, que anda pelos campos com elas; na faixa elas ficam
// com o controle (mudam a opacidade), sem impedir o padrão. O seletor nativo não as usa: lá são do
// menu, como no campo hex.
function keepArrows(e: KeyboardEvent<HTMLInputElement>) {
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') e.stopPropagation()
}

export function ColorPicker({ name, initial, onSave, onCancel, disabled = false, describedBy }: {
  /** O nome da opção, mostrado na prévia (como texto). */
  name: string
  initial: CustomColor
  onSave: (c: CustomColor) => void
  onCancel: () => void
  /** Salvar não pode agora (o motivo é do painel). */
  disabled?: boolean
  /** O id do motivo que o painel mostra, citado pelo Salvar desligado. */
  describedBy?: string
}) {
  const { t } = useI18n()
  const start = parseHexInput(initial.hex) ?? '#000000'
  // `hex` é a última cor válida (a da prévia e do seletor nativo); `text`, o que está no campo.
  const [hex, setHex] = useState(start)
  const [text, setText] = useState(start)
  const [opacity, setOpacity] = useState(initial.opacity)
  const [invalid, setInvalid] = useState(false)
  const rangeId = useId()
  const errorId = useId()
  // Ao abrir, o foco vai para o campo hex (o primeiro campo do menu que as setas alcançam).
  const hexRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    hexRef.current?.focus()
  }, [])

  function save() {
    if (disabled) return
    const h = parseHexInput(text)
    if (!h) {
      setInvalid(true)
      return
    }
    onSave({ hex: h, opacity })
  }

  const vars = customChipVars(hex, opacity)
  const preview = (theme: 'light' | 'dark') => {
    const bg = theme === 'light' ? LIGHT_BG : DARK_BG
    const fill = vars?.[theme === 'light' ? '--chip-bg-light' : '--chip-bg-dark']
    const ink = vars?.[theme === 'light' ? '--chip-text-light' : '--chip-text-dark']
    // As quatro variáveis com as cores deste tema: a caixa mostra o mesmo em qualquer tema da página.
    const chipStyle = fill && ink
      ? { '--chip-bg-light': fill, '--chip-text-light': ink, '--chip-bg-dark': fill, '--chip-text-dark': ink }
      : undefined
    return (
      <div className="vault-prop-picker-preview" data-theme={theme} style={{ background: bg, color: readableText(bg) }}>
        <span className="vault-prop-picker-theme">{t('propertyOps.picker.' + theme)}</span>
        <span className="vault-prop-chip" data-color="custom" style={chipStyle as CSSProperties | undefined}>{name}</span>
      </div>
    )
  }

  return (
    <div
      className="vault-prop-picker" role="group" aria-label={t('propertyOps.picker.label', { name })}
      onKeyDown={e => {
        if (e.key !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        onCancel()
      }}
    >
      <span className="vault-prop-option-label" aria-hidden="true">{t('propertyOps.picker.title')}</span>
      <div className="vault-prop-picker-row">
        <input
          type="color" className="vault-prop-picker-native" aria-label={t('propertyOps.picker.native')}
          value={hex}
          onChange={e => {
            const h = parseHexInput(e.target.value)
            if (!h) return
            setHex(h)
            setText(h)
            setInvalid(false)
          }}
        />
        <input
          ref={hexRef} className="vault-prop-keymenu-field vault-prop-picker-hex" aria-label={t('propertyOps.picker.hex')}
          value={text} spellCheck={false} autoComplete="off"
          aria-invalid={invalid ? 'true' : undefined}
          aria-describedby={invalid ? errorId : undefined}
          onChange={e => {
            setText(e.target.value)
            setInvalid(false)
            const h = parseHexInput(e.target.value)
            if (h) setHex(h)
          }}
          onKeyDown={e => {
            if (e.key !== 'Enter') return
            e.preventDefault()
            save()
          }}
        />
      </div>
      {invalid ? <p id={errorId} className="vault-prop-error vault-prop-option-problem" role="alert">{t('propertyOps.picker.invalid')}</p> : null}
      <div className="vault-prop-picker-row">
        <label className="vault-prop-picker-opacity-label" htmlFor={rangeId}>{t('propertyOps.picker.opacity')}</label>
        <input
          id={rangeId} type="range" className="vault-prop-picker-opacity" min={0} max={100} step={1}
          value={opacity} aria-valuetext={`${opacity}%`}
          onKeyDown={keepArrows}
          onChange={e => {
            const n = Number(e.target.value)
            if (Number.isInteger(n) && n >= 0 && n <= 100) setOpacity(n)
          }}
        />
        <output htmlFor={rangeId} className="vault-prop-picker-value">{opacity}%</output>
      </div>
      <div className="vault-prop-picker-previews">
        {preview('light')}
        {preview('dark')}
      </div>
      <div className="vault-prop-picker-actions">
        <button
          type="button" className="vault-prop-keymenu-item vault-prop-picker-save"
          aria-disabled={disabled ? 'true' : undefined}
          aria-describedby={disabled ? describedBy : undefined}
          onClick={save}
        >
          {t('propertyOps.picker.save')}
        </button>
        <button type="button" className="vault-prop-keymenu-item vault-prop-picker-cancel" onClick={onCancel}>
          {t('propertyOps.picker.cancel')}
        </button>
      </div>
    </div>
  )
}
