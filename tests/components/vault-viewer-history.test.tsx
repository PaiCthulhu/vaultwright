// @vitest-environment jsdom
// Como o viewer abre a janela do histórico e o que faz quando uma nota volta.
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'

const router = { push: vi.fn(), refresh: vi.fn() }
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'dark', setTheme: vi.fn() }) }))
vi.mock('@/components/i18n/I18nProvider', async () => {
  const { getDict, translate } = await import('@/lib/i18n')
  const dict = getDict('pt-BR')
  const t = (k: string, vars?: Record<string, string | number>) => translate(dict, k, vars)
  return { useI18n: () => ({ locale: 'pt-BR', t, setLocale: vi.fn(), locales: [] }) }
})
vi.mock('@/components/viewer/GraphPanel', () => ({ GraphPanel: () => null }))
vi.mock('@/components/viewer/GlobalGraph', () => ({ GlobalGraph: () => null }))
vi.mock('@/components/viewer/PageStatusNotice', () => ({ PageStatusNotice: () => <i data-notice /> }))
type WindowProps = { slug: string; opener: HTMLElement; note: { path: string; title: string }; onClose: () => void; onRestored: (p: string) => void; onUndoOperation?: (id: string) => void }
let shown: WindowProps | null = null
vi.mock('@/components/viewer/HistoryWindow', () => ({
  HistoryWindow: (props: WindowProps) => { shown = props; return <div data-history /> },
}))

import { VaultViewer } from '@/components/viewer/VaultViewer'
import { onUndoRequest } from '@/components/viewer/undo-request'
import type { PageMeta } from '@/builder/types'

const viewer = (path = 'A/Nota 1', over: Partial<React.ComponentProps<typeof VaultViewer>> = {}) => (
  <VaultViewer
    key={path} vault={{ slug: 'v', name: 'V', path: '' } as never} segments={[]} toc={[]} pagesIndex={[]} tree={[]}
    page={{ path, title: 'Nota 1', css: '', frontmatter: {} } as unknown as PageMeta}
    graphData={{ nodes: [], edges: [] } as never} username="ana" isAdmin={false} canEditProperties noteHistory {...over}
  />
)
const byText = (text: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent === text)
const dots = () => document.querySelector<HTMLElement>('.vault-note-menu-btn')
const openHistory = () => { fireEvent.click(dots()!); fireEvent.click(byText('Histórico de versões')!) }

