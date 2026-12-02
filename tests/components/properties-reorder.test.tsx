// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, cleanup, act, fireEvent } from '@testing-library/react'
import fs from 'fs'
import path from 'path'

const router = { push: vi.fn(), refresh: vi.fn() }
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }))

import { I18nProvider } from '@/components/i18n/I18nProvider'
import { PropertiesBlock, type PropertiesEditContext } from '@/components/viewer/PropertiesBlock'
import { isUserBusy } from '@/lib/page-watch'
import type { PageProperty } from '@/builder/types'
import type { OpStatus } from '@/lib/property-ops'

const BASE = 'Notes/My Base.base'
// `parent` numa nota comum aparece como linha mas não entra na ordem da base (a API a recusa);
// `genre` está escondida pela base (vazia e `hide-empty`); `mood` é uma chave ausente da base.
const ROWS: PageProperty[] = [
  { key: 'status', type: 'text', value: 'todo', html: 'todo' },
  { key: 'rating', type: 'number', value: 3, html: '3' },
  { key: 'parent', type: 'text', value: 'x', html: 'x' },
  { key: 'genre', type: 'multitext', value: [], html: '', visibility: 'hide-empty' },
  { key: 'mood', type: 'text', value: null, html: '', missing: true },
]
const CONFIG = { version: 'v1', base: { order: [], properties: {} }, uses: {}, locks: {}, otherBase: {}, orphan: false }
const RUNNING: OpStatus = { state: 'running', base: BASE, op: { kind: 'delete', key: 'rating' }, done: 1, written: 1, total: 4, failures: [] }
const STOPPED: OpStatus = { ...RUNNING, state: 'incomplete', done: 3 }

const edit = (operation?: OpStatus): PropertiesEditContext => ({
  slug: 'my-vault', pagePath: 'Games/N1', base: BASE, manage: { base: BASE, ...(operation ? { operation } : {}) },
})
const view = (e?: PropertiesEditContext, rows: PageProperty[] = ROWS) => (
  <I18nProvider locale="pt-BR">
    <PropertiesBlock properties={rows} edit={e} showLocks={e !== undefined} />
  </I18nProvider>
)

type Reply = { status: number; body: unknown }
type Call = { url: string; method: string; body: { change?: { order?: string[] } } | undefined }
let calls: Call[] = []
let replies: Array<Reply | Promise<Reply>> = []

beforeEach(() => {
  calls = []
  replies = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined })
    const next = replies.shift()
    if (!next) throw new Error('sem resposta para ' + url)
    const r = await next
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } })
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function defer(): { promise: Promise<Reply>; resolve: (r: Reply) => void } {
  let resolve!: (r: Reply) => void
  const promise = new Promise<Reply>(r => { resolve = r })
  return { promise, resolve }
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0))
  })
}

const handles = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('.vault-prop-handle'))
const handle = (el: HTMLElement, key: string) =>
  el.querySelector<HTMLElement>(`.vault-prop[data-reorder-id="${key}"] .vault-prop-handle`)!
const shownKeys = (el: HTMLElement) =>
  Array.from(el.querySelectorAll('.vault-prop .vault-prop-key')).map(k => k.textContent)
const live = (el: HTMLElement) => el.querySelector('.vault-prop-reorder-live')?.textContent ?? ''
const saved = (state = CONFIG) => ({ status: 200, body: state })

// Desce `key` uma posição pelo teclado e solta.
function moveDown(el: HTMLElement, key: string) {
  fireEvent.keyDown(handle(el, key), { key: 'ArrowDown' })
  fireEvent.keyDown(handle(el, key), { key: 'Enter' })
}

describe('quem vê a alça', () => {
  it('leitor e quem edita sem manageProperties: nenhuma alça', () => {
    const reader = render(view())
    expect(handles(reader.container)).toEqual([])
    reader.unmount()
    const editor = render(view({ slug: 'my-vault', pagePath: 'Games/N1', base: BASE }))
    expect(handles(editor.container)).toEqual([])
    expect(calls).toEqual([])
  })

  it('com manage: alça nas linhas visíveis da ordem; parent e as linhas atrás do "mais" não têm', () => {
    const { container } = render(view(edit()))
    expect(handles(container).map(h => h.closest('.vault-prop')!.getAttribute('data-reorder-id'))).toEqual(['status', 'rating', 'mood'])
    fireEvent.click(container.querySelector('.vault-prop-more')!)
    expect(handles(container)).toHaveLength(3)
    expect(container.querySelector('.vault-prop:not([data-reorder-id]) .vault-prop-handle')).toBeNull()
  })

  it('a alça tem nome, dica de teclado e não puxa o foco do valor', () => {
    const { container } = render(view(edit()))
    const h = handle(container, 'status')
    expect(h.tagName).toBe('BUTTON')
    expect(h.getAttribute('aria-label')).toBe('Mover status')
    const hint = document.getElementById(h.getAttribute('aria-describedby') ?? '')
    expect(hint?.textContent).toMatch(/setas/)
  })
})

