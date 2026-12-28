// @vitest-environment jsdom
// O grafo global por cima da nota: ela fica montada, com o que estava sendo escrito.
import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'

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
vi.mock('@/components/viewer/GlobalGraph', () => ({ GlobalGraph: () => <i data-graph /> }))
vi.mock('@/components/viewer/PageStatusNotice', () => ({ PageStatusNotice: () => <i data-notice /> }))

import { VaultViewer } from '@/components/viewer/VaultViewer'
import type { PageMeta } from '@/builder/types'

const viewer = (path = 'A/Nota', over: Partial<React.ComponentProps<typeof VaultViewer>> = {}) => (
  <VaultViewer
    vault={{ slug: 'v', name: 'V', path: '', comments: true } as never} segments={[{ type: 'comments' }]} toc={[]}
    pagesIndex={[]} tree={[]} page={{ path, title: 'Nota', css: '', frontmatter: {}, commentable: true } as unknown as PageMeta}
    graphData={{ nodes: [], edges: [] } as never} username="ana" isAdmin={false} {...over}
  />
)
const click = (text: string) =>
  fireEvent.click(Array.from(document.querySelectorAll('button')).find(b => b.textContent === text)!)
const draft = () => document.querySelector<HTMLTextAreaElement>('.vault-comment-input')
const graph = () => document.querySelector('[data-graph]')
const scroller = () => document.querySelector<HTMLElement>('.vault-content-scroll')

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('fetch', vi.fn())
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('o comentário que está sendo escrito sobrevive a abrir e fechar o grafo', () => {
  render(viewer())
  click('Escrever comentário')
  fireEvent.change(draft()!, { target: { value: 'meio caminho' } })
  const node = draft()
  click('🕸 Ver grafo geral')
  expect(graph()).not.toBeNull()
  expect(scroller()!.parentElement!.style.display).toBe('none')
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(graph()).toBeNull()
  expect(scroller()!.parentElement!.style.display).toBe('')
  expect(draft()).toBe(node)
  expect(draft()!.value).toBe('meio caminho')
})

it('trocar de página com o grafo aberto: a nota nova só monta quando ele fecha', () => {
  const { rerender } = render(viewer())
  click('🕸 Ver grafo geral')
  rerender(viewer('A/Outra'))
  expect(graph()).not.toBeNull()
  expect(scroller()).toBeNull()
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(scroller()).not.toBeNull()
})

it('o aviso de página pendente, que atualiza a página, espera o grafo fechar', () => {
  render(viewer(undefined, { pending: { mode: 'updating', path: 'A/Nota' } }))
  click('🕸 Ver grafo geral')
  expect(document.querySelector('[data-notice]')).toBeNull()
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(document.querySelector('[data-notice]')).not.toBeNull()
})