beforeEach(() => {
  shown = null
  router.push.mockReset()
  router.refresh.mockReset()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('fetch', vi.fn())
  // O Node tem um `localStorage` global próprio, vazio, que esconde o do jsdom.
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('quem vê', () => {
  it('leitor: nem botão, nem item, nem requisição', () => {
    render(viewer(undefined, { canEditProperties: false, noteHistory: false }))
    expect(dots()).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('página sem nota (pasta, canvas): nada', () => {
    render(viewer(undefined, { noteHistory: false }))
    expect(dots()).toBeNull()
  })

  it('as notas apagadas ficam no admin, e não aqui, nem para um admin', () => {
    render(viewer(undefined, { isAdmin: true }))
    expect(byText('Notas apagadas')).toBeUndefined()
  })
})

describe('o menu da nota', () => {
  const menu = () => document.querySelector('[role="menu"]')

  it('fica no painel da nota, e não na barra do app', () => {
    render(viewer())
    expect(dots()!.closest('.vault-content-scroll')).not.toBeNull()
    expect(dots()!.closest('header')).toBeNull()
    expect(dots()!.getAttribute('aria-label')).toBe('Mais ações desta nota')
  })

  it('abre com o foco no item; Esc e Tab fecham e devolvem o foco ao botão', () => {
    render(viewer())
    for (const key of ['Escape', 'Tab']) {
      fireEvent.click(dots()!)
      expect(dots()!.getAttribute('aria-expanded')).toBe('true')
      expect(document.activeElement).toBe(byText('Histórico de versões'))
      fireEvent.keyDown(document.activeElement!, { key })
      expect(menu()).toBeNull()
      expect(document.activeElement).toBe(dots())
    }
  })

  it('o clique fora fecha, e o foco não cai no body', () => {
    vi.useFakeTimers()
    try {
      render(viewer())
      fireEvent.click(dots()!)
      fireEvent.mouseDown(document.body)
      act(() => { vi.runAllTimers() })
      expect(menu()).toBeNull()
      expect(document.activeElement).toBe(dots())
    } finally {
      vi.useRealTimers()
    }
  })

  it('a janela fecha para o botão, já que o item some', () => {
    render(viewer())
    openHistory()
    expect(menu()).toBeNull()
    expect(shown!.opener).toBe(dots())
  })
})

describe('abrir e fechar', () => {
  it('o histórico da nota, com o que está por baixo inerte', () => {
    const { container } = render(viewer())
    openHistory()
    expect(shown!.note).toEqual({ path: 'A/Nota 1', title: 'Nota 1' })
    expect(container.querySelector('[data-history]')!.closest('[inert]')).toBeNull()
    expect(dots()!.closest('[inert]')).not.toBeNull()
    act(() => shown!.onClose())
    expect(container.querySelector('[data-history], [inert]')).toBeNull()
  })

  it('o aviso de página pendente, que atualiza a página, espera a janela fechar', () => {
    const { container } = render(viewer(undefined, { pending: { mode: 'updating', path: 'A/Nota 1' } }))
    expect(container.querySelector('[data-notice]')).not.toBeNull()
    openHistory()
    expect(container.querySelector('[data-notice]')).toBeNull()
    act(() => shown!.onClose())
    expect(container.querySelector('[data-notice]')).not.toBeNull()
  })
})

describe('desfazer uma operação', () => {
  it('com a faixa na página, a janela leva o pedido até ela', () => {
    const strip = vi.fn()
    const off = onUndoRequest(strip)
    render(viewer())
    openHistory()
    act(() => { shown!.onClose(); shown!.onUndoOperation!('op-1') })
    expect(strip).toHaveBeenCalledExactlyOnceWith('op-1')
    off()
  })

  it('com o grafo global por cima, a prévia ficaria escondida: a janela não oferece', () => {
    const off = onUndoRequest(vi.fn())
    render(viewer())
    openHistory()
    fireEvent.click(byText('🕸 Ver grafo geral')!)
    expect(shown!.onUndoOperation).toBeUndefined()
    off()
  })

  it('sem a faixa, a janela não oferece', () => {
    render(viewer())
    openHistory()
    expect(shown!.onUndoOperation).toBeUndefined()
  })
})

describe('a nota voltou', () => {
  // A região existe antes do texto: é a troca dele que o leitor de tela anuncia.
  const said = () => Array.from(document.querySelectorAll('[role="status"]')).filter(el => !el.closest('[inert]')).map(el => el.textContent).join('')

  it('no mesmo caminho, o fim é anunciado, e some ao abrir de novo', () => {
    const { container } = render(viewer())
    const region = container.querySelector('[data-announce]')!
    expect(region.getAttribute('role')).toBe('status')
    openHistory()
    expect(region.closest('[inert]')).toBeNull()
    act(() => shown!.onRestored('A/Nota 1'))
    expect(container.querySelector('[data-announce]')).toBe(region)
    expect(region.textContent).toBe('Versão restaurada.')
    openHistory()
    expect(said()).toBe('')
  })

  it('noutro caminho, quem anuncia é a página nova, uma vez', () => {
    vi.useFakeTimers()
    try {
      const { rerender } = render(viewer())
      openHistory()
      act(() => shown!.onRestored('Outra'))
      rerender(viewer('Outra'))
      expect(said()).toBe('')
      act(() => { vi.runAllTimers() })
      expect(said()).toBe('Versão restaurada.')
      rerender(viewer('Terceira'))
      act(() => { vi.runAllTimers() })
      expect(said()).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })

  it('no mesmo caminho: fecha e pede a página de novo', () => {
    const { container } = render(viewer())
    openHistory()
    act(() => shown!.onRestored('A/Nota 1'))
    expect(container.querySelector('[data-history]')).toBeNull()
    expect(router.refresh).toHaveBeenCalledTimes(1)
    expect(router.push).not.toHaveBeenCalled()
  })

  it('noutro caminho: navega para ele, e o foco vai para o menu da página nova', () => {
    const { rerender } = render(viewer())
    openHistory()
    act(() => shown!.onRestored('B & C/Outra #2'))
    expect(router.push).toHaveBeenCalledExactlyOnceWith('/vault/v/B%20%26%20C/Outra%20%232')
    rerender(viewer('B & C/Outra #2'))
    expect(document.activeElement).toBe(dots())
    ;(document.activeElement as HTMLElement).blur()
    rerender(viewer('Terceira'))
    expect(document.activeElement).toBe(document.body)
  })
})
