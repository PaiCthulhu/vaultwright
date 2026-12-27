// @vitest-environment jsdom
import React from 'react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, cleanup, act, fireEvent } from '@testing-library/react'

const router = { push: vi.fn(), refresh: vi.fn() }
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }))

import { I18nProvider } from '@/components/i18n/I18nProvider'
import { PropertiesBlock, type PropertiesEditContext } from '@/components/viewer/PropertiesBlock'
import { OpConfirm } from '@/components/viewer/PropertyOperation'
import { onPageChangeExpected } from '@/components/viewer/page-change'
import { isUserBusy } from '@/lib/page-watch'
import type { PageProperty } from '@/builder/types'
import type { OpStatus } from '@/lib/property-ops'

const BASE = 'Notes/My Base.base'
const ROWS: PageProperty[] = [
  { key: 'status', type: 'text', value: 'todo', html: '<span class="vault-prop-chip">todo</span>', select: true },
  { key: 'rating', type: 'number', value: 3, html: '3' },
  { key: 'ID', type: 'text', value: 'a1', html: 'a1', locked: 'readonly' },
]
const CONFIG = { version: 'v1', base: { order: [], properties: {} }, uses: {}, locks: { ID: 'readonly' }, otherBase: {}, orphan: false, options: {} }
const PREVIEW = { total: 4, changed: 3, lost: 0, outside: 0, failing: 0, skipped: [], warnings: [] }
const RUNNING: OpStatus = { state: 'running', id: 'op-1', base: BASE, op: { kind: 'delete', key: 'rating' }, done: 1, written: 1, total: 4, failures: [] }
// Parada com 3 notas conferidas, 2 delas gravadas (a outra já estava no estado final).
const STOPPED: OpStatus = { ...RUNNING, state: 'incomplete', done: 3, written: 2 }

const edit = (operation?: OpStatus): PropertiesEditContext => ({
  slug: 'my-vault', pagePath: 'Games/N1', base: BASE, manage: { base: BASE, ...(operation ? { operation } : {}) },
})
const view = (e?: PropertiesEditContext, rows: PageProperty[] = ROWS) => (
  <I18nProvider locale="pt-BR">
    <PropertiesBlock properties={rows} edit={e} showLocks={e !== undefined} />
  </I18nProvider>
)

// ─── fetch em stub: respostas em fila, na ordem das chamadas ───────────────────
type Reply = { status: number; body: unknown }
type Call = { url: string; method: string; body: unknown }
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

// `reject` faz o fetch falhar, como uma tentativa que fica sem resposta (rede, prazo esgotado).
function defer(): { promise: Promise<Reply>; resolve: (r: Reply) => void; reject: (e: Error) => void } {
  let resolve!: (r: Reply) => void
  let reject!: (e: Error) => void
  const promise = new Promise<Reply>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0))
  })
}

const keyButton = (el: HTMLElement, key: string) =>
  Array.from(el.querySelectorAll<HTMLButtonElement>('.vault-prop-keybtn')).find(b => b.textContent === key)!
const popup = (el: HTMLElement) => el.querySelector<HTMLElement>('.vault-prop-keymenu')
const items = (el: HTMLElement) =>
  Array.from(el.querySelectorAll<HTMLElement>('.vault-prop-keymenu [role^="menuitem"]'))
const item = (el: HTMLElement, label: string) =>
  items(el).find(i => i.textContent === label) ?? items(el).find(i => i.textContent?.startsWith(label))!
const button = (el: HTMLElement, label: string) =>
  Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === label)
const keysShown = (el: HTMLElement) =>
  Array.from(el.querySelectorAll('.vault-prop .vault-prop-key')).map(k => k.textContent)

async function openMenu(el: HTMLElement, key: string, config: unknown = CONFIG) {
  replies.push({ status: 200, body: config })
  fireEvent.click(keyButton(el, key))
  await flush()
}

describe('quem vê o menu', () => {
  it('leitor e nota sem base não têm controle nenhum', () => {
    const reader = render(view())
    expect(reader.container.querySelector('.vault-prop-keybtn, .vault-prop-add-btn, .vault-prop-op')).toBeNull()
    reader.unmount()
    const noBase = render(view({ slug: 'my-vault', pagePath: 'Games/N1' }))
    expect(noBase.container.querySelector('.vault-prop-keybtn, .vault-prop-add-btn, .vault-prop-op')).toBeNull()
    expect(calls).toEqual([])
  })

  it('o nome é texto, nunca HTML', () => {
    const rows: PageProperty[] = [{ key: '<b>x</b>', type: 'text', value: 'a', html: 'a' }]
    const { container } = render(view(edit(), rows))
    expect(keyButton(container, '<b>x</b>')).toBeTruthy()
    expect(container.querySelector('.vault-prop-key b')).toBeNull()
  })
})

describe('abrir e fechar', () => {
  it('clique no nome abre o menu, que lê a configuração da base; aberto conta em isUserBusy', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    expect(calls[0].url).toBe('/api/vault/my-vault/property-config?base=Notes%2FMy%20Base.base')
    expect(popup(container)?.classList.contains('is-open')).toBe(true)
    expect(popup(container)?.getAttribute('aria-label')).toBe('Propriedade rating')
    expect(keyButton(container, 'rating').getAttribute('aria-expanded')).toBe('true')
    expect(isUserBusy(document, 0, 1e12)).toBe(true)
  })

  it('Enter no nome abre', async () => {
    const { container } = render(view(edit()))
    replies.push({ status: 200, body: CONFIG })
    fireEvent.keyDown(keyButton(container, 'rating'), { key: 'Enter' })
    await flush()
    expect(popup(container)).not.toBeNull()
  })

  it('Esc fecha e o foco volta ao nome', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(popup(container)).toBeNull()
    expect(document.activeElement).toBe(keyButton(container, 'rating'))
    expect(isUserBusy(document, 0, 1e12)).toBe(false)
  })

  // O jsdom não faz a ação padrão do mousedown: no navegador, depois dos ouvintes, o foco vai
  // para o controle focável sob o ponteiro, ou sai para o body quando não há um.
  function pressOutside(target: HTMLElement) {
    if (!fireEvent.mouseDown(target)) return
    const focusable = target.closest<HTMLElement>('button, input, select, textarea, a[href], [tabindex]')
    if (focusable) focusable.focus()
    else (document.activeElement as HTMLElement | null)?.blur()
  }

  it('clique fora fecha e o foco volta ao nome, depois da ação padrão do mousedown', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    pressOutside(document.body)
    await flush()
    expect(popup(container)).toBeNull()
    expect(document.activeElement).toBe(keyButton(container, 'rating'))
  })

  it('clique fora num controle focável fecha e deixa o foco nele', async () => {
    const { container } = render(view(edit()))
    const other = document.body.appendChild(document.createElement('input'))
    try {
      await openMenu(container, 'rating')
      pressOutside(other)
      await flush()
      expect(popup(container)).toBeNull()
      expect(document.activeElement).toBe(other)
    } finally {
      other.remove()
    }
  })

  it('setas navegam entre o nome e os itens', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    const name = container.querySelector<HTMLInputElement>('.vault-prop-keymenu-name')!
    expect(document.activeElement).toBe(name)
    expect(name.value).toBe('rating')
    const seen: string[] = []
    for (let i = 0; i < 5; i++) {
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
      seen.push(document.activeElement === name ? 'nome' : document.activeElement!.querySelector('.vault-prop-keymenu-label')!.textContent!)
    }
    expect(seen).toEqual(['Tipo', 'Visibilidade', 'Duplicar', 'Excluir', 'nome'])
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(document.activeElement!.querySelector('.vault-prop-keymenu-label')!.textContent).toBe('Excluir')
  })
})

describe('itens bloqueados', () => {
  it('chave travada: o item fica apagado com o motivo e não faz nada', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'ID')
    const name = container.querySelector<HTMLInputElement>('.vault-prop-keymenu-name')!
    expect(name.readOnly).toBe(true)
    expect(name.getAttribute('aria-disabled')).toBe('true')
    for (const label of ['Tipo', 'Excluir']) {
      expect(item(container, label).getAttribute('aria-disabled')).toBe('true')
    }
    // O motivo é o do nome: aparece uma vez, embaixo dele, não repetido em cada item.
    expect(popup(container)!.textContent!.split('Somente leitura').length - 1).toBe(1)
    fireEvent.click(item(container, 'Excluir'))
    fireEvent.keyDown(name, { key: 'Enter' })
    await flush()
    expect(calls).toHaveLength(1)
    expect(item(container, 'Visibilidade').getAttribute('aria-disabled')).toBeNull()
  })

  it('operação em andamento no vault: os itens de operação ficam apagados', async () => {
    const { container } = render(view(edit(RUNNING)))
    await openMenu(container, 'status')
    for (const label of ['Tipo', 'Duplicar', 'Excluir']) {
      expect(item(container, label).getAttribute('aria-disabled')).toBe('true')
    }
    expect(popup(container)!.textContent!.split('Há uma operação em andamento neste vault').length - 1).toBe(1)
  })
})

describe('operações com confirmação', () => {
  it('renomear: Enter no nome mostra a prévia com as contagens, a perda em destaque, e inicia', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    const name = container.querySelector<HTMLInputElement>('.vault-prop-keymenu-name')!
    fireEvent.change(name, { target: { value: 'score' } })
    replies.push({
      status: 200,
      body: { ...PREVIEW, lost: 2, outside: 1, skipped: [{ reason: 'conflict', count: 1 }], warnings: ['formula'] },
    })
    fireEvent.keyDown(name, { key: 'Enter' })
    await flush()
    expect(calls[1]).toEqual({
      url: '/api/vault/my-vault/property-ops/preview', method: 'POST',
      body: { base: BASE, op: { kind: 'rename', key: 'rating', to: 'score' } },
    })
    const text = popup(container)!.textContent!
    expect(text).toContain('Renomear "rating" para "score"')
    expect(text).toContain('Notas que mudam: 3 de 4')
    expect(container.querySelector('.vault-prop-op-lost')?.textContent).toBe('Notas que perdem valor: 2')
    expect(text).toContain('Ficam de fora, em mais de uma base: 1')
    expect(text).toContain('Notas fora da base com essa propriedade (não mudam): 1')
    expect(text).toContain('Uma fórmula da base lê essa propriedade e não será atualizada')
    replies.push({ status: 202, body: { ...RUNNING, op: { kind: 'rename', key: 'rating', to: 'score' } } })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    expect(calls[2]).toEqual({
      url: '/api/vault/my-vault/property-ops', method: 'POST',
      body: { base: BASE, op: { kind: 'rename', key: 'rating', to: 'score' }, confirmedLost: 2 },
    })
    expect(popup(container)).toBeNull()
    expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Atualizando as notas: 1 de 4 conferidas')
  })

  it('tipo: o atual vem marcado, e outro pede a prévia de retype', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    fireEvent.click(item(container, 'Tipo'))
    expect(item(container, 'Número').getAttribute('aria-checked')).toBe('true')
    replies.push({ status: 200, body: PREVIEW })
    fireEvent.click(item(container, 'Texto'))
    await flush()
    expect(calls[1].body).toEqual({ base: BASE, op: { kind: 'retype', key: 'rating', format: 'text' } })
    expect(popup(container)!.textContent).toContain('Mudar "rating" para Texto')
    expect(container.querySelector('.vault-prop-op-lost')).toBeNull()
    fireEvent.click(button(container, 'Cancelar')!)
    expect(item(container, 'Tipo')).toBeTruthy()
    expect(calls).toHaveLength(2)
  })

  it('excluir: confirmação com a perda; a recusa da prévia aparece sem Confirmar', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    replies.push({ status: 200, body: { ...PREVIEW, refusal: { code: 'other-type', detail: 'number em 2 notas fora do grupo' } } })
    fireEvent.click(item(container, 'Excluir'))
    await flush()
    expect(calls[1].body).toEqual({ base: BASE, op: { kind: 'delete', key: 'rating' } })
    expect(popup(container)!.textContent).toContain('Esse nome é usado fora da base com outro tipo: number em 2 notas fora do grupo')
    expect(button(container, 'Confirmar')).toBeUndefined()
  })

  it('perda maior no início: mostra a prévia nova e confirma de novo com ela', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    replies.push({ status: 200, body: { ...PREVIEW, lost: 1 } })
    fireEvent.click(item(container, 'Excluir'))
    await flush()
    replies.push({ status: 409, body: { error: 'x', code: 'lost', preview: { ...PREVIEW, lost: 5 } } })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    expect(popup(container)!.textContent).toContain('Mais valores se perderiam do que você confirmou')
    expect(container.querySelector('.vault-prop-op-lost')?.textContent).toBe('Notas que perdem valor: 5')
    replies.push({ status: 202, body: RUNNING })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    expect(calls[3].body).toEqual({ base: BASE, op: { kind: 'delete', key: 'rating' }, confirmedLost: 5 })
  })
})

