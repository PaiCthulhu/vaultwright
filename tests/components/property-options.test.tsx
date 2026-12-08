// @vitest-environment jsdom
import React from 'react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi, afterEach, beforeEach, type MockInstance } from 'vitest'
import { render, cleanup, act, fireEvent } from '@testing-library/react'

const router = { push: vi.fn(), refresh: vi.fn() }
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }))

import { I18nProvider } from '@/components/i18n/I18nProvider'
import { PropertiesBlock, type PropertiesEditContext } from '@/components/viewer/PropertiesBlock'
import { chipColor } from '@/lib/property-color'
import { CHIP_PURE, DEFAULT_CUSTOM_OPACITY, customChipVars } from '@/lib/custom-color'
import { isUserBusy } from '@/lib/page-watch'
import type { PageProperty } from '@/builder/types'
import type { OpStatus } from '@/lib/property-ops'

const BASE = 'Notes/My Base.base'
const chip = (color: string, text: string) => `<span class="vault-prop-chip" data-color="${color}">${text}</span>`
const ROWS: PageProperty[] = [
  { key: 'status', type: 'text', value: 'todo', html: chip('gray', 'todo'), select: true },
  { key: 'tags', type: 'tags', value: ['a'], html: chip('blue', 'a') },
  { key: 'rating', type: 'number', value: 3, html: '3' },
  { key: 'title', type: 'text', value: 'x', html: 'x' },
]
const OPTIONS = {
  status: [
    { name: 'todo', color: 'green', declared: true },
    { name: 'done', declared: true },
    { name: 'old', declared: false },
  ],
}
const CONFIG = {
  version: 'v1', base: { order: [], properties: {} }, uses: {}, locks: {}, otherBase: {}, orphan: false, options: OPTIONS,
}
const withOptions = (status: unknown[], extra: Record<string, unknown> = {}) =>
  ({ ...CONFIG, version: 'v2', options: { status }, ...extra })
const PREVIEW = { total: 4, changed: 2, lost: 2, outside: 0, failing: 0, skipped: [], warnings: [] }
const RUNNING: OpStatus = {
  state: 'running', base: BASE, op: { kind: 'delete-option', key: 'status', option: 'todo' },
  done: 0, written: 0, total: 4, failures: [],
}
const NFC = 'Ação'.normalize('NFC')
const NFD = NFC.normalize('NFD')
const LS = String.fromCharCode(0x2028)

const edit = (operation?: OpStatus): PropertiesEditContext => ({
  slug: 'my-vault', pagePath: 'Games/N1', base: BASE, manage: { base: BASE, ...(operation ? { operation } : {}) },
})
const view = (e: PropertiesEditContext = edit(), rows: PageProperty[] = ROWS) => (
  <I18nProvider locale="pt-BR">
    <PropertiesBlock properties={rows} edit={e} showLocks />
  </I18nProvider>
)

// Sem os comentários: um `{` ou `}` dentro de um deles atrapalharia a busca das regras.
const css = readFileSync(join(process.cwd(), 'app/vault-content.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const cssRule = (selector: string) => {
  const at = css.indexOf(selector + ' {')
  return at === -1 ? undefined : css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at))
}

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
  vi.restoreAllMocks()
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

async function nextFrame() {
  await act(async () => {
    await new Promise(r => requestAnimationFrame(() => r(null)))
  })
}

const keyButton = (el: HTMLElement, key: string) =>
  Array.from(el.querySelectorAll<HTMLButtonElement>('.vault-prop-keybtn')).find(b => b.textContent === key)!
const popup = (el: HTMLElement) => el.querySelector<HTMLElement>('.vault-prop-keymenu')
const menuButtons = (el: HTMLElement) =>
  Array.from(el.querySelectorAll<HTMLButtonElement>('.vault-prop-keymenu .vault-prop-keymenu-item'))
const menuButton = (el: HTMLElement, label: string) =>
  menuButtons(el).find(i => i.textContent === label) ?? menuButtons(el).find(i => i.textContent?.startsWith(label))
const button = (el: HTMLElement, label: string) =>
  Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === label)
const newField = (el: HTMLElement) => el.querySelector<HTMLInputElement>('input.vault-prop-option-new')!
const optionItems = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('.vault-prop-optrow'))
const rowName = (li: Element) => li.querySelector('.vault-prop-optrow-chip')!.textContent
const optionNames = (el: HTMLElement) => optionItems(el).map(rowName)
const optionRow = (el: HTMLElement, name: string) => optionItems(el).find(li => rowName(li) === name)!
const optionOpen = (el: HTMLElement, name: string) =>
  optionRow(el, name).querySelector<HTMLButtonElement>('[data-option-anchor]')!
const optionHandle = (el: HTMLElement, name: string) =>
  optionRow(el, name).querySelector<HTMLButtonElement>('.vault-prop-option-handle')!
// A edição de uma opção: a camada por cima da lista, com o nome, Excluir e as cores.
const editors = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('.vault-prop-optedit'))
const editor = (el: HTMLElement) => el.querySelector<HTMLElement>('.vault-prop-optedit')
const nameField = (el: HTMLElement) => el.querySelector<HTMLInputElement>('.vault-prop-optedit input.vault-prop-option-name')!
const editButtons = (el: HTMLElement) =>
  Array.from(el.querySelectorAll<HTMLButtonElement>('.vault-prop-optedit .vault-prop-keymenu-item'))
const editButton = (el: HTMLElement, label: string) =>
  editButtons(el).find(i => i.textContent === label) ?? editButtons(el).find(i => i.textContent?.startsWith(label))
const radios = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('[role="radio"]'))
const radio = (el: HTMLElement, label: string) => radios(el).find(r => r.textContent === label)!
const described = (el: Element) => document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent ?? null
const rowChips = (el: HTMLElement, key: string) => {
  const row = Array.from(el.querySelectorAll('.vault-prop')).find(r => r.querySelector('.vault-prop-keybtn')?.textContent === key)!
  return Array.from(row.querySelectorAll<HTMLElement>('.vault-prop-val .vault-prop-chip'))
}
const type = (input: HTMLInputElement, text: string) => fireEvent.change(input, { target: { value: text } })
const enter = (target: Element) => fireEvent.keyDown(target, { key: 'Enter' })

async function openOptions(el: HTMLElement, key = 'status', config: unknown = CONFIG, ...extra: Reply[]) {
  replies.push({ status: 200, body: config }, ...extra)
  fireEvent.click(keyButton(el, key))
  await flush()
  fireEvent.click(menuButton(el, 'Opções')!)
}

async function openOption(el: HTMLElement, name: string, config: unknown = CONFIG) {
  await openOptions(el, 'status', config)
  fireEvent.click(optionOpen(el, name))
}

describe('o item Opções', () => {
  it('só nas linhas de seleção única ou múltipla, logo depois de Tipo', async () => {
    const { container } = render(view())
    for (const key of ['status', 'tags']) {
      replies.push({ status: 200, body: CONFIG })
      fireEvent.click(keyButton(container, key))
      await flush()
      const labels = menuButtons(container).map(b => b.querySelector('.vault-prop-keymenu-label')?.textContent ?? b.textContent)
      expect(labels.indexOf('Opções')).toBe(labels.indexOf('Tipo') + 1)
      expect(menuButton(container, 'Opções')!.classList.contains('has-sub')).toBe(true)
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    }
    for (const key of ['rating', 'title']) {
      replies.push({ status: 200, body: CONFIG })
      fireEvent.click(keyButton(container, key))
      await flush()
      expect(menuButton(container, 'Opções')).toBeUndefined()
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    }
  })
})

