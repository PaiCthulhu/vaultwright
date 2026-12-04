// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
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
const optionItems = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('.vault-prop-option'))
const optionNames = (el: HTMLElement) =>
  optionItems(el).map(li => li.querySelector('.vault-prop-option-open .vault-prop-chip')!.textContent)
const optionOpen = (el: HTMLElement, name: string) =>
  optionItems(el).find(li => li.querySelector('.vault-prop-chip')!.textContent === name)!
    .querySelector<HTMLButtonElement>('.vault-prop-option-open')!
const optionHandle = (el: HTMLElement, name: string) =>
  optionItems(el).find(li => li.querySelector('.vault-prop-chip')!.textContent === name)!
    .querySelector<HTMLButtonElement>('.vault-prop-option-handle')!
const radios = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('[role="radio"]'))
const radio = (el: HTMLElement, label: string) => radios(el).find(r => r.textContent === label)!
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
      const labels = menuButtons(container).map(b => b.textContent)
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
    expect(container.querySelector('.vault-prop-option-list')!.hasAttribute('data-reorder-list')).toBe(true)
    expect(optionItems(container).map(li => li.getAttribute('data-reorder-id'))).toEqual(['option:todo', 'option:done', 'option:old'])
    expect(optionHandle(container, 'done').getAttribute('aria-label')).toBe('Mover done')
    // A que só aparece nas notas diz que ainda não é opção da base.
    expect(optionOpen(container, 'old').textContent).toContain('Usada nas notas, ainda não é opção da base')
    expect(optionOpen(container, 'todo').textContent).toBe('todo')
    expect(document.activeElement).toBe(newField(container))
    expect(newField(container).getAttribute('aria-label')).toBe('Nova opção')
    expect(isUserBusy(document, 0, 1e12)).toBe(true)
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

describe('o painel da opção', () => {
  it('nome, as 10 cores num radiogroup acessível (a atual marcada), Excluir e Voltar', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    const name = container.querySelector<HTMLInputElement>('input.vault-prop-option-name')!
    expect(name.value).toBe('todo')
    expect(name.getAttribute('aria-label')).toBe('Nome da opção')
    expect(document.activeElement).toBe(name)
    const group = container.querySelector('[role="radiogroup"]')!
    expect(group.getAttribute('aria-label')).toBe('Cor')
    expect(radios(container).map(r => r.textContent)).toEqual([
      'Cinza', 'Marrom', 'Laranja', 'Amarelo', 'Verde', 'Azul', 'Roxo', 'Rosa', 'Vermelho', 'Padrão',
    ])
    expect(radios(container).filter(r => r.getAttribute('aria-checked') === 'true').map(r => r.textContent)).toEqual(['Verde'])
    expect(radio(container, 'Verde').getAttribute('tabindex')).toBe('0')
    expect(radio(container, 'Azul').getAttribute('tabindex')).toBe('-1')
    expect(radio(container, 'Azul').querySelector('.vault-prop-chip')?.getAttribute('data-color')).toBe('blue')
    expect(menuButton(container, 'Excluir opção')).toBeTruthy()
    fireEvent.click(menuButton(container, 'Voltar')!)
    expect(optionNames(container)).toEqual(['todo', 'done', 'old'])
    // O foco volta para a opção de onde saiu.
    expect(document.activeElement).toBe(optionOpen(container, 'todo'))
  })

  it('sem cor escolhida, a marcada é a do hash', async () => {
    const { container } = render(view())
    await openOption(container, 'done')
    const hash = chipColor('status', 'done', { todo: 'green' })
    expect(radios(container).find(r => r.getAttribute('aria-checked') === 'true')
      ?.querySelector('.vault-prop-chip')?.getAttribute('data-color')).toBe(hash)
  })

  it('setas esquerda e direita andam pelas cores sem marcar; para baixo sai do grupo, para a cor personalizada', async () => {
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
    expect(document.activeElement).toBe(menuButton(container, 'Cor personalizada…'))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(menuButton(container, 'Excluir opção'))
    expect(calls).toHaveLength(1)
  })

  it('renomear: Enter pede a prévia e a confirmação, e a operação vai para a faixa', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    const name = container.querySelector<HTMLInputElement>('input.vault-prop-option-name')!
    type(name, ' doing ')
    replies.push({ status: 200, body: PREVIEW })
    enter(name)
    await flush()
    const op = { kind: 'rename-option', key: 'status', option: 'todo', to: 'doing' }
    expect(calls[1]).toEqual({ url: '/api/vault/my-vault/property-ops/preview', method: 'POST', body: { base: BASE, op } })
    expect(popup(container)!.textContent).toContain('Renomear a opção "todo" para "doing"')
    replies.push({ status: 202, body: { ...RUNNING, op } })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    expect(calls[2].body).toEqual({ base: BASE, op, confirmedLost: 2 })
    expect(popup(container)).toBeNull()
    expect(container.querySelector('.vault-prop-op')?.textContent).toContain('Renomear a opção "todo" de "status"')
  })

  it('Cancelar na confirmação volta ao painel da opção', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    const name = container.querySelector<HTMLInputElement>('input.vault-prop-option-name')!
    type(name, 'doing')
    replies.push({ status: 200, body: PREVIEW })
    enter(name)
    await flush()
    fireEvent.click(button(container, 'Cancelar')!)
    expect(container.querySelector<HTMLInputElement>('input.vault-prop-option-name')?.value).toBe('todo')
  })

  it('renomear para o mesmo nome em NFC só volta à lista; para outro da lista avisa', async () => {
    const rows: PageProperty[] = [{ ...ROWS[0], value: NFC, html: chip('gray', NFC) }]
    const { container } = render(view(edit(), rows))
    await openOption(container, NFC, withOptions([{ name: NFC, declared: true }, { name: 'done', declared: true }]))
    const name = () => container.querySelector<HTMLInputElement>('input.vault-prop-option-name')!
    type(name(), 'done')
    enter(name())
    expect(container.querySelector('.vault-prop-option-problem')?.textContent).toBe('Já existe uma opção com esse nome')
    type(name(), ` ${NFD}`)
    enter(name())
    expect(container.querySelector('input.vault-prop-option-name')).toBeNull()
    expect(optionNames(container)).toEqual([NFC, 'done'])
    expect(calls).toHaveLength(1)
  })

  it('a recusa da prévia fala da opção', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    const name = container.querySelector<HTMLInputElement>('input.vault-prop-option-name')!
    type(name, 'doing')
    replies.push({ status: 200, body: { ...PREVIEW, refusal: { code: 'exists' } } })
    enter(name)
    await flush()
    expect(popup(container)!.textContent).toContain('Já existe uma opção com esse nome')
    expect(button(container, 'Confirmar')).toBeUndefined()
  })

  it('excluir: prévia com as contagens, a perda na cor de perigo, e Confirmar inicia', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    replies.push({ status: 200, body: PREVIEW })
    fireEvent.click(menuButton(container, 'Excluir opção')!)
    await flush()
    const op = { kind: 'delete-option', key: 'status', option: 'todo' }
    expect(calls[1].body).toEqual({ base: BASE, op })
    expect(popup(container)!.textContent).toContain('Excluir a opção "todo" de "status"')
    expect(popup(container)!.textContent).toContain('Notas que mudam: 2 de 4')
    expect(container.querySelector('.vault-prop-op-lost')?.textContent).toBe('Notas que perdem valor: 2')
    replies.push({ status: 202, body: RUNNING })
    fireEvent.click(button(container, 'Confirmar')!)
    await flush()
    expect(calls[2].body).toEqual({ base: BASE, op, confirmedLost: 2 })
  })
})