describe('visibilidade', () => {
  it('salva na hora: a linha vai para trás do "mais" antes da resposta', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    fireEvent.click(item(container, 'Visibilidade'))
    expect(item(container, 'Sempre').getAttribute('aria-checked')).toBe('true')
    const answer = defer()
    replies.push(answer.promise)
    fireEvent.click(item(container, 'Ocultar'))
    await flush()
    expect(calls[1]).toEqual({
      url: '/api/vault/my-vault/property-config', method: 'PATCH',
      body: { base: BASE, version: 'v1', change: { kind: 'visibility', key: 'rating', visibility: 'hide' } },
    })
    expect(keysShown(container)).toEqual(['status', 'ID'])
    expect(document.activeElement?.classList.contains('vault-prop-more')).toBe(true)
    answer.resolve({ status: 200, body: { ...CONFIG, version: 'v2' } })
    await flush()
    expect(keysShown(container)).toEqual(['status', 'ID'])
  })

  it('503 (entrada que não se lê): a linha volta e o erro aparece nela', async () => {
    const { container } = render(view(edit()))
    const before = keysShown(container)
    await openMenu(container, 'rating')
    fireEvent.click(item(container, 'Visibilidade'))
    replies.push({ status: 503, body: { error: 'A configuração de propriedades do vault não pôde ser lida' } })
    fireEvent.click(item(container, 'Ocultar'))
    await flush()
    expect(keysShown(container)).toEqual(before)
    expect(before).toContain('rating')
    // A linha foi para trás do "mais" e voltou: o menu desmontou, e o erro fica na própria linha.
    expect(container.querySelector('.vault-prop-error[role="alert"]')?.textContent).toBe(
      'A configuração de propriedades do vault não pôde ser lida',
    )
    // O menu sumiu com a linha: o foco não fica perdido no body, vai para o nome dela.
    expect(document.activeElement).toBe(keyButton(container, 'rating'))
  })

  it('falha com o menu já fechado e a linha à mostra: o motivo aparece na linha', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    fireEvent.click(item(container, 'Visibilidade'))
    const answer = defer()
    replies.push(answer.promise)
    fireEvent.click(item(container, 'Ocultar vazia'))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(popup(container)).toBeNull()
    answer.resolve({ status: 422, body: { error: 'x', code: 'orphan' } })
    await flush()
    expect(container.querySelector('.vault-prop .vault-prop-error[role="alert"]')?.textContent).toBe(
      'A configuração tem uma entrada de base órfã; religue-a antes',
    )
    expect(document.activeElement).toBe(keyButton(container, 'rating'))
  })

  it.each([[200, []], [422, ['no menu']]] as const)('o erro que ficou na linha sai ao reabrir o menu: depois de um %i, só o da tentativa nova', async (status, where) => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    fireEvent.click(item(container, 'Visibilidade'))
    const answer = defer()
    replies.push(answer.promise)
    fireEvent.click(item(container, 'Ocultar vazia'))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    answer.resolve({ status: 422, body: { error: 'x', code: 'orphan' } })
    await flush()
    const alerts = () => Array.from(container.querySelectorAll('[role="alert"]')).map(a => (a.closest('.vault-prop-keymenu') ? 'no menu' : 'na linha'))
    expect(alerts()).toEqual(['na linha'])
    // O menu de outra propriedade não tira o aviso desta.
    await openMenu(container, 'status')
    expect(alerts()).toEqual(['na linha'])
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await openMenu(container, 'rating')
    expect(alerts()).toEqual([])
    fireEvent.click(item(container, 'Visibilidade'))
    replies.push(status === 200 ? { status, body: { ...CONFIG, version: 'v2' } } : { status, body: { error: 'x', code: 'orphan' } })
    fireEvent.click(item(container, 'Ocultar vazia'))
    await flush()
    expect(alerts()).toEqual(where)
  })

  it('409: volta o que era, avisa, mantém o menu e usa a versão nova', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'status')
    fireEvent.click(item(container, 'Visibilidade'))
    replies.push({ status: 409, body: { error: 'x', version: 'v9', base: { order: [], properties: {} } } })
    fireEvent.click(item(container, 'Ocultar vazia'))
    await flush()
    expect(popup(container)).not.toBeNull()
    expect(popup(container)!.textContent).toContain('A configuração mudou nesse meio-tempo')
    replies.push({ status: 200, body: { ...CONFIG, version: 'v10' } })
    fireEvent.click(item(container, 'Visibilidade'))
    fireEvent.click(item(container, 'Ocultar vazia'))
    await flush()
    expect((calls[2].body as { version: string }).version).toBe('v9')
  })
})

// O servidor recusa com 429 antes de gravar, e o cliente reenvia sozinho: enquanto espera, um aviso
// no bloco, que não mexe no foco e segura o refresh da aba. Relógio falso só depois de o menu abrir
// (`openMenu` espera com timers de verdade).
describe('servidor ocupado (429) na configuração e nas operações', () => {
  const BUSY: Reply = { status: 429, body: { error: 'busy', retryAfterMs: 500 } }
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const waitNote = (el: HTMLElement) => el.querySelector<HTMLElement>('.vault-prop-wait')
  function expectWaiting(el: HTMLElement) {
    const note = waitNote(el)
    expect(note?.getAttribute('role')).toBe('status')
    expect(note?.classList.contains('is-waiting')).toBe(true)
    expect(note?.textContent).toBe('Aguarde, sua edição está sendo salva…')
    expect(note?.closest('.vault-properties')).not.toBeNull()
  }

  afterEach(() => { vi.useRealTimers() })

  it('visibilidade: 429 e depois 200, o aviso aparece e some, e a mudança fica', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    fireEvent.click(item(container, 'Visibilidade'))
    vi.useFakeTimers()
    replies.push(BUSY, { status: 200, body: { ...CONFIG, version: 'v2' } })
    fireEvent.click(item(container, 'Ocultar'))
    await tick(0)
    expectWaiting(container)
    expect(keysShown(container)).toEqual(['status', 'ID'])
    const focused = document.activeElement
    expect(focused?.classList.contains('vault-prop-more')).toBe(true)
    // O menu sumiu com a linha: só a espera segura o refresh da aba.
    expect(popup(container)).toBeNull()
    expect(isUserBusy(document, 0, 1e12)).toBe(true)

    await tick(500)
    expect(calls).toHaveLength(3)
    expect(calls[2]).toEqual(calls[1])
    expect(waitNote(container)).toBeNull()
    expect(keysShown(container)).toEqual(['status', 'ID'])
    expect(container.querySelector('.vault-prop-error')).toBeNull()
    expect(document.activeElement).toBe(focused)
    expect(isUserBusy(document, 0, 1e12)).toBe(false)
  })

  it('visibilidade: 429 até o prazo, a linha volta e o erro "ocupado" aparece nela', async () => {
    const { container } = render(view(edit()))
    const before = keysShown(container)
    await openMenu(container, 'rating')
    fireEvent.click(item(container, 'Visibilidade'))
    vi.useFakeTimers()
    for (let i = 0; i < 70; i++) replies.push(BUSY)
    fireEvent.click(item(container, 'Ocultar'))
    await tick(0)
    expectWaiting(container)
    await tick(30_000)
    expect(waitNote(container)).toBeNull()
    expect(keysShown(container)).toEqual(before)
    expect(container.querySelector('.vault-prop-error[role="alert"]')?.textContent).toBe(
      'O servidor está ocupado. Tente de novo em instantes.',
    )
  })

  it('operação pelo menu: 429 na prévia, o aviso aparece e some, e a confirmação chega', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    vi.useFakeTimers()
    replies.push(BUSY, { status: 200, body: PREVIEW })
    fireEvent.click(item(container, 'Duplicar'))
    await tick(0)
    expectWaiting(container)
    expect(popup(container)!.textContent).toContain('Conferindo as notas…')
    const focused = document.activeElement
    await tick(500)
    expect(calls.slice(1).map(c => c.url)).toEqual([
      '/api/vault/my-vault/property-ops/preview', '/api/vault/my-vault/property-ops/preview',
    ])
    expect(waitNote(container)).toBeNull()
    expect(popup(container)!.textContent).toContain('Notas que mudam: 3 de 4')
    expect(document.activeElement).toBe(focused)
  })

  it('+ Adicionar: 429 na prévia e no início, o aviso aparece e some nos dois, e a operação começa', async () => {
    vi.useFakeTimers()
    const { container } = render(view(edit()))
    fireEvent.click(container.querySelector<HTMLButtonElement>('.vault-prop-add-btn')!)
    fireEvent.change(container.querySelector<HTMLInputElement>('.vault-prop-add input')!, { target: { value: 'mood' } })
    replies.push(BUSY, { status: 200, body: PREVIEW })
    fireEvent.click(button(container, 'Adicionar')!)
    await tick(0)
    expectWaiting(container)
    await tick(500)
    expect(waitNote(container)).toBeNull()
    expect(container.querySelector('.vault-prop-add')!.textContent).toContain('Notas que mudam: 3 de 4')

    replies.push(BUSY, { status: 202, body: { ...RUNNING, op: { kind: 'create', key: 'mood', format: 'text' } } })
    fireEvent.click(button(container, 'Confirmar')!)
    await tick(0)
    expectWaiting(container)
    await tick(500)
    expect(calls.map(c => c.url)).toEqual([
      '/api/vault/my-vault/property-ops/preview', '/api/vault/my-vault/property-ops/preview',
      '/api/vault/my-vault/property-ops', '/api/vault/my-vault/property-ops',
    ])
    expect(waitNote(container)).toBeNull()
    expect(container.querySelector('.vault-prop-add.is-open')).toBeNull()
    expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Atualizando as notas: 1 de 4 conferidas')
  })

  it('faixa: 429 ao Continuar, o aviso aparece e some, e a operação retoma', async () => {
    vi.useFakeTimers()
    const { container } = render(view(edit(STOPPED)))
    const strip = () => container.querySelector<HTMLElement>('.vault-prop-op')!
    replies.push(BUSY, { status: 200, body: { ...PREVIEW, total: 1, changed: 1 } })
    fireEvent.click(button(container, 'Continuar')!)
    await tick(0)
    expectWaiting(container)
    await tick(500)
    expect(waitNote(container)).toBeNull()
    replies.push(BUSY, { status: 202, body: RUNNING })
    fireEvent.click(button(container, 'Confirmar')!)
    await tick(0)
    expectWaiting(container)
    await tick(500)
    expect(calls.map(c => c.url)).toEqual([
      '/api/vault/my-vault/property-ops/preview', '/api/vault/my-vault/property-ops/preview',
      '/api/vault/my-vault/property-ops/resume', '/api/vault/my-vault/property-ops/resume',
    ])
    expect(waitNote(container)).toBeNull()
    expect(strip().textContent).toContain('Atualizando as notas: 1 de 4 conferidas')
  })

  it('desmontar durante a espera: nenhuma requisição nova', async () => {
    const { container, unmount } = render(view(edit()))
    await openMenu(container, 'rating')
    fireEvent.click(item(container, 'Visibilidade'))
    vi.useFakeTimers()
    replies.push(BUSY, BUSY, BUSY)
    fireEvent.click(item(container, 'Ocultar'))
    await tick(0)
    expectWaiting(container)
    unmount()
    await tick(10_000)
    expect(calls).toHaveLength(2)
  })

  // Desistir durante a espera (Cancelar, Esc, o formulário que fecha) interrompe o reenvio: nenhuma
  // tentativa nova, nenhuma operação começa, e a tela volta ao que era, sem aviso nem erro. A resposta
  // que viria depois (202) fica na fila sem ser pedida. Depois de desistir do início, o estado da
  // operação é relido uma vez (um GET, não uma tentativa nova): o cliente não distingue a espera
  // interrompida de uma tentativa que estava no servidor e ficou sem resposta.
  describe('desistir durante a espera', () => {
    const START = (op: unknown): Reply => ({ status: 202, body: { ...RUNNING, op } })
    const IDLE: Reply = { status: 200, body: { state: 'idle', done: 0, written: 0, total: 0, failures: [] } }
    const REREAD = ['GET', '/api/vault/my-vault/property-ops']

    it('menu: Cancelar durante a espera do início', async () => {
      const { container } = render(view(edit()))
      await openMenu(container, 'rating')
      replies.push({ status: 200, body: PREVIEW })
      fireEvent.click(item(container, 'Duplicar'))
      await flush()
      vi.useFakeTimers()
      replies.push(BUSY, IDLE, START({ kind: 'duplicate', key: 'rating' }))
      fireEvent.click(button(container, 'Confirmar')!)
      await tick(0)
      expectWaiting(container)
      fireEvent.click(button(container, 'Cancelar')!)
      await tick(0)
      expect(waitNote(container)).toBeNull()
      await tick(60_000)
      expect(calls.slice(2).map(c => [c.method, c.url])).toEqual([
        ['POST', '/api/vault/my-vault/property-ops'], REREAD,
      ])
      expect(replies).toHaveLength(1)
      expect(container.querySelector('.vault-prop-op')).toBeNull()
      expect(popup(container)!.querySelector('.vault-prop-op-confirm, .vault-prop-error')).toBeNull()
      // O Cancelar volta ao painel principal do menu, com o foco no nome, como sempre.
      expect(document.activeElement).toBe(popup(container)!.querySelector('input.vault-prop-keymenu-name'))
    })

    it('menu: Esc durante a espera da prévia fecha o menu', async () => {
      const { container } = render(view(edit()))
      await openMenu(container, 'rating')
      vi.useFakeTimers()
      replies.push(BUSY, { status: 200, body: PREVIEW })
      fireEvent.click(item(container, 'Duplicar'))
      await tick(0)
      expectWaiting(container)
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      await tick(0)
      expect(popup(container)).toBeNull()
      expect(waitNote(container)).toBeNull()
      await tick(60_000)
      expect(calls).toHaveLength(2)
      expect(document.activeElement).toBe(keyButton(container, 'rating'))
    })

    it('+ Adicionar: Cancelar durante a espera do início volta ao formulário', async () => {
      vi.useFakeTimers()
      const { container } = render(view(edit()))
      fireEvent.click(container.querySelector<HTMLButtonElement>('.vault-prop-add-btn')!)
      fireEvent.change(container.querySelector<HTMLInputElement>('.vault-prop-add input')!, { target: { value: 'mood' } })
      replies.push({ status: 200, body: PREVIEW })
      fireEvent.click(button(container, 'Adicionar')!)
      await tick(0)
      replies.push(BUSY, IDLE, START({ kind: 'create', key: 'mood', format: 'text' }))
      fireEvent.click(button(container, 'Confirmar')!)
      await tick(0)
      expectWaiting(container)
      fireEvent.click(button(container, 'Cancelar')!)
      await tick(0)
      expect(waitNote(container)).toBeNull()
      await tick(60_000)
      expect(calls.slice(1).map(c => [c.method, c.url])).toEqual([
        ['POST', '/api/vault/my-vault/property-ops'], REREAD,
      ])
      expect(replies).toHaveLength(1)
      expect(container.querySelector('.vault-prop-op')).toBeNull()
      const name = container.querySelector<HTMLInputElement>('.vault-prop-add-form input')!
      expect(name.value).toBe('mood')
      expect(document.activeElement).toBe(name)
      expect(container.querySelector('.vault-prop-add .vault-prop-error')).toBeNull()
    })

    it('+ Adicionar: Esc durante a espera da prévia fecha o formulário', async () => {
      vi.useFakeTimers()
      const { container } = render(view(edit()))
      fireEvent.click(container.querySelector<HTMLButtonElement>('.vault-prop-add-btn')!)
      fireEvent.change(container.querySelector<HTMLInputElement>('.vault-prop-add input')!, { target: { value: 'mood' } })
      replies.push(BUSY, { status: 200, body: PREVIEW })
      fireEvent.click(button(container, 'Adicionar')!)
      await tick(0)
      expectWaiting(container)
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      await tick(0)
      expect(container.querySelector('.vault-prop-add.is-open')).toBeNull()
      expect(waitNote(container)).toBeNull()
      await tick(60_000)
      expect(calls).toHaveLength(1)
      expect(document.activeElement).toBe(container.querySelector('.vault-prop-add-btn'))
    })

    it('faixa: Cancelar durante a espera do Continuar e do Abandonar', async () => {
      vi.useFakeTimers()
      const { container } = render(view(edit(STOPPED)))
      const strip = () => container.querySelector<HTMLElement>('.vault-prop-op')!
      for (const [label, note, done] of [
        ['Continuar', { ...PREVIEW, total: 1, changed: 1 }, RUNNING],
        ['Abandonar', { ...PREVIEW, left: 2 }, { ...STOPPED, state: 'done' }],
      ] as const) {
        calls = []
        replies.length = 0
        replies.push({ status: 200, body: note })
        fireEvent.click(button(container, label)!)
        await tick(0)
        // A releitura acha a mesma operação parada: nada muda na faixa.
        replies.push(BUSY, { status: 200, body: STOPPED }, { status: 202, body: done })
        fireEvent.click(button(container, 'Confirmar')!)
        await tick(0)
        expectWaiting(container)
        fireEvent.click(button(container, 'Cancelar')!)
        await tick(0)
        expect(waitNote(container)).toBeNull()
        await tick(60_000)
        expect(calls.map(c => [c.method, c.url])).toEqual([
          ['POST', '/api/vault/my-vault/property-ops/preview'], ['POST', '/api/vault/my-vault/property-ops/resume'], REREAD,
        ])
        expect(replies).toHaveLength(1)
        expect(strip().classList.contains('is-confirming')).toBe(false)
        expect(strip().textContent).toContain('A operação parou no meio; notas gravadas até aqui: 2')
        expect(strip().querySelector('.vault-prop-error')).toBeNull()
        expect(document.activeElement).toBe(button(container, label))
      }
    })
  })
})