describe('a lista de opções', () => {
  it('mostra cada opção como chip na cor dela, com alça, e o foco vai para "Nova opção"', async () => {
    const { container } = render(view())
    await openOptions(container)
    expect(optionNames(container)).toEqual(['todo', 'done', 'old'])
    const colorOf = (name: string) => optionOpen(container, name).querySelector('.vault-prop-chip')!.getAttribute('data-color')
    expect(colorOf('todo')).toBe('green')
    expect(colorOf('done')).toBe(chipColor('status', 'done', { todo: 'green' }))
    expect(container.querySelector('.vault-prop-optlist')!.hasAttribute('data-reorder-list')).toBe(true)
    expect(optionItems(container).map(li => li.getAttribute('data-reorder-id'))).toEqual(['option:todo', 'option:done', 'option:old'])
    expect(optionHandle(container, 'done').getAttribute('aria-label')).toBe('Mover done')
    // A que só aparece nas notas diz que ainda não é opção da base, com o texto inteiro no `title`.
    expect(optionOpen(container, 'old').textContent).toContain('Usada nas notas, ainda não é opção da base')
    expect(optionOpen(container, 'old').querySelector('.vault-prop-optrow-note')!.getAttribute('title'))
      .toBe('Usada nas notas, ainda não é opção da base')
    expect(optionOpen(container, 'todo').textContent).toBe('todo')
    expect(document.activeElement).toBe(newField(container))
    expect(newField(container).getAttribute('aria-label')).toBe('Nova opção')
    expect(isUserBusy(document, 0, 1e12)).toBe(true)
  })

  it('linhas da lista usam classe própria', async () => {
    const { container } = render(view())
    await openOptions(container)
    const list = container.querySelector('.vault-prop-optlist')!
    expect(list.tagName).toBe('UL')
    // A classe das sugestões do editor de valor não entra na lista (somava o padding das duas).
    expect(list.querySelectorAll('.vault-prop-option')).toHaveLength(0)
    const rows = optionItems(container)
    expect(rows).toHaveLength(3)
    for (const li of rows) {
      expect(li.tagName).toBe('LI')
      expect(li.classList.contains('vault-prop-option')).toBe(false)
      const open = li.querySelector('[data-option-anchor]')!
      expect(open.getAttribute('aria-expanded')).toBe('false')
      expect(open.getAttribute('aria-haspopup')).toBe('dialog')
      // A ordem da linha: a alça, o chip e o chevron, que fica no fim do botão.
      expect(li.firstElementChild!.classList.contains('vault-prop-option-handle')).toBe(true)
      expect(open.lastElementChild!.getAttribute('data-icon')).toBe('chevron')
    }
    expect(cssRule('.vault-properties .vault-prop-optrow')).toMatch(/height: 28px/)
    expect(cssRule('.vault-properties .vault-prop-optrow')).toMatch(/display: flex/)
    expect(cssRule('.vault-properties .vault-prop-optrow')).toMatch(/align-items: center/)
    // O chevron da linha aberta gira para baixo, com transição.
    expect(css).toMatch(/\.vault-prop-optrow-btn\[aria-expanded="true"\] \.vault-prop-micon\[data-icon="chevron"\] \{[^}]*rotate\(90deg\)/)
    expect(cssRule('.vault-properties .vault-prop-optrow-btn .vault-prop-micon[data-icon="chevron"]')).toMatch(/transition: transform 150ms/)
  })

  it('nome comprido corta e a linha não quebra', async () => {
    const long = 'uma opção com um nome comprido demais para caber na linha do menu'
    const { container } = render(view())
    await openOptions(container, 'status', withOptions([{ name: 'todo', declared: true }, { name: long, declared: true }]))
    const chipEl = optionOpen(container, long).querySelector('.vault-prop-chip')!
    // O chip da linha leva a classe que corta o nome com reticências, numa linha só.
    expect(chipEl.classList.contains('vault-prop-optrow-chip')).toBe(true)
    const rule = cssRule('.vault-properties .vault-prop-optrow-chip')!
    expect(rule).toMatch(/text-overflow: ellipsis/)
    expect(rule).toMatch(/white-space: nowrap/)
    expect(rule).toMatch(/overflow: hidden/)
    expect(rule).toMatch(/min-width: 0/)
    // O aviso de opção não declarada guarda 5rem, com reticências; quem encolhe primeiro é o chip.
    const note = cssRule('.vault-properties .vault-prop-optrow-note')!
    expect(note).toMatch(/min-width: 5rem/)
    expect(note).toMatch(/text-overflow: ellipsis/)
    expect(note).toMatch(/flex: 1 1 0/)
    expect(rule).toMatch(/flex: 0 1 auto/)
    // O nome inteiro vai para o `title` no hover, só quando o chip está cortado, como no seletor.
    const cut = (el: HTMLElement, overflow: boolean) => {
      Object.defineProperty(el, 'scrollWidth', { configurable: true, value: overflow ? 400 : 100 })
      Object.defineProperty(el, 'clientWidth', { configurable: true, value: 100 })
    }
    const chipOf = (name: string) => optionOpen(container, name).querySelector<HTMLElement>('.vault-prop-optrow-chip')!
    expect(chipOf(long).hasAttribute('title')).toBe(false)
    cut(chipOf(long), true)
    fireEvent.mouseEnter(chipOf(long))
    expect(chipOf(long).title).toBe(long)
    cut(chipOf('todo'), false)
    fireEvent.mouseEnter(chipOf('todo'))
    expect(chipOf('todo').hasAttribute('title')).toBe(false)
    // O texto do chip continua inteiro (o leitor de tela lê tudo); a edição mostra o nome inteiro.
    expect(chipEl.textContent).toBe(long)
    fireEvent.click(optionOpen(container, long))
    expect(nameField(container).value).toBe(long)
  })

  it('sem lista (servidor antigo ou chave fora do índice): diz que não há opção', async () => {
    const { container } = render(view())
    const { options: _o, ...old } = CONFIG
    void _o
    await openOptions(container, 'status', old)
    expect(optionItems(container)).toEqual([])
    expect(popup(container)!.textContent).toContain('Nenhuma opção ainda')
  })

  it('a chave da lista casa sem caixa', async () => {
    const { container } = render(view())
    await openOptions(container, 'status', { ...CONFIG, options: { Status: OPTIONS.status } })
    expect(optionNames(container)).toEqual(['todo', 'done', 'old'])
  })

  it('setas andam entre o campo, as opções e o Voltar; Voltar volta ao menu principal', async () => {
    const { container } = render(view())
    await openOptions(container)
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(optionOpen(container, 'todo'))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(menuButton(container, 'Voltar'))
    expect(menuButton(container, 'Voltar')!.querySelector('[data-icon="back"]')).not.toBeNull()
    fireEvent.click(menuButton(container, 'Voltar')!)
    expect(menuButton(container, 'Opções')).toBeTruthy()
    expect(document.activeElement).toBe(container.querySelector('input.vault-prop-keymenu-name'))
  })
})

describe('criar opção', () => {
  it('Enter manda create-option com o nome aparado em NFC; o campo limpa e a lista nova aparece', async () => {
    const { container } = render(view())
    await openOptions(container)
    type(newField(container), ` ${NFD} `)
    replies.push({ status: 200, body: withOptions([...OPTIONS.status, { name: NFC, declared: true }]) })
    enter(newField(container))
    await flush()
    expect(calls[1]).toEqual({
      url: '/api/vault/my-vault/property-config', method: 'PATCH',
      body: { base: BASE, version: 'v1', change: { kind: 'create-option', key: 'status', name: NFC } },
    })
    expect(optionNames(container)).toEqual(['todo', 'done', 'old', NFC])
    expect(newField(container).value).toBe('')
    expect(document.activeElement).toBe(newField(container))
  })

  it('nome vazio, com quebra de linha, longo demais ou já na lista: aviso, nada enviado, o texto fica', async () => {
    const { container } = render(view())
    await openOptions(container)
    const cases: Array<[string, string]> = [
      ['   ', 'Digite um nome para a opção'],
      ['a' + LS + 'b', 'O nome da opção não pode ter quebra de linha'],
      ['a'.repeat(10_001), 'O nome da opção passa de 10.000 caracteres'],
      [' done ', 'Já existe uma opção com esse nome'],
      ['old', 'Já existe uma opção com esse nome'],
    ]
    for (const [text, warning] of cases) {
      type(newField(container), text)
      expect(container.querySelector('.vault-prop-option-problem')).toBeNull()
      enter(newField(container))
      const shown = container.querySelector('.vault-prop-option-problem')
      expect(shown?.textContent).toBe(warning)
      expect(newField(container).value).toBe(text)
      expect(newField(container).getAttribute('aria-invalid')).toBe('true')
    }
    expect(calls).toHaveLength(1)
  })

  it('a recusa do servidor aparece traduzida, falando da opção, e o texto fica', async () => {
    const { container } = render(view())
    await openOptions(container)
    type(newField(container), 'doing')
    replies.push({ status: 422, body: { error: 'x', code: 'exists' } })
    enter(newField(container))
    await flush()
    expect(container.querySelector('.vault-prop-option-problem')?.textContent).toBe('Já existe uma opção com esse nome')
    expect(newField(container).value).toBe('doing')
  })

  it('um create que não começou (outro Enter no mesmo instante) não limpa o rascunho nem avisa', async () => {
    const { container } = render(view())
    await openOptions(container)
    type(newField(container), 'doing')
    const pending = defer()
    replies.push(pending.promise)
    // Os dois Enters no mesmo lote: o segundo ainda enxerga a gravação como livre, e o hook, que a
    // vê ocupada, devolve `started: false`.
    await act(async () => {
      enter(newField(container))
      enter(newField(container))
    })
    expect(calls.filter(c => c.method === 'PATCH')).toHaveLength(1)
    expect(newField(container).value).toBe('doing')
    expect(container.querySelector('.vault-prop-option-problem')).toBeNull()
    pending.resolve({ status: 200, body: withOptions([...OPTIONS.status, { name: 'doing', declared: true }]) })
    await flush()
    expect(newField(container).value).toBe('')
  })
})

describe('reordenar opções', () => {
  it('soltar noutro lugar mostra a ordem nova já e manda order-options com todos os nomes', async () => {
    const { container } = render(view())
    await openOptions(container)
    const answer = defer()
    replies.push(answer.promise)
    optionHandle(container, 'todo').focus()
    fireEvent.keyDown(optionHandle(container, 'todo'), { key: 'ArrowDown' })
    // A seta da alça move a opção, não o foco do menu.
    expect(document.activeElement).toBe(optionHandle(container, 'todo'))
    expect(container.querySelector('.vault-prop-option-live')?.textContent).toBe('todo pega, posição 2 de 3')
    fireEvent.keyDown(optionHandle(container, 'todo'), { key: 'Enter' })
    expect(optionNames(container)).toEqual(['done', 'todo', 'old'])
    expect(container.querySelector('.vault-prop-option-live')?.textContent).toBe('todo movida para a posição 2 de 3')
    await flush()
    expect(calls[1].body).toEqual({
      base: BASE, version: 'v1', change: { kind: 'order-options', key: 'status', names: ['done', 'todo', 'old'] },
    })
    answer.resolve({ status: 200, body: withOptions([OPTIONS.status[1], OPTIONS.status[0], OPTIONS.status[2]]) })
    await flush()
    expect(optionNames(container)).toEqual(['done', 'todo', 'old'])
    expect(container.querySelector('.vault-prop-option-error')).toBeNull()
  })

  it('pelo ponteiro: arrastar a alça para baixo de outra linha manda a ordem nova', async () => {
    const { container } = render(view())
    await openOptions(container)
    // Cada linha com 28 px, a partir do topo.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const i = this.classList.contains('vault-prop-optrow') ? optionItems(container).indexOf(this) : -1
      const top = i < 0 ? 0 : i * 28
      const height = i < 0 ? 0 : 28
      return { top, bottom: top + height, left: 0, right: 300, width: 300, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect
    })
    replies.push({ status: 200, body: withOptions([OPTIONS.status[1], OPTIONS.status[0], OPTIONS.status[2]]) })
    const handle = optionHandle(container, 'todo')
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, pointerType: 'mouse', clientX: 5, clientY: 10 })
    fireEvent.pointerMove(handle, { pointerId: 1, pointerType: 'mouse', clientX: 5, clientY: 50 })
    expect(optionRow(container, 'todo').classList.contains('is-drag-source')).toBe(true)
    expect(optionRow(container, 'done').classList.contains('is-drop-after')).toBe(true)
    fireEvent.pointerUp(handle, { pointerId: 1, pointerType: 'mouse', clientX: 5, clientY: 50 })
    expect(optionNames(container)).toEqual(['done', 'todo', 'old'])
    await flush()
    expect(calls[1].body).toEqual({
      base: BASE, version: 'v1', change: { kind: 'order-options', key: 'status', names: ['done', 'todo', 'old'] },
    })
  })

  it('uma falha (409 incluído) põe a ordem de antes, diz por quê e relê a configuração', async () => {
    const { container } = render(view())
    await openOptions(container)
    replies.push({ status: 409, body: { error: 'x', code: 'options', version: 'v2', base: CONFIG.base, options: OPTIONS } })
    replies.push({ status: 200, body: withOptions(OPTIONS.status) })
    fireEvent.keyDown(optionHandle(container, 'old'), { key: 'ArrowUp' })
    fireEvent.keyDown(optionHandle(container, 'old'), { key: 'Enter' })
    await flush()
    expect(optionNames(container)).toEqual(['todo', 'done', 'old'])
    expect(container.querySelector('.vault-prop-option-error')?.textContent).toBe(
      'A ordem nova das opções não foi gravada e foi desfeita: A lista de opções mudou nesse meio-tempo; confira e tente de novo',
    )
    expect(calls[2]).toEqual({ url: '/api/vault/my-vault/property-config?base=Notes%2FMy%20Base.base', method: 'GET', body: undefined })
  })

  it('Esc no arrasto pelo teclado cancela o arrasto, não fecha o menu', async () => {
    const { container } = render(view())
    await openOptions(container)
    fireEvent.keyDown(optionHandle(container, 'todo'), { key: 'ArrowDown' })
    fireEvent.keyDown(optionHandle(container, 'todo'), { key: 'Escape' })
    expect(popup(container)).not.toBeNull()
    expect(optionNames(container)).toEqual(['todo', 'done', 'old'])
    expect(container.querySelector('.vault-prop-option-live')?.textContent).toBe('Movimento cancelado; todo fica na posição 1')
    expect(calls).toHaveLength(1)
  })
})

