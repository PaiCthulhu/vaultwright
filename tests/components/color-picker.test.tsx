// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup, fireEvent } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))

import { I18nProvider } from '@/components/i18n/I18nProvider'
import { ColorPicker } from '@/components/viewer/ColorPicker'
import { customChipVars } from '@/lib/custom-color'

afterEach(cleanup)

function setup(initial = { hex: '#79c384', opacity: 41 }, disabled = false) {
  const onSave = vi.fn()
  const onCancel = vi.fn()
  // O menu ouve as teclas num ancestral, pelo onKeyDown do React.
  const menuKey = vi.fn()
  const r = render(
    <I18nProvider locale="pt-BR">
      <div onKeyDown={e => menuKey(e.key)}>
        <ColorPicker name="done" initial={initial} onSave={onSave} onCancel={onCancel} disabled={disabled} />
      </div>
    </I18nProvider>,
  )
  const el = r.container
  const q = <T extends Element>(sel: string) => el.querySelector<T>(sel)!
  return {
    el, onSave, onCancel, menuKey,
    native: q<HTMLInputElement>('input[type="color"]'),
    hex: q<HTMLInputElement>('input.vault-prop-picker-hex'),
    range: q<HTMLInputElement>('input[type="range"]'),
    output: q<HTMLOutputElement>('output'),
    save: Array.from(el.querySelectorAll('button')).find(b => b.textContent === 'Salvar')!,
    cancel: Array.from(el.querySelectorAll('button')).find(b => b.textContent === 'Cancelar')!,
    preview: (theme: 'light' | 'dark') =>
      q<HTMLElement>(`.vault-prop-picker-preview[data-theme="${theme}"] .vault-prop-chip[data-color="custom"]`),
  }
}

function styleVars(chip: HTMLElement): Record<string, string> {
  return Object.fromEntries(
    ['--chip-bg-light', '--chip-text-light', '--chip-bg-dark', '--chip-text-dark'].map(k => [k, chip.style.getPropertyValue(k)]),
  )
}