describe('+ Adicionar propriedade', () => {
  it('nome e tipo, prévia, confirmação e início', async () => {
    const { container } = render(view(edit()))
    const add = container.querySelector<HTMLButtonElement>('.vault-prop-add-btn')!
    expect(add.textContent).toBe('+ Adicionar propriedade')
    fireEvent.click(add)
    expect(isUserBusy(document, 0, 1e12)).toBe(true)
    const name = container.querySelector<HTMLInputElement>('.vault-prop-add input')!
    expect(document.activeElement).toBe(name)
    const type = container.querySelector<HTMLSelectElement>('.vault-prop-add select')!
    expect(type.querySelector<HTMLOptionElement>('option[value="relation"]')?.disabled).toBe(false)
    fireEvent.change(name, { target: { value: 'mood' } })
    fireEvent.change(type, { target: { value: 'select' } })
    replies.push({ status: 200, body: PREVIEW })
    fireEvent.click(button(container, 'Adicionar')!)
    await flush()
    expect(calls[0].body).toEqual({ base: BASE, op: { kind: 'create', key: 'mood', format: 'select' } })
    expect(container.querySelector('.vault-prop-add')!.textContent).toContain('Adicionar "mood" (Seleção)')
    replies.push({ status: 202, body: { ...RUNNING, op: { kind: 'create', key: 'mood', format: 'select' } } })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    expect(calls[1].body).toEqual({ base: BASE, op: { kind: 'create', key: 'mood', format: 'select' }, confirmedLost: 0 })
    expect(container.querySelector('.vault-prop-add.is-open')).toBeNull()
    expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Atualizando as notas: 1 de 4 conferidas')
  })

  it('operação que começa com o formulário aberto: o motivo aparece nele e o envio não chama nada', async () => {
    const { container, rerender } = render(view(edit()))
    fireEvent.click(container.querySelector<HTMLButtonElement>('.vault-prop-add-btn')!)
    fireEvent.change(container.querySelector<HTMLInputElement>('.vault-prop-add input')!, { target: { value: 'mood' } })
    expect(container.querySelector('.vault-prop-add .vault-prop-error')).toBeNull()
    rerender(view(edit(RUNNING)))
    const why = container.querySelector<HTMLElement>('.vault-prop-add-form .vault-prop-error[role="alert"]')
    expect(why?.textContent).toBe('Há uma operação em andamento neste vault')
    const submit = button(container, 'Adicionar')!
    expect(submit.getAttribute('aria-disabled')).toBe('true')
    expect(submit.getAttribute('aria-describedby')).toBe(why!.id)
    fireEvent.click(submit)
    await flush()
    expect(calls.filter(c => c.url.includes('/preview'))).toEqual([])
    expect(container.querySelector<HTMLInputElement>('.vault-prop-add input')!.value).toBe('mood')
  })

  it('Esc fecha e o foco volta ao botão', () => {
    const { container } = render(view(edit()))
    const add = container.querySelector<HTMLButtonElement>('.vault-prop-add-btn')!
    fireEvent.click(add)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(container.querySelector('.vault-prop-add.is-open')).toBeNull()
    expect(document.activeElement).toBe(container.querySelector('.vault-prop-add-btn'))
  })
})