describe('a edição da opção', () => {
  it('clicar numa opção abre a edição por cima da lista', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    const dialog = editor(container)!
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(dialog.getAttribute('aria-label')).toBe('Opção todo')
    // Fora da lista que rola (não seria cortada), irmã do menu dentro do invólucro do nome.
    expect(dialog.closest('.vault-prop-keymenu')).toBeNull()
    expect(dialog.parentElement!.classList.contains('vault-prop-keywrap')).toBe(true)
    const name = nameField(container)
    expect(name.value).toBe('todo')
    expect(name.getAttribute('aria-label')).toBe('Nome da opção')
    // O nome já vem focado e selecionado.
    expect(document.activeElement).toBe(name)
    expect([name.selectionStart, name.selectionEnd]).toEqual([0, 4])
    const del = editButton(container, 'Excluir opção')!
    expect(del.querySelector('[data-icon="trash"]')).not.toBeNull()
    expect(radios(container)).toHaveLength(10)
    expect(radios(container).every(r => dialog.contains(r))).toBe(true)
    // A lista continua à mostra, com a linha aberta marcada.
    expect(optionNames(container)).toEqual(['todo', 'done', 'old'])
    expect(optionOpen(container, 'todo').getAttribute('aria-expanded')).toBe('true')
    expect(optionRow(container, 'todo').classList.contains('is-open')).toBe(true)
    expect(optionOpen(container, 'done').getAttribute('aria-expanded')).toBe('false')
    expect(popup(container)).not.toBeNull()
  })

  it('cores na ordem do Notion com ✓ na atual', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    const group = editor(container)!.querySelector('[role="radiogroup"]')!
    expect(group.getAttribute('aria-label')).toBe('Cor')
    expect(radios(container).map(r => r.textContent)).toEqual([
      'Padrão', 'Cinza', 'Marrom', 'Laranja', 'Amarelo', 'Verde', 'Azul', 'Roxo', 'Rosa', 'Vermelho',
    ])
    expect(radios(container).map(r => r.querySelector('.vault-prop-swatch')?.getAttribute('data-color'))).toEqual([
      'default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red',
    ])
    expect(radios(container).filter(r => r.getAttribute('aria-checked') === 'true').map(r => r.textContent)).toEqual(['Verde'])
    expect(radio(container, 'Verde').getAttribute('tabindex')).toBe('0')
    expect(radio(container, 'Azul').getAttribute('tabindex')).toBe('-1')
    // O ✓ é desenhado só na marcada; a amostra é enfeite.
    expect(css).toMatch(/\.vault-prop-optcolor\[aria-checked="true"\] \.vault-prop-optcolor-check::after \{[^}]*content: '✓'/)
    expect(radio(container, 'Azul').querySelector('.vault-prop-swatch')!.getAttribute('aria-hidden')).toBe('true')
    // Linhas de cor com 28 px e amostra de 15 px nas cores de chip do tema.
    expect(cssRule('.vault-properties .vault-prop-optcolor')).toMatch(/min-height: 28px/)
    expect(cssRule('.vault-properties .vault-prop-swatch')).toMatch(/width: 15px/)
    expect(cssRule('.vault-properties .vault-prop-swatch[data-color="blue"]')).toMatch(/var\(--vault-chip-blue\)/)
    expect(cssRule('.vault-properties .vault-prop-swatch[data-color="default"]')).toMatch(/var\(--vault-chip-default\)/)
  })

  it('sem cor escolhida, a marcada é a do hash', async () => {
    const { container } = render(view())
    await openOption(container, 'done')
    const hash = chipColor('status', 'done', { todo: 'green' })
    expect(radios(container).find(r => r.getAttribute('aria-checked') === 'true')
      ?.querySelector('.vault-prop-swatch')?.getAttribute('data-color')).toBe(hash)
  })

  it('clicar noutra opção troca a edição', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    fireEvent.click(optionOpen(container, 'done'))
    expect(editors(container)).toHaveLength(1)
    expect(editor(container)!.getAttribute('aria-label')).toBe('Opção done')
    expect(nameField(container).value).toBe('done')
    expect(document.activeElement).toBe(nameField(container))
    expect(optionOpen(container, 'done').getAttribute('aria-expanded')).toBe('true')
    expect(optionOpen(container, 'todo').getAttribute('aria-expanded')).toBe('false')
  })

  it('clicar na opção aberta fecha a edição, com o foco nela', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    fireEvent.click(optionOpen(container, 'todo'))
    expect(editor(container)).toBeNull()
    expect(document.activeElement).toBe(optionOpen(container, 'todo'))
    expect(optionOpen(container, 'todo').getAttribute('aria-expanded')).toBe('false')
    expect(popup(container)).not.toBeNull()
  })

  it('Esc fecha e devolve o foco à opção', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    fireEvent.keyDown(nameField(container), { key: 'Escape' })
    expect(editor(container)).toBeNull()
    // Só a edição fecha: o menu continua aberto, na lista.
    expect(popup(container)).not.toBeNull()
    expect(optionNames(container)).toEqual(['todo', 'done', 'old'])
    expect(document.activeElement).toBe(optionOpen(container, 'todo'))
    expect(optionOpen(container, 'todo').getAttribute('aria-expanded')).toBe('false')
  })

  it('Esc com a edição aberta e o foco na lista fecha só a edição; o seguinte fecha o menu', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    // O foco voltou à lista (Shift+Tab a partir do nome) com a edição ainda aberta.
    optionOpen(container, 'done').focus()
    fireEvent.keyDown(optionOpen(container, 'done'), { key: 'Escape' })
    expect(editor(container)).toBeNull()
    expect(popup(container)).not.toBeNull()
    expect(document.activeElement).toBe(optionOpen(container, 'todo'))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(popup(container)).toBeNull()
    expect(document.activeElement).toBe(keyButton(container, 'status'))
  })

  it('clique fora da edição a fecha; na edição ou noutra opção, não', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    fireEvent.mouseDown(radio(container, 'Azul'))
    fireEvent.mouseDown(optionOpen(container, 'done'))
    expect(editor(container)).not.toBeNull()
    // Num controle da lista: a edição fecha, o menu fica, e o foco vai para onde se clicou.
    fireEvent.mouseDown(newField(container))
    newField(container).focus()
    await flush()
    expect(editor(container)).toBeNull()
    expect(popup(container)).not.toBeNull()
    expect(document.activeElement).toBe(newField(container))
  })

  it('clique fora num ponto sem foco: o foco volta à opção, não cai no body', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    fireEvent.mouseDown(popup(container)!.querySelector('.vault-prop-optlist')!)
    ;(document.activeElement as HTMLElement).blur()
    await flush()
    expect(editor(container)).toBeNull()
    expect(document.activeElement).toBe(optionOpen(container, 'todo'))
  })

  it('clique fora de tudo fecha a edição e o menu', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    fireEvent.mouseDown(document.body)
    await flush()
    expect(editor(container)).toBeNull()
    expect(popup(container)).toBeNull()
  })

  it('setas esquerda e direita andam pelas cores sem marcar; cima e baixo andam pelos controles da edição', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    radio(container, 'Verde').focus()
    fireEvent.keyDown(radio(container, 'Verde'), { key: 'ArrowRight' })
    expect(document.activeElement).toBe(radio(container, 'Azul'))
    fireEvent.keyDown(radio(container, 'Azul'), { key: 'ArrowLeft' })
    fireEvent.keyDown(radio(container, 'Verde'), { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(radio(container, 'Amarelo'))
    expect(radio(container, 'Verde').getAttribute('aria-checked')).toBe('true')
    fireEvent.keyDown(radio(container, 'Amarelo'), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(editButton(container, 'Cor personalizada…'))
    // Do fim, dá a volta para o nome, sem sair da edição para a lista.
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(nameField(container))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(editButton(container, 'Excluir opção'))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(radio(container, 'Verde'))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(nameField(container))
    expect(calls).toHaveLength(1)
  })

  it('renomear confirma dentro da edição', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    type(nameField(container), ' doing ')
    replies.push({ status: 200, body: PREVIEW })
    enter(nameField(container))
    await flush()
    const op = { kind: 'rename-option', key: 'status', option: 'todo', to: 'doing' }
    expect(calls[1]).toEqual({ url: '/api/vault/my-vault/property-ops/preview', method: 'POST', body: { base: BASE, op } })
    // A confirmação aparece na própria edição; o menu continua com a lista.
    const dialog = editor(container)!
    expect(dialog.querySelector('.vault-prop-op-confirm')?.textContent).toContain('Renomear a opção "todo" para "doing"')
    expect(popup(container)!.querySelector('.vault-prop-op-confirm')).toBeNull()
    expect(optionNames(container)).toEqual(['todo', 'done', 'old'])
    expect(document.activeElement).toBe(button(dialog, 'Cancelar'))
    // Nada roda antes do Confirmar.
    expect(calls).toHaveLength(2)
    replies.push({ status: 202, body: { ...RUNNING, op } })
    fireEvent.click(button(dialog, 'Confirmar')!)
    await flush()
    expect(calls[2]).toEqual({
      url: '/api/vault/my-vault/property-ops', method: 'POST', body: { base: BASE, op, confirmedLost: 2 },
    })
    // A operação foi para a faixa: o menu fecha e o foco volta ao nome da propriedade.
    expect(editor(container)).toBeNull()
    expect(popup(container)).toBeNull()
    expect(document.activeElement).toBe(keyButton(container, 'status'))
    expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Renomear a opção "todo" de "status"')
  })

  it('Cancelar na confirmação volta à edição, com o nome digitado', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    type(nameField(container), 'doing')
    replies.push({ status: 200, body: PREVIEW })
    enter(nameField(container))
    await flush()
    fireEvent.click(button(editor(container)!, 'Cancelar')!)
    expect(editor(container)!.querySelector('.vault-prop-op-confirm')).toBeNull()
    expect(nameField(container).value).toBe('doing')
    expect(document.activeElement).toBe(nameField(container))
    expect(calls).toHaveLength(2)
  })

  it('as setas na confirmação não andam pelo menu', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    type(nameField(container), 'doing')
    replies.push({ status: 200, body: PREVIEW })
    enter(nameField(container))
    await flush()
    const cancel = button(editor(container)!, 'Cancelar')!
    expect(document.activeElement).toBe(cancel)
    fireEvent.keyDown(cancel, { key: 'ArrowDown' })
    fireEvent.keyDown(cancel, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(cancel)
  })

  it('trocar de opção cancela a confirmação aberta', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    type(nameField(container), 'doing')
    replies.push({ status: 200, body: PREVIEW })
    enter(nameField(container))
    await flush()
    expect(button(editor(container)!, 'Confirmar')).toBeTruthy()
    fireEvent.click(optionOpen(container, 'done'))
    expect(editors(container)).toHaveLength(1)
    expect(editor(container)!.querySelector('.vault-prop-op-confirm')).toBeNull()
    expect(button(editor(container)!, 'Confirmar')).toBeUndefined()
    expect(nameField(container).value).toBe('done')
    // Voltar à primeira também não traz a confirmação de volta.
    fireEvent.click(optionOpen(container, 'todo'))
    expect(editor(container)!.querySelector('.vault-prop-op-confirm')).toBeNull()
    expect(nameField(container).value).toBe('todo')
    await flush()
    expect(calls).toHaveLength(2)
  })

  it('fechar a edição com a confirmação aberta a cancela', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    replies.push({ status: 200, body: PREVIEW })
    fireEvent.click(editButton(container, 'Excluir opção')!)
    await flush()
    fireEvent.keyDown(button(editor(container)!, 'Cancelar')!, { key: 'Escape' })
    expect(editor(container)).toBeNull()
    expect(popup(container)).not.toBeNull()
    expect(document.activeElement).toBe(optionOpen(container, 'todo'))
    fireEvent.click(optionOpen(container, 'todo'))
    expect(editor(container)!.querySelector('.vault-prop-op-confirm')).toBeNull()
    await flush()
    expect(calls).toHaveLength(2)
  })

  it('renomear para o mesmo nome em NFC fecha a edição; para outro da lista avisa', async () => {
    const rows: PageProperty[] = [{ ...ROWS[0], value: NFC, html: chip('gray', NFC) }]
    const { container } = render(view(edit(), rows))
    await openOption(container, NFC, withOptions([{ name: NFC, declared: true }, { name: 'done', declared: true }]))
    type(nameField(container), 'done')
    enter(nameField(container))
    expect(editor(container)!.querySelector('.vault-prop-option-problem')?.textContent).toBe('Já existe uma opção com esse nome')
    expect(nameField(container).getAttribute('aria-invalid')).toBe('true')
    type(nameField(container), ` ${NFD}`)
    enter(nameField(container))
    expect(editor(container)).toBeNull()
    expect(document.activeElement).toBe(optionOpen(container, NFC))
    expect(optionNames(container)).toEqual([NFC, 'done'])
    expect(calls).toHaveLength(1)
  })

  it('a recusa da prévia fala da opção', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    type(nameField(container), 'doing')
    replies.push({ status: 200, body: { ...PREVIEW, refusal: { code: 'exists' } } })
    enter(nameField(container))
    await flush()
    expect(editor(container)!.textContent).toContain('Já existe uma opção com esse nome')
    expect(button(editor(container)!, 'Confirmar')).toBeUndefined()
  })

  it('excluir: prévia com as contagens, a perda na cor de perigo, e Confirmar inicia', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    replies.push({ status: 200, body: PREVIEW })
    fireEvent.click(editButton(container, 'Excluir opção')!)
    await flush()
    const op = { kind: 'delete-option', key: 'status', option: 'todo' }
    expect(calls[1].body).toEqual({ base: BASE, op })
    const dialog = editor(container)!
    expect(dialog.textContent).toContain('Excluir a opção "todo" de "status"')
    expect(dialog.textContent).toContain('Notas que mudam: 2 de 4')
    expect(dialog.querySelector('.vault-prop-op-lost')?.textContent).toBe('Notas que perdem valor: 2')
    expect(calls).toHaveLength(2)
    replies.push({ status: 202, body: RUNNING })
    fireEvent.click(button(dialog, 'Confirmar')!)
    await flush()
    expect(calls[2].body).toEqual({ base: BASE, op, confirmedLost: 2 })
    expect(popup(container)).toBeNull()
  })

  it('Cancelar a exclusão devolve o foco ao Excluir', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    replies.push({ status: 200, body: PREVIEW })
    fireEvent.click(editButton(container, 'Excluir opção')!)
    await flush()
    fireEvent.click(button(editor(container)!, 'Cancelar')!)
    expect(document.activeElement).toBe(editButton(container, 'Excluir opção'))
  })

  it('a opção aberta some da lista (outra aba a excluiu): a edição fecha e o foco vai para a linha seguinte', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    radio(container, 'Azul').focus()
    replies.push({ status: 409, body: { error: 'x', code: 'options', version: 'v2', base: CONFIG.base, options: { status: OPTIONS.status.slice(1) } } })
    fireEvent.click(radio(container, 'Azul'))
    await flush()
    expect(editor(container)).toBeNull()
    expect(optionNames(container)).toEqual(['done', 'old'])
    expect(popup(container)).not.toBeNull()
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement).toBe(optionOpen(container, 'done'))
  })

  it('a última opção, aberta, some da lista: o foco vai para "Nova opção"', async () => {
    const { container } = render(view())
    await openOption(container, 'old')
    radio(container, 'Azul').focus()
    replies.push({ status: 409, body: { error: 'x', code: 'options', version: 'v2', base: CONFIG.base, options: { status: OPTIONS.status.slice(0, 2) } } })
    fireEvent.click(radio(container, 'Azul'))
    await flush()
    expect(editor(container)).toBeNull()
    expect(optionNames(container)).toEqual(['todo', 'done'])
    expect(document.activeElement).toBe(newField(container))
  })

  it('o início que responde depois de a edição fechar (Esc) ainda fecha o menu', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    replies.push({ status: 200, body: PREVIEW })
    fireEvent.click(editButton(container, 'Excluir opção')!)
    await flush()
    const answer = defer()
    replies.push(answer.promise)
    fireEvent.click(button(editor(container)!, 'Confirmar')!)
    await flush()
    fireEvent.keyDown(button(editor(container)!, 'Cancelar')!, { key: 'Escape' })
    expect(editor(container)).toBeNull()
    expect(popup(container)).not.toBeNull()
    answer.resolve({ status: 202, body: RUNNING })
    await flush()
    expect(popup(container)).toBeNull()
    expect(document.activeElement).toBe(keyButton(container, 'status'))
    expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Excluir a opção "todo" de "status"')
  })

  it('o início que responde depois de trocar de opção ainda fecha o menu', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    replies.push({ status: 200, body: PREVIEW })
    fireEvent.click(editButton(container, 'Excluir opção')!)
    await flush()
    const answer = defer()
    replies.push(answer.promise)
    fireEvent.click(button(editor(container)!, 'Confirmar')!)
    await flush()
    fireEvent.click(optionOpen(container, 'done'))
    expect(nameField(container).value).toBe('done')
    answer.resolve({ status: 202, body: RUNNING })
    await flush()
    expect(popup(container)).toBeNull()
    expect(editor(container)).toBeNull()
    expect(document.activeElement).toBe(keyButton(container, 'status'))
  })

  it('o início que responde depois de o menu fechar não puxa o foco de volta', async () => {
    const outside = document.createElement('button')
    document.body.append(outside)
    try {
      const { container } = render(view())
      await openOption(container, 'todo')
      replies.push({ status: 200, body: PREVIEW })
      fireEvent.click(editButton(container, 'Excluir opção')!)
      await flush()
      const answer = defer()
      replies.push(answer.promise)
      fireEvent.click(button(editor(container)!, 'Confirmar')!)
      await flush()
      fireEvent.mouseDown(outside)
      outside.focus()
      await flush()
      expect(popup(container)).toBeNull()
      answer.resolve({ status: 202, body: RUNNING })
      await flush()
      expect(document.activeElement).toBe(outside)
      expect(container.querySelector('.vault-prop-op')).not.toBeNull()
    } finally {
      outside.remove()
    }
  })

  // O início no servidor fica sem resposta (rede, prazo) depois de a edição fechar: o estado é relido,
  // e a operação que começou fecha o menu como o início que responde, acima.
  it('o início sem resposta depois de a edição fechar (Esc): o estado é relido e a operação fecha o menu', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    replies.push({ status: 200, body: PREVIEW })
    fireEvent.click(editButton(container, 'Excluir opção')!)
    await flush()
    const answer = defer()
    replies.push(answer.promise, { status: 200, body: RUNNING })
    fireEvent.click(button(editor(container)!, 'Confirmar')!)
    await flush()
    fireEvent.keyDown(button(editor(container)!, 'Cancelar')!, { key: 'Escape' })
    expect(editor(container)).toBeNull()
    answer.reject(new Error('sem resposta'))
    await flush()
    expect(calls.slice(-2).map(c => [c.method, c.url])).toEqual([
      ['POST', '/api/vault/my-vault/property-ops'], ['GET', '/api/vault/my-vault/property-ops'],
    ])
    expect(popup(container)).toBeNull()
    expect(document.activeElement).toBe(keyButton(container, 'status'))
    expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Excluir a opção "todo" de "status"')
  })

  // O servidor recusou o início com 429 e o cliente espera para reenviar: fechar a edição é desistir.
  // Nenhuma tentativa nova, nenhuma operação, e o menu fica como estava (ao contrário do início que já
  // estava no servidor, acima). O estado é relido uma vez (um GET): o cliente não distingue a espera
  // interrompida de uma tentativa sem resposta.
  it('Esc durante a espera de um 429 no início: nenhuma tentativa nova e nada começa', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    replies.push({ status: 200, body: PREVIEW })
    fireEvent.click(editButton(container, 'Excluir opção')!)
    await flush()
    vi.useFakeTimers()
    try {
      const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
      replies.push(
        { status: 429, body: { error: 'busy', retryAfterMs: 500 } },
        { status: 200, body: { state: 'idle', done: 0, written: 0, total: 0, failures: [] } },
        { status: 202, body: RUNNING },
      )
      fireEvent.click(button(editor(container)!, 'Confirmar')!)
      await tick(0)
      expect(container.querySelector('.vault-prop-wait.is-waiting')).not.toBeNull()
      fireEvent.keyDown(button(editor(container)!, 'Cancelar')!, { key: 'Escape' })
      await tick(0)
      expect(editor(container)).toBeNull()
      expect(container.querySelector('.vault-prop-wait')).toBeNull()
      // O Esc fecha só a edição, e o foco volta à opção, como sem a espera.
      expect(document.activeElement).toBe(optionOpen(container, 'todo'))
      await tick(60_000)
      expect(calls.slice(2).map(c => [c.method, c.url])).toEqual([
        ['POST', '/api/vault/my-vault/property-ops'], ['GET', '/api/vault/my-vault/property-ops'],
      ])
      expect(replies).toHaveLength(1)
      expect(popup(container)).not.toBeNull()
      expect(container.querySelector('.vault-prop-op')).toBeNull()
      expect(popup(container)!.querySelector('.vault-prop-error')).toBeNull()
      expect(document.activeElement).toBe(optionOpen(container, 'todo'))
    } finally {
      vi.useRealTimers()
    }
  })

  it('arrastar a barra de rolagem da lista não fecha a edição', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    const menu = popup(container)!
    // A lista rola (500 de conteúdo em 200) e a barra fica à direita dos 300 de conteúdo. O jsdom
    // não lê o CSS: o `overflow-y` vai no estilo.
    menu.style.overflowY = 'auto'
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this === menu ? 300 : 0
    })
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this === menu ? 200 : 0
    })
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this === menu ? 500 : 0
    })
    // No jsdom, `offsetX` é o `clientX`.
    fireEvent.mouseDown(menu, { clientX: 305, clientY: 50 })
    expect(editor(container)).not.toBeNull()
    fireEvent.mouseDown(menu, { clientX: 100, clientY: 50 })
    expect(editor(container)).toBeNull()
  })

  it('um elemento que só corta (overflow hidden) não tem barra: o clique na borda dele fecha a edição', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    const menu = popup(container)!
    menu.style.overflowY = 'hidden'
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this === menu ? 300 : 0
    })
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this === menu ? 200 : 0
    })
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this === menu ? 500 : 0
    })
    fireEvent.mouseDown(menu, { clientX: 305, clientY: 50 })
    expect(editor(container)).toBeNull()
  })

  it('chave protegida: nome só leitura e Excluir bloqueado com o motivo', async () => {
    const { container } = render(view())
    await openOption(container, 'todo', { ...CONFIG, locks: { status: 'protected' } })
    const name = nameField(container)
    expect(name.readOnly).toBe(true)
    expect(name.getAttribute('aria-disabled')).toBe('true')
    // Só leitura, mas focável: o foco vai para ele ao abrir.
    expect(document.activeElement).toBe(name)
    expect(described(name)).toBe('Protegida nesta base')
    const del = editButton(container, 'Excluir opção')!
    expect(del.getAttribute('aria-disabled')).toBe('true')
    expect(del.classList.contains('is-off')).toBe(true)
    expect(del.querySelector('[data-icon="lock"]')).not.toBeNull()
    expect(described(del)).toBe('Protegida nesta base')
    // O motivo aparece uma vez, embaixo do nome (como no menu da propriedade).
    expect(Array.from(editor(container)!.querySelectorAll('.vault-prop-keymenu-why'))
      .filter(w => w.textContent === 'Protegida nesta base')).toHaveLength(1)
    expect(del.querySelector('.vault-prop-keymenu-why')).toBeNull()
    type(name, 'doing')
    enter(name)
    fireEvent.click(del)
    await flush()
    expect(calls).toHaveLength(1)
    expect(editor(container)!.querySelector('.vault-prop-op-confirm')).toBeNull()
    // As cores continuam livres.
    expect(radios(container).some(r => r.getAttribute('aria-disabled') === 'true')).toBe(false)
  })
})