describe('ColorPicker', () => {
  it('começa no valor inicial: seletor nativo, hex, opacidade à vista', () => {
    const s = setup({ hex: '#22aa55', opacity: 60 })
    expect(s.native.value).toBe('#22aa55')
    expect(s.hex.value).toBe('#22aa55')
    expect(s.range.value).toBe('60')
    expect(s.range.min).toBe('0')
    expect(s.range.max).toBe('100')
    expect(s.output.textContent).toBe('60%')
  })

  it('Salvar devolve o hex minúsculo com # e a opacidade inteira', () => {
    const s = setup()
    fireEvent.change(s.hex, { target: { value: '22AA55' } })
    fireEvent.change(s.range, { target: { value: '73' } })
    expect(s.output.textContent).toBe('73%')
    fireEvent.click(s.save)
    expect(s.onSave).toHaveBeenCalledWith({ hex: '#22aa55', opacity: 73 })
  })

  it('o seletor nativo muda o hex e a prévia', () => {
    const s = setup()
    fireEvent.change(s.native, { target: { value: '#123456' } })
    expect(s.hex.value).toBe('#123456')
    fireEvent.click(s.save)
    expect(s.onSave).toHaveBeenCalledWith({ hex: '#123456', opacity: 41 })
  })

  it('aceita o hex sem # e com # e com maiúsculas; Enter no campo salva', () => {
    const s = setup()
    fireEvent.change(s.hex, { target: { value: '#ABCDEF' } })
    expect(s.native.value).toBe('#abcdef')
    fireEvent.keyDown(s.hex, { key: 'Enter' })
    expect(s.onSave).toHaveBeenCalledWith({ hex: '#abcdef', opacity: 41 })
  })

  it('hex inválido: alerta, não salva, e a prévia fica na última cor válida', () => {
    const s = setup({ hex: '#22aa55', opacity: 60 })
    for (const bad of ['', '#12345', '1234567', 'ggg000', 'red', '#22aa55;x', 'url(x)']) {
      fireEvent.change(s.hex, { target: { value: bad } })
      fireEvent.click(s.save)
      expect(s.el.querySelector('[role="alert"]')?.textContent).toBe('Hex inválido: use 6 dígitos, como #22aa55')
      expect(s.hex.getAttribute('aria-invalid')).toBe('true')
      fireEvent.keyDown(s.hex, { key: 'Enter' })
    }
    expect(s.onSave).not.toHaveBeenCalled()
    expect(s.native.value).toBe('#22aa55')
    expect(styleVars(s.preview('light'))['--chip-bg-light']).toBe(customChipVars('#22aa55', 60)!['--chip-bg-light'])
    // Corrigir o campo tira o alerta.
    fireEvent.change(s.hex, { target: { value: '0a0b0c' } })
    expect(s.el.querySelector('[role="alert"]')).toBeNull()
    expect(s.hex.getAttribute('aria-invalid')).toBeNull()
  })

  it('prévia nos dois temas lado a lado, cada uma com as cores do seu tema', () => {
    const s = setup({ hex: '#22aa55', opacity: 60 })
    const vars = customChipVars('#22aa55', 60)!
    const light = styleVars(s.preview('light'))
    const dark = styleVars(s.preview('dark'))
    // A caixa clara mostra as cores do tema claro nos dois temas da página, e a escura as do escuro.
    expect(light).toEqual({
      '--chip-bg-light': vars['--chip-bg-light'], '--chip-text-light': vars['--chip-text-light'],
      '--chip-bg-dark': vars['--chip-bg-light'], '--chip-text-dark': vars['--chip-text-light'],
    })
    expect(dark).toEqual({
      '--chip-bg-light': vars['--chip-bg-dark'], '--chip-text-light': vars['--chip-text-dark'],
      '--chip-bg-dark': vars['--chip-bg-dark'], '--chip-text-dark': vars['--chip-text-dark'],
    })
    expect(s.preview('light').textContent).toBe('done')
    // A prévia acompanha a opacidade.
    fireEvent.change(s.range, { target: { value: '100' } })
    expect(styleVars(s.preview('light'))['--chip-bg-light']).toBe('#22aa55')
  })

  it('Cancelar chama onCancel e não salva; Esc no seletor também, sem fechar o menu', () => {
    const s = setup()
    fireEvent.click(s.cancel)
    expect(s.onCancel).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(s.range, { key: 'Escape' })
    expect(s.onCancel).toHaveBeenCalledTimes(2)
    expect(s.menuKey).not.toHaveBeenCalled()
    expect(s.onSave).not.toHaveBeenCalled()
  })

  it('as setas na faixa de opacidade não chegam ao menu (nem são impedidas)', () => {
    const s = setup()
    for (const key of ['ArrowUp', 'ArrowDown']) {
      // fireEvent devolve false quando alguém chamou preventDefault: a faixa precisa do padrão.
      expect(fireEvent.keyDown(s.range, { key })).toBe(true)
    }
    expect(s.menuKey).not.toHaveBeenCalled()
    // No seletor nativo (que não usa as setas de cima e de baixo) e no campo hex, as setas são do
    // menu, como nos outros campos dele.
    fireEvent.keyDown(s.native, { key: 'ArrowDown' })
    fireEvent.keyDown(s.hex, { key: 'ArrowUp' })
    expect(s.menuKey.mock.calls).toEqual([['ArrowDown'], ['ArrowUp']])
  })

  it('o Salvar desligado cita o motivo que o painel mostra', () => {
    render(
      <I18nProvider locale="pt-BR">
        <span id="motivo">Há uma operação em andamento neste vault</span>
        <ColorPicker name="done" initial={{ hex: '#79c384', opacity: 41 }} onSave={vi.fn()} onCancel={vi.fn()} disabled describedBy="motivo" />
      </I18nProvider>,
    )
    const save = Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Salvar')!
    expect(save.getAttribute('aria-disabled')).toBe('true')
    expect(save.getAttribute('aria-describedby')).toBe('motivo')
  })

  it('desligado: Salvar fica aria-disabled e não salva', () => {
    const s = setup(undefined, true)
    expect(s.save.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(s.save)
    fireEvent.keyDown(s.hex, { key: 'Enter' })
    expect(s.onSave).not.toHaveBeenCalled()
  })
})