describe('faixa da operação', () => {
  it('em andamento: mostra o progresso, acompanha e mostra o fim', async () => {
    const { container } = render(view(edit(RUNNING)))
    expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Atualizando as notas: 1 de 4 conferidas')
    replies.push({ status: 200, body: { ...RUNNING, state: 'done', done: 4, written: 3 } })
    await act(async () => { await new Promise(r => setTimeout(r, 1100)) })
    await flush()
    expect(calls[0].url).toBe('/api/vault/my-vault/property-ops')
    expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Notas gravadas: 3')
    fireEvent.click(button(container, 'Fechar')!)
    expect(container.querySelector('.vault-prop-op')).toBeNull()
    // Fechar leva o foco ao nome da propriedade da operação, que ainda é uma linha do bloco.
    expect(document.activeElement).toBe(keyButton(container, 'rating'))
  })

  it('Fechar sem a linha da propriedade (excluída) leva o foco ao título do bloco', async () => {
    const done: OpStatus = { ...RUNNING, state: 'running', op: { kind: 'delete', key: 'gone' } }
    const { container } = render(view(edit(done)))
    replies.push({ status: 200, body: { ...done, state: 'done', done: 4, written: 4 } })
    await act(async () => { await new Promise(r => setTimeout(r, 1100)) })
    await flush()
    fireEvent.click(button(container, 'Fechar')!)
    expect(document.activeElement).toBe(container.querySelector('summary.vault-properties-summary'))
  })

  it('Fechar depois de renomear leva o foco ao nome novo quando a linha já o tem', async () => {
    const rows: PageProperty[] = [...ROWS.filter(r => r.key !== 'rating'), { key: 'score', type: 'number', value: 3, html: '3' }]
    const run: OpStatus = { ...RUNNING, op: { kind: 'rename', key: 'rating', to: 'score' } }
    const { container } = render(view(edit(run), rows))
    replies.push({ status: 200, body: { ...run, state: 'done', done: 4, written: 4 } })
    await act(async () => { await new Promise(r => setTimeout(r, 1100)) })
    await flush()
    fireEvent.click(button(container, 'Fechar')!)
    expect(document.activeElement).toBe(keyButton(container, 'score'))
  })

  it('operação de outra base não aparece aqui', () => {
    const { container } = render(view(edit({ ...STOPPED, base: 'Notes/Other.base' })))
    expect(container.querySelector('.vault-prop-op')).toBeNull()
  })

  it('parada: Continuar mostra a prévia do que falta e retoma', async () => {
    const { container } = render(view(edit(STOPPED)))
    const strip = () => container.querySelector<HTMLElement>('.vault-prop-op')!
    expect(strip().textContent).toContain('A operação parou no meio; notas gravadas até aqui: 2')
    replies.push({ status: 200, body: { ...PREVIEW, total: 1, changed: 1, lost: 1 } })
    fireEvent.click(button(container, 'Continuar')!)
    await flush()
    expect(calls[0]).toEqual({ url: '/api/vault/my-vault/property-ops/preview', method: 'POST', body: { resume: true } })
    expect(strip().classList.contains('is-confirming')).toBe(true)
    expect(strip().textContent).toContain('Notas que mudam: 1 de 1')
    expect(strip().querySelector('.vault-prop-op-lost')?.textContent).toBe('Notas que perdem valor: 1')
    replies.push({ status: 202, body: RUNNING })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    expect(calls[1]).toEqual({
      url: '/api/vault/my-vault/property-ops/resume', method: 'POST', body: { action: 'continue', confirmedLost: 1, id: 'op-1' },
    })
    expect(strip().textContent).toContain('Atualizando as notas: 1 de 4 conferidas')
    // A confirmação saiu: o foco vai para a faixa, não fica perdido no body.
    expect(strip().tabIndex).toBe(-1)
    expect(document.activeElement).toBe(strip())
  })

  it('parada ao renomear uma opção: a recusa exists da prévia do Continuar fala da opção, sem Confirmar', async () => {
    const stopped: OpStatus = { ...STOPPED, op: { kind: 'rename-option', key: 'status', option: 'todo', to: 'pending' } }
    const { container } = render(view(edit(stopped)))
    const strip = () => container.querySelector<HTMLElement>('.vault-prop-op')!
    replies.push({ status: 200, body: { ...PREVIEW, total: 2, changed: 2, refusal: { code: 'exists' } } })
    fireEvent.click(button(container, 'Continuar')!)
    await flush()
    expect(strip().querySelector('[role="alert"]')?.textContent).toBe('Já existe uma opção com esse nome')
    expect(button(container, 'Confirmar')).toBeFalsy()
  })

  it('confirmação com notas que vão falhar: mostra quantas ficam para o Continuar', async () => {
    const { container } = render(view(edit(STOPPED)))
    const strip = () => container.querySelector<HTMLElement>('.vault-prop-op')!
    replies.push({ status: 200, body: { ...PREVIEW, total: 2, changed: 1, failing: 1 } })
    fireEvent.click(button(container, 'Continuar')!)
    await flush()
    expect(strip().textContent).toContain('Notas que vão falhar e ficar para o Continuar: 1')
  })

  it('confirmação sem notas que vão falhar não fala delas', async () => {
    const { container } = render(view(edit(STOPPED)))
    replies.push({ status: 200, body: { ...PREVIEW, total: 1, changed: 1 } })
    fireEvent.click(button(container, 'Continuar')!)
    await flush()
    expect(container.querySelector('.vault-prop-op')!.textContent).not.toContain('vão falhar')
  })

  it('Cancelar na confirmação devolve o foco ao botão que a abriu', async () => {
    const { container } = render(view(edit(STOPPED)))
    replies.push({ status: 200, body: { ...PREVIEW, total: 1, changed: 1 } })
    fireEvent.click(button(container, 'Continuar')!)
    await flush()
    expect(document.activeElement).toBe(button(container, 'Cancelar'))
    fireEvent.click(button(container, 'Cancelar')!)
    expect(document.activeElement).toBe(button(container, 'Continuar'))
    replies.push({ status: 200, body: { ...PREVIEW, total: 1, changed: 1, left: 1 } })
    fireEvent.click(button(container, 'Abandonar')!)
    await flush()
    fireEvent.click(button(container, 'Cancelar')!)
    expect(document.activeElement).toBe(button(container, 'Abandonar'))
  })

  it('parada: Continuar com a perda maior na hora mostra a prévia nova, e confirmar de novo manda essa perda', async () => {
    const { container } = render(view(edit(STOPPED)))
    const strip = () => container.querySelector<HTMLElement>('.vault-prop-op')!
    replies.push({ status: 200, body: { ...PREVIEW, total: 1, changed: 1, lost: 0 } })
    fireEvent.click(button(container, 'Continuar')!)
    await flush()
    replies.push({
      status: 409,
      body: { error: 'A perda mudou', code: 'lost', preview: { ...PREVIEW, total: 1, changed: 1, lost: 1 } },
    })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    expect(calls[1].body).toEqual({ action: 'continue', confirmedLost: 0, id: 'op-1' })
    expect(strip().querySelector('.vault-prop-op-lost')?.textContent).toBe('Notas que perdem valor: 1')
    replies.push({ status: 202, body: RUNNING })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    expect(calls[2].body).toEqual({ action: 'continue', confirmedLost: 1, id: 'op-1' })
  })

  it('parada: Abandonar diz quantas ficam (o `left` da prévia do que falta) e, com falha, lista sem refazer a operação', async () => {
    const { container } = render(view(edit(STOPPED)))
    const strip = () => container.querySelector<HTMLElement>('.vault-prop-op')!
    // O que fica sem a operação é o `left` do servidor (as que faltam e não estão no estado final),
    // não `total - done`, que daria 1 aqui.
    replies.push({ status: 200, body: { ...PREVIEW, total: 1, changed: 1, lost: 1, left: 2 } })
    fireEvent.click(button(container, 'Abandonar')!)
    await flush()
    expect(calls[0]).toEqual({ url: '/api/vault/my-vault/property-ops/preview', method: 'POST', body: { resume: true } })
    expect(strip().textContent).toContain('Notas que ficam sem a operação: 2.')
    // As contagens do Continuar não entram no Abandonar.
    expect(strip().textContent).not.toContain('Notas que mudam')
    expect(strip().querySelector('.vault-prop-op-lost')).toBeNull()
    replies.push({
      status: 200,
      body: { ...STOPPED, state: 'done', failures: [{ path: BASE, reason: 'O .base não pôde ser atualizado' }] },
    })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    expect(calls[1].body).toEqual({ action: 'abandon', id: 'op-1' })
    expect(strip().textContent).toContain('Notas gravadas: 2; não concluídas: 1')
    expect(strip().querySelector('li')?.textContent).toBe('Notes/My Base.base: O .base não pôde ser atualizado')
    expect(button(container, 'Tentar de novo')).toBeUndefined()
    expect(document.activeElement).toBe(strip())
    fireEvent.click(button(container, 'Fechar')!)
    expect(container.querySelector('.vault-prop-op')).toBeNull()
  })

  it('parada: Abandonar com a prévia que falha mostra um texto sem número e ainda deixa confirmar', async () => {
    const { container } = render(view(edit(STOPPED)))
    const strip = () => container.querySelector<HTMLElement>('.vault-prop-op')!
    replies.push({ status: 500, body: { error: 'x' } })
    fireEvent.click(button(container, 'Abandonar')!)
    await flush()
    expect(strip().textContent).toContain('As notas que faltam ficam sem a operação. A configuração da base ainda é atualizada.')
    expect(strip().querySelector('.vault-prop-op-confirm')!.textContent).not.toMatch(/\d/)
    expect(strip().querySelector('.vault-prop-error')).toBeNull()
    replies.push({ status: 200, body: { ...STOPPED, state: 'done', failures: [] } })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    expect(calls[1].body).toEqual({ action: 'abandon', id: 'op-1' })
  })

  it('parada sem id (pendência de antes do campo): Continuar e Abandonar mandam id null', async () => {
    const { id: _id, ...noId } = STOPPED
    void _id
    const { container } = render(view(edit(noId)))
    replies.push({ status: 200, body: { ...PREVIEW, total: 1, changed: 1 } })
    fireEvent.click(button(container, 'Continuar')!)
    await flush()
    replies.push({ status: 202, body: RUNNING })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    expect(calls[1].body).toEqual({ action: 'continue', confirmedLost: 0, id: null })
    cleanup()
    calls = []
    const second = render(view(edit(noId)))
    replies.push({ status: 200, body: { ...PREVIEW, left: 1 } })
    fireEvent.click(button(second.container, 'Abandonar')!)
    await flush()
    replies.push({ status: 200, body: { ...noId, state: 'done', failures: [] } })
    fireEvent.click(button(second.container, 'Confirmar')!)
    await flush()
    expect(calls[1].body).toEqual({ action: 'abandon', id: null })
  })

  it('início que a tela abandonou (Cancelar no meio) ainda mostra a operação', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    replies.push({ status: 200, body: PREVIEW })
    fireEvent.click(item(container, 'Duplicar'))
    await flush()
    const start = defer()
    replies.push(start.promise)
    fireEvent.click(button(container, 'Confirmar')!)
    fireEvent.click(button(container, 'Cancelar')!)
    await act(async () => { start.resolve({ status: 202, body: RUNNING }) })
    await flush()
    expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Atualizando as notas: 1 de 4 conferidas')
  })

  it('início que falha sem resposta relê o estado da operação', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    replies.push({ status: 200, body: PREVIEW })
    fireEvent.click(item(container, 'Duplicar'))
    await flush()
    replies.push({ status: 409, body: { error: 'Há uma operação em andamento neste vault', code: 'running' } })
    replies.push({ status: 200, body: RUNNING })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    await flush()
    expect(calls.at(-1)?.url).toBe('/api/vault/my-vault/property-ops')
    expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Atualizando as notas: 1 de 4 conferidas')
  })

  describe('início sem resposta (tempo esgotado): relê o estado antes de reabrir a confirmação', () => {
    // Uma resposta que nunca chega: o fetch rejeita, como no aborto do tempo limite.
    const noAnswer = () =>
      ({ then: (_: unknown, reject: (e: Error) => void) => reject(new Error('sem resposta')) }) as unknown as Promise<Reply>
    const DONE: OpStatus = { state: 'done', base: BASE, op: { kind: 'duplicate', key: 'rating' }, done: 4, written: 4, total: 4, failures: [] }

    async function confirmWithoutAnswer(container: HTMLElement, reread: Reply | Promise<Reply>) {
      await openMenu(container, 'rating')
      replies.push({ status: 200, body: PREVIEW })
      fireEvent.click(item(container, 'Duplicar'))
      await flush()
      replies.push(noAnswer(), reread)
      fireEvent.click(button(container, 'Confirmar')!)
      await flush()
      expect(calls.slice(-2).map(c => [c.method, c.url])).toEqual([
        ['POST', '/api/vault/my-vault/property-ops'], ['GET', '/api/vault/my-vault/property-ops'],
      ])
    }

    it('o primeiro já roda: a faixa mostra, a confirmação fecha e não há como iniciar de novo', async () => {
      const { container } = render(view(edit()))
      await confirmWithoutAnswer(container, { status: 200, body: { ...RUNNING, op: { kind: 'duplicate', key: 'rating' } } })
      expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Atualizando as notas: 1 de 4 conferidas')
      expect(button(container, 'Confirmar')).toBeUndefined()
      expect(popup(container)).toBeNull()
    })

    it('o primeiro já terminou (resultado novo): a faixa mostra o resultado e a confirmação fecha', async () => {
      const { container } = render(view(edit()))
      await confirmWithoutAnswer(container, { status: 200, body: DONE })
      expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Notas gravadas: 4')
      expect(button(container, 'Confirmar')).toBeUndefined()
    })

    it('nada começou (idle): a confirmação volta, habilitada, com o erro', async () => {
      const { container } = render(view(edit()))
      await confirmWithoutAnswer(container, { status: 200, body: { state: 'idle', done: 0, written: 0, total: 0, failures: [] } })
      const ok = button(container, 'Confirmar')
      expect(ok?.disabled).toBe(false)
      expect(container.querySelector('.vault-prop-keymenu .vault-prop-error')?.textContent).toBe('Não foi possível falar com o servidor')
    })

    // O `OpStatus` não identifica a rodada: dois Duplicar seguidos da mesma chave terminam com o
    // mesmo resultado, e reabrir o Confirmar criaria uma terceira cópia.
    it('o mesmo resultado de antes (mesma operação, mesma base): não dá para saber se começou, sem o Confirmar', async () => {
      const { container } = render(view(edit(DONE)))
      await confirmWithoutAnswer(container, { status: 200, body: DONE })
      expect(button(container, 'Confirmar')).toBeUndefined()
      expect(container.querySelector('.vault-prop-keymenu .vault-prop-error')?.textContent).toBe(
        'Sem resposta do servidor; não dá para saber se a operação começou. Recarregue a página antes de tentar de novo',
      )
      expect(button(container, 'Cancelar')).toBeTruthy()
    })

    it('dois Duplicar seguidos da mesma chave: o done com outro id conta como aceito', async () => {
      const run: OpStatus = { ...RUNNING, id: 'r1', op: { kind: 'duplicate', key: 'rating' } }
      const { container } = render(view(edit(run)))
      // O acompanhamento traz o resultado da primeira rodada.
      replies.push({ status: 200, body: { ...DONE, id: 'r1' } })
      await act(async () => { await new Promise(r => setTimeout(r, 1100)) })
      await flush()
      expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Notas gravadas: 4')
      fireEvent.click(button(container, 'Fechar')!)
      calls = []
      await confirmWithoutAnswer(container, { status: 200, body: { ...DONE, id: 'r2' } })
      expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Notas gravadas: 4')
      expect(container.textContent).not.toContain('Sem resposta do servidor')
      expect(button(container, 'Confirmar')).toBeUndefined()
      expect(popup(container)).toBeNull()
    })

    it('a releitura também falha: a confirmação fica sem o Confirmar, com o motivo', async () => {
      const { container } = render(view(edit()))
      await confirmWithoutAnswer(container, noAnswer())
      expect(button(container, 'Confirmar')).toBeUndefined()
      expect(container.querySelector('.vault-prop-keymenu .vault-prop-error')?.textContent).toBe(
        'Sem resposta do servidor; não dá para saber se a operação começou. Recarregue a página antes de tentar de novo',
      )
      expect(button(container, 'Cancelar')).toBeTruthy()
    })

    // Desistir não desfaz uma tentativa que já estava no servidor: sem resposta dela, o estado é
    // relido do mesmo jeito, e a operação que começou aparece na faixa. A confirmação já fechou e
    // fica fechada.
    it('Cancelar com o início no servidor, que fica sem resposta: o estado é relido e a faixa aparece', async () => {
      const { container } = render(view(edit()))
      await openMenu(container, 'rating')
      replies.push({ status: 200, body: PREVIEW })
      fireEvent.click(item(container, 'Duplicar'))
      await flush()
      const answer = defer()
      replies.push(answer.promise, { status: 200, body: { ...RUNNING, op: { kind: 'duplicate', key: 'rating' } } })
      fireEvent.click(button(container, 'Confirmar')!)
      await flush()
      fireEvent.click(button(container, 'Cancelar')!)
      const name = popup(container)!.querySelector('input.vault-prop-keymenu-name')
      expect(document.activeElement).toBe(name)
      answer.reject(new Error('sem resposta'))
      await flush()
      expect(calls.slice(-2).map(c => [c.method, c.url])).toEqual([
        ['POST', '/api/vault/my-vault/property-ops'], ['GET', '/api/vault/my-vault/property-ops'],
      ])
      expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Atualizando as notas: 1 de 4 conferidas')
      expect(popup(container)!.querySelector('.vault-prop-op-confirm, .vault-prop-error')).toBeNull()
      expect(document.activeElement).toBe(name)
    })

    it('faixa: Cancelar com o Continuar no servidor, que fica sem resposta: o estado é relido e a operação retoma', async () => {
      const { container } = render(view(edit(STOPPED)))
      replies.push({ status: 200, body: { ...PREVIEW, total: 1, changed: 1 } })
      fireEvent.click(button(container, 'Continuar')!)
      await flush()
      const answer = defer()
      replies.push(answer.promise, { status: 200, body: RUNNING })
      fireEvent.click(button(container, 'Confirmar')!)
      await flush()
      fireEvent.click(button(container, 'Cancelar')!)
      answer.reject(new Error('sem resposta'))
      await flush()
      expect(calls.map(c => [c.method, c.url])).toEqual([
        ['POST', '/api/vault/my-vault/property-ops/preview'], ['POST', '/api/vault/my-vault/property-ops/resume'],
        ['GET', '/api/vault/my-vault/property-ops'],
      ])
      const strip = container.querySelector<HTMLElement>('.vault-prop-op')!
      expect(strip.textContent).toContain('Atualizando as notas: 1 de 4 conferidas')
      expect(strip.classList.contains('is-confirming')).toBe(false)
    })
  })

  it('parada resolvida em outra aba: abrir o menu relê o estado e desbloqueia', async () => {
    const { container } = render(view(edit(STOPPED)))
    replies.push({ status: 200, body: CONFIG })
    replies.push({ status: 200, body: { state: 'idle', done: 0, written: 0, total: 0, failures: [] } })
    fireEvent.click(keyButton(container, 'rating'))
    await flush()
    expect(calls.map(c => c.url)).toEqual([
      '/api/vault/my-vault/property-config?base=Notes%2FMy%20Base.base', '/api/vault/my-vault/property-ops',
    ])
    expect(container.querySelector('.vault-prop-op')).toBeNull()
    expect(item(container, 'Duplicar').getAttribute('aria-disabled')).toBeNull()
  })

  it('chave reservada (parent numa nota comum): Visibilidade e Duplicar desabilitados com o motivo', async () => {
    const rows: PageProperty[] = [...ROWS, { key: 'parent', type: 'text', value: 'x', html: 'x' }]
    const { container } = render(view(edit(), rows))
    await openMenu(container, 'parent', { ...CONFIG, locks: { parent: 'reserved' } })
    for (const label of ['Visibilidade', 'Duplicar']) {
      const el = item(container, label)
      expect(el.getAttribute('aria-disabled')).toBe('true')
    }
    expect(popup(container)!.textContent!.split('Reservada pelo app').length - 1).toBe(1)
    fireEvent.click(item(container, 'Duplicar'))
    await flush()
    expect(calls).toHaveLength(1)
  })

  it('tags (reservada só para renomear, trocar o tipo e excluir): Duplicar e Visibilidade seguem habilitados', async () => {
    const rows: PageProperty[] = [...ROWS, { key: 'tags', type: 'tags', value: ['a'], html: 'a' }]
    const { container } = render(view(edit(), rows))
    await openMenu(container, 'tags', { ...CONFIG, locks: { tags: 'reserved' } })
    expect(item(container, 'Duplicar').getAttribute('aria-disabled')).toBeNull()
    expect(item(container, 'Visibilidade').getAttribute('aria-disabled')).toBeNull()
  })

  it('base com entrada órfã (orphan): Visibilidade desabilitada com o motivo, e nada é enviado', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating', { ...CONFIG, orphan: true })
    const vis = item(container, 'Visibilidade')
    expect(vis.getAttribute('aria-disabled')).toBe('true')
    expect(vis.querySelector('.vault-prop-keymenu-why')?.textContent).toBe(
      'A configuração tem uma entrada de base órfã; religue-a antes',
    )
    fireEvent.click(vis)
    expect(item(container, 'Ocultar')).toBeUndefined()
    expect(calls).toHaveLength(1)
  })

  it('o foco que sai do menu para outro controle fecha o menu', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    fireEvent.focusOut(document.activeElement!, { relatedTarget: outside })
    expect(popup(container)).toBeNull()
    outside.remove()
  })

  it('refresh que traz o vault sem operação apaga a parada local', () => {
    const { container, rerender } = render(view(edit(STOPPED)))
    expect(container.querySelector('.vault-prop-op')).not.toBeNull()
    rerender(view(edit()))
    expect(container.querySelector('.vault-prop-op')).toBeNull()
  })

  it('terminou com falhas: lista, Tentar de novo retoma o que falhou', async () => {
    const failed: OpStatus = { ...STOPPED, failures: [{ path: 'Games/N2', reason: 'A nota mudou' }] }
    const { container } = render(view(edit(failed)))
    const strip = container.querySelector<HTMLElement>('.vault-prop-op')!
    expect(strip.textContent).toContain('Notas gravadas: 2; falharam: 1')
    expect(strip.querySelector('li')?.textContent).toBe('Games/N2: A nota mudou')
    expect(button(container, 'Abandonar')).toBeTruthy()
    replies.push({ status: 200, body: PREVIEW })
    fireEvent.click(button(container, 'Tentar de novo')!)
    await flush()
    expect(calls[0].body).toEqual({ resume: true })
  })
})