describe('onde a edição aparece', () => {
  let innerHeight: number
  beforeEach(() => {
    innerHeight = window.innerHeight
  })
  afterEach(() => {
    Object.defineProperty(window, 'innerHeight', { value: innerHeight, configurable: true })
  })

  type Box = { top: number; height: number; left?: number; width?: number }
  const rect = ({ top, height, left = 0, width = 0 }: Box) =>
    ({ top, bottom: top + height, left, right: left + width, width, height, x: left, y: top, toJSON: () => ({}) }) as DOMRect

  // A linha da propriedade (o contêiner da edição) em `row`; o menu em `menu`; o botão de cada
  // opção na posição que `anchor` dá (com o menu, para quem depende do lado dele); a edição com o
  // tamanho `layer`; o painel que rola em `scroller` (a área de conteúdo dele), num elemento marcado
  // por `scrollerOf`. Devolve o espião dos retângulos.
  function layout(opts: {
    row: Box | (() => Box); menu: Box; anchor: (name: string, menu: HTMLElement | null) => Box
    layer: { width: number; height: number }; rowWidth?: number; scroller?: Required<Box>
  }): MockInstance {
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      if (opts.scroller && this.classList.contains('test-scroller')) return opts.scroller.width
      return this.classList.contains('vault-prop') ? opts.rowWidth ?? 600 : 0
    })
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return opts.scroller && this.classList.contains('test-scroller') ? opts.scroller.height : 0
    })
    return vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (opts.scroller && this.classList.contains('test-scroller')) return rect(opts.scroller)
      if (this.classList.contains('vault-prop')) return rect(typeof opts.row === 'function' ? opts.row() : opts.row)
      if (this.classList.contains('vault-prop-keymenu')) return rect(opts.menu)
      if (this.classList.contains('vault-prop-optedit')) return rect({ top: 0, left: 0, ...opts.layer })
      if (this.hasAttribute('data-option-anchor')) {
        return rect(opts.anchor(rowName(this.closest('.vault-prop-optrow')!)!, this.closest<HTMLElement>('.vault-prop-keymenu')))
      }
      return rect({ top: 0, height: 0 })
    })
  }

  it('embaixo da linha da opção, alinhada ao botão dela', async () => {
    layout({
      row: { top: 100, height: 30, left: 10, width: 600 }, menu: { top: 128, height: 300, left: 10, width: 320 },
      anchor: () => ({ top: 200, height: 28, left: 40, width: 280 }), layer: { width: 230, height: 300 },
    })
    const { container } = render(view())
    await openOption(container, 'todo')
    const dialog = editor(container)!
    // 2 px abaixo do fundo da linha (228 - 100 + 2) e na borda esquerda do botão (40 - 10).
    expect(dialog.style.top).toBe('130px')
    expect(dialog.style.left).toBe('30px')
    expect(dialog.classList.contains('is-up')).toBe(false)
  })

  // O elemento onde o bloco é desenhado faz o papel do painel de conteúdo, que rola.
  const scrollerOf = (container: HTMLElement) => {
    container.classList.add('test-scroller')
    // O jsdom não desdobra o atalho `overflow` nos dois eixos, como o navegador faz.
    container.style.overflowX = 'auto'
    container.style.overflowY = 'auto'
  }

  it('não passa da borda direita visível do painel que rola', async () => {
    layout({
      row: { top: 100, height: 30, left: 10, width: 250 }, menu: { top: 128, height: 300, left: 10, width: 250 },
      anchor: () => ({ top: 200, height: 28, left: 40, width: 200 }), layer: { width: 230, height: 300 }, rowWidth: 250,
      scroller: { top: 0, height: 800, left: 0, width: 260 },
    })
    const { container } = render(view())
    scrollerOf(container)
    await openOption(container, 'todo')
    // A borda direita visível em 260 puxa a edição para 260 - 230 = 30 (20 na linha), com a largura
    // limitada à visível.
    expect(editor(container)!.style.left).toBe('20px')
    expect(editor(container)!.style.maxWidth).toBe('260px')
  })

  it('sem espaço embaixo nem em cima para ela inteira: começa no topo visível do painel, com a altura limitada', async () => {
    layout({
      row: { top: 100, height: 30, left: 10, width: 600 }, menu: { top: 128, height: 600, left: 10, width: 320 },
      anchor: () => ({ top: 500, height: 28, left: 40, width: 280 }), layer: { width: 230, height: 480 },
      scroller: { top: 90, height: 710, left: 0, width: 600 },
    })
    const { container } = render(view())
    scrollerOf(container)
    await openOption(container, 'todo')
    const dialog = editor(container)!
    // Embaixo, 800 - 528 - 2 - 8 = 262; em cima, 500 - 90 - 2 - 8 = 400: sobe, a partir de 98 (-2 na
    // linha), com 400 de altura e o resto rolando por dentro. O nome, no alto, fica à mostra e focado.
    expect(dialog.classList.contains('is-up')).toBe(true)
    expect(dialog.style.top).toBe('-2px')
    expect(dialog.style.maxHeight).toBe('400px')
    expect(dialog.classList.contains('is-scroll')).toBe(true)
    expect(document.activeElement).toBe(nameField(container))
  })

  it('sem espaço embaixo na janela, abre para cima da linha', async () => {
    layout({
      row: { top: 100, height: 30, left: 10, width: 600 }, menu: { top: 128, height: 600, left: 10, width: 320 },
      anchor: () => ({ top: 600, height: 28, left: 40, width: 280 }), layer: { width: 230, height: 300 },
    })
    const { container } = render(view())
    await openOption(container, 'todo')
    const dialog = editor(container)!
    // Embaixo cabem 800 - 628 - 8 = 164 px; em cima, 592: sobe, 2 px acima da linha (600 - 100 - 2 - 300).
    expect(dialog.classList.contains('is-up')).toBe(true)
    expect(dialog.style.top).toBe('198px')
  })

  it('a lista rola: a edição acompanha a linha; a linha sai de vista e a edição fecha, sem o foco cair no body', async () => {
    let top = 200
    layout({
      row: { top: 100, height: 30, left: 10, width: 600 }, menu: { top: 128, height: 300, left: 10, width: 320 },
      anchor: () => ({ top, height: 28, left: 40, width: 280 }), layer: { width: 230, height: 200 },
    })
    const { container } = render(view())
    await openOption(container, 'todo')
    const menu = popup(container)!
    menu.style.overflowY = 'auto'
    top = 150
    fireEvent.scroll(menu)
    expect(editor(container)!.style.top).toBe('80px')
    // O meio da linha (430 + 14) passa do fundo da lista (428): a edição fecha.
    top = 430
    fireEvent.scroll(menu)
    expect(editor(container)).toBeNull()
    expect(popup(container)).not.toBeNull()
    await flush()
    expect(document.activeElement).toBe(optionOpen(container, 'todo'))
  })

  it('o menu que troca de lado no mesmo commit: a edição se põe de novo no quadro seguinte', async () => {
    let rowTop = 100
    // A linha da opção fica embaixo da linha da propriedade, ou em cima dela com o menu aberto
    // para cima (`is-up`, que o menu decide depois da edição, no mesmo commit).
    layout({
      row: () => ({ top: rowTop, height: 30, left: 10, width: 600 }), menu: { top: 0, height: 300, left: 10, width: 320 },
      anchor: (_name, menu) => ({ top: menu?.classList.contains('is-up') ? rowTop - 250 : rowTop + 60, height: 28, left: 40, width: 280 }),
      layer: { width: 230, height: 100 },
    })
    const { container, rerender } = render(view())
    await openOption(container, 'todo')
    expect(editor(container)!.style.top).toBe('90px')
    // A linha da propriedade desce para perto do pé da janela: o menu passa a abrir para cima.
    rowTop = 600
    rerender(view())
    expect(popup(container)!.classList.contains('is-up')).toBe(true)
    await nextFrame()
    // A linha da opção em 350..378: a edição 2 px abaixo dela, contada da linha da propriedade.
    expect(editor(container)!.style.top).toBe('-220px')
  })

  it('depois de fechar, scroll e resize não mexem mais na edição', async () => {
    const spy = layout({
      row: { top: 100, height: 30, left: 10, width: 600 }, menu: { top: 128, height: 300, left: 10, width: 320 },
      anchor: () => ({ top: 200, height: 28, left: 40, width: 280 }), layer: { width: 230, height: 200 },
    })
    const { container } = render(view())
    await openOption(container, 'todo')
    const menu = popup(container)!
    const anchor = optionOpen(container, 'todo')
    const touched = () => spy.mock.contexts.filter(el =>
      el === anchor || (el as HTMLElement).classList?.contains('vault-prop-optedit')).length
    // Aberta, o scroll mede de novo a linha.
    spy.mockClear()
    fireEvent.scroll(menu)
    expect(touched()).toBeGreaterThan(0)
    fireEvent.keyDown(nameField(container), { key: 'Escape' })
    await nextFrame()
    spy.mockClear()
    fireEvent.scroll(menu)
    window.dispatchEvent(new Event('resize'))
    await nextFrame()
    expect(touched()).toBe(0)
    expect(popup(container)).not.toBeNull()
    expect(document.activeElement).toBe(anchor)
  })
})