describe('a cor de uma opção', () => {
  it('escolher manda color-option, e a página mostra a cor nova já', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    const answer = defer()
    replies.push(answer.promise)
    fireEvent.click(radio(container, 'Azul'))
    expect(radio(container, 'Azul').getAttribute('aria-checked')).toBe('true')
    expect(rowChips(container, 'status').map(c => c.getAttribute('data-color'))).toEqual(['blue'])
    await flush()
    expect(calls[1].body).toEqual({
      base: BASE, version: 'v1', change: { kind: 'color-option', key: 'status', name: 'todo', color: 'blue' },
    })
    answer.resolve({ status: 200, body: withOptions([{ ...OPTIONS.status[0], color: 'blue' }, ...OPTIONS.status.slice(1)]) })
    await flush()
    expect(radio(container, 'Azul').getAttribute('aria-checked')).toBe('true')
    expect(rowChips(container, 'status').map(c => c.getAttribute('data-color'))).toEqual(['blue'])
    fireEvent.click(menuButton(container, 'Voltar')!)
    expect(optionOpen(container, 'todo').querySelector('.vault-prop-chip')!.getAttribute('data-color')).toBe('blue')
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

  it('uma falha desfaz a cor na página e no painel e diz por quê', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    replies.push({ status: 409, body: { error: 'x', version: 'v2', base: CONFIG.base } })
    fireEvent.click(radio(container, 'Azul'))
    await flush()
    expect(rowChips(container, 'status').map(c => c.getAttribute('data-color'))).toEqual(['gray'])
    expect(radio(container, 'Verde').getAttribute('aria-checked')).toBe('true')
    expect(container.querySelector('.vault-prop-option-error')?.textContent).toBe(
      'A cor nova não foi gravada e foi desfeita: A configuração mudou nesse meio-tempo; confira e tente de novo',
    )
  })

  it('a cor já escolhida não manda nada; a do hash, sem cor escolhida, é gravada', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    fireEvent.click(radio(container, 'Verde'))
    await flush()
    expect(calls).toHaveLength(1)
    fireEvent.click(menuButton(container, 'Voltar')!)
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
  const customButton = (el: HTMLElement) => menuButton(el, 'Cor personalizada…')!
  const picker = (el: HTMLElement) => el.querySelector<HTMLElement>('.vault-prop-picker')
  const hexField = (el: HTMLElement) => el.querySelector<HTMLInputElement>('input.vault-prop-picker-hex')!
  const range = (el: HTMLElement) => el.querySelector<HTMLInputElement>('.vault-prop-picker input[type="range"]')!
  const save = (el: HTMLElement) => button(el, 'Salvar')!
  const bgLight = (chip: HTMLElement) => chip.style.getPropertyValue('--chip-bg-light')

  it('o botão fica depois das cores e abre o seletor no lugar, a partir da cor atual', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    const items = menuButtons(container).map(b => b.textContent)
    expect(items.indexOf('Cor personalizada…')).toBeGreaterThan(-1)
    expect(items.indexOf('Cor personalizada…')).toBeLessThan(items.indexOf('Excluir opção'))
    fireEvent.click(customButton(container))
    expect(picker(container)).not.toBeNull()
    expect(container.querySelector('.vault-prop-option-colors')).toBeNull()
    // A cor atual é verde (escolhida): o seletor parte da cor pura dela, na opacidade inicial.
    expect(hexField(container).value).toBe(CHIP_PURE.green)
    expect(range(container).value).toBe(String(DEFAULT_CUSTOM_OPACITY))
    expect(document.activeElement).toBe(hexField(container))
    expect(calls).toHaveLength(1)
  })

  it('as setas do menu passam pelo seletor nativo e pelo campo hex', async () => {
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
    expect(document.getElementById(b.getAttribute('aria-describedby')!)?.textContent).toBe('Há uma operação em andamento neste vault')
  })

  it('Salvar manda color-option com custom, e a página e o painel mostram a cor já', async () => {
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
    fireEvent.click(menuButton(container, 'Voltar')!)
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

  it('Cancelar e Esc voltam ao painel sem mandar nada, com o foco no botão e o menu aberto', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    fireEvent.click(customButton(container))
    type(hexField(container), '123456')
    fireEvent.click(button(container, 'Cancelar')!)
    expect(picker(container)).toBeNull()
    expect(document.activeElement).toBe(customButton(container))
    fireEvent.click(customButton(container))
    // O seletor começa de novo da cor atual, não do que se digitou antes.
    expect(hexField(container).value).toBe(CHIP_PURE.green)
    fireEvent.keyDown(hexField(container), { key: 'Escape' })
    expect(picker(container)).toBeNull()
    expect(popup(container)).not.toBeNull()
    expect(document.activeElement).toBe(customButton(container))
    await flush()
    expect(calls).toHaveLength(1)
  })

  it('uma falha desfaz a cor na página e no painel e diz por quê', async () => {
    const { container } = render(view())
    await openOption(container, 'todo')
    fireEvent.click(customButton(container))
    type(hexField(container), '#22aa55')
    replies.push({ status: 409, body: { error: 'x', version: 'v2', base: CONFIG.base } })
    fireEvent.click(save(container))
    await flush()
    expect(rowChips(container, 'status')[0].getAttribute('data-color')).toBe('gray')
    expect(radio(container, 'Verde').getAttribute('aria-checked')).toBe('true')
    expect(container.querySelector('.vault-prop-option-error')?.textContent).toBe(
      'A cor nova não foi gravada e foi desfeita: A configuração mudou nesse meio-tempo; confira e tente de novo',
    )
  })

  it('bloqueado: o botão fica desligado com o motivo e não abre o seletor', async () => {
    const { container } = render(view(edit({ ...RUNNING, base: 'Notes/Other.base' })))
    await openOption(container, 'todo')
    const b = customButton(container)
    expect(b.getAttribute('aria-disabled')).toBe('true')
    // O motivo é o das cores, logo embaixo do botão, que o cita.
    expect(document.getElementById(b.getAttribute('aria-describedby')!)?.textContent).toBe('Há uma operação em andamento neste vault')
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
    const createReason = create.getAttribute('aria-disabled') === 'true'
      ? document.getElementById(create.getAttribute('aria-describedby')!)?.textContent : null
    const handleOff = handle.getAttribute('aria-disabled') === 'true'
    fireEvent.click(optionOpen(container, 'todo'))
    const name = container.querySelector<HTMLInputElement>('input.vault-prop-option-name')!
    const renameReason = name.getAttribute('aria-disabled') === 'true'
      ? document.getElementById(name.getAttribute('aria-describedby')!)?.textContent : null
    const colorOff = radios(container).every(r => r.getAttribute('aria-disabled') === 'true')
    const colorReason = container.querySelector('.vault-prop-option-colors-why')?.textContent ?? null
    const del = menuButton(container, 'Excluir opção')!
    const deleteReason = del.getAttribute('aria-disabled') === 'true' ? del.querySelector('.vault-prop-keymenu-why')?.textContent : null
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
    fireEvent.click(menuButton(container, 'Excluir opção')!)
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
    layout(450, el => (el.querySelector('.vault-prop-option-list') ? 500 : 200))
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