// A linha com o foco some quando a página traz as propriedades novas: renomeada ou excluída, por uma
// operação desta aba (o foco volta ao nome quando o menu fecha) ou de fora. O foco não cai no body.
describe('a linha com o foco que some numa atualização', () => {
  const renamed = (rows: PageProperty[], from: string, to: string) => rows.map(r => r.key === from ? { ...r, key: to } : r)

  it('renomeada: o foco vai para o nome da linha que ficou no lugar dela', () => {
    const { container, rerender } = render(view(edit()))
    keyButton(container, 'rating').focus()
    rerender(view(edit(), renamed(ROWS, 'rating', 'score')))
    expect(document.activeElement).toBe(keyButton(container, 'score'))
  })

  it('excluída: o foco vai para a linha que ficou na posição dela, e a última para a anterior', () => {
    const { container, rerender } = render(view(edit()))
    keyButton(container, 'rating').focus()
    const noRating = ROWS.filter(r => r.key !== 'rating')
    rerender(view(edit(), noRating))
    expect(document.activeElement).toBe(keyButton(container, 'ID'))
    rerender(view(edit(), noRating.filter(r => r.key !== 'ID')))
    expect(document.activeElement).toBe(keyButton(container, 'status'))
  })

  it('sem nenhuma linha no lugar: o foco vai para o título do bloco', () => {
    const { container, rerender } = render(view(edit(), [ROWS[1]]))
    keyButton(container, 'rating').focus()
    rerender(view(edit(), []))
    expect(document.activeElement).toBe(container.querySelector('summary.vault-properties-summary'))
  })

  it('a janela que perde o foco não tira a linha do resgate: o elemento segue sendo o foco da página', () => {
    const { container, rerender } = render(view(edit()))
    const rating = keyButton(container, 'rating')
    rating.focus()
    // Ao trocar de janela ou de aba, o navegador manda o focusout com o elemento ainda no
    // `activeElement`; a outra aba renomeia a linha, e esta atualiza ao fundo.
    fireEvent.focusOut(rating)
    expect(document.activeElement).toBe(rating)
    rerender(view(edit(), renamed(ROWS, 'rating', 'score')))
    expect(document.activeElement).toBe(keyButton(container, 'score'))
  })

  it('o foco que já tinha saído da linha fica onde está', () => {
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    try {
      const { container, rerender } = render(view(edit()))
      keyButton(container, 'rating').focus()
      outside.focus()
      rerender(view(edit(), renamed(ROWS, 'rating', 'score')))
      expect(document.activeElement).toBe(outside)
      // Um clique num lugar sem nada focável: o foco vai para o body por escolha do usuário.
      keyButton(container, 'score').focus()
      keyButton(container, 'score').blur()
      rerender(view(edit(), renamed(ROWS, 'rating', 'grade')))
      expect(document.activeElement).toBe(document.body)
    } finally {
      outside.remove()
    }
  })
})