describe('a cor de uma opção', () => {
  it('escolher uma cor grava e a edição continua aberta', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    const answer = defer()
    replies.push(answer.promise)
    fireEvent.click(radio(container, 'Azul'))
    expect(radio(container, 'Azul').getAttribute('aria-checked')).toBe('true')
    // A cor nova aparece já na página e na lista, que está à mostra.
    expect(rowChips(container, 'status').map(c => c.getAttribute('data-color'))).toEqual(['blue'])
    expect(optionOpen(container, 'todo').querySelector('.vault-prop-chip')!.getAttribute('data-color')).toBe('blue')
    await flush()
    expect(calls[1].body).toEqual({
      base: BASE, version: 'v1', change: { kind: 'color-option', key: 'status', name: 'todo', color: 'blue' },
    })
    answer.resolve({ status: 200, body: withOptions([{ ...OPTIONS.status[0], color: 'blue' }, ...OPTIONS.status.slice(1)]) })
    await flush()
    expect(editor(container)).not.toBeNull()
    expect(radio(container, 'Azul').getAttribute('aria-checked')).toBe('true')
    expect(rowChips(container, 'status').map(c => c.getAttribute('data-color'))).toEqual(['blue'])
    expect(optionOpen(container, 'todo').querySelector('.vault-prop-chip')!.getAttribute('data-color')).toBe('blue')
  })

  it('várias opções em sequência, sem fechar a edição', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    replies.push({ status: 200, body: withOptions([{ ...OPTIONS.status[0], color: 'blue' }, ...OPTIONS.status.slice(1)]) })
    fireEvent.click(radio(container, 'Azul'))
    await flush()
    fireEvent.click(optionOpen(container, 'done'))
    replies.push({ status: 200, body: withOptions([{ ...OPTIONS.status[0], color: 'blue' }, { ...OPTIONS.status[1], color: 'red' }, OPTIONS.status[2]]) })
    fireEvent.click(radio(container, 'Vermelho'))
    await flush()
    expect(calls.slice(1).map(c => (c.body as { change: unknown }).change)).toEqual([
      { kind: 'color-option', key: 'status', name: 'todo', color: 'blue' },
      { kind: 'color-option', key: 'status', name: 'done', color: 'red' },
    ])
    expect(optionOpen(container, 'todo').querySelector('.vault-prop-chip')!.getAttribute('data-color')).toBe('blue')
    expect(optionOpen(container, 'done').querySelector('.vault-prop-chip')!.getAttribute('data-color')).toBe('red')
  })

  it('a cor local sai quando o servidor traz a cor (ou outra, de outra pessoa)', async () => {
    const { container, rerender } = render(view())
    await openOption(container, 'todo')
    replies.push({ status: 200, body: withOptions([{ ...OPTIONS.status[0], color: 'blue' }, ...OPTIONS.status.slice(1)]) })
    fireEvent.click(radio(container, 'Azul'))
    await flush()
    // Um refresh que ainda não traz a cor nova: a local fica.
    rerender(view(edit(), [...ROWS]))
    expect(rowChips(container, 'status').map(c => c.getAttribute('data-color'))).toEqual(['blue'])
    // Outra pessoa escolheu vermelho: ganha.
    rerender(view(edit(), [{ ...ROWS[0], colors: { todo: 'red' }, html: chip('red', 'todo') }, ...ROWS.slice(1)]))
    expect(rowChips(container, 'status').map(c => c.getAttribute('data-color'))).toEqual(['red'])
  })

  it('uma falha desfaz a cor na página e na edição e diz por quê, uma vez, na edição', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    replies.push({ status: 409, body: { error: 'x', version: 'v2', base: CONFIG.base } })
    fireEvent.click(radio(container, 'Azul'))
    await flush()
    expect(rowChips(container, 'status').map(c => c.getAttribute('data-color'))).toEqual(['gray'])
    expect(radio(container, 'Verde').getAttribute('aria-checked')).toBe('true')
    const errors = container.querySelectorAll('.vault-prop-option-error')
    expect(errors).toHaveLength(1)
    expect(editor(container)!.contains(errors[0])).toBe(true)
    expect(errors[0].textContent).toBe(
      'A cor nova não foi gravada e foi desfeita: A configuração mudou nesse meio-tempo; confira e tente de novo',
    )
  })

  it('a cor já escolhida não manda nada; a do hash, sem cor escolhida, é gravada', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    fireEvent.click(radio(container, 'Verde'))
    await flush()
    expect(calls).toHaveLength(1)
    fireEvent.click(optionOpen(container, 'done'))
    const hash = radios(container).find(r => r.getAttribute('aria-checked') === 'true')!
    replies.push({ status: 200, body: CONFIG })
    fireEvent.click(hash)
    await flush()
    expect((calls[1].body as { change: { color: string } }).change.color)
      .toBe(chipColor('status', 'done', { todo: 'green' }))
  })

  it('enquanto uma cor grava, as outras não respondem', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    const answer = defer()
    replies.push(answer.promise)
    fireEvent.click(radio(container, 'Azul'))
    fireEvent.click(radio(container, 'Roxo'))
    await flush()
    expect(calls).toHaveLength(2)
    expect(radio(container, 'Azul').getAttribute('aria-checked')).toBe('true')
    answer.resolve({ status: 200, body: CONFIG })
    await flush()
  })
})

