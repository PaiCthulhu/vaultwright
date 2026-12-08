// @vitest-environment jsdom
// As pastas abertas da árvore: as salvas no sessionStorage do vault mais as ancestrais da página
// atual. O servidor e a hidratação só veem as ancestrais (o sessionStorage é do navegador). As
// ancestrais abertas só para mostrar a página não são salvas sozinhas: fecham quando o usuário sai
// dela. O que ele abre ou fecha é salvo inteiro, e uma ancestral que ele fechou fica fechada até
// outra página abrir.
import React from 'react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, cleanup, fireEvent, act, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { hydrateRoot } from 'react-dom/client'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('@/components/i18n/I18nProvider', async () => {
  const { getDict, translate } = await import('@/lib/i18n')
  const dict = getDict('pt-BR')
  return {
    useI18n: () => ({
      t: (k: string, vars?: Record<string, string | number>) => translate(dict, k, vars),
    }),
  }
})

import { SidebarPanel } from '@/components/viewer/SidebarPanel'
import { buildTree } from '@/lib/vault-tree'
import type { PageSummary } from '@/builder/types'

const page = (path: string): PageSummary => {
  const file = path.split('/').pop()!
  return { path, title: file, file, tags: [] }
}
const PAGES = ['A/B/Page', 'A/B/Second', 'A/Other', 'C/D/Deep', 'Root'].map(page)
const TREE = buildTree(PAGES)
const KEY = 'vault-tree-open:my-vault'

const panel = (currentPath: string, slug = 'my-vault') => (
  <SidebarPanel slug={slug} currentPath={currentPath} pages={PAGES} tree={TREE} onOpenGlobalGraph={() => {}} />
)

// As pastas com a seta de aberta, pelo nome, na ordem da árvore.
const openFolders = (root: ParentNode) =>
  Array.from(root.querySelectorAll<HTMLElement>('a.filetree-node.is-folder'))
    .filter(row => row.querySelector('[role="button"]')!.textContent === '▾')
    .map(row => row.lastElementChild!.textContent)

const chevron = (root: ParentNode, name: string) =>
  Array.from(root.querySelectorAll<HTMLElement>('a.filetree-node.is-folder'))
    .find(row => row.lastElementChild!.textContent === name)!
    .querySelector<HTMLElement>('[role="button"]')!

const saved = (key = KEY) => (JSON.parse(window.sessionStorage.getItem(key) ?? 'null') as string[] | null)?.sort() ?? null