// A confirmação de Continuar ou Abandonar vale para a operação parada que a faixa mostrava ao abrir:
// o pedido não diz qual operação é, e o servidor age sobre a que estiver pendente no vault.
describe('a confirmação da faixa e a operação que muda enquanto ela está aberta', () => {
  async function openAbandon(container: HTMLElement) {
    replies.push({ status: 200, body: { ...PREVIEW, total: 1, changed: 1, left: 1 } })
    fireEvent.click(button(container, 'Abandonar')!)
    await flush()
    expect(container.querySelector('.vault-prop-op.is-confirming')).not.toBeNull()
    expect(document.activeElement?.textContent).toBe('Cancelar')
  }

  it('recusada porque outro processo assumiu (409 running): fecha, sem Confirmar, e o foco vai para a faixa', async () => {
    const { container } = render(view(edit(STOPPED)))
    await openAbandon(container)
    replies.push({ status: 409, body: { error: 'Há uma operação em andamento neste vault', code: 'running' } })
    replies.push({ status: 200, body: { ...STOPPED, state: 'running' } })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    await flush()
    expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Atualizando as notas')
    expect(container.querySelector('.vault-prop-op.is-confirming')).toBeNull()
    expect(button(container, 'Confirmar')).toBeUndefined()
    expect(document.activeElement).toBe(container.querySelector('.vault-prop-op'))
  })

  it('outra operação parada no lugar da que abriu a confirmação: fecha, e o foco vai para a faixa', async () => {
    const { container, rerender } = render(view(edit(STOPPED)))
    await openAbandon(container)
    rerender(view(edit({ ...STOPPED, op: { kind: 'rename', key: 'rating', to: 'score' } })))
    await flush()
    expect(container.querySelector('.vault-prop-op.is-confirming')).toBeNull()
    expect(button(container, 'Confirmar')).toBeUndefined()
    expect(document.activeElement).toBe(container.querySelector('.vault-prop-op'))
  })

  it('a operação terminou noutro lugar e a faixa some: o foco vai para o título do bloco', async () => {
    const { container, rerender } = render(view(edit(STOPPED)))
    await openAbandon(container)
    rerender(view(edit({ ...STOPPED, state: 'done' })))
    await flush()
    expect(container.querySelector('.vault-prop-op')).toBeNull()
    expect(document.activeElement).toBe(container.querySelector('summary.vault-properties-summary'))
  })

  it('a confirmação fecha quando a identidade muda, mesmo com a mesma base e operação', async () => {
    const { container, rerender } = render(view(edit(STOPPED)))
    await openAbandon(container)
    rerender(view(edit({ ...STOPPED, id: 'op-2' })))
    await flush()
    expect(container.querySelector('.vault-prop-op.is-confirming')).toBeNull()
    expect(button(container, 'Confirmar')).toBeUndefined()
    expect(document.activeElement).toBe(container.querySelector('.vault-prop-op'))
  })

  const OTHER_OP = { code: 'other-operation', error: 'A operação pendente neste vault não é a que foi pedida' }
  const NOTICE = 'A operação parada mudou desde que esta página a leu; nada foi feito. Confira a operação atual antes de tentar de novo'

  it('outra operação parada na mesma base (409 other-operation): relê, mostra a nova com o aviso, e o foco vai para a faixa', async () => {
    const { container } = render(view(edit(STOPPED)))
    await openAbandon(container)
    replies.push({ status: 409, body: OTHER_OP })
    replies.push({ status: 200, body: { ...STOPPED, id: 'op-2', op: { kind: 'rename', key: 'rating', to: 'score' } } })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    await flush()
    expect(calls.at(-1)?.url).toBe('/api/vault/my-vault/property-ops')
    const strip = container.querySelector<HTMLElement>('.vault-prop-op')!
    expect(strip.classList.contains('is-confirming')).toBe(false)
    expect(strip.querySelector('[role="alert"]')?.textContent).toBe(NOTICE)
    expect(button(container, 'Continuar')).toBeTruthy()
    expect(button(container, 'Abandonar')).toBeTruthy()
    expect(document.activeElement).toBe(strip)
    replies.push({ status: 200, body: PREVIEW })
    fireEvent.click(button(container, 'Continuar')!)
    await flush()
    expect(container.querySelector('.vault-prop-op')!.textContent).not.toContain(NOTICE)
  })

  it('aviso na mesma base: a operação nova segue (rodando, pronta) e o Fechar do resultado tira a faixa toda', async () => {
    const { container, rerender } = render(view(edit(STOPPED)))
    await openAbandon(container)
    const next = { ...STOPPED, id: 'op-2', op: { kind: 'rename', key: 'rating', to: 'score' } } as OpStatus
    replies.push({ status: 409, body: OTHER_OP })
    replies.push({ status: 200, body: next })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    await flush()
    expect(container.querySelector('.vault-prop-op [role="alert"]')?.textContent).toBe(NOTICE)
    rerender(view(edit({ ...next, state: 'running' })))
    await flush()
    expect(container.querySelector('.vault-prop-op [role="alert"]')?.textContent).toBe(NOTICE)
    replies.push({ status: 200, body: { ...next, state: 'done', done: 4, written: 4 } })
    await act(async () => { await new Promise(r => setTimeout(r, 1100)) })
    await flush()
    expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Notas gravadas: 4')
    fireEvent.click(button(container, 'Fechar')!)
    await flush()
    expect(container.querySelector('.vault-prop-op')).toBeNull()
    expect(document.activeElement).not.toBe(document.body)
  })

  it('faixa só com o aviso e uma operação nova começa: a faixa mostra a nova, sem o aviso', async () => {
    const { container, rerender } = render(view(edit(STOPPED)))
    await openAbandon(container)
    replies.push({ status: 409, body: OTHER_OP })
    replies.push({ status: 200, body: { state: 'idle', done: 0, written: 0, total: 0, failures: [] } })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    await flush()
    expect(container.querySelector('.vault-prop-op [role="alert"]')?.textContent).toBe(NOTICE)
    rerender(view(edit({ ...RUNNING, id: 'op-3' })))
    await flush()
    const strip = container.querySelector('.vault-prop-op')!
    expect(strip.textContent).toContain('Atualizando as notas')
    expect(strip.querySelector('[role="alert"]')).toBeNull()
  })

  for (const [name, reread] of [
    ['outra base', { ...STOPPED, id: 'op-2', base: 'Notes/Other.base' }],
    ['nenhuma', { state: 'idle', done: 0, written: 0, total: 0, failures: [] }],
  ] as const) {
    it(`outra operação parada noutra base, ou nenhuma (${name}, 409 other-operation): só o aviso; Fechar leva o foco ao título`, async () => {
      const { container } = render(view(edit(STOPPED)))
      await openAbandon(container)
      replies.push({ status: 409, body: OTHER_OP })
      replies.push({ status: 200, body: reread })
      fireEvent.click(button(container, 'Confirmar')!)
      await flush()
      await flush()
      const strip = container.querySelector<HTMLElement>('.vault-prop-op')!
      expect(strip).not.toBeNull()
      expect(strip.querySelector('[role="alert"]')?.textContent).toBe(NOTICE)
      expect(button(container, 'Continuar')).toBeUndefined()
      expect(button(container, 'Abandonar')).toBeUndefined()
      expect(document.activeElement).toBe(strip)
      fireEvent.click(button(container, 'Fechar')!)
      expect(container.querySelector('.vault-prop-op')).toBeNull()
      expect(document.activeElement).toBe(container.querySelector('summary.vault-properties-summary'))
    })
  }

  // A operação sumiu: outra aba (ou o script) a abandonou e não começou outra. A rota responde 404
  // `no-pending`; a faixa fica só com o aviso próprio e o Fechar, como no `other-operation` sem faixa.
  const NO_PENDING = { code: 'no-pending', error: 'Não há operação pendente neste vault' }
  const GONE_NOTICE = 'A operação parada já não existe: outra aba ou o script a encerrou; nada foi feito'
  const IDLE = { state: 'idle', done: 0, written: 0, total: 0, failures: [] }

  for (const which of ['Abandonar', 'Continuar'] as const) {
    it(`a operação sumiu (${which}, 404 no-pending): só o aviso próprio; Fechar leva o foco ao título`, async () => {
      const { container } = render(view(edit(STOPPED)))
      if (which === 'Abandonar') await openAbandon(container)
      else {
        replies.push({ status: 200, body: { ...PREVIEW, total: 1, changed: 1 } })
        fireEvent.click(button(container, 'Continuar')!)
        await flush()
        expect(container.querySelector('.vault-prop-op.is-confirming')).not.toBeNull()
      }
      replies.push({ status: 404, body: NO_PENDING })
      replies.push({ status: 200, body: IDLE })
      fireEvent.click(button(container, 'Confirmar')!)
      await flush()
      await flush()
      expect(calls.at(-1)?.url).toBe('/api/vault/my-vault/property-ops')
      const strip = container.querySelector<HTMLElement>('.vault-prop-op')!
      expect(strip).not.toBeNull()
      expect(strip.querySelector('[role="alert"]')?.textContent).toBe(GONE_NOTICE)
      expect(button(container, 'Continuar')).toBeUndefined()
      expect(button(container, 'Abandonar')).toBeUndefined()
      expect(document.activeElement).toBe(strip)
      fireEvent.click(button(container, 'Fechar')!)
      expect(container.querySelector('.vault-prop-op')).toBeNull()
      expect(document.activeElement).toBe(container.querySelector('summary.vault-properties-summary'))
    })
  }

  // O caso mais comum: a operação sumiu antes do clique (esta aba não se atualiza sozinha). A prévia
  // do que falta, lida ao abrir a confirmação, já responde 404 `no-pending`.
  for (const which of ['Abandonar', 'Continuar'] as const) {
    it(`a operação sumiu antes do clique (${which}, prévia 404 no-pending): o aviso próprio, e o foco na faixa`, async () => {
      const { container } = render(view(edit(STOPPED)))
      replies.push({ status: 404, body: NO_PENDING })
      replies.push({ status: 200, body: IDLE })
      fireEvent.click(button(container, which)!)
      await flush()
      await flush()
      expect(calls[0]).toEqual({ url: '/api/vault/my-vault/property-ops/preview', method: 'POST', body: { resume: true } })
      const strip = container.querySelector<HTMLElement>('.vault-prop-op')!
      expect(strip).not.toBeNull()
      expect(strip.classList.contains('is-confirming')).toBe(false)
      expect(strip.querySelector('[role="alert"]')?.textContent).toBe(GONE_NOTICE)
      expect(button(container, 'Continuar')).toBeUndefined()
      expect(button(container, 'Abandonar')).toBeUndefined()
      expect(document.activeElement).toBe(strip)
      fireEvent.click(button(container, 'Fechar')!)
      expect(container.querySelector('.vault-prop-op')).toBeNull()
      expect(document.activeElement).toBe(container.querySelector('summary.vault-properties-summary'))
    })
  }

  it('um 404 sem o código (o vault, não a operação): sem o aviso de que a operação sumiu', async () => {
    const { container } = render(view(edit(STOPPED)))
    await openAbandon(container)
    replies.push({ status: 404, body: { error: 'Vault não encontrado' } })
    replies.push({ status: 200, body: IDLE })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    await flush()
    expect(container.textContent).not.toContain(GONE_NOTICE)
    // A releitura e a volta da confirmação caem no mesmo render e a faixa some junto: o foco vai para o
    // título do bloco, não para o body.
    expect(document.activeElement).toBe(container.querySelector('summary.vault-properties-summary'))
  })

  it('a mesma operação, ainda parada (outra contagem): a confirmação segue aberta', async () => {
    const { container, rerender } = render(view(edit(STOPPED)))
    await openAbandon(container)
    rerender(view(edit({ ...STOPPED, done: 2, written: 1 })))
    await flush()
    expect(container.querySelector('.vault-prop-op.is-confirming')).not.toBeNull()
    expect(button(container, 'Confirmar')).toBeDefined()
    expect(document.activeElement?.textContent).toBe('Cancelar')
  })
})