describe('a cor personalizada de uma opção', () => {
  const CUSTOM = { hex: '#22aa55', opacity: 60 }
  const withCustom = () => withOptions([{ ...OPTIONS.status[0], custom: CUSTOM }, ...OPTIONS.status.slice(1)])
  const customButton = (el: HTMLElement) => editButton(el, 'Cor personalizada…')!
  const picker = (el: HTMLElement) => el.querySelector<HTMLElement>('.vault-prop-picker')
  const hexField = (el: HTMLElement) => el.querySelector<HTMLInputElement>('input.vault-prop-picker-hex')!
  const range = (el: HTMLElement) => el.querySelector<HTMLInputElement>('.vault-prop-picker input[type="range"]')!
  const save = (el: HTMLElement) => button(el, 'Salvar')!
  const bgLight = (chip: HTMLElement) => chip.style.getPropertyValue('--chip-bg-light')

  it('a última linha, depois das cores, abre o seletor no lugar delas, a partir da cor atual', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    const group = editor(container)!.querySelector('[role="radiogroup"]')!
    expect(group.compareDocumentPosition(customButton(container)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(customButton(container).querySelector('[data-icon="chevron"]')).not.toBeNull()
    // Excluir e "Cor personalizada…" são itens de menu, com 28 px como as linhas de cor.
    expect(cssRule('.vault-properties .vault-prop-keymenu-item')).toMatch(/min-height: 28px/)
    fireEvent.click(customButton(container))
    expect(picker(container)).not.toBeNull()
    expect(editor(container)!.contains(picker(container))).toBe(true)
    expect(container.querySelector('[role="radiogroup"]')).toBeNull()
    // O nome e o Excluir continuam na edição.
    expect(nameField(container).value).toBe('todo')
    expect(editButton(container, 'Excluir opção')).toBeTruthy()
    // A cor atual é verde (escolhida): o seletor parte da cor pura dela, na opacidade inicial.
    expect(hexField(container).value).toBe(CHIP_PURE.green)
    expect(range(container).value).toBe(String(DEFAULT_CUSTOM_OPACITY))
    expect(document.activeElement).toBe(hexField(container))
    expect(calls).toHaveLength(1)
  })

  it('as setas da edição passam pelo seletor nativo e pelo campo hex', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    fireEvent.click(customButton(container))
    const native = container.querySelector<HTMLInputElement>('.vault-prop-picker input[type="color"]')!
    fireEvent.keyDown(hexField(container), { key: 'ArrowUp' })
    expect(document.activeElement).toBe(native)
    fireEvent.keyDown(native, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(hexField(container))
  })

  it('uma operação que começa com o seletor aberto desliga o Salvar, que cita o motivo', async () => {
    const { container, rerender } = render(view())
    await openOption(container, 'todo')
    fireEvent.click(customButton(container))
    rerender(view(edit({ ...RUNNING, base: 'Notes/Other.base' })))
    const b = save(container)
    expect(b.getAttribute('aria-disabled')).toBe('true')
    expect(described(b)).toBe('Há uma operação em andamento neste vault')
    // O motivo das cores é o mesmo do nome: o Salvar cita o que está embaixo do nome.
    expect(b.getAttribute('aria-describedby')).toBe(nameField(container).getAttribute('aria-describedby'))
  })

  it('Salvar manda color-option com custom, e a página, a lista e a edição mostram a cor já', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    fireEvent.click(customButton(container))
    type(hexField(container), '22AA55')
    fireEvent.change(range(container), { target: { value: '60' } })
    const answer = defer()
    replies.push(answer.promise)
    fireEvent.click(save(container))
    // O seletor fecha, nenhuma cor com nome fica marcada e o foco volta ao botão.
    expect(picker(container)).toBeNull()
    expect(radios(container).some(r => r.getAttribute('aria-checked') === 'true')).toBe(false)
    expect(radios(container)[0].tabIndex).toBe(0)
    expect(document.activeElement).toBe(customButton(container))
    const vars = customChipVars('#22aa55', 60)!
    const [page] = rowChips(container, 'status')
    expect(page.getAttribute('data-color')).toBe('custom')
    expect(bgLight(page)).toBe(vars['--chip-bg-light'])
    await flush()
    expect(calls[1].body).toEqual({
      base: BASE, version: 'v1',
      change: { kind: 'color-option', key: 'status', name: 'todo', custom: { hex: '#22aa55', opacity: 60 } },
    })
    answer.resolve({ status: 200, body: withCustom() })
    await flush()
    expect(rowChips(container, 'status')[0].getAttribute('data-color')).toBe('custom')
    const listChip = optionOpen(container, 'todo').querySelector<HTMLElement>('.vault-prop-chip')!
    expect(listChip.getAttribute('data-color')).toBe('custom')
    expect(bgLight(listChip)).toBe(vars['--chip-bg-light'])
  })

  it('opção com cor personalizada: nenhuma cor marcada, e o seletor parte dela', async () => {
    const { container } = render(view())
    await openOption(container, 'todo', withCustom())
    expect(radios(container).some(r => r.getAttribute('aria-checked') === 'true')).toBe(false)
    expect(radios(container)[0].tabIndex).toBe(0)
    expect(radios(container).slice(1).every(r => r.tabIndex === -1)).toBe(true)
    const swatch = customButton(container).querySelector<HTMLElement>('.vault-prop-chip[data-color="custom"]')!
    expect(bgLight(swatch)).toBe(customChipVars('#22aa55', 60)!['--chip-bg-light'])
    // O chip fica na linha do botão, fora do texto (não cai para baixo do rótulo).
    expect(swatch.closest('.vault-prop-keymenu-text')).toBeNull()
    fireEvent.click(customButton(container))
    expect(hexField(container).value).toBe('#22aa55')
    expect(range(container).value).toBe('60')
    // A mesma cor de antes não manda nada.
    fireEvent.click(save(container))
    await flush()
    expect(calls).toHaveLength(1)
    expect(picker(container)).toBeNull()
  })

  it('escolher uma cor com nome tira a personalizada, mesmo a cor com nome que ela já tinha', async () => {
    const { container } = render(view())
    await openOption(container, 'todo', withCustom())
    replies.push({ status: 200, body: CONFIG })
    fireEvent.click(radio(container, 'Verde'))
    expect(radio(container, 'Verde').getAttribute('aria-checked')).toBe('true')
    expect(rowChips(container, 'status')[0].getAttribute('data-color')).toBe('green')
    await flush()
    expect(calls[1].body).toEqual({
      base: BASE, version: 'v2', change: { kind: 'color-option', key: 'status', name: 'todo', color: 'green' },
    })
  })

  it('Cancelar e Esc voltam às cores sem mandar nada, com o foco no botão e a edição aberta', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    fireEvent.click(customButton(container))
    type(hexField(container), '123456')
    fireEvent.click(button(container, 'Cancelar')!)
    expect(picker(container)).toBeNull()
    expect(radios(container)).toHaveLength(10)
    expect(document.activeElement).toBe(customButton(container))
    fireEvent.click(customButton(container))
    // O seletor começa de novo da cor atual, não do que se digitou antes.
    expect(hexField(container).value).toBe(CHIP_PURE.green)
    fireEvent.keyDown(hexField(container), { key: 'Escape' })
    expect(picker(container)).toBeNull()
    expect(editor(container)).not.toBeNull()
    expect(popup(container)).not.toBeNull()
    expect(document.activeElement).toBe(customButton(container))
    await flush()
    expect(calls).toHaveLength(1)
  })

  it('uma falha desfaz a cor na página e na edição e diz por quê', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    fireEvent.click(customButton(container))
    type(hexField(container), '#22aa55')
    replies.push({ status: 409, body: { error: 'x', version: 'v2', base: CONFIG.base } })
    fireEvent.click(save(container))
    await flush()
    expect(rowChips(container, 'status')[0].getAttribute('data-color')).toBe('gray')
    expect(radio(container, 'Verde').getAttribute('aria-checked')).toBe('true')
    expect(editor(container)!.querySelector('.vault-prop-option-error')?.textContent).toBe(
      'A cor nova não foi gravada e foi desfeita: A configuração mudou nesse meio-tempo; confira e tente de novo',
    )
  })

  it('bloqueado: o botão fica desligado com o motivo e não abre o seletor', async () => {
    const { container } = render(view(edit({ ...RUNNING, base: 'Notes/Other.base' })))
    await openOption(container, 'todo')
    const b = customButton(container)
    expect(b.getAttribute('aria-disabled')).toBe('true')
    // O motivo é o das cores, logo embaixo do botão, que o cita.
    expect(described(b)).toBe('Há uma operação em andamento neste vault')
    fireEvent.click(b)
    expect(picker(container)).toBeNull()
  })
})

