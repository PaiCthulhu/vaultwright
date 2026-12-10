// @vitest-environment jsdom
// Com pedido em andamento, sair da página pergunta dentro dela: `beforeunload` para a aba, e o clique
// em link ou em botão `data-leaves-page` é segurado até o "Sair mesmo assim". Sem pedido, nada fica
// escutando e tudo passa.
import React from 'react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, cleanup, screen, fireEvent, act } from '@testing-library/react'

vi.mock('@/components/i18n/I18nProvider', async () => {
  const { getDict, translate } = await import('@/lib/i18n')
  const dict = getDict('pt-BR')
  return {
    useI18n: () => ({
      t: (k: string, vars?: Record<string, string | number>) => translate(dict, k, vars),
      locale: 'pt-BR',
    }),
  }
})

import { useLeaveGuard, LeaveConfirm, PendingNotice, type PendingKind } from '@/components/admin/LeaveGuard'

type Guard = ReturnType<typeof useLeaveGuard>

function Harness({ pending, onGuard }: { pending: PendingKind | null; onGuard?: (g: Guard) => void }) {
  const guard = useLeaveGuard(pending)
  onGuard?.(guard)
  return (
    <div>
      <a href="/admin/vaults">Vaults</a>
      <a href="#topo">Aqui, no topo</a>
      <a href="/outra" target="_blank">Fora</a>
      <a href="/arquivo.zip" download>Baixar</a>
      <button type="button" data-leaves-page>Sair da conta</button>
      <button type="button">Comum</button>
      {guard.asking && pending && (
        <LeaveConfirm kind={pending} onLeave={guard.leave} onStay={guard.stay} />
      )}
    </div>
  )
}

// Cliques que chegaram à bolha do document: os que não foram segurados. Cancela cada um, porque o
// jsdom não navega.
let seen: Element[] = []
const bubble = (e: Event) => {
  seen.push(e.target as Element)
  e.preventDefault()
}

beforeEach(() => {
  seen = []
  document.addEventListener('click', bubble)
})
afterEach(() => {
  window.history.pushState({}, '', '/')
  document.removeEventListener('click', bubble)
  cleanup()
})

const press = async (b: HTMLElement, init: MouseEventInit = {}) => {
  b.focus()
  await act(async () => { fireEvent.click(b, init) })
}
const link = () => screen.getByRole('link', { name: 'Vaults' })
const QUESTION = 'Sair agora? As alterações podem ainda não ter sido salvas.'