describe('itens com ícone e linhas de 28 px', () => {
  const DATE_ROWS: PageProperty[] = [{ key: 'when', type: 'date', value: '2026-01-01', html: '2026-01-01' }]
  const PROTECTED = { ...CONFIG, locks: { rating: 'protected' } }
  const mainItems = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('.vault-prop-keymenu [role="menuitem"]'))

  it('cada item do menu tem um ícone', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    const list = mainItems(container)
    expect(list.length).toBeGreaterThanOrEqual(4)
    for (const i of list) expect(i.querySelector('svg.vault-prop-micon')).not.toBeNull()
  })

  it('Tipo e Visibilidade mostram o valor atual', async () => {
    const { container } = render(view(edit(), DATE_ROWS))
    await openMenu(container, 'when')
    expect(item(container, 'Tipo').querySelector('.vault-prop-keymenu-value')?.textContent).toBe('Data')
    expect(item(container, 'Visibilidade').querySelector('.vault-prop-keymenu-value')?.textContent).toBe('Sempre')
  })

  it('item bloqueado tem cadeado e não tem chevron', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating', PROTECTED)
    const tipo = item(container, 'Tipo')
    expect(tipo.getAttribute('aria-disabled')).toBe('true')
    expect(tipo.querySelector('[data-icon="lock"]')).not.toBeNull()
    expect(tipo.querySelector('[data-icon="chevron"]')).toBeNull()
  })

  it('o motivo igual ao do nome aparece uma vez', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating', PROTECTED)
    const text = popup(container)!.textContent!
    expect(text.split('Protegida nesta base').length - 1).toBe(1)
  })

  it('motivo diferente aparece embaixo do item', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating', { ...PROTECTED, orphan: true })
    const text = popup(container)!.textContent!
    expect(text.split('Protegida nesta base').length - 1).toBe(1)
    expect(item(container, 'Visibilidade').textContent).toContain('A configuração tem uma entrada de base órfã; religue-a antes')
  })

  it('submenu Tipo lista cada tipo com ícone e marca o atual', async () => {
    const { container } = render(view(edit(), DATE_ROWS))
    await openMenu(container, 'when')
    fireEvent.click(item(container, 'Tipo'))
    await flush()
    const radios = Array.from(container.querySelectorAll<HTMLElement>('.vault-prop-keymenu [role="menuitemradio"]'))
    expect(radios.length).toBeGreaterThan(3)
    for (const r of radios) expect(r.querySelector('svg')).not.toBeNull()
    const checked = radios.filter(r => r.getAttribute('aria-checked') === 'true')
    expect(checked).toHaveLength(1)
    expect(checked[0].textContent).toContain('Data')
  })

  it('o item bloqueado que não repete o motivo cita o que está embaixo do nome', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating', PROTECTED)
    const cited = (el: HTMLElement) => document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent
    // O motivo está escrito uma vez, fora dos itens: quem não o vê o ouve pelo item.
    expect(cited(item(container, 'Tipo'))).toBe('Protegida nesta base')
    expect(cited(item(container, 'Excluir'))).toBe('Protegida nesta base')
    // O item livre, e o que tem o próprio motivo escrito nele, não citam nada.
    expect(item(container, 'Visibilidade').hasAttribute('aria-describedby')).toBe(false)
    cleanup()
    const other = render(view(edit()))
    await openMenu(other.container, 'rating', { ...PROTECTED, orphan: true })
    expect(item(other.container, 'Visibilidade').hasAttribute('aria-describedby')).toBe(false)
  })

  it('o ✓ do item marcado fica no fim da linha: os ícones dos submenus seguem alinhados', () => {
    // Sem os comentários: um `{` ou `}` dentro de um deles atrapalharia a busca das regras.
    const css = readFileSync(join(process.cwd(), 'app/vault-content.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).not.toMatch(/\.vault-prop-keymenu-item\[aria-checked="true"\]::before/)
    expect(css).toMatch(/\.vault-prop-keymenu-item\[aria-checked="true"\]::after \{[^}]*content: '✓'/)
  })

  it('o nome de quem gerencia (o botão) ganha title só quando está cortado', () => {
    const { container } = render(view(edit()))
    const name = keyButton(container, 'rating')
    const size = (scroll: number, client: number) => {
      Object.defineProperty(name, 'scrollWidth', { configurable: true, value: scroll })
      Object.defineProperty(name, 'clientWidth', { configurable: true, value: client })
    }
    size(200, 100)
    fireEvent.mouseEnter(name)
    expect(name.title).toBe('rating')
    size(100, 100)
    fireEvent.mouseEnter(name)
    expect(name.hasAttribute('title')).toBe(false)
    size(200, 100)
    fireEvent.focus(name)
    expect(name.title).toBe('rating')
  })
})