describe('bloqueios', () => {
  const STOPPED_HERE: OpStatus = { ...RUNNING, state: 'incomplete', done: 2, written: 1 }
  const OTHER = { ...RUNNING, base: 'Notes/Other.base' }

  async function reasons(e: PropertiesEditContext, config: unknown = CONFIG, ...extra: Reply[]) {
    const { container } = render(view(e))
    await openOptions(container, 'status', config, ...extra)
    const create = newField(container)
    const handle = optionHandle(container, 'todo')
    const createReason = create.getAttribute('aria-disabled') === 'true' ? described(create) : null
    const handleOff = handle.getAttribute('aria-disabled') === 'true'
    fireEvent.click(optionOpen(container, 'todo'))
    const name = nameField(container)
    const renameReason = name.getAttribute('aria-disabled') === 'true' ? described(name) : null
    const colorOff = radios(container).every(r => r.getAttribute('aria-disabled') === 'true')
    const custom = editButton(container, 'Cor personalizada…')!
    const colorReason = custom.getAttribute('aria-disabled') === 'true' ? described(custom) : null
    const del = editButton(container, 'Excluir opção')!
    const deleteReason = del.getAttribute('aria-disabled') === 'true' ? described(del) : null
    cleanup()
    return { createReason, handleOff, renameReason, colorOff, colorReason, deleteReason }
  }

  it('uma operação rodando em qualquer base bloqueia tudo', async () => {
    const r = await reasons(edit(OTHER))
    expect(r).toEqual({
      createReason: 'Há uma operação em andamento neste vault', handleOff: true,
      renameReason: 'Há uma operação em andamento neste vault', colorOff: true,
      colorReason: 'Há uma operação em andamento neste vault', deleteReason: 'Há uma operação em andamento neste vault',
    })
  })

  it('o mesmo motivo para o nome e para as cores aparece uma vez na edição, e as cores o citam', async () => {
    const { container } = render(view(edit(OTHER)))
    await openOption(container, 'todo')
    const why = 'Há uma operação em andamento neste vault'
    expect(Array.from(editor(container)!.querySelectorAll('.vault-prop-keymenu-why')).filter(w => w.textContent === why))
      .toHaveLength(1)
    expect(container.querySelector('.vault-prop-option-colors-why')).toBeNull()
    const nameWhy = nameField(container).getAttribute('aria-describedby')
    expect(editButton(container, 'Cor personalizada…')!.getAttribute('aria-describedby')).toBe(nameWhy)
    expect(editor(container)!.querySelector('[role="radiogroup"]')!.getAttribute('aria-describedby')).toBe(nameWhy)
  })

  it('motivos diferentes para o nome e para as cores: cada um no seu lugar', async () => {
    const STOPPED = { ...RUNNING, state: 'incomplete' as const, done: 2, written: 1 }
    const { container } = render(view(edit(STOPPED)))
    await openOptions(container, 'status', CONFIG, { status: 200, body: STOPPED })
    fireEvent.click(optionOpen(container, 'todo'))
    expect(described(nameField(container))).toBe('Há uma operação parada neste vault')
    expect(container.querySelector('.vault-prop-option-colors-why')?.textContent)
      .toBe('Esta base tem uma operação em andamento ou parada; conclua-a antes')
    expect(described(editButton(container, 'Cor personalizada…')!))
      .toBe('Esta base tem uma operação em andamento ou parada; conclua-a antes')
    expect(described(editor(container)!.querySelector('[role="radiogroup"]')!))
      .toBe('Esta base tem uma operação em andamento ou parada; conclua-a antes')
  })

  it('parada nesta base: criar, ordenar e cor pela base; renomear e excluir pelo vault', async () => {
    const r = await reasons(edit(STOPPED_HERE), CONFIG, { status: 200, body: STOPPED_HERE })
    expect(r.createReason).toBe('Esta base tem uma operação em andamento ou parada; conclua-a antes')
    expect(r.handleOff).toBe(true)
    expect(r.colorReason).toBe('Esta base tem uma operação em andamento ou parada; conclua-a antes')
    expect(r.renameReason).toBe('Há uma operação parada neste vault')
    expect(r.deleteReason).toBe('Há uma operação parada neste vault')
  })

  it('parada em outra base: só renomear e excluir param', async () => {
    const stopped = { ...OTHER, state: 'incomplete' as const }
    const r = await reasons(edit(stopped), CONFIG, { status: 200, body: stopped })
    expect(r).toEqual({
      createReason: null, handleOff: false, renameReason: 'Há uma operação parada neste vault',
      colorOff: false, colorReason: null, deleteReason: 'Há uma operação parada neste vault',
    })
  })

  it('entrada órfã: criar, ordenar e cor param; renomear e excluir seguem', async () => {
    const r = await reasons(edit(), { ...CONFIG, orphan: true })
    const why = 'A configuração tem uma entrada de base órfã; religue-a antes'
    expect(r).toEqual({ createReason: why, handleOff: true, renameReason: null, colorOff: true, colorReason: why, deleteReason: null })
  })

  it('chave protegida: renomear e excluir param pelo bloqueio; criar, ordenar e cor seguem', async () => {
    const r = await reasons(edit(), { ...CONFIG, locks: { status: 'protected' } })
    expect(r).toEqual({
      createReason: null, handleOff: false, renameReason: 'Protegida nesta base',
      colorOff: false, colorReason: null, deleteReason: 'Protegida nesta base',
    })
  })

  it('as travas das opções valem no lugar das da chave: tags (reserved) renomeia e exclui opção', async () => {
    const free = await reasons(edit(), { ...CONFIG, locks: { status: 'reserved' }, optionLocks: {} })
    expect(free).toEqual({ createReason: null, handleOff: false, renameReason: null, colorOff: false, colorReason: null, deleteReason: null })
    const locked = await reasons(edit(), { ...CONFIG, locks: {}, optionLocks: { status: 'protected' } })
    expect(locked.renameReason).toBe('Protegida nesta base')
    expect(locked.deleteReason).toBe('Protegida nesta base')
  })

  it('bloqueado, Enter no campo e clique na cor não mandam nada', async () => {
    const { container } = render(view(edit(OTHER)))
    await openOptions(container)
    type(newField(container), 'doing')
    enter(newField(container))
    fireEvent.click(optionOpen(container, 'todo'))
    fireEvent.click(radio(container, 'Azul'))
    fireEvent.click(editButton(container, 'Excluir opção')!)
    type(nameField(container), 'doing')
    enter(nameField(container))
    await flush()
    expect(calls).toHaveLength(1)
  })
})