describe('beforeunload', () => {
  it('sem pendência, o clique no link passa e beforeunload não é cancelado', async () => {
    render(<Harness pending={null} />)
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
    await press(link())
    expect(seen).toEqual([link()])
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('com pendência, beforeunload é cancelado', () => {
    render(<Harness pending="save" />)
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
  })

  it('sem pendência nenhum listener fica no document nem no window', () => {
    const add = vi.spyOn(document, 'addEventListener')
    const addWin = vi.spyOn(window, 'addEventListener')
    const { rerender } = render(<Harness pending={null} />)
    expect(add.mock.calls.filter(([t]) => t === 'click')).toHaveLength(0)
    expect(addWin.mock.calls.filter(([t]) => t === 'beforeunload')).toHaveLength(0)
    const remove = vi.spyOn(document, 'removeEventListener')
    rerender(<Harness pending="rebuild" />)
    expect(add.mock.calls.filter(([t]) => t === 'click')).toHaveLength(1)
    rerender(<Harness pending={null} />)
    expect(remove.mock.calls.filter(([t]) => t === 'click')).toHaveLength(1)
    add.mockRestore(); addWin.mockRestore(); remove.mockRestore()
  })
})

describe('a pergunta', () => {
  it('com pendência, o clique no link é segurado e abre a pergunta com o texto do tipo', async () => {
    render(<Harness pending="save" />)
    await press(link())
    expect(seen).toEqual([])
    const dialog = screen.getByRole('alertdialog', { name: QUESTION })
    expect(dialog).not.toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Ficar' }))
  })

  it('Ficar fecha e devolve o foco ao link', async () => {
    render(<Harness pending="save" />)
    await press(link())
    await press(screen.getByRole('button', { name: 'Ficar' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(link())
    expect(seen.filter((el) => el === link())).toEqual([])
  })

  it('Esc fecha como Ficar', async () => {
    render(<Harness pending="save" />)
    await press(link())
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Escape' }) })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(link())
  })

  it('Sair mesmo assim repete o clique: a bolha vê o link uma vez', async () => {
    render(<Harness pending="save" />)
    await press(link())
    await press(screen.getByRole('button', { name: 'Sair mesmo assim' }))
    // O clique no próprio "Sair mesmo assim" também chega à bolha; o que conta é o do link.
    expect(seen.filter((el) => el === link())).toHaveLength(1)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('link para a página atual (ou um hash dela) passa sem pergunta e beforeunload continua cancelado', async () => {
    window.history.pushState({}, '', '/admin/vaults')
    render(<Harness pending="save" />)
    await press(link())
    await press(screen.getByRole('link', { name: 'Aqui, no topo' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(seen).toHaveLength(2)
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
  })

  it('o botão data-leaves-page também pergunta; um botão comum passa', async () => {
    render(<Harness pending="rebuild" />)
    await press(screen.getByRole('button', { name: 'Comum' }))
    expect(seen).toEqual([screen.getByRole('button', { name: 'Comum' })])
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await press(screen.getByRole('button', { name: 'Sair da conta' }))
    expect(screen.getByRole('alertdialog', { name: /O build continua rodando/ })).not.toBeNull()
    expect(seen).toHaveLength(1)
  })

  it('Ctrl, Shift, Alt, Meta, botão do meio, target=_blank e download passam sem pergunta', async () => {
    render(<Harness pending="save" />)
    await press(link(), { ctrlKey: true })
    await press(link(), { shiftKey: true })
    await press(link(), { altKey: true })
    await press(link(), { metaKey: true })
    await press(link(), { button: 1 })
    await press(screen.getByRole('link', { name: 'Fora' }))
    await press(screen.getByRole('link', { name: 'Baixar' }))
    expect(seen).toHaveLength(7)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('depois de Sair mesmo assim, beforeunload não é mais cancelado', async () => {
    render(<Harness pending="save" />)
    await press(link())
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
    await press(screen.getByRole('button', { name: 'Sair mesmo assim' }))
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
  })

  it('ask, stay e leave são estáveis entre renders', () => {
    const guards: Guard[] = []
    const { rerender } = render(<Harness pending="save" onGuard={(g) => guards.push(g)} />)
    rerender(<Harness pending="rebuild" onGuard={(g) => guards.push(g)} />)
    rerender(<Harness pending={null} onGuard={(g) => guards.push(g)} />)
    const first = guards[0]
    for (const g of guards) {
      expect(g.ask).toBe(first.ask)
      expect(g.stay).toBe(first.stay)
      expect(g.leave).toBe(first.leave)
    }
  })

  it('o opener passado a ask recebe o foco de volta mesmo com o foco no body', async () => {
    let guard!: Guard
    render(<Harness pending="save" onGuard={(g) => { guard = g }} />)
    expect(document.activeElement).toBe(document.body)
    await act(async () => { guard.ask(() => {}, link()) })
    // A pergunta abriu e levou o foco ao Ficar; um segundo pedido não troca o opener por ele.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Ficar' }))
    await act(async () => { guard.ask(() => {}) })
    await press(screen.getByRole('button', { name: 'Ficar' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(link())
  })

  // Sem opener e com o foco no body, o primeiro ask não guarda ninguém; o segundo, com o foco no
  // Ficar, não pode guardar o Ficar (ele sai do DOM ao fechar). Com o foco num elemento de fora, ele
  // vira o opener, e o Ficar devolve o foco a ele.
  it('sem opener, um segundo ask não toma o Ficar por opener; o foco de fora vale', async () => {
    let guard!: Guard
    render(<Harness pending="save" onGuard={(g) => { guard = g }} />)
    await act(async () => { guard.ask(() => {}) })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Ficar' }))
    await act(async () => { guard.ask(() => {}) })
    link().focus()
    await act(async () => { guard.ask(() => {}) })
    await press(screen.getByRole('button', { name: 'Ficar' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(link())
  })

  it('pending volta a null com a pergunta aberta: ela fecha e o foco não fica no body', async () => {
    const { rerender } = render(<Harness pending="save" />)
    await press(link())
    expect(screen.queryByRole('alertdialog')).not.toBeNull()
    await act(async () => { rerender(<Harness pending={null} />) })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(link())
  })
})

describe('PendingNotice', () => {
  it('save e rebuild têm o texto; delete não renderiza nada', () => {
    const { container, rerender } = render(<PendingNotice kind="save" />)
    expect(screen.getByRole('status').textContent).toBe('Aguarde: as alterações estão sendo salvas.')
    rerender(<PendingNotice kind="rebuild" />)
    expect(screen.getByRole('status').textContent).toBe('Aguarde: o build está rodando e pode levar alguns minutos.')
    rerender(<PendingNotice kind="delete" />)
    expect(container.innerHTML).toBe('')
  })
})
