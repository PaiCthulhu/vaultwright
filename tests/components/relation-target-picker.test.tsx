// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup, fireEvent } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))

import { I18nProvider } from '@/components/i18n/I18nProvider'
import { RelationTargetPicker } from '@/components/viewer/RelationTargetPicker'
import type { RelationSetting } from '@/lib/relation-target'

afterEach(cleanup)

const TARGETS = {
  bases: ['World/Places.base', 'Notes/Árvores.base'],
  folders: ['Games', 'Old/Items', 'World', 'World/Items'],
}

function show(over: Partial<React.ComponentProps<typeof RelationTargetPicker>> = {}, locale = 'pt-BR') {
  const onChoose = vi.fn<(s: RelationSetting) => void>()
  const onBack = vi.fn()
  const { container } = render(
    <I18nProvider locale={locale}>
      <RelationTargetPicker targets={TARGETS} value={null} onChoose={onChoose} onBack={onBack} busyReason={null} {...over} />
    </I18nProvider>,
  )
  const input = container.querySelector<HTMLInputElement>('input')!
  const options = () => Array.from(container.querySelectorAll<HTMLElement>('[role="option"]'))
  const active = () => document.getElementById(input.getAttribute('aria-activedescendant') ?? '')?.textContent
  const key = (k: string) => fireEvent.keyDown(input, { key: k })
  const type = (value: string) => fireEvent.change(input, { target: { value } })
  return { container, input, options, active, key, type, onChoose, onBack, limit: container.querySelector<HTMLElement>('[role="switch"]')! }
}

describe('seletor do alvo da relação', () => {
  it('bases primeiro, pastas depois, pelo nome curto; o repetido leva o caminho embaixo', () => {
    const { container, options } = show()
    expect(options().map(o => o.textContent)).toEqual([
      'Places', 'Árvores', 'Games', 'ItemsOld/Items', 'World', 'ItemsWorld/Items',
    ])
    expect([...container.querySelectorAll('[role="group"][aria-labelledby]')].map(g =>
      document.getElementById(g.getAttribute('aria-labelledby')!)?.textContent)).toEqual(['Bases', 'Pastas'])
  })

  it('a busca ignora caixa e acento, e o primeiro resultado fica ativo para o Enter', () => {
    const { options, active, key, type, onChoose } = show()
    type('arv')
    expect(options().map(o => o.textContent)).toEqual(['Árvores'])
    expect(active()).toBe('Árvores')
    key('Enter')
    expect(onChoose).toHaveBeenCalledExactlyOnceWith({ target: 'Notes/Árvores.base' })
  })

  it('o caminho também se busca, com a barra', () => {
    const { options, type } = show()
    type('world/')
    expect(options().map(o => o.textContent)).toEqual(['Places', 'ItemsWorld/Items'])
  })

  it('sem busca, o Enter não escolhe nada; as setas andam e dão a volta', () => {
    const { active, key, onChoose } = show()
    key('Enter')
    expect(onChoose).not.toHaveBeenCalled()
    key('ArrowDown')
    expect(active()).toBe('Places')
    key('ArrowUp')
    expect(active()).toBe('ItemsWorld/Items')
    key('ArrowDown')
    key('ArrowDown')
    key('Enter')
    expect(onChoose).toHaveBeenCalledExactlyOnceWith({ target: 'Notes/Árvores.base' })
  })

  it('o atual vem marcado e ativo, em qualquer grafia', () => {
    const { options, active } = show({ value: { target: 'WORLD/places.base' } })
    expect(options().filter(o => o.getAttribute('aria-selected') === 'true').map(o => o.textContent)).toEqual(['Places'])
    expect(active()).toBe('Places')
  })

  it('"Uma página": sem alvo, vale na escolha; com alvo, muda na hora', () => {
    const a = show()
    expect(a.limit.textContent).toBe('Uma página')
    expect(a.limit.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(a.limit)
    expect(a.limit.getAttribute('aria-checked')).toBe('true')
    expect(a.onChoose).not.toHaveBeenCalled()
    fireEvent.click(a.options()[0])
    expect(a.onChoose).toHaveBeenCalledExactlyOnceWith({ target: 'World/Places.base', limit: 1 })
    cleanup()
    const b = show({ value: { target: 'World', limit: 1 } })
    expect(b.limit.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(b.limit)
    expect(b.onChoose).toHaveBeenCalledExactlyOnceWith({ target: 'World' })
  })

  it('Esc e Voltar voltam; o Esc não passa adiante', () => {
    const outer = vi.fn()
    document.body.addEventListener('keydown', outer)
    const { container, key, onBack } = show()
    key('Escape')
    expect(onBack).toHaveBeenCalledTimes(1)
    fireEvent.click(container.querySelector('.is-back')!)
    expect(onBack).toHaveBeenCalledTimes(2)
    expect(outer).not.toHaveBeenCalled()
    document.body.removeEventListener('keydown', outer)
  })

  it('sem resultado e sem nenhum alvo: diz qual dos dois', () => {
    const a = show()
    a.type('zzz')
    expect(a.container.querySelector('[role="status"]')?.textContent).toBe('Nenhuma base ou pasta com esse nome')
    a.key('Enter')
    expect(a.onChoose).not.toHaveBeenCalled()
    cleanup()
    const b = show({ targets: { bases: [], folders: [] } })
    expect(b.container.querySelector('[role="status"]')?.textContent).toBe('Nenhuma base ou pasta com notas')
  })

  it('com motivo de bloqueio: escrito, citado pelo campo, e nada se escolhe', () => {
    const { container, input, options, key, limit, onChoose } = show({ busyReason: 'Agora não', value: { target: 'World' } })
    expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe('Agora não')
    fireEvent.click(options()[0])
    key('Enter')
    fireEvent.click(limit)
    expect(limit.getAttribute('aria-disabled')).toBe('true')
    expect(onChoose).not.toHaveBeenCalled()
    expect(container.querySelector('.is-back')!.getAttribute('aria-disabled')).toBeNull()
  })

  it('clicar fora dos controles (cabeçalho, aviso, motivo) não tira o foco; a lista não é parada de Tab', () => {
    const { container, input, limit, type } = show({ busyReason: 'Agora não' })
    // `false`: a ação padrão, que levaria o foco para o body, foi impedida.
    expect(fireEvent.mouseDown(container.querySelector('.vault-prop-option-label')!)).toBe(false)
    expect(fireEvent.mouseDown(container.querySelector('.vault-prop-keymenu-why')!)).toBe(false)
    expect(fireEvent.mouseDown(container.querySelector('[role="option"]')!)).toBe(false)
    expect(fireEvent.mouseDown(input)).toBe(true)
    expect(fireEvent.mouseDown(limit.querySelector('.vault-prop-keymenu-label')!)).toBe(true)
    expect(container.querySelector('[role="listbox"]')!.getAttribute('tabindex')).toBe('-1')
    type('zzz')
    expect(fireEvent.mouseDown(container.querySelector('[role="status"]')!)).toBe(false)
  })

  it('cada controle tem nome, também em inglês', () => {
    const { container, input, limit } = show({}, 'en')
    expect(input.getAttribute('aria-label')).toBe('Search bases and folders')
    expect(container.querySelector('[role="listbox"]')?.getAttribute('aria-label')).toBe('Related to')
    expect(limit.textContent).toBe('One page')
    expect(input.getAttribute('aria-controls')).toBe(container.querySelector('[role="listbox"]')!.id)
  })
})