beforeEach(() => {
  window.sessionStorage.clear()
  // O jsdom não tem `scrollIntoView`, e a árvore rola até a página atual ao montar.
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(cleanup)

// Navegar no app monta o painel de novo (a chave do segmento da rota leva o caminho): o que passa de
// uma página para a outra é só o que está salvo.
function open(currentPath: string) {
  cleanup()
  return render(panel(currentPath)).container
}

describe('SidebarPanel: pastas abertas', () => {
  it('sem nada salvo, abre as ancestrais da página atual, sem salvar', () => {
    const container = open('A/B/Page')
    expect(openFolders(container)).toEqual(['A', 'B'])
    expect(saved()).toBeNull()
  })

  it('página na raiz não abre nada', () => {
    const container = open('Root')
    expect(openFolders(container)).toEqual([])
    expect(saved()).toBeNull()
  })

  it('junta as pastas salvas às ancestrais, sem fechar nenhuma e sem mexer no que está salvo', () => {
    window.sessionStorage.setItem(KEY, JSON.stringify(['C']))
    const container = open('A/B/Page')
    expect(openFolders(container)).toEqual(['A', 'B', 'C'])
    expect(saved()).toEqual(['C'])
  })

  it.each([
    ['JSON quebrado', '{not json'],
    ['não é lista', '{"A":true}'],
    ['itens que não são texto', '[1, null, {"x":1}]'],
  ])('ignora o que foi salvo e não dá para ler: %s', (_name, raw) => {
    window.sessionStorage.setItem(KEY, raw)
    const container = open('A/B/Page')
    expect(openFolders(container)).toEqual(['A', 'B'])
  })

  it('o HTML do servidor só tem as ancestrais; as salvas entram depois da hidratação, sem erro', async () => {
    window.sessionStorage.setItem(KEY, JSON.stringify(['C']))
    const host = document.createElement('div')
    document.body.appendChild(host)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    let root: ReturnType<typeof hydrateRoot> | undefined
    try {
      host.innerHTML = renderToString(panel('A/B/Page'))
      expect(openFolders(host)).toEqual(['A', 'B'])

      const onRecoverableError = vi.fn()
      await act(async () => {
        root = hydrateRoot(host, panel('A/B/Page'), { onRecoverableError })
      })
      expect(onRecoverableError).not.toHaveBeenCalled()
      expect(errors).not.toHaveBeenCalled()
      expect(openFolders(host)).toEqual(['A', 'B', 'C'])
      expect(saved()).toEqual(['C'])
    } finally {
      await act(async () => root?.unmount())
      host.remove()
      errors.mockRestore()
    }
  })

  // As pastas salvas entram depois da hidratação e empurram o item da página atual para baixo: a
  // árvore rola até ele de novo, já com elas abertas.
  it('na hidratação, rola até a página atual depois que as pastas salvas entram', async () => {
    window.sessionStorage.setItem(KEY, JSON.stringify(['A']))
    const host = document.createElement('div')
    document.body.appendChild(host)
    const scrolls: { label: string | null; open: (string | null)[] }[] = []
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
      scrolls.push({ label: this.lastElementChild?.textContent ?? null, open: openFolders(host) })
    })
    let root: ReturnType<typeof hydrateRoot> | undefined
    try {
      host.innerHTML = renderToString(panel('C/D/Deep'))
      await act(async () => {
        root = hydrateRoot(host, panel('C/D/Deep'))
      })
      expect(openFolders(host)).toEqual(['A', 'C', 'D'])
      expect(scrolls.at(-1)).toEqual({ label: 'Deep', open: ['A', 'C', 'D'] })
    } finally {
      await act(async () => root?.unmount())
      host.remove()
    }
  })

  it('montado depois da hidratação, rola até a página atual', () => {
    const scrolled: (string | null)[] = []
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
      scrolled.push(this.lastElementChild?.textContent ?? null)
    })
    open('C/D/Deep')
    expect(scrolled.length).toBeGreaterThan(0)
    expect(new Set(scrolled)).toEqual(new Set(['Deep']))
  })

  it('a pasta aberta só para mostrar a página fecha quando o usuário sai dela', () => {
    open('A/B/Page')
    expect(openFolders(open('Root'))).toEqual([])
    expect(openFolders(open('C/D/Deep'))).toEqual(['C', 'D'])
    expect(openFolders(open('Root'))).toEqual([])
    expect(saved()).toBeNull()
  })

  it('mexer na árvore salva tudo o que está aberto, as ancestrais da página inclusive', () => {
    const container = open('A/B/Page')
    fireEvent.click(chevron(container, 'C'))
    expect(openFolders(container)).toEqual(['A', 'B', 'C'])
    expect(saved()).toEqual(['A', 'A/B', 'C'])
    // E a árvore chega assim à página seguinte.
    expect(openFolders(open('Root'))).toEqual(['A', 'B', 'C'])
  })

  it('a seta fecha de novo a pasta que abriu, e salva', () => {
    const container = open('A/B/Page')
    fireEvent.click(chevron(container, 'C'))
    fireEvent.click(chevron(container, 'C'))
    expect(openFolders(container)).toEqual(['A', 'B'])
    expect(saved()).toEqual(['A', 'A/B'])
  })

  it('a ancestral que o usuário fechou fica fechada, até outra página abrir', () => {
    const { container, rerender } = render(panel('A/B/Page'))
    fireEvent.click(chevron(container, 'B'))
    expect(openFolders(container)).toEqual(['A'])
    expect(saved()).toEqual(['A'])
    // Um render qualquer da mesma página não a reabre.
    rerender(panel('A/B/Page'))
    expect(openFolders(container)).toEqual(['A'])

    // Outra página da mesma pasta a abre de novo, sem salvar.
    expect(openFolders(open('A/B/Second'))).toEqual(['A', 'B'])
    expect(saved()).toEqual(['A'])
  })

  it('voltar à página em que a ancestral foi fechada a abre de novo', () => {
    const container = open('A/B/Page')
    fireEvent.click(chevron(container, 'B'))
    expect(openFolders(open('Root'))).toEqual(['A'])
    expect(openFolders(open('A/B/Page'))).toEqual(['A', 'B'])
  })

  // Cada ação parte do que a anterior deixou, não do conjunto do último render.
  it('duas ações seguidas antes de um render valem as duas', () => {
    const container = open('A/B/Page')
    act(() => {
      fireEvent.click(chevron(container, 'B'))
      fireEvent.click(chevron(container, 'C'))
    })
    expect(openFolders(container)).toEqual(['A', 'C'])
    expect(saved()).toEqual(['A', 'C'])
  })

  it('expandir tudo e recolher tudo valem para a árvore inteira, e salvam', () => {
    const container = open('A/B/Page')
    fireEvent.click(screen.getByTitle('Expandir tudo'))
    expect(openFolders(container)).toEqual(['A', 'B', 'C', 'D'])
    expect(saved()).toEqual(['A', 'A/B', 'C', 'C/D'])
    fireEvent.click(screen.getByTitle('Recolher tudo'))
    expect(openFolders(container)).toEqual([])
    expect(saved()).toEqual([])
    // Recolhido, só a página seguinte abre as ancestrais dela, e ao sair elas fecham.
    expect(openFolders(open('C/D/Deep'))).toEqual(['C', 'D'])
    expect(openFolders(open('Root'))).toEqual([])
  })

  // O app não chega aqui hoje (a navegação monta o painel de novo), mas o painel não depende disso.
  describe('página ou vault que troca sem montar de novo', () => {
    it('outra página: as ancestrais dela abrem, as da anterior fecham', () => {
      const { container, rerender } = render(panel('A/B/Page'))
      rerender(panel('C/D/Deep'))
      expect(openFolders(container)).toEqual(['C', 'D'])
      rerender(panel('Root'))
      expect(openFolders(container)).toEqual([])
      expect(saved()).toBeNull()
    })

    it('outra página depois de mexer na árvore: o que foi salvo fica', () => {
      const { container, rerender } = render(panel('A/B/Page'))
      fireEvent.click(chevron(container, 'B'))
      rerender(panel('C/D/Deep'))
      expect(openFolders(container)).toEqual(['A', 'C', 'D'])
      expect(saved()).toEqual(['A'])
    })

    it('outro vault: as pastas salvas são as dele', () => {
      window.sessionStorage.setItem('vault-tree-open:test-vault', JSON.stringify(['C']))
      const { container, rerender } = render(panel('A/B/Page'))
      fireEvent.click(chevron(container, 'B'))
      rerender(panel('Root', 'test-vault'))
      expect(openFolders(container)).toEqual(['C'])
      expect(saved()).toEqual(['A'])
      expect(saved('vault-tree-open:test-vault')).toEqual(['C'])
    })
  })
})