describe('soltar grava uma vez', () => {
  it('pelo teclado: a ordem muda na hora, lê a versão e manda um PATCH com as chaves da ordem', async () => {
    const { container } = render(view(edit()))
    replies.push({ status: 200, body: CONFIG }, saved())
    moveDown(container, 'status')
    // parent fica fora da ordem: vai para o fim, como o build a mostrará.
    expect(shownKeys(container)).toEqual(['rating', 'status', 'mood', 'parent'])
    await flush()
    expect(calls.map(c => c.method)).toEqual(['GET', 'PATCH'])
    expect(calls[0].url).toBe('/api/vault/my-vault/property-config?base=Notes%2FMy%20Base.base')
    expect(calls[1].body).toEqual({
      base: BASE, version: 'v1', change: { kind: 'order', order: ['rating', 'status', 'genre', 'mood'] },
    })
    expect(shownKeys(container)).toEqual(['rating', 'status', 'mood', 'parent'])
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('pelo ponteiro: nada durante o arrasto, um PATCH ao soltar', async () => {
    const { container } = render(view(edit()))
    container.querySelectorAll<HTMLElement>('.vault-prop[data-reorder-id]').forEach((el, i) => {
      el.getBoundingClientRect = () => ({ top: i * 20, bottom: i * 20 + 20, height: 20, left: 0, right: 100, width: 100, x: 0, y: i * 20, toJSON: () => ({}) })
    })
    const h = handle(container, 'status')
    fireEvent.pointerDown(h, { pointerId: 1, button: 0, pointerType: 'touch', clientX: 5, clientY: 10 })
    fireEvent.pointerMove(h, { pointerId: 1, clientX: 5, clientY: 55 })
    expect(container.querySelector('.is-drag-source')?.getAttribute('data-reorder-id')).toBe('status')
    expect(container.querySelector('.is-drop-after')?.getAttribute('data-reorder-id')).toBe('mood')
    expect(isUserBusy(document, 0, 0)).toBe(true)
    // A lista não se move durante o arrasto.
    expect(shownKeys(container)).toEqual(['status', 'rating', 'parent', 'mood'])
    expect(calls).toEqual([])
    replies.push({ status: 200, body: CONFIG }, saved())
    fireEvent.pointerUp(h, { pointerId: 1, clientX: 5, clientY: 55 })
    expect(isUserBusy(document, 0, 0)).toBe(false)
    expect(shownKeys(container)).toEqual(['rating', 'mood', 'status', 'parent'])
    await flush()
    expect(calls.filter(c => c.method === 'PATCH')).toHaveLength(1)
    expect(calls[1].body?.change?.order).toEqual(['rating', 'genre', 'mood', 'status'])
  })

  it('o foco fica na alça da linha movida pelo teclado', async () => {
    const { container } = render(view(edit()))
    replies.push({ status: 200, body: CONFIG }, saved())
    handle(container, 'status').focus()
    // O navegador tira o foco de um nó que o React move (a regra de "focus fixup"); o jsdom não, e
    // o espião faz isso por ele. O React guarda o elemento focado antes do commit e o foca de novo
    // depois, então o foco volta sozinho à alça.
    const insert = Node.prototype.insertBefore
    const spy = vi.spyOn(Node.prototype, 'insertBefore').mockImplementation(function <T extends Node>(this: Node, node: T, ref: Node | null): T {
      const a = document.activeElement
      if (a instanceof HTMLElement && node.contains(a)) a.blur()
      return insert.call(this, node, ref) as T
    })
    try {
      moveDown(container, 'status')
      await flush()
    } finally {
      spy.mockRestore()
    }
    expect(document.activeElement).toBe(handle(container, 'status'))
  })

  it('duas grafias da mesma chave: a ordem leva só a primeira, e tags entra', async () => {
    const rows: PageProperty[] = [
      { key: 'Status', type: 'text', value: 'a', html: 'a' },
      { key: 'tags', type: 'tags', value: ['x'], html: 'x' },
      { key: 'status', type: 'text', value: 'b', html: 'b' },
    ]
    const { container } = render(view(edit(), rows))
    expect(handles(container)).toHaveLength(2)
    replies.push({ status: 200, body: CONFIG }, saved())
    moveDown(container, 'Status')
    await flush()
    expect(calls[1].body?.change?.order).toEqual(['tags', 'Status'])
    expect(shownKeys(container)).toEqual(['tags', 'Status', 'status'])
  })

  it('soltar no lugar e Esc não chamam nada', async () => {
    const { container } = render(view(edit()))
    fireEvent.keyDown(handle(container, 'rating'), { key: 'Enter' })
    fireEvent.keyDown(handle(container, 'rating'), { key: 'Enter' })
    fireEvent.keyDown(handle(container, 'rating'), { key: 'ArrowUp' })
    fireEvent.keyDown(handle(container, 'rating'), { key: 'Escape' })
    await flush()
    expect(calls).toEqual([])
    expect(shownKeys(container)).toEqual(['status', 'rating', 'parent', 'mood'])
  })

  it('enquanto grava, as alças ficam desabilitadas e um segundo arrasto não começa', async () => {
    const { container } = render(view(edit()))
    const patchReply = defer()
    replies.push({ status: 200, body: CONFIG }, patchReply.promise)
    moveDown(container, 'status')
    await flush()
    expect(handle(container, 'rating').getAttribute('aria-disabled')).toBe('true')
    fireEvent.keyDown(handle(container, 'rating'), { key: 'ArrowDown' })
    expect(container.querySelector('.is-drag-source')).toBeNull()
    patchReply.resolve(saved())
    await flush()
    expect(handle(container, 'rating').getAttribute('aria-disabled')).toBeNull()
    expect(calls).toHaveLength(2)
  })
})

describe('falha restaura e avisa', () => {
  it('409 de versão: a ordem volta e um alerta diz por quê', async () => {
    const { container } = render(view(edit()))
    replies.push({ status: 200, body: CONFIG }, { status: 409, body: { error: 'x', version: 'v2', base: { order: [], properties: {} } } })
    moveDown(container, 'status')
    await flush()
    expect(shownKeys(container)).toEqual(['status', 'rating', 'parent', 'mood'])
    const alert = container.querySelector('[role="alert"]')!
    expect(alert.textContent).toMatch(/A ordem nova não foi gravada/)
    expect(alert.textContent).toMatch(/configuração mudou/)
  })

  it('409 de operação e 422 de órfã também restauram, com o motivo', async () => {
    const { container } = render(view(edit()))
    replies.push({ status: 200, body: CONFIG }, { status: 409, body: { error: 'x', code: 'operation' } })
    moveDown(container, 'status')
    await flush()
    expect(shownKeys(container)).toEqual(['status', 'rating', 'parent', 'mood'])
    expect(container.querySelector('[role="alert"]')!.textContent).toMatch(/operação/)
    replies.push({ status: 200, body: CONFIG }, { status: 422, body: { error: 'x', code: 'orphan' } })
    moveDown(container, 'status')
    await flush()
    expect(shownKeys(container)).toEqual(['status', 'rating', 'parent', 'mood'])
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1)
  })

  it('a leitura da configuração falha: restaura sem PATCH', async () => {
    const { container } = render(view(edit()))
    replies.push({ status: 503, body: { error: 'x' } })
    moveDown(container, 'status')
    await flush()
    expect(calls.map(c => c.method)).toEqual(['GET'])
    expect(shownKeys(container)).toEqual(['status', 'rating', 'parent', 'mood'])
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
  })

  it('o próximo arrasto limpa o alerta', async () => {
    const { container } = render(view(edit()))
    replies.push({ status: 503, body: { error: 'x' } })
    moveDown(container, 'status')
    await flush()
    fireEvent.keyDown(handle(container, 'status'), { key: 'Enter' })
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })
})

describe('operação na base', () => {
  it.each([['rodando', RUNNING], ['parada nesta base', STOPPED]])('%s: alça desabilitada, com o motivo, e não arrasta', (_, op) => {
    const { container } = render(view(edit(op)))
    const h = handle(container, 'status')
    expect(h.getAttribute('aria-disabled')).toBe('true')
    expect(h.getAttribute('title')).toBeTruthy()
    fireEvent.keyDown(h, { key: 'ArrowDown' })
    expect(container.querySelector('.is-drag-source')).toBeNull()
    expect(calls).toEqual([])
  })

  it('parada noutra base: a alça funciona', () => {
    const { container } = render(view(edit({ ...STOPPED, base: 'Notes/Other.base' })))
    expect(handle(container, 'status').getAttribute('aria-disabled')).toBeNull()
  })
})

describe('anúncio e refresh', () => {
  it('aria-live diz o que acontece: pegar, mover, soltar e cancelar', async () => {
    const { container } = render(view(edit()))
    expect(container.querySelector('.vault-prop-reorder-live')?.getAttribute('aria-live')).toBe('assertive')
    fireEvent.keyDown(handle(container, 'status'), { key: ' ' })
    expect(live(container)).toBe('status pega, posição 1 de 3')
    fireEvent.keyDown(handle(container, 'status'), { key: 'ArrowDown' })
    expect(live(container)).toBe('status: posição 2 de 3')
    fireEvent.keyDown(handle(container, 'status'), { key: 'Escape' })
    expect(live(container)).toBe('Movimento cancelado; status fica na posição 1')
    replies.push({ status: 200, body: CONFIG }, saved())
    moveDown(container, 'status')
    expect(live(container)).toBe('status movida para a posição 2 de 3')
    await flush()
  })

  it('refresh com a ordem antiga mantém a nova; o build que a traz, ou outra ordem, manda', async () => {
    const { container, rerender } = render(view(edit()))
    replies.push({ status: 200, body: CONFIG }, saved())
    moveDown(container, 'status')
    await flush()
    rerender(view(edit(), ROWS.map(r => ({ ...r }))))
    expect(shownKeys(container)).toEqual(['rating', 'status', 'mood', 'parent'])
    const built = [ROWS[1], ROWS[0], ROWS[3], ROWS[4], ROWS[2]]
    rerender(view(edit(), built))
    expect(shownKeys(container)).toEqual(['rating', 'status', 'mood', 'parent'])
    const other = [ROWS[4], ROWS[1], ROWS[0], ROWS[3], ROWS[2]]
    rerender(view(edit(), other))
    expect(shownKeys(container)).toEqual(['mood', 'rating', 'status', 'parent'])
  })

  it('dois arrastos antes do build: o build do primeiro não traz a ordem intermediária de volta', async () => {
    const { container, rerender } = render(view(edit()))
    replies.push({ status: 200, body: CONFIG }, saved())
    moveDown(container, 'status')
    await flush()
    replies.push({ status: 200, body: CONFIG }, saved())
    moveDown(container, 'status')
    await flush()
    expect(calls[3].body?.change?.order).toEqual(['rating', 'genre', 'mood', 'status'])
    expect(shownKeys(container)).toEqual(['rating', 'mood', 'status', 'parent'])
    // O build do primeiro arrasto chega com a ordem dele.
    rerender(view(edit(), [ROWS[1], ROWS[0], ROWS[3], ROWS[4], ROWS[2]]))
    expect(shownKeys(container)).toEqual(['rating', 'mood', 'status', 'parent'])
    // O do segundo traz a ordem nova; depois, a ordem de outra pessoa manda.
    rerender(view(edit(), [ROWS[1], ROWS[3], ROWS[4], ROWS[0], ROWS[2]]))
    expect(shownKeys(container)).toEqual(['rating', 'mood', 'status', 'parent'])
    rerender(view(edit(), [ROWS[1], ROWS[0], ROWS[3], ROWS[4], ROWS[2]]))
    expect(shownKeys(container)).toEqual(['rating', 'status', 'mood', 'parent'])
  })

  it('o segundo arrasto desfaz o primeiro: o build do segundo, igual à ordem de partida, vale', async () => {
    // Sem `parent` (fora da ordem, iria para o fim), a ordem de partida é a que o build do segundo traz.
    const [status, rating, , genre, mood] = ROWS
    const start = [status, rating, genre, mood]
    const { container, rerender } = render(view(edit(), start))
    replies.push({ status: 200, body: CONFIG }, saved())
    moveDown(container, 'status')
    await flush()
    replies.push({ status: 200, body: CONFIG }, saved())
    fireEvent.keyDown(handle(container, 'status'), { key: 'ArrowUp' })
    fireEvent.keyDown(handle(container, 'status'), { key: 'Enter' })
    await flush()
    expect(calls[3].body?.change?.order).toEqual(['status', 'rating', 'genre', 'mood'])
    expect(shownKeys(container)).toEqual(['status', 'rating', 'mood'])
    // O build do primeiro arrasto não volta a ordem intermediária.
    rerender(view(edit(), [rating, status, genre, mood]))
    expect(shownKeys(container)).toEqual(['status', 'rating', 'mood'])
    rerender(view(edit(), start.map(r => ({ ...r }))))
    expect(shownKeys(container)).toEqual(['status', 'rating', 'mood'])
    // A ordem local saiu com o build do segundo: outra ordem que chega manda, mesmo a do primeiro arrasto.
    rerender(view(edit(), [rating, status, genre, mood]))
    expect(shownKeys(container)).toEqual(['rating', 'status', 'mood'])
  })
})

describe('CSS', () => {
  it('a alça não deixa o toque rolar a página', () => {
    const css = fs.readFileSync(path.join(process.cwd(), 'app', 'vault-content.css'), 'utf-8')
    const rule = css.match(/\.vault-prop-handle\s*\{[^}]*\}/)?.[0] ?? ''
    expect(rule).toMatch(/touch-action:\s*none/)
  })
})