describe('relação', () => {
  const TARGETS = { bases: ['World/Places.base'], folders: ['Games', 'World'] }
  const REL_ROWS: PageProperty[] = [
    { key: 'place', type: 'multitext', value: ['[[A]]'], html: 'A', relation: true },
    { key: 'topics', type: 'multitext', value: ['x'], html: 'x' },
  ]
  const REL = { ...CONFIG, locks: {}, relationTargets: TARGETS, relations: { place: { target: 'World/Places.base' } } }
  const LINKS = { links: 3, linked: 1, loose: 2 }
  const search = (el: HTMLElement) => el.querySelector<HTMLInputElement>('.vault-prop-target input')
  const option = (el: HTMLElement, label: string) =>
    Array.from(el.querySelectorAll<HTMLElement>('.vault-prop-target [role="option"]')).find(o => o.textContent === label)!
  const valueOf = (el: HTMLElement, label: string) => item(el, label).querySelector('.vault-prop-keymenu-value')?.textContent
  const patches = () => calls.filter(c => c.method === 'PATCH')

  it('Tipo → Relação abre o seletor, e só escolher o alvo pede a prévia, com os três números', async () => {
    const { container } = render(view(edit(), REL_ROWS))
    await openMenu(container, 'topics', REL)
    expect(items(container).some(i => i.textContent?.startsWith('Relacionada a'))).toBe(false)
    fireEvent.click(item(container, 'Tipo'))
    fireEvent.click(item(container, 'Relação'))
    await flush()
    expect(calls).toHaveLength(1)
    expect(document.activeElement).toBe(search(container))
    fireEvent.click(container.querySelector<HTMLElement>('.vault-prop-target [role="switch"]')!)
    expect(calls).toHaveLength(1)
    replies.push({ status: 200, body: { ...PREVIEW, relation: LINKS } })
    fireEvent.click(option(container, 'Places'))
    await flush()
    const op = { kind: 'retype', key: 'topics', format: 'relation', relation: { target: 'World/Places.base', limit: 1 } }
    expect(calls[1].body).toEqual({ base: BASE, op })
    const text = popup(container)!.textContent!
    expect(text).toContain('Mudar "topics" para Relação')
    expect(text).toContain('Relacionada a World/Places.base, com limite de 1 página')
    expect(text).toContain('3 itens já são links, 1 vira link e 2 ficam como texto solto')
    expect(document.activeElement?.textContent).toBe('Cancelar')
    replies.push({ status: 202, body: { ...RUNNING, op } })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    expect(calls[2].body).toEqual({ base: BASE, op, confirmedLost: 0 })
    expect(document.activeElement).toBe(keyButton(container, 'topics'))
  })

  it.each([
    ['pt-BR', { links: 1, linked: 2, loose: 1 }, '1 item já é link, 2 viram link e 1 fica como texto solto'],
    ['pt-BR', { links: 0, linked: 1, loose: 0 }, '0 itens já são links, 1 vira link e 0 ficam como texto solto'],
    ['en', { links: 1, linked: 2, loose: 1 }, '1 item is already a link, 2 become links and 1 stays as plain text'],
    ['en', { links: 3, linked: 1, loose: 2 }, '3 items are already links, 1 becomes a link and 2 stay as plain text'],
  ])('a frase dos três números em %s: %o', (locale, relation, text) => {
    const flow = { spec: { title: 'x', start: vi.fn() }, phase: 'confirm' as const, preview: { ...PREVIEW, relation }, error: null }
    const { container } = render(
      <I18nProvider locale={locale}><OpConfirm flow={flow} onConfirm={() => {}} onCancel={() => {}} /></I18nProvider>,
    )
    expect([...container.querySelectorAll('li')].map(li => li.textContent)).toContain(text)
  })

  it('Esc no seletor volta ao Tipo, sem fechar o menu nem perder o foco', async () => {
    const { container } = render(view(edit(), REL_ROWS))
    await openMenu(container, 'topics', REL)
    fireEvent.click(item(container, 'Tipo'))
    fireEvent.click(item(container, 'Relação'))
    fireEvent.keyDown(search(container)!, { key: 'Escape' })
    expect(search(container)).toBeNull()
    expect(item(container, 'Relação')).toBeTruthy()
    expect(popup(container)!.contains(document.activeElement)).toBe(true)
  })

  it('a recusa target tem texto próprio', async () => {
    const { container } = render(view(edit(), REL_ROWS))
    await openMenu(container, 'topics', REL)
    fireEvent.click(item(container, 'Tipo'))
    fireEvent.click(item(container, 'Relação'))
    replies.push({ status: 200, body: { ...PREVIEW, refusal: { code: 'target', detail: 'nenhuma nota nessa pasta' } } })
    fireEvent.click(option(container, 'World'))
    await flush()
    expect(container.querySelector('.vault-prop-error')?.textContent).toBe('O alvo da relação não serve: escolha uma base suportada ou uma pasta com notas')
    expect(button(container, 'Confirmar')).toBeUndefined()
  })

  it('relação existente: mostra alvo e limite, e trocar o alvo mantém o limite e só muda a configuração', async () => {
    const { container } = render(view(edit(), REL_ROWS))
    await openMenu(container, 'place', { ...REL, relations: { place: { target: 'World/Places.base', limit: 1 } } })
    expect(valueOf(container, 'Relacionada a')).toBe('Places')
    expect(valueOf(container, 'Limite')).toBe('1 página')
    fireEvent.click(item(container, 'Relacionada a'))
    expect(option(container, 'Places').getAttribute('aria-selected')).toBe('true')
    const answer = defer()
    replies.push(answer.promise)
    fireEvent.click(option(container, 'World'))
    await flush()
    expect(calls[1]).toEqual({
      url: '/api/vault/my-vault/property-config', method: 'PATCH',
      body: { base: BASE, version: 'v1', change: { kind: 'relation', key: 'place', target: 'World', limit: 1 } },
    })
    // Já à mostra antes da resposta, com o foco no menu.
    expect(valueOf(container, 'Relacionada a')).toBe('World')
    expect(popup(container)!.contains(document.activeElement)).toBe(true)
    answer.resolve({ status: 200, body: { ...REL, version: 'v2', relations: { place: { target: 'World', limit: 1 } } } })
    await flush()
    expect(valueOf(container, 'Relacionada a')).toBe('World')
  })

  it('relação só com alvo geral: ele é o atual, e mudar o limite o grava na base', async () => {
    const { container } = render(view(edit(), REL_ROWS))
    await openMenu(container, 'place', { ...REL, relations: { Place: { target: 'Games' } } })
    expect(valueOf(container, 'Relacionada a')).toBe('Games')
    expect(valueOf(container, 'Limite')).toBe('Sem limite')
    fireEvent.click(item(container, 'Limite'))
    expect(item(container, 'Sem limite').getAttribute('aria-checked')).toBe('true')
    replies.push({ status: 200, body: { ...REL, relations: { place: { target: 'Games', limit: 1 } } } })
    fireEvent.click(item(container, '1 página'))
    await flush()
    expect(patches().map(c => (c.body as { change: unknown }).change)).toEqual([{ kind: 'relation', key: 'place', target: 'Games', limit: 1 }])
    expect(valueOf(container, 'Limite')).toBe('1 página')
  })

  it('duas mudanças seguidas: a segunda espera a primeira e parte dela', async () => {
    const { container } = render(view(edit(), REL_ROWS))
    await openMenu(container, 'place', REL)
    const first = defer()
    replies.push(first.promise)
    fireEvent.click(item(container, 'Relacionada a'))
    fireEvent.click(option(container, 'World'))
    await flush()
    fireEvent.click(item(container, 'Limite'))
    fireEvent.click(item(container, '1 página'))
    await flush()
    expect(patches()).toHaveLength(1)
    replies.push({ status: 200, body: { ...REL, version: 'v3', relations: { place: { target: 'World', limit: 1 } } } })
    first.resolve({ status: 200, body: { ...REL, version: 'v2', relations: { place: { target: 'World' } } } })
    await flush()
    expect(patches()[1].body).toEqual({ base: BASE, version: 'v2', change: { kind: 'relation', key: 'place', target: 'World', limit: 1 } })
    expect([valueOf(container, 'Relacionada a'), valueOf(container, 'Limite')]).toEqual(['World', '1 página'])
  })

  it('falha: o valor volta e o motivo aparece; no 409 a configuração é relida', async () => {
    const { container } = render(view(edit(), REL_ROWS))
    await openMenu(container, 'place', REL)
    fireEvent.click(item(container, 'Relacionada a'))
    replies.push({ status: 422, body: { error: 'x', code: 'target' } })
    fireEvent.click(option(container, 'World'))
    await flush()
    expect(valueOf(container, 'Relacionada a')).toBe('Places')
    expect(container.querySelector('.vault-prop-keymenu .vault-prop-error')?.textContent).toBe('O alvo da relação não serve: escolha uma base suportada ou uma pasta com notas')
    fireEvent.click(item(container, 'Relacionada a'))
    replies.push({ status: 409, body: { error: 'x', version: 'v9', base: { order: [], properties: {} } } })
    replies.push({ status: 200, body: { ...REL, version: 'v9', relations: { place: { target: 'Games' } } } })
    fireEvent.click(option(container, 'World'))
    await flush()
    expect(valueOf(container, 'Relacionada a')).toBe('Games')
    expect(container.querySelector('.vault-prop-keymenu .vault-prop-error')?.textContent).toContain('A configuração mudou')
  })

  it('sem resposta, a mudança pode ter gravado: a configuração é relida, e a mudança seguinte espera por ela', async () => {
    const { container } = render(view(edit(), REL_ROWS))
    await openMenu(container, 'place', REL)
    const lost = defer()
    const reread = defer()
    replies.push(lost.promise, reread.promise)
    fireEvent.click(item(container, 'Relacionada a'))
    fireEvent.click(option(container, 'World'))
    fireEvent.click(item(container, 'Limite'))
    fireEvent.click(item(container, '1 página'))
    lost.reject(new Error('rede'))
    await flush()
    expect(calls.map(c => c.method)).toEqual(['GET', 'PATCH', 'GET'])
    replies.push({ status: 200, body: { ...REL, version: 'v3', relations: { place: { target: 'World', limit: 1 } } } })
    reread.resolve({ status: 200, body: { ...REL, version: 'v2', relations: { place: { target: 'World' } } } })
    await flush()
    expect(calls[3].body).toMatchObject({ version: 'v2', change: { target: 'World', limit: 1 } })
    expect([valueOf(container, 'Relacionada a'), valueOf(container, 'Limite')]).toEqual(['World', '1 página'])
  })

  it('recusa com o menu já fechado: a linha diz o motivo, não só que foi recusada', async () => {
    const { container } = render(view(edit(), REL_ROWS))
    await openMenu(container, 'place', REL)
    fireEvent.click(item(container, 'Relacionada a'))
    const answer = defer()
    replies.push(answer.promise)
    fireEvent.click(option(container, 'World'))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    answer.resolve({ status: 422, body: { error: 'x', code: 'protected' } })
    await flush()
    expect(container.querySelector('.vault-prop-error[role="alert"]')?.textContent).toBe('Protegida nesta base')
  })

  it('falha com o menu já fechado: o motivo aparece na linha', async () => {
    const { container } = render(view(edit(), REL_ROWS))
    await openMenu(container, 'place', REL)
    fireEvent.click(item(container, 'Relacionada a'))
    const answer = defer()
    replies.push(answer.promise)
    fireEvent.click(option(container, 'World'))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(popup(container)).toBeNull()
    answer.resolve({ status: 503, body: { error: 'x' } })
    await flush()
    expect(container.querySelector('.vault-prop-error[role="alert"]')?.textContent).toBe('A configuração de propriedades do vault não pôde ser lida')
    expect(document.activeElement).toBe(keyButton(container, 'place'))
  })

  it('chave protected: alvo e limite aparecem com o motivo e sem ação', async () => {
    const { container } = render(view(edit(), REL_ROWS))
    await openMenu(container, 'place', { ...REL, locks: { place: 'protected' } })
    for (const label of ['Relacionada a', 'Limite']) {
      const i = item(container, label)
      expect(i.getAttribute('aria-disabled')).toBe('true')
      expect(document.getElementById(i.getAttribute('aria-describedby')!)?.textContent).toBe('Protegida nesta base')
      fireEvent.click(i)
    }
    expect(valueOf(container, 'Relacionada a')).toBe('Places')
    expect(search(container)).toBeNull()
    expect(calls).toHaveLength(1)
  })

  describe('+ Adicionar propriedade', () => {
    const add = (el: HTMLElement) => el.querySelector<HTMLElement>('.vault-prop-add')!
    async function openRelation(el: HTMLElement, reply: Reply = { status: 200, body: REL }) {
      fireEvent.click(el.querySelector<HTMLButtonElement>('.vault-prop-add-btn')!)
      fireEvent.change(add(el).querySelector('input')!, { target: { value: 'spot' } })
      replies.push(reply)
      const select = add(el).querySelector('select')!
      select.focus()
      fireEvent.change(select, { target: { value: 'relation' } })
      await flush()
    }

    it('com Relação, só envia com alvo', async () => {
      const { container } = render(view(edit()))
      await openRelation(container)
      // A troca pelo teclado passa por Relação: o seletor aparece sem levar o foco.
      expect(document.activeElement).toBe(add(container).querySelector('select'))
      expect((button(container, 'Adicionar') as HTMLButtonElement).disabled).toBe(true)
      fireEvent.submit(add(container).querySelector('form')!)
      await flush()
      expect(calls).toHaveLength(1)
      fireEvent.click(option(container, 'Games'))
      const chosen = add(container).querySelector<HTMLElement>('.vault-prop-target-chosen')!
      expect(chosen.textContent).toContain('Games')
      expect(document.activeElement).toBe(chosen)
      replies.push({ status: 200, body: PREVIEW })
      fireEvent.click(button(container, 'Adicionar')!)
      await flush()
      expect(calls[1].body).toEqual({ base: BASE, op: { kind: 'create', key: 'spot', format: 'relation', relation: { target: 'Games' } } })
      expect(add(container).textContent).toContain('Relacionada a Games')
    })

    it('reabrir o alvo foca a busca; Esc volta ao alvo escolhido, e sem alvo volta ao tipo', async () => {
      const { container } = render(view(edit()))
      await openRelation(container)
      fireEvent.keyDown(search(container)!, { key: 'Escape' })
      expect(add(container).querySelector('select')!.value).toBe('text')
      expect(document.activeElement).toBe(add(container).querySelector('select'))
      replies.push({ status: 200, body: REL })
      fireEvent.change(add(container).querySelector('select')!, { target: { value: 'relation' } })
      await flush()
      fireEvent.click(option(container, 'Games'))
      fireEvent.click(add(container).querySelector<HTMLElement>('.vault-prop-target-chosen')!)
      expect(document.activeElement).toBe(search(container))
      fireEvent.keyDown(search(container)!, { key: 'Escape' })
      expect(document.activeElement).toBe(add(container).querySelector('.vault-prop-target-chosen'))
      expect(add(container).classList.contains('is-open')).toBe(true)
    })

    it('reaberto com Relação guardada: relê os alvos, e sai do erro', async () => {
      const { container } = render(view(edit()))
      const toggle = () => fireEvent.click(container.querySelector<HTMLButtonElement>('.vault-prop-add-btn')!)
      await openRelation(container, { status: 503, body: { error: 'x' } })
      toggle()
      replies.push({ status: 200, body: REL })
      toggle()
      await flush()
      expect(add(container).querySelector('[role="alert"]')).toBeNull()
      expect(option(container, 'Games')).toBeTruthy()
      // Com alvo escolhido também: os alvos novos entram no lugar dos antigos.
      fireEvent.click(option(container, 'Games'))
      toggle()
      replies.push({ status: 200, body: { ...REL, relationTargets: { bases: [], folders: ['Games', 'New'] } } })
      toggle()
      await flush()
      fireEvent.click(add(container).querySelector<HTMLElement>('.vault-prop-target-chosen')!)
      expect(option(container, 'New')).toBeTruthy()
      expect(option(container, 'Places')).toBeUndefined()
    })

    it('com alvo escolhido e a releitura que falha: o motivo aparece, e abrir o alvo tenta de novo sem perder o foco', async () => {
      const { container } = render(view(edit()))
      const toggle = () => fireEvent.click(container.querySelector<HTMLButtonElement>('.vault-prop-add-btn')!)
      await openRelation(container)
      fireEvent.click(option(container, 'Games'))
      toggle()
      replies.push({ status: 503, body: { error: 'x' } })
      toggle()
      await flush()
      const chosen = () => add(container).querySelector<HTMLElement>('.vault-prop-target-chosen')!
      expect(add(container).querySelector('[role="alert"]')).not.toBeNull()
      const again = defer()
      replies.push(again.promise)
      act(() => chosen().focus())
      fireEvent.click(chosen())
      expect(document.activeElement).toBe(chosen())
      again.resolve({ status: 200, body: REL })
      await flush()
      expect(document.activeElement).toBe(search(container))
    })

    it('sem a configuração, mostra o motivo no lugar do seletor', async () => {
      const { container } = render(view(edit()))
      await openRelation(container, { status: 503, body: { error: 'x' } })
      expect(search(container)).toBeNull()
      expect(add(container).querySelector('[role="alert"]')?.textContent).toBe('A configuração de propriedades do vault não pôde ser lida')
      expect((button(container, 'Adicionar') as HTMLButtonElement).disabled).toBe(true)
    })
  })
})

describe('o vigia da página é avisado de que ela vai mudar', () => {
  const expected = vi.fn()
  let off = () => {}
  beforeEach(() => {
    expected.mockReset()
    off = onPageChangeExpected(expected)
  })
  afterEach(() => off())

  it('uma mudança de configuração aceita avisa; a recusada, não', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    fireEvent.click(item(container, 'Visibilidade'))
    replies.push({ status: 503, body: { error: 'x' } })
    fireEvent.click(item(container, 'Ocultar vazia'))
    await flush()
    expect(expected).not.toHaveBeenCalled()
    fireEvent.click(item(container, 'Visibilidade'))
    replies.push({ status: 200, body: { ...CONFIG, version: 'v2' } })
    fireEvent.click(item(container, 'Ocultar vazia'))
    await flush()
    expect(expected).toHaveBeenCalledTimes(1)
  })

  it('uma mudança de configuração sem resposta pode ter gravado: avisa', async () => {
    const { container } = render(view(edit()))
    await openMenu(container, 'rating')
    fireEvent.click(item(container, 'Visibilidade'))
    const lost = defer()
    replies.push(lost.promise)
    fireEvent.click(item(container, 'Ocultar vazia'))
    lost.reject(new Error('rede'))
    await flush()
    expect(expected).toHaveBeenCalledTimes(1)
  })

  it.each([['done'], ['incomplete']] as const)('a operação que esta aba acompanha avisa uma vez quando fica %s', async state => {
    const { container } = render(view(edit(RUNNING)))
    expect(expected).not.toHaveBeenCalled()
    replies.push({ status: 200, body: { ...RUNNING, state } })
    await act(async () => { await new Promise(r => setTimeout(r, 1100)) })
    await flush()
    expect(container.querySelector('.vault-prop-op')).not.toBeNull()
    expect(expected).toHaveBeenCalledTimes(1)
  })

  it('o desfazer que termina também avisa', async () => {
    render(view(edit({ ...RUNNING, id: 'undo-1', undoOf: 'op-1' } as OpStatus)))
    replies.push({ status: 200, body: { ...RUNNING, id: 'undo-1', undoOf: 'op-1', state: 'done', back: 3 } })
    await act(async () => { await new Promise(r => setTimeout(r, 1100)) })
    await flush()
    expect(expected).toHaveBeenCalledTimes(1)
  })

  it('o resultado guardado no servidor, que esta aba não acompanhou, não avisa', async () => {
    render(view(edit({ ...RUNNING, state: 'done' })))
    await flush()
    expect(expected).not.toHaveBeenCalled()
  })

  it('Abandonar, que já responde terminado, avisa', async () => {
    const { container } = render(view(edit(STOPPED)))
    replies.push({ status: 200, body: { ...PREVIEW, left: 1 } })
    fireEvent.click(button(container, 'Abandonar')!)
    await flush()
    expect(expected).not.toHaveBeenCalled()
    replies.push({ status: 200, body: { ...STOPPED, state: 'done' } })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    expect(expected).toHaveBeenCalledTimes(1)
  })
})