describe('o menu cabe na janela', () => {
  let innerHeight: number
  beforeEach(() => {
    innerHeight = window.innerHeight
  })
  afterEach(() => {
    Object.defineProperty(window, 'innerHeight', { value: innerHeight, configurable: true })
  })

  // A linha da propriedade em `top`..`top + 30`; o menu com a altura que o painel à mostra pede.
  // `bar`: a altura da barra presa no alto da janela, quando o teste põe uma.
  function layout(top: number, height: (popup: HTMLElement) => number, viewport = 800, bar = 0) {
    Object.defineProperty(window, 'innerHeight', { value: viewport, configurable: true })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.tagName === 'HEADER') {
        return { top: 0, bottom: bar, left: 0, right: 600, width: 600, height: bar, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
      }
      if (this.classList.contains('vault-prop-keymenu')) {
        const h = height(this)
        return { top: 0, bottom: h, left: 0, right: 300, width: 300, height: h, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
      }
      if (this.classList.contains('vault-prop')) {
        return { top, bottom: top + 30, left: 0, right: 600, width: 600, height: 30, x: 0, y: top, toJSON: () => ({}) } as DOMRect
      }
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    })
  }

  it('abre para baixo quando cabe, com a altura limitada', async () => {
    layout(100, () => 300)
    const { container } = render(view())
    replies.push({ status: 200, body: CONFIG })
    fireEvent.click(keyButton(container, 'status'))
    await flush()
    expect(popup(container)!.classList.contains('is-up')).toBe(false)
    expect(popup(container)!.style.maxHeight).toBe('560px')
  })

  it('abre para cima quando não cabe embaixo e há mais espaço em cima', async () => {
    layout(700, () => 300)
    const { container } = render(view())
    replies.push({ status: 200, body: CONFIG })
    fireEvent.click(keyButton(container, 'status'))
    await flush()
    expect(popup(container)!.classList.contains('is-up')).toBe(true)
    expect(popup(container)!.style.maxHeight).toBe('560px')
  })

  it('mede de novo ao trocar de painel', async () => {
    // O menu principal cabe embaixo; a lista de opções, mais alta, não.
    layout(450, el => (el.querySelector('.vault-prop-optlist') ? 500 : 200))
    const { container } = render(view())
    replies.push({ status: 200, body: CONFIG })
    fireEvent.click(keyButton(container, 'status'))
    await flush()
    expect(popup(container)!.classList.contains('is-up')).toBe(false)
    expect(popup(container)!.style.maxHeight).toBe('312px')
    fireEvent.click(menuButton(container, 'Opções')!)
    expect(popup(container)!.classList.contains('is-up')).toBe(true)
    expect(popup(container)!.style.maxHeight).toBe('442px')
  })

  describe('com a barra do app presa no alto da janela', () => {
    // A barra do app (`sticky`, por cima do conteúdo) cobre o alto da janela: o menu que subisse
    // até a borda ficaria com o topo, e o campo que recebe o foco, atrás dela.
    let bar: HTMLElement
    beforeEach(() => {
      bar = document.createElement('header')
      bar.style.position = 'sticky'
      document.body.prepend(bar)
    })
    afterEach(() => {
      bar.remove()
    })

    it('o espaço de cima começa embaixo da barra', async () => {
      // Em cima, 500 - 8 = 492 sem a barra; com os 70 px dela, 422.
      layout(500, () => 500, 800, 70)
      const { container } = render(view())
      replies.push({ status: 200, body: CONFIG })
      fireEvent.click(keyButton(container, 'status'))
      await flush()
      expect(popup(container)!.classList.contains('is-up')).toBe(true)
      expect(popup(container)!.style.maxHeight).toBe('422px')
    })

    it('a barra pode virar o lado: embaixo passa a ter mais espaço', async () => {
      // Embaixo, 800 - 430 - 8 = 362; em cima, 392 sem a barra (subiria) e 322 com ela.
      layout(400, () => 500, 800, 70)
      const { container } = render(view())
      replies.push({ status: 200, body: CONFIG })
      fireEvent.click(keyButton(container, 'status'))
      await flush()
      expect(popup(container)!.classList.contains('is-up')).toBe(false)
      expect(popup(container)!.style.maxHeight).toBe('362px')
    })

    it('uma barra que não está presa (rolou para fora) não conta', async () => {
      bar.style.position = 'static'
      layout(500, () => 500, 800, 70)
      const { container } = render(view())
      replies.push({ status: 200, body: CONFIG })
      fireEvent.click(keyButton(container, 'status'))
      await flush()
      expect(popup(container)!.style.maxHeight).toBe('492px')
    })
  })
})

describe('itens das telas de Opções (ícone e texto)', () => {
  it('chevron nos botões que abrem algo: cada opção da lista e a Cor personalizada', async () => {
    const { container } = render(view())
    await openOptions(container)
    const open = optionOpen(container, 'todo')
    expect(open.querySelector('[data-icon="chevron"]')).not.toBeNull()
    fireEvent.click(open)
    const custom = container.querySelector<HTMLElement>('.vault-prop-option-custom')!
    expect(custom.classList.contains('has-sub')).toBe(true)
    expect(custom.querySelector('[data-icon="chevron"]')).not.toBeNull()
  })

  it('Excluir bloqueado: apagado, com o cadeado; o motivo fica embaixo do nome, citado pelo Excluir', async () => {
    const { container } = render(view(edit(RUNNING)))
    await openOptions(container)
    fireEvent.click(optionOpen(container, 'todo'))
    const del = editButton(container, 'Excluir opção')!
    expect(del.getAttribute('aria-disabled')).toBe('true')
    expect(del.querySelector('.vault-prop-keymenu-text > .vault-prop-keymenu-label')?.textContent).toBe('Excluir opção')
    expect(del.querySelector('[data-icon="trash"]')).not.toBeNull()
    expect(del.querySelector('[data-icon="lock"]')).not.toBeNull()
    expect(described(del)).toBe('Há uma operação em andamento neste vault')
    const why = document.getElementById(del.getAttribute('aria-describedby')!)!
    expect(nameField(container).compareDocumentPosition(why) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(why.compareDocumentPosition(del) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})
