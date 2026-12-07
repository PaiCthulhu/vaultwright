// @vitest-environment jsdom
import React from 'react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, cleanup, act, fireEvent } from '@testing-library/react'

// O I18nProvider de verdade usa o router (para o refresh ao trocar de idioma).
const router = { push: vi.fn(), refresh: vi.fn() }
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }))

import { I18nProvider } from '@/components/i18n/I18nProvider'
import { PropertiesBlock, type PropertiesEditContext } from '@/components/viewer/PropertiesBlock'
import { SelectEditor } from '@/components/viewer/PropertyEditors'
import type { PageProperty } from '@/builder/types'
import { toPageProperty, type PropertyRenderContext } from '@/builder/plugins/properties'
import { LinkResolver } from '@/builder/link-resolver'
import { EMPTY_PROPERTY_CONFIG, type PropertyConfig } from '@/builder/property-types'
import { propertyColor } from '@/lib/property-color'
import { customChipVars } from '@/lib/custom-color'
import { movedAmong } from '@/lib/property-options'
import type { OpStatus } from '@/lib/property-ops'

const EDIT: PropertiesEditContext = { slug: 'my-vault', pagePath: 'Notes/My Note' }

const resolver = new LinkResolver([{ absolutePath: '/v/Notes/Other.md', relativePath: 'Notes/Other', title: 'Other' }])
const CONFIG: PropertyConfig = {
  ...EMPTY_PROPERTY_CONFIG,
  select: new Map([['status', ['todo', 'doing', 'done', 'dropped']]]),
  colors: new Map([['status', new Map([['done', 'green'], ['dropped', 'red']])]]),
} as PropertyConfig
const CTX: PropertyRenderContext = {
  renderWikilinks: s => resolver.replaceWikilinksEscaped(s, 'my-vault'),
  resolveImage: p => '/vault-assets/my-vault/' + p,
  config: CONFIG,
}
const prop = (key: string, value: unknown): PageProperty => toPageProperty(key, value, CTX)
// Sem `select` declarado: continua um texto comum.
const PLAIN_CTX: PropertyRenderContext = { ...CTX, config: EMPTY_PROPERTY_CONFIG }

const STATUS = prop('status', 'todo')
const SUGGESTIONS = ['todo', 'doing', 'done', 'dropped', 'zeta']

const view = (properties: PageProperty[]) => (
  <I18nProvider locale="pt-BR">
    <PropertiesBlock properties={properties} edit={EDIT} />
  </I18nProvider>
)

// ─── fetch em stub: o GET de sugestões responde sozinho; o PATCH fica pendente ──────
type Call = { url: string; method: string; body: Record<string, unknown> }
type Reply = { status: number; body: unknown }
let calls: Call[] = []
let pending: Array<(r: Reply) => void> = []
let valuesReply: Reply = { status: 200, body: { values: SUGGESTIONS } }

// A configuração da base, que o editor de quem gerencia as propriedades carrega ao abrir;
// 'pending' deixa a leitura esperando o teste.
const BASE = 'Notes/My Base.base'
const NFC = 'Ação'.normalize('NFC')
const NFD = NFC.normalize('NFD')
const OPTION_CONFIG = {
  version: 'v1', base: { order: [], properties: {} }, uses: {}, locks: {}, otherBase: {}, orphan: false,
  options: {
    status: [
      { name: 'todo', declared: true },
      { name: 'doing', declared: true },
      { name: 'done', color: 'green', declared: true },
      { name: 'dropped', color: 'red', declared: true },
      { name: NFC, declared: true },
    ],
  },
}
let configReply: Reply | 'pending' = { status: 200, body: OPTION_CONFIG }
let configGets = 0
let pendingConfig: Array<(r: Reply) => void> = []

const response = ({ status, body }: Reply) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    if (url.includes('/property-values?key=')) return Promise.resolve(response(valuesReply))
    if (url.includes('/property-config?base=')) {
      configGets++
      if (configReply === 'pending') return new Promise<Response>(resolve => { pendingConfig.push(r => resolve(response(r))) })
      return Promise.resolve(response(configReply))
    }
    // O acompanhamento de uma operação que começou: fica sem resposta.
    if (!init.body && url.endsWith('/property-ops')) return new Promise<Response>(() => {})
    calls.push({ url, method: String(init.method), body: JSON.parse(String(init.body)) })
    return new Promise<Response>(resolve => { pending.push(r => resolve(response(r))) })
  }))
}

const settle = () => act(async () => {
  for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0))
})

// ─── consultas e ações na tela ───────────────────────────────────────────────────
const rowOf = (el: HTMLElement, key: string) => {
  const row = Array.from(el.querySelectorAll<HTMLElement>('.vault-prop'))
    .find(r => r.querySelector('.vault-prop-key')?.textContent === key)
  if (!row) throw new Error('sem a linha ' + key)
  return row
}
const editableOf = (el: HTMLElement, key: string) =>
  rowOf(el, key).querySelector<HTMLElement>('.vault-prop-editable')!
const editorOf = (el: HTMLElement) => el.querySelector<HTMLElement>('.vault-prop-select')
const inputOf = (el: HTMLElement) => el.querySelector<HTMLInputElement>('input.vault-prop-list-input')
const editorChips = (el: HTMLElement) =>
  Array.from(editorOf(el)!.querySelectorAll<HTMLElement>(':scope > .vault-prop-chip'))
const optionsOf = (el: HTMLElement) =>
  Array.from(el.querySelectorAll<HTMLElement>('.vault-prop-menu li[role="option"]:not([aria-disabled])'))
const optionTexts = (el: HTMLElement) => optionsOf(el).map(o => o.textContent)
const optionByText = (el: HTMLElement, text: string) => optionsOf(el).find(o => o.textContent === text)!
const shownChip = (el: HTMLElement, key: string) =>
  rowOf(el, key).querySelector<HTMLElement>('.vault-prop-val .vault-prop-chip')

async function open(el: HTMLElement, key: string) {
  fireEvent.click(editableOf(el, key))
  await settle()
}
const typeIn = (el: HTMLElement, text: string) => { fireEvent.change(inputOf(el)!, { target: { value: text } }) }
const press = (el: HTMLElement, key: string) => { fireEvent.keyDown(inputOf(el)!, { key }) }
const focusOn = (target: HTMLElement) => { act(() => { target.focus() }) }

async function respond(reply: Reply) {
  const next = pending.shift()
  if (!next) throw new Error('nenhum PATCH pendente')
  next(reply)
  await settle()
}

async function respondConfig(reply: Reply) {
  const next = pendingConfig.shift()
  if (!next) throw new Error('nenhuma leitura da configuração pendente')
  next(reply)
  await settle()
}

beforeEach(() => {
  calls = []
  pending = []
  valuesReply = { status: 200, body: { values: SUGGESTIONS } }
  configReply = { status: 200, body: OPTION_CONFIG }
  configGets = 0
  pendingConfig = []
  stubFetch()
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('PropertiesBlock com edição: seleção única', () => {
  it('abre com o valor atual como chip com ×, e as opções na ordem do índice, na cor', async () => {
    expect(STATUS.select).toBe(true)
    const { container } = render(view([STATUS]))
    await open(container, 'status')

    expect(rowOf(container, 'status').classList.contains('is-editing')).toBe(true)
    const chips = editorChips(container)
    expect(chips).toHaveLength(1)
    expect(chips[0].firstChild!.textContent).toBe('todo')
    expect(chips[0].querySelector('button')!.getAttribute('aria-label')).toBe('Remover todo')

    const input = inputOf(container)!
    expect(input.getAttribute('role')).toBe('combobox')
    expect(document.activeElement).toBe(input)
    // o valor atual continua entre as opções
    expect(optionTexts(container)).toEqual(SUGGESTIONS)
    expect(optionByText(container, 'done').querySelector<HTMLElement>('.vault-prop-chip')!.dataset.color).toBe('green')
    expect(optionByText(container, 'dropped').querySelector<HTMLElement>('.vault-prop-chip')!.dataset.color).toBe('red')
    expect(optionByText(container, 'zeta').querySelector<HTMLElement>('.vault-prop-chip')!.dataset.color)
      .toBe(propertyColor('status', 'zeta'))
  })

  it('clicar numa opção grava, fecha o editor e mostra a linha provisória na cor escolhida', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    fireEvent.click(optionByText(container, 'done'))
    await settle()

    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('PATCH')
    expect(calls[0].body).toMatchObject({ key: 'status', value: 'done', expected: 'todo' })
    expect(editorOf(container)).toBeNull()
    expect(shownChip(container, 'status')!.textContent).toBe('done')
    expect(shownChip(container, 'status')!.dataset.color).toBe('green')
  })

  it('blur no mesmo tick da escolha não cancela nem faz uma segunda chamada (guarda `closed`)', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    const input = inputOf(container)!
    const option = optionByText(container, 'done')
    // Um único act: o editor ainda está montado quando o blur chega, então só o `closed` o barra.
    act(() => {
      fireEvent.click(option)
      fireEvent.blur(input)
      fireEvent.focusOut(input)
    })
    await settle()
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toMatchObject({ value: 'done', expected: 'todo' })
    expect(editorOf(container)).toBeNull()
    expect(shownChip(container, 'status')!.textContent).toBe('done')
  })

  it('o SelectEditor sozinho: blur e Esc no mesmo tick da escolha não chamam onCancel (guarda `closed`)', async () => {
    // No bloco o cancelamento tardio é inofensivo (o pai já fechou); aqui ele é observável.
    const onCommit = vi.fn()
    const onCancel = vi.fn()
    const { container } = render(
      <I18nProvider locale="pt-BR">
        <SelectEditor propKey="status" slug="my-vault" initial="todo" label="status" onCommit={onCommit} onCancel={onCancel} />
      </I18nProvider>,
    )
    await settle()
    const input = inputOf(container)!
    act(() => {
      fireEvent.click(optionByText(container, 'done'))
      fireEvent.blur(input)
      fireEvent.focusOut(input)
      fireEvent.keyDown(input, { key: 'Escape' })
    })
    await settle()
    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit).toHaveBeenCalledWith('done')
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('Enter com opção ativa (setas) grava essa opção', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    press(container, 'ArrowDown')
    press(container, 'ArrowDown')
    press(container, 'ArrowDown')
    press(container, 'Enter')
    await settle()
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toMatchObject({ value: 'done', expected: 'todo' })
  })

  it('Enter com "DONE" digitado escolhe "done"', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    typeIn(container, 'DONE')
    press(container, 'Enter')
    await settle()
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toMatchObject({ value: 'done' })
  })

  it('Enter com "do" não pega a primeira opção: cria "do"', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    typeIn(container, 'do')
    press(container, 'Enter')
    await settle()
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toMatchObject({ value: 'do' })
  })

  it('"Criar novo" grava o texto novo', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    typeIn(container, 'novo')
    expect(optionTexts(container).at(-1)).toBe('Criar novo')
    fireEvent.click(optionByText(container, 'Criar novo'))
    await settle()
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toMatchObject({ value: 'novo', expected: 'todo' })
  })

  it('o valor atual não pode ser criado de novo: digitá-lo não oferece "Criar"', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    typeIn(container, 'todo')
    expect(optionTexts(container)).toEqual(['todo'])
  })

  it('o × grava null e a linha fica vazia', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    fireEvent.click(editorChips(container)[0].querySelector('button')!)
    await settle()
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toMatchObject({ key: 'status', value: null, expected: 'todo' })
    expect(editorOf(container)).toBeNull()
    expect(rowOf(container, 'status').querySelector('.vault-prop-empty')!.textContent).toBe('Vazio')
  })

  it('Esc e sair do editor sem escolher não chamam nada', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    fireEvent.keyDown(inputOf(container)!, { key: 'Escape' })
    await settle()
    expect(editorOf(container)).toBeNull()

    await open(container, 'status')
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    focusOn(outside)
    await settle()
    expect(editorOf(container)).toBeNull()
    expect(calls).toHaveLength(0)
    outside.remove()
  })

  it('alt-tab (janela sem foco) não fecha o editor', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    fireEvent.blur(inputOf(container)!)
    await settle()
    expect(editorOf(container)).not.toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('Enter com o campo vazio, ou clicar no valor atual, fecha sem chamar', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    press(container, 'Enter')
    await settle()
    expect(editorOf(container)).toBeNull()

    await open(container, 'status')
    fireEvent.click(optionByText(container, 'todo'))
    await settle()
    expect(editorOf(container)).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('um texto longo demais no "Criar" não grava e mostra o alerta até o texto mudar', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    typeIn(container, 'x'.repeat(10001))
    fireEvent.click(optionsOf(container).at(-1)!)
    await settle()
    expect(calls).toHaveLength(0)
    expect(editorOf(container)).not.toBeNull()
    expect(editorOf(container)!.querySelector('[role="alert"]')!.textContent).toBe('O valor é grande demais.')
    typeIn(container, 'x')
    expect(editorOf(container)!.querySelector('[role="alert"]')).toBeNull()
  })

  it('409 mostra a linha que está no disco', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    fireEvent.click(optionByText(container, 'done'))
    await settle()
    await respond({ status: 409, body: { error: 'mudou', property: prop('status', 'doing') } })
    expect(shownChip(container, 'status')!.textContent).toBe('doing')
    expect(rowOf(container, 'status').querySelector('[role="alert"]')).not.toBeNull()
  })

  it('linha select vazia abre o editor sem chip', async () => {
    const { container } = render(view([prop('status', null)]))
    await open(container, 'status')
    expect(editorOf(container)).not.toBeNull()
    expect(editorChips(container)).toHaveLength(0)
    expect(optionTexts(container)).toEqual(SUGGESTIONS)
  })

  it('linha sem select continua com o ScalarEditor', async () => {
    const plain = toPageProperty('status', 'todo', PLAIN_CTX)
    const { container } = render(view([plain]))
    await open(container, 'status')
    expect(editorOf(container)).toBeNull()
    expect(rowOf(container, 'status').querySelector('input.vault-prop-input')).not.toBeNull()
    expect(inputOf(container)).toBeNull()
  })

  // Combobox próprio do SelectEditor (duplicado do ListEditor).
  describe('menu e sugestões', () => {
    const MANY = Array.from({ length: 60 }, (_, i) => 'v' + String(i).padStart(2, '0'))
    const moreRow = (el: HTMLElement) => el.querySelector<HTMLElement>('.vault-prop-menu li.is-more')

    it('com mais de 50 sugestões mostra 50 opções e a linha "mais", que as setas pulam', async () => {
      valuesReply = { status: 200, body: { values: MANY } }
      const { container } = render(view([STATUS]))
      await open(container, 'status')
      expect(optionsOf(container)).toHaveLength(50)
      expect(moreRow(container)!.textContent).toBe('Mais 10: digite para filtrar')

      const input = inputOf(container)!
      const activeId = () => input.getAttribute('aria-activedescendant')
      const optionIds = optionsOf(container).map(o => o.id)
      const moreId = moreRow(container)!.id

      // ArrowUp a partir de nada vai para a última opção real, nunca para a linha "mais"
      press(container, 'ArrowUp')
      expect(activeId()).toBe(optionIds[49])
      // ArrowDown depois da última volta à primeira
      press(container, 'ArrowDown')
      expect(activeId()).toBe(optionIds[0])
      // ArrowUp da primeira volta à última
      press(container, 'ArrowUp')
      expect(activeId()).toBe(optionIds[49])
      expect(moreRow(container)!.classList.contains('is-active')).toBe(false)
      expect(activeId()).not.toBe(moreId)
      expect(container.querySelectorAll('.vault-prop-menu .is-active')).toHaveLength(1)
      expect(document.getElementById(activeId()!)!.classList.contains('is-more')).toBe(false)
    })

    it('com a busca de sugestões falhando ainda dá para digitar e criar', async () => {
      valuesReply = { status: 500, body: { error: 'falhou' } }
      const { container } = render(view([STATUS]))
      await open(container, 'status')
      expect(editorOf(container)).not.toBeNull()
      typeIn(container, 'novo')
      expect(optionTexts(container)).toEqual(['Criar novo'])
      fireEvent.click(optionByText(container, 'Criar novo'))
      await settle()
      expect(calls).toHaveLength(1)
      expect(calls[0].body).toMatchObject({ key: 'status', value: 'novo', expected: 'todo' })
    })
  })
})

describe('seleção única com cor personalizada', () => {
  it('o chip do valor atual, as opções e a linha provisória levam as variáveis no style', async () => {
    const vars = customChipVars('#22aa55', 60)!
    const custom = { todo: { hex: '#22aa55', opacity: 60 }, done: { hex: '#22aa55', opacity: 60 } }
    const { container } = render(view([{ ...STATUS, custom }]))
    await open(container, 'status')
    const hasVars = (c: HTMLElement) => {
      expect(c.dataset.color).toBe('custom')
      for (const [k, v] of Object.entries(vars)) expect(c.style.getPropertyValue(k)).toBe(v)
    }
    hasVars(editorChips(container)[0])
    hasVars(optionByText(container, 'done').querySelector<HTMLElement>('.vault-prop-chip')!)
    expect(optionByText(container, 'doing').querySelector<HTMLElement>('.vault-prop-chip')!.getAttribute('style')).toBeNull()
    fireEvent.click(optionByText(container, 'done'))
    await settle()
    expect(calls).toHaveLength(1)
    hasVars(shownChip(container, 'status')!)
  })
})

// ─── quem gerencia as propriedades da base edita a opção enquanto escolhe ─────────
describe('seleção única: editar a opção pelo seletor', () => {
  const MANAGE: PropertiesEditContext = { ...EDIT, base: BASE, manage: { base: BASE } }
  const manageView = (properties: PageProperty[]) => (
    <I18nProvider locale="pt-BR">
      <PropertiesBlock properties={properties} edit={MANAGE} />
    </I18nProvider>
  )
  const PREVIEW = { total: 4, changed: 2, lost: 0, outside: 0, failing: 0, skipped: [], warnings: [] }
  const RUNNING: OpStatus = {
    state: 'running', base: BASE, op: { kind: 'rename-option', key: 'status', option: 'todo', to: 'to do' },
    done: 0, written: 0, total: 4, failures: [],
  }

  const moreOf = (li: HTMLElement) => li.querySelector<HTMLButtonElement>('.vault-prop-option-more')
  const moreButtons = (el: HTMLElement) =>
    Array.from(el.querySelectorAll<HTMLButtonElement>('.vault-prop-menu .vault-prop-option-more'))
  const dialogOf = (el: HTMLElement) => el.querySelector<HTMLElement>('.vault-prop-optedit')
  const dialogsOf = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('.vault-prop-optedit'))
  const nameFieldOf = (el: HTMLElement) => el.querySelector<HTMLInputElement>('.vault-prop-optedit input.vault-prop-option-name')
  const activeOption = (el: HTMLElement) => optionsOf(el).find(o => o.classList.contains('is-active'))
  const propertyCalls = () => calls.filter(c => c.url.endsWith('/properties'))
  const buttonIn = (el: HTMLElement, label: string) =>
    Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === label)!

  beforeEach(() => {
    valuesReply = { status: 200, body: { values: [...SUGGESTIONS, NFD] } }
  })

  it('sem gestão, o seletor não tem "…" nem lê a configuração da base', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    expect(optionTexts(container)).toEqual([...SUGGESTIONS, NFD])
    expect(moreButtons(container)).toHaveLength(0)
    press(container, 'ArrowDown')
    fireEvent.keyDown(inputOf(container)!, { key: 'ArrowRight' })
    await settle()
    expect(dialogOf(container)).toBeNull()
    expect(configGets).toBe(0)
  })

  it('com gestão, cada opção da base tem "…" (por NFC) e ele abre a edição ao lado da lista', async () => {
    configReply = 'pending'
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    // Enquanto a configuração carrega, a lista de opções está vazia: sem "…".
    expect(configGets).toBe(1)
    expect(optionTexts(container)).toEqual([...SUGGESTIONS, NFD])
    expect(moreButtons(container)).toHaveLength(0)
    await respondConfig({ status: 200, body: OPTION_CONFIG })

    // O texto das opções não muda (o "…" é um ícone); com a configuração, as declaradas vêm na ordem
    // dela, antes das só usadas (a de grafia decomposta passa para antes de zeta). O "…" fica fora da
    // árvore de acessibilidade (o teclado tem a seta para a direita, que a dica do campo anuncia); o
    // `title` é para o mouse.
    expect(optionTexts(container)).toEqual(['todo', 'doing', 'done', 'dropped', NFD, 'zeta'])
    expect(moreButtons(container).map(b => b.title)).toEqual([
      'Editar a opção todo', 'Editar a opção doing', 'Editar a opção done', 'Editar a opção dropped',
      'Editar a opção ' + NFC,
    ])
    expect(moreButtons(container).map(b => b.getAttribute('aria-hidden'))).toEqual(Array(5).fill('true'))
    expect(moreButtons(container).some(b => b.hasAttribute('aria-label'))).toBe(false)
    // A só usada (fora da configuração) não tem edição.
    expect(moreOf(optionByText(container, 'zeta'))).toBeNull()
    const more = moreOf(optionByText(container, 'done'))!
    expect(more.tabIndex).toBe(-1)
    expect(more.hasAttribute('data-option-anchor')).toBe(true)
    expect(more.getAttribute('aria-expanded')).toBe('false')
    // O mousedown não tira o foco do campo.
    expect(fireEvent.mouseDown(more)).toBe(false)
    expect(document.activeElement).toBe(inputOf(container))

    fireEvent.click(more)
    await settle()
    const dialog = dialogOf(container)!
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(dialog.getAttribute('aria-label')).toBe('Opção done')
    // Irmã da lista, dentro do seletor: o foco nela não fecha o editor.
    expect(dialog.parentElement).toBe(editorOf(container))
    expect(nameFieldOf(container)!.value).toBe('done')
    expect(document.activeElement).toBe(nameFieldOf(container))
    expect(more.getAttribute('aria-expanded')).toBe('true')
    expect(editorOf(container)).not.toBeNull()
    expect(calls).toHaveLength(0)

    // O "…" da mesma opção fecha; o de outra troca direto.
    fireEvent.click(moreOf(optionByText(container, 'todo'))!)
    await settle()
    expect(dialogOf(container)!.getAttribute('aria-label')).toBe('Opção todo')
    expect(dialogsOf(container)).toHaveLength(1)
    fireEvent.click(moreOf(optionByText(container, 'todo'))!)
    await settle()
    expect(dialogOf(container)).toBeNull()
    expect(document.activeElement).toBe(inputOf(container))
    expect(editorOf(container)).not.toBeNull()
  })

  it('o "…" aparece no hover da linha, na opção ativa e na aberta; no toque, sempre', () => {
    // Sem os comentários: um `{` ou `}` dentro de um deles atrapalharia a busca das regras.
    const css = readFileSync(join(process.cwd(), 'app/vault-content.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).toMatch(/\.vault-properties \.vault-prop-option-more \{[^}]*visibility: hidden/)
    const shown = css.match(/([^{}]*)\{\s*visibility: visible;\s*\}/g) ?? []
    const selectors = shown.join(' ')
    expect(selectors).toContain('.vault-prop-option:hover .vault-prop-option-more')
    expect(selectors).toContain('.vault-prop-option.is-active .vault-prop-option-more')
    expect(selectors).toContain('.vault-prop-option-more[aria-expanded="true"]')
    expect(css).toMatch(/@media \(hover: none\) \{\s*\.vault-properties \.vault-prop-option-more \{\s*visibility: visible;\s*\}/)
  })

  it('o "Criar" não tem "…"', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    typeIn(container, 'novo')
    expect(optionTexts(container)).toEqual(['Criar novo'])
    expect(moreButtons(container)).toHaveLength(0)
  })

  it('clicar na opção, fora do "…", escolhe o valor, sem abrir a edição', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    expect(moreOf(optionByText(container, 'done'))).not.toBeNull()
    fireEvent.click(optionByText(container, 'done'))
    await settle()
    expect(dialogOf(container)).toBeNull()
    expect(propertyCalls()).toHaveLength(1)
    expect(propertyCalls()[0].body).toMatchObject({ key: 'status', value: 'done', expected: 'todo' })
    expect(editorOf(container)).toBeNull()
  })

  it('com a edição aberta, clicar noutra opção fecha a edição e escolhe o valor', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    fireEvent.click(moreOf(optionByText(container, 'doing'))!)
    await settle()
    expect(document.activeElement).toBe(nameFieldOf(container))
    const done = optionByText(container, 'done')
    fireEvent.mouseDown(done)
    // O foco sai da edição antes de ela sumir, e fica no seletor.
    expect(document.activeElement).toBe(inputOf(container))
    fireEvent.click(done)
    await settle()
    expect(propertyCalls()).toHaveLength(1)
    expect(propertyCalls()[0].body).toMatchObject({ value: 'done', expected: 'todo' })
    expect(editorOf(container)).toBeNull()
  })

  it('seta para a direita abre a edição da opção ativa', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    press(container, 'ArrowDown')
    press(container, 'ArrowDown')
    expect(fireEvent.keyDown(inputOf(container)!, { key: 'ArrowRight' })).toBe(false)
    await settle()
    expect(dialogOf(container)!.getAttribute('aria-label')).toBe('Opção doing')
    expect(document.activeElement).toBe(nameFieldOf(container))
    expect(moreOf(optionByText(container, 'doing'))!.getAttribute('aria-expanded')).toBe('true')
  })

  it('com o cursor no meio do texto, a seta para a direita não abre; no fim, abre', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    typeIn(container, 'do')
    press(container, 'ArrowDown')
    const input = inputOf(container)!
    const first = activeOption(container)!.textContent
    input.setSelectionRange(1, 1)
    // A seta é do texto: não é consumida.
    expect(fireEvent.keyDown(input, { key: 'ArrowRight' })).toBe(true)
    await settle()
    expect(dialogOf(container)).toBeNull()
    input.setSelectionRange(0, 2)
    expect(fireEvent.keyDown(input, { key: 'ArrowRight' })).toBe(true)
    expect(dialogOf(container)).toBeNull()
    input.setSelectionRange(2, 2)
    fireEvent.keyDown(input, { key: 'ArrowRight' })
    await settle()
    expect(dialogOf(container)!.getAttribute('aria-label')).toBe('Opção ' + first)
  })

  it('sem opção ativa, ou na ativa sem edição (a só usada, o "Criar"), a seta para a direita não abre', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    expect(fireEvent.keyDown(inputOf(container)!, { key: 'ArrowRight' })).toBe(true)
    // zeta é a sexta: as declaradas vêm antes dela, na ordem da configuração
    for (let i = 0; i < 6; i++) press(container, 'ArrowDown')
    expect(activeOption(container)!.textContent).toBe('zeta')
    expect(fireEvent.keyDown(inputOf(container)!, { key: 'ArrowRight' })).toBe(true)
    typeIn(container, 'novo')
    press(container, 'ArrowDown')
    expect(activeOption(container)!.textContent).toBe('Criar novo')
    expect(fireEvent.keyDown(inputOf(container)!, { key: 'ArrowRight' })).toBe(true)
    await settle()
    expect(dialogOf(container)).toBeNull()
  })

  it('Esc na edição fecha só a edição: o seletor fica aberto, com o foco no campo e a mesma opção ativa', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    press(container, 'ArrowDown')
    press(container, 'ArrowDown')
    press(container, 'ArrowDown')
    const before = inputOf(container)!.getAttribute('aria-activedescendant')
    fireEvent.keyDown(inputOf(container)!, { key: 'ArrowRight' })
    await settle()
    expect(dialogOf(container)).not.toBeNull()

    fireEvent.keyDown(nameFieldOf(container)!, { key: 'Escape' })
    await settle()
    expect(dialogOf(container)).toBeNull()
    expect(editorOf(container)).not.toBeNull()
    expect(document.activeElement).toBe(inputOf(container))
    expect(inputOf(container)!.getAttribute('aria-activedescendant')).toBe(before)
    expect(activeOption(container)!.textContent).toBe('done')
    expect(calls).toHaveLength(0)

    // O Esc seguinte, já no campo, fecha o seletor.
    fireEvent.keyDown(inputOf(container)!, { key: 'Escape' })
    await settle()
    expect(editorOf(container)).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('Esc no campo com a edição aberta fecha só a edição; o seguinte fecha o seletor', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    press(container, 'ArrowDown')
    fireEvent.keyDown(inputOf(container)!, { key: 'ArrowRight' })
    await settle()
    expect(dialogOf(container)).not.toBeNull()
    // O foco voltou ao campo (Shift+Tab a partir do nome) com a edição ainda aberta.
    inputOf(container)!.focus()
    fireEvent.keyDown(inputOf(container)!, { key: 'Escape' })
    await settle()
    expect(dialogOf(container)).toBeNull()
    expect(editorOf(container)).not.toBeNull()
    expect(document.activeElement).toBe(inputOf(container))
    fireEvent.keyDown(inputOf(container)!, { key: 'Escape' })
    await settle()
    expect(editorOf(container)).toBeNull()
    expect(calls.filter(c => c.method !== 'GET')).toHaveLength(0)
  })

  it('Esc no seletor da cor personalizada fecha só o seletor da cor', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    fireEvent.click(moreOf(optionByText(container, 'done'))!)
    await settle()
    fireEvent.click(buttonIn(dialogOf(container)!, 'Cor personalizada…'))
    await settle()
    const hex = dialogOf(container)!.querySelector<HTMLInputElement>('input.vault-prop-picker-hex')!
    fireEvent.keyDown(hex, { key: 'Escape' })
    await settle()
    expect(dialogOf(container)!.querySelector('.vault-prop-picker')).toBeNull()
    expect(dialogOf(container)!.querySelector('[role="radiogroup"]')).not.toBeNull()
    expect(editorOf(container)).not.toBeNull()
  })

  it('o mousedown na edição só leva o foco aos campos dela', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    fireEvent.click(moreOf(optionByText(container, 'done'))!)
    await settle()
    const dialog = dialogOf(container)!
    // Um botão (uma cor, o Excluir) ou o vazio da edição: o foco fica onde está, e o clique vale.
    const blue = Array.from(dialog.querySelectorAll<HTMLElement>('[role="radio"]')).find(r => r.textContent === 'Azul')!
    expect(fireEvent.mouseDown(blue)).toBe(false)
    expect(fireEvent.mouseDown(buttonIn(dialog, 'Excluir opção'))).toBe(false)
    expect(fireEvent.mouseDown(dialog)).toBe(false)
    // O campo do nome recebe o foco.
    expect(fireEvent.mouseDown(nameFieldOf(container)!)).toBe(true)
  })

  it('o foco que sai da edição para lugar nenhum não fecha o seletor', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    fireEvent.click(moreOf(optionByText(container, 'done'))!)
    await settle()
    // O Safari num clique de botão, o Chrome com o controle focado que fica desabilitado: o blur
    // chega sem destino.
    fireEvent.focusOut(nameFieldOf(container)!)
    await settle()
    expect(editorOf(container)).not.toBeNull()
    expect(dialogOf(container)).not.toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('a opção aberta some da configuração (outra aba a excluiu): a edição fecha e o foco volta ao campo', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    fireEvent.click(moreOf(optionByText(container, 'done'))!)
    await settle()
    const blue = Array.from(dialogOf(container)!.querySelectorAll<HTMLElement>('[role="radio"]')).find(r => r.textContent === 'Azul')!
    act(() => { blue.focus() })
    fireEvent.click(blue)
    await settle()
    const status = OPTION_CONFIG.options.status.filter(o => o.name !== 'done')
    await respond({ status: 409, body: { error: 'x', code: 'options', version: 'v2', base: OPTION_CONFIG.base, options: { status } } })
    expect(dialogOf(container)).toBeNull()
    expect(editorOf(container)).not.toBeNull()
    expect(moreOf(optionByText(container, 'done'))).toBeNull()
    expect(document.activeElement).toBe(inputOf(container))
  })

  it('a opção aberta que o filtro tira da lista fecha a edição', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    fireEvent.click(moreOf(optionByText(container, 'done'))!)
    await settle()
    focusOn(inputOf(container)!)
    typeIn(container, 'zeta')
    await settle()
    expect(optionTexts(container)).toEqual(['zeta'])
    expect(dialogOf(container)).toBeNull()
    expect(document.activeElement).toBe(inputOf(container))
    expect(editorOf(container)).not.toBeNull()
  })

  it('a cor trocada pela edição vale no chip do seletor na hora', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    fireEvent.click(moreOf(optionByText(container, 'todo'))!)
    await settle()
    const blue = Array.from(dialogOf(container)!.querySelectorAll<HTMLElement>('[role="radio"]')).find(r => r.textContent === 'Azul')!
    fireEvent.click(blue)
    await settle()
    // O valor atual e a opção, já na cor nova, antes da resposta.
    expect(editorChips(container)[0].dataset.color).toBe('blue')
    expect(optionByText(container, 'todo').querySelector<HTMLElement>('.vault-prop-chip')!.dataset.color).toBe('blue')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      method: 'PATCH', body: { base: BASE, change: { kind: 'color-option', key: 'status', name: 'todo', color: 'blue' } },
    })
    const status = OPTION_CONFIG.options.status.map(o => (o.name === 'todo' ? { ...o, color: 'blue' } : o))
    await respond({ status: 200, body: { ...OPTION_CONFIG, version: 'v2', options: { status } } })
    expect(editorChips(container)[0].dataset.color).toBe('blue')
    expect(dialogOf(container)).not.toBeNull()
    expect(editorOf(container)).not.toBeNull()
  })

  it('renomear pela edição confirma dentro dela; começou, o seletor fecha sem gravar o valor', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    press(container, 'ArrowDown')
    fireEvent.keyDown(inputOf(container)!, { key: 'ArrowRight' })
    await settle()
    const name = nameFieldOf(container)!
    fireEvent.change(name, { target: { value: 'to do' } })
    fireEvent.keyDown(name, { key: 'Enter' })
    await settle()
    // A confirmação entrou no lugar do nome, com o foco no Cancelar: o seletor continua aberto.
    expect(calls.at(-1)!.url).toContain('/property-ops/preview')
    expect(editorOf(container)).not.toBeNull()
    expect(dialogOf(container)).not.toBeNull()
    await respond({ status: 200, body: PREVIEW })
    expect(editorOf(container)).not.toBeNull()
    fireEvent.click(buttonIn(dialogOf(container)!, 'Confirmar'))
    await settle()
    expect(calls.at(-1)!.url).toMatch(/\/property-ops$/)
    await respond({ status: 202, body: RUNNING })
    expect(dialogOf(container)).toBeNull()
    expect(editorOf(container)).toBeNull()
    expect(propertyCalls()).toHaveLength(0)
    expect(document.activeElement).toBe(editableOf(container, 'status'))
  })

  it('com gestão, o campo anuncia a seta para a direita (aria-describedby); sem gestão, não', async () => {
    const managed = render(manageView([STATUS]))
    await open(managed.container, 'status')
    const input = inputOf(managed.container)!
    const hintId = input.getAttribute('aria-describedby')!
    expect(hintId).toBeTruthy()
    const hint = document.getElementById(hintId)!
    expect(hint.textContent).toBe('Seta para a direita edita a opção ativa')
    expect(hint.classList.contains('vault-prop-sr')).toBe(true)
    expect(editorOf(managed.container)!.contains(hint)).toBe(true)
    managed.unmount()

    const plain = render(view([STATUS]))
    await open(plain.container, 'status')
    expect(inputOf(plain.container)!.hasAttribute('aria-describedby')).toBe(false)
    expect(plain.container.querySelector('.vault-prop-select .vault-prop-sr')).toBeNull()
  })

  it('com a edição da ativa aberta e o foco de volta no campo, a seta para a direita leva o foco à edição', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    press(container, 'ArrowDown')
    press(container, 'ArrowDown')
    fireEvent.keyDown(inputOf(container)!, { key: 'ArrowRight' })
    await settle()
    expect(document.activeElement).toBe(nameFieldOf(container))
    // Shift+Tab: o foco volta ao campo, e a edição continua aberta.
    focusOn(inputOf(container)!)
    await settle()
    expect(dialogOf(container)!.getAttribute('aria-label')).toBe('Opção doing')
    // A seta não some: leva o foco ao nome da edição aberta.
    expect(fireEvent.keyDown(inputOf(container)!, { key: 'ArrowRight' })).toBe(false)
    await settle()
    expect(document.activeElement).toBe(nameFieldOf(container))
    expect(dialogsOf(container)).toHaveLength(1)

    // Na confirmação (o nome sai da tela), o foco vai para o Cancelar, como ao abri-la.
    fireEvent.change(nameFieldOf(container)!, { target: { value: 'em curso' } })
    fireEvent.keyDown(nameFieldOf(container)!, { key: 'Enter' })
    await settle()
    await respond({ status: 200, body: PREVIEW })
    expect(nameFieldOf(container)).toBeNull()
    focusOn(inputOf(container)!)
    await settle()
    expect(dialogOf(container)).not.toBeNull()
    expect(fireEvent.keyDown(inputOf(container)!, { key: 'ArrowRight' })).toBe(false)
    await settle()
    expect(document.activeElement).toBe(buttonIn(dialogOf(container)!, 'Cancelar'))
    expect(calls.filter(c => c.url.endsWith('/property-ops'))).toHaveLength(0)
  })

  it('a seta para a direita com Alt, Ctrl, Meta ou Shift não abre a edição', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    press(container, 'ArrowDown')
    const input = inputOf(container)!
    // Alt+→ é "Avançar" no navegador; Shift+→ estende a seleção.
    for (const mod of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
      expect(fireEvent.keyDown(input, { key: 'ArrowRight', [mod]: true })).toBe(true)
      await settle()
      expect(dialogOf(container)).toBeNull()
    }
    expect(fireEvent.keyDown(input, { key: 'ArrowRight' })).toBe(false)
    await settle()
    expect(dialogOf(container)!.getAttribute('aria-label')).toBe('Opção todo')
  })

  it('a operação começou com o foco no body: o foco vai para a linha, como no cancelar', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    press(container, 'ArrowDown')
    fireEvent.keyDown(inputOf(container)!, { key: 'ArrowRight' })
    await settle()
    fireEvent.change(nameFieldOf(container)!, { target: { value: 'to do' } })
    fireEvent.keyDown(nameFieldOf(container)!, { key: 'Enter' })
    await settle()
    await respond({ status: 200, body: PREVIEW })
    fireEvent.click(buttonIn(dialogOf(container)!, 'Confirmar'))
    await settle()
    expect(calls.at(-1)!.url).toMatch(/\/property-ops$/)
    // Antes do 202, a edição troca de opção: a do todo sai da tela (e com ela quem devolveria o foco
    // ao campo), e a operação dela segue.
    fireEvent.click(moreOf(optionByText(container, 'done'))!)
    await settle()
    expect(dialogOf(container)!.getAttribute('aria-label')).toBe('Opção done')
    // O foco cai no body (o Safari num clique de botão, um controle que ficou desabilitado): o seletor
    // continua aberto até a resposta.
    act(() => { (document.activeElement as HTMLElement).blur() })
    expect(document.activeElement).toBe(document.body)
    await settle()
    expect(editorOf(container)).not.toBeNull()
    await respond({ status: 202, body: RUNNING })
    expect(editorOf(container)).toBeNull()
    expect(propertyCalls()).toHaveLength(0)
    expect(document.activeElement).toBe(editableOf(container, 'status'))
  })

  it('saiu do seletor antes de a operação começar (abriu outra linha): nada fecha e o foco fica onde está', async () => {
    const { container } = render(manageView([STATUS, prop('summary', 'hello')]))
    await open(container, 'status')
    press(container, 'ArrowDown')
    fireEvent.keyDown(inputOf(container)!, { key: 'ArrowRight' })
    await settle()
    fireEvent.change(nameFieldOf(container)!, { target: { value: 'to do' } })
    fireEvent.keyDown(nameFieldOf(container)!, { key: 'Enter' })
    await settle()
    await respond({ status: 200, body: PREVIEW })
    fireEvent.click(buttonIn(dialogOf(container)!, 'Confirmar'))
    await settle()
    expect(calls.at(-1)!.url).toMatch(/\/property-ops$/)
    // Antes do 202, o usuário abre outra linha: o seletor fecha sem gravar, e a outra abre.
    focusOn(editableOf(container, 'summary'))
    await settle()
    expect(editorOf(container)).toBeNull()
    fireEvent.click(editableOf(container, 'summary'))
    await settle()
    const other = document.activeElement as HTMLElement
    expect(other.tagName).toBe('INPUT')
    expect(rowOf(container, 'summary').contains(other)).toBe(true)

    await respond({ status: 202, body: RUNNING })
    // A operação começou: a outra linha segue aberta, com o foco onde estava.
    expect(other.isConnected).toBe(true)
    expect(document.activeElement).toBe(other)
    expect(propertyCalls()).toHaveLength(0)
  })

  it('nome comprido no seletor: o chip corta numa linha só e, cortado, mostra o nome inteiro no title, com e sem gestão', async () => {
    // Sem os comentários: um `{` ou `}` dentro de um deles atrapalharia a busca das regras.
    const css = readFileSync(join(process.cwd(), 'app/vault-content.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const selector = '.vault-properties .vault-prop-option .vault-prop-chip'
    const at = css.indexOf(selector + ' {')
    expect(at).toBeGreaterThan(-1)
    expect(css.indexOf(selector + ' {', at + 1)).toBe(-1)
    const rule = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at))
    expect(rule).toMatch(/white-space: nowrap/)
    expect(rule).toMatch(/overflow: hidden/)
    expect(rule).toMatch(/text-overflow: ellipsis/)
    expect(rule).toMatch(/min-width: 0/)
    expect(rule).toMatch(/flex: 0 1 auto/)
    expect(rule).toMatch(/margin: 0/)

    const long = 'uma opção com um nome comprido demais para caber na linha do seletor'
    valuesReply = { status: 200, body: { values: ['todo', long] } }
    configReply = {
      status: 200,
      body: { ...OPTION_CONFIG, options: { status: [...OPTION_CONFIG.options.status, { name: long, declared: true }] } },
    }
    // O jsdom não mede: a largura do texto e a da caixa vêm daqui.
    const cut = (el: HTMLElement, overflow: boolean) => {
      Object.defineProperty(el, 'scrollWidth', { configurable: true, value: overflow ? 400 : 100 })
      Object.defineProperty(el, 'clientWidth', { configurable: true, value: 100 })
    }
    for (const managed of [false, true]) {
      const { container, unmount } = render(managed ? manageView([STATUS]) : view([STATUS]))
      await open(container, 'status')
      const row = optionByText(container, long)
      const chip = row.querySelector<HTMLElement>('.vault-prop-chip')!
      // O texto continua inteiro (o leitor de tela lê tudo); o corte é só do CSS.
      expect(chip.textContent).toBe(long)
      expect(moreOf(row) !== null).toBe(managed)
      // O nome inteiro vai para o `title` no hover, só quando o chip está cortado.
      expect(chip.hasAttribute('title')).toBe(false)
      cut(chip, true)
      fireEvent.mouseEnter(chip)
      expect(chip.title).toBe(long)
      const short = optionByText(container, 'todo').querySelector<HTMLElement>('.vault-prop-chip')!
      cut(short, false)
      fireEvent.mouseEnter(short)
      expect(short.hasAttribute('title')).toBe(false)
      // O "Criar": o chip do texto digitado corta igual, e o "Criar" fica fora dele.
      typeIn(container, long + ' nova')
      const create = optionByText(container, 'Criar ' + long + ' nova')
      const createChip = create.querySelector<HTMLElement>('.vault-prop-chip')!
      expect(createChip.textContent).toBe(long + ' nova')
      cut(createChip, true)
      fireEvent.mouseEnter(createChip)
      expect(createChip.title).toBe(long + ' nova')
      unmount()
    }
  })
})

// ─── quem gerencia as propriedades da base reordena as opções arrastando no seletor ──
describe('seleção única: reordenar as opções arrastando no seletor', () => {
  const MANAGE: PropertiesEditContext = { ...EDIT, base: BASE, manage: { base: BASE } }
  const manageView = (properties: PageProperty[]) => (
    <I18nProvider locale="pt-BR">
      <PropertiesBlock properties={properties} edit={MANAGE} />
    </I18nProvider>
  )
  // Com a configuração, as declaradas vêm na ordem dela, antes de zeta (só usada).
  const SHOWN = ['todo', 'doing', 'done', 'dropped', NFD, 'zeta']

  const menuOf = (el: HTMLElement) => el.querySelector<HTMLElement>('.vault-prop-menu')!
  const handleOf = (li: HTMLElement) => li.querySelector<HTMLElement>('.vault-prop-option-handle')
  const handles = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('.vault-prop-menu .vault-prop-option-handle'))
  const moreButtons = (el: HTMLElement) => Array.from(el.querySelectorAll('.vault-prop-menu .vault-prop-option-more'))
  const configPatches = () => calls.filter(c => c.url.endsWith('/property-config'))

  // O jsdom não mede: cada linha do seletor com 28 px, a partir do topo.
  function rowsOf28px() {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const list = this.closest('.vault-prop-menu')
      const i = list && this.matches('li') ? Array.from(list.children).indexOf(this) : -1
      const top = i < 0 ? 0 : i * 28
      const height = i < 0 ? 0 : 28
      return { top, bottom: top + height, left: 0, right: 300, width: 300, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect
    })
  }
  const down = (h: HTMLElement, y: number) =>
    fireEvent.pointerDown(h, { pointerId: 1, button: 0, pointerType: 'mouse', clientX: 5, clientY: y })
  const move = (h: HTMLElement, y: number) => fireEvent.pointerMove(h, { pointerId: 1, pointerType: 'mouse', clientX: 5, clientY: y })
  const up = (h: HTMLElement, y: number) => fireEvent.pointerUp(h, { pointerId: 1, pointerType: 'mouse', clientX: 5, clientY: y })

  beforeEach(() => {
    valuesReply = { status: 200, body: { values: [...SUGGESTIONS, NFD] } }
  })

  it('com o campo vazio, opções declaradas têm alça; valor fora da lista não tem', async () => {
    configReply = 'pending'
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    // Enquanto a configuração carrega, nenhuma alça.
    expect(handles(container)).toHaveLength(0)
    expect(menuOf(container).hasAttribute('data-reorder-list')).toBe(false)
    await respondConfig({ status: 200, body: OPTION_CONFIG })

    expect(menuOf(container).hasAttribute('data-reorder-list')).toBe(true)
    expect(optionTexts(container)).toEqual(SHOWN)
    // As cinco declaradas (a de grafia decomposta pela opção em NFC) têm alça, antes do chip; zeta,
    // só usada, não.
    expect(optionsOf(container).map(o => handleOf(o) !== null)).toEqual([true, true, true, true, true, false])
    expect(optionsOf(container).map(o => o.hasAttribute('data-reorder-id'))).toEqual([true, true, true, true, true, false])
    const row = optionByText(container, 'done')
    const handle = handleOf(row)!
    expect(row.firstElementChild).toBe(handle)
    // Só de ponteiro: fora da ordem do Tab e da árvore de acessibilidade (o teclado reordena no menu
    // da propriedade); o `title` é para o mouse.
    expect(handle.tabIndex).toBe(-1)
    expect(handle.getAttribute('aria-hidden')).toBe('true')
    expect(handle.title).toBe('Mover done')
    expect(handle.textContent).toBe('')
    expect(handle.hasAttribute('aria-disabled')).toBe(false)
  })

  it('sem gestão, nenhuma alça', async () => {
    const { container } = render(view([STATUS]))
    await open(container, 'status')
    expect(optionTexts(container)).toEqual([...SUGGESTIONS, NFD])
    expect(handles(container)).toHaveLength(0)
    expect(menuOf(container).hasAttribute('data-reorder-list')).toBe(false)
    expect(menuOf(container).querySelector('[data-reorder-id]')).toBeNull()
  })

  it('com texto digitado, nenhuma alça', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    expect(handles(container)).toHaveLength(5)
    typeIn(container, 'do')
    expect(optionTexts(container)).toEqual(['todo', 'doing', 'done', 'Criar do'])
    expect(handles(container)).toHaveLength(0)
    expect(menuOf(container).hasAttribute('data-reorder-list')).toBe(false)
    expect(menuOf(container).querySelector('[data-reorder-id]')).toBeNull()
    // O "…" continua.
    expect(moreButtons(container)).toHaveLength(3)
    typeIn(container, '')
    expect(handles(container)).toHaveLength(5)
  })

  it('com a configuração bloqueada (base órfã), nenhuma alça', async () => {
    configReply = { status: 200, body: { ...OPTION_CONFIG, orphan: true } }
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    expect(moreButtons(container)).toHaveLength(5)
    expect(handles(container)).toHaveLength(0)
    expect(menuOf(container).hasAttribute('data-reorder-list')).toBe(false)
  })

  it('com gestão, as opções declaradas não entram no limite de 50 sugestões; os valores soltos, sim', async () => {
    const names = Array.from({ length: 63 }, (_, i) => 'opt' + String(i).padStart(2, '0'))
    const loose = Array.from({ length: 55 }, (_, i) => 'solto' + String(i).padStart(2, '0'))
    configReply = { status: 200, body: { ...OPTION_CONFIG, options: { status: names.map(name => ({ name, declared: true })) } } }
    valuesReply = { status: 200, body: { values: [...loose, ...names] } }
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    expect(optionTexts(container).slice(0, 63)).toEqual(names)
    expect(optionsOf(container)).toHaveLength(63 + 50)
    expect(container.querySelector('.vault-prop-menu li.is-more')!.textContent).toBe('Mais 5: digite para filtrar')
  })

  it('com gestão, as declaradas seguem a ordem da configuração, que o índice pode não ter ainda; sem gestão, a do índice', async () => {
    const order = ['dropped', 'todo', NFC, 'doing', 'done']
    const status = order.map(name => OPTION_CONFIG.options.status.find(o => o.name === name)!)
    configReply = { status: 200, body: { ...OPTION_CONFIG, options: { status } } }
    const managed = render(manageView([STATUS]))
    await open(managed.container, 'status')
    expect(optionTexts(managed.container)).toEqual(['dropped', 'todo', NFD, 'doing', 'done', 'zeta'])
    managed.unmount()

    const plain = render(view([STATUS]))
    await open(plain.container, 'status')
    expect(optionTexts(plain.container)).toEqual([...SUGGESTIONS, NFD])
  })

  it('arrastar grava a ordem completa pela âncora', async () => {
    // `later` é opção da base, mas o índice do último build ainda não a tem: fica fora da lista à
    // mostra, e mantém o lugar.
    const status = [
      { name: 'todo', declared: true }, { name: 'later', declared: true }, ...OPTION_CONFIG.options.status.slice(1),
    ]
    configReply = { status: 200, body: { ...OPTION_CONFIG, options: { status } } }
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    expect(optionTexts(container)).toEqual(SHOWN)
    rowsOf28px()

    const full = status.map(o => o.name)
    const visible = ['todo', 'doing', 'done', 'dropped', NFC]
    // done (índice 2) solta entre todo e doing: fica logo depois de todo na ordem completa.
    const names = movedAmong(full, visible, 2, 1)
    expect(names).toEqual(['todo', 'done', 'later', 'doing', 'dropped', NFC])

    // done (meio em 70) sobe até 30: só todo (meio em 14) fica acima.
    const handle = handleOf(optionByText(container, 'done'))!
    down(handle, 70)
    move(handle, 30)
    expect(optionByText(container, 'done').classList.contains('is-drag-source')).toBe(true)
    expect(optionByText(container, 'doing').classList.contains('is-drop-before')).toBe(true)
    // A lista não se move durante o arrasto, e nada grava.
    expect(optionTexts(container)).toEqual(SHOWN)
    expect(calls).toHaveLength(0)
    up(handle, 30)
    await settle()

    expect(configPatches()).toHaveLength(1)
    expect(configPatches()[0]).toMatchObject({
      method: 'PATCH', body: { base: BASE, version: 'v1', change: { kind: 'order-options', key: 'status', names } },
    })
    // A ordem nova vale na hora.
    expect(optionTexts(container)).toEqual(['todo', 'done', 'doing', 'dropped', NFD, 'zeta'])
    expect(container.querySelector('.is-drag-source, .is-drop-before, .is-drop-after')).toBeNull()
    // Enquanto grava, as alças continuam montadas, mas escondidas e inertes: o clique que o navegador
    // dispara ao soltar cai na alça arrastada (pela captura do ponteiro), que segue na página e o
    // segura antes da linha, que escolheria o valor.
    expect(handles(container)).toHaveLength(5)
    expect(handles(container).map(h => h.getAttribute('aria-disabled'))).toEqual(Array(5).fill('true'))
    expect(handle.isConnected).toBe(true)
    fireEvent.click(handle)
    await settle()
    expect(calls.filter(c => c.url.endsWith('/properties'))).toHaveLength(0)
    expect(editorOf(container)).not.toBeNull()
    // Um pointerdown nela não arrasta nem grava.
    expect(down(handle, 42)).toBe(true)
    move(handle, 100)
    expect(container.querySelector('.is-drag-source, .is-drop-before, .is-drop-after')).toBeNull()
    up(handle, 100)
    await settle()
    expect(configPatches()).toHaveLength(1)
    // O seletor segue aberto, com o foco no campo, e o valor não foi gravado.
    expect(editorOf(container)).not.toBeNull()
    expect(document.activeElement).toBe(inputOf(container))

    const saved = names.map(n => status.find(o => o.name === n)!)
    await respond({ status: 200, body: { ...OPTION_CONFIG, version: 'v2', options: { status: saved } } })
    expect(optionTexts(container)).toEqual(['todo', 'done', 'doing', 'dropped', NFD, 'zeta'])
    expect(handles(container)).toHaveLength(5)
    expect(handles(container).some(h => h.hasAttribute('aria-disabled'))).toBe(false)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(calls.filter(c => c.url.endsWith('/properties'))).toHaveLength(0)
    expect(editorOf(container)).not.toBeNull()
  })

  it('soltar no mesmo lugar não grava nada', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    rowsOf28px()
    const handle = handleOf(optionByText(container, 'done'))!
    down(handle, 70)
    move(handle, 76)
    move(handle, 64)
    up(handle, 64)
    await settle()
    expect(calls).toHaveLength(0)
    expect(optionTexts(container)).toEqual(SHOWN)
  })

  it('a alça não tira o foco do campo, não fecha o seletor e não escolhe o valor', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    const handle = handleOf(optionByText(container, 'done'))!
    expect(document.activeElement).toBe(inputOf(container))
    // O pointerdown e o mousedown não levam o foco; o clique (sem arrasto) não chega à linha.
    expect(down(handle, 70)).toBe(false)
    expect(fireEvent.mouseDown(handle)).toBe(false)
    up(handle, 70)
    fireEvent.click(handle)
    await settle()
    expect(document.activeElement).toBe(inputOf(container))
    expect(editorOf(container)).not.toBeNull()
    expect(container.querySelector('.vault-prop-optedit')).toBeNull()
    expect(calls).toHaveLength(0)

    // Um navegador que dá o foco à alça no clique: ele volta ao campo, e o seletor segue aberto.
    focusOn(handle)
    await settle()
    expect(document.activeElement).toBe(inputOf(container))
    expect(editorOf(container)).not.toBeNull()
    expect(calls).toHaveLength(0)

    // A alça não trata tecla: o teclado reordena no menu da propriedade.
    for (const key of [' ', 'Enter', 'ArrowDown']) expect(fireEvent.keyDown(handle, { key })).toBe(true)
    expect(container.querySelector('.is-drag-source')).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('Esc no meio do arrasto cancela só o arrasto: o seletor fica aberto', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    rowsOf28px()
    const handle = handleOf(optionByText(container, 'done'))!
    down(handle, 70)
    move(handle, 30)
    expect(container.querySelector('.is-drag-source')).not.toBeNull()
    fireEvent.keyDown(inputOf(container)!, { key: 'Escape' })
    expect(container.querySelector('.is-drag-source')).toBeNull()
    expect(editorOf(container)).not.toBeNull()
    up(handle, 30)
    await settle()
    expect(calls).toHaveLength(0)
    expect(optionTexts(container)).toEqual(SHOWN)
    expect(editorOf(container)).not.toBeNull()
  })

  it('a ordem que não grava volta, o seletor diz por quê e a configuração é relida', async () => {
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    rowsOf28px()
    const handle = handleOf(optionByText(container, 'done'))!
    down(handle, 70)
    move(handle, 30)
    up(handle, 30)
    await settle()
    expect(optionTexts(container)).toEqual(['todo', 'done', 'doing', 'dropped', NFD, 'zeta'])
    const reads = configGets
    await respond({ status: 500, body: { error: 'falhou' } })
    expect(optionTexts(container)).toEqual(SHOWN)
    const alert = editorOf(container)!.querySelector('[role="alert"]')!
    expect(alert.textContent).toContain('A ordem nova das opções não foi gravada e foi desfeita')
    expect(configGets).toBe(reads + 1)
    expect(editorOf(container)).not.toBeNull()
    expect(handles(container)).toHaveLength(5)
    expect(handles(container).some(h => h.hasAttribute('aria-disabled'))).toBe(false)
  })

  it('a opção ativa acompanha uma ordem nova: a configuração que chega e o arrasto', async () => {
    const activeOption = (el: HTMLElement) => optionsOf(el).find(o => o.classList.contains('is-active'))
    configReply = 'pending'
    const { container } = render(manageView([STATUS]))
    await open(container, 'status')
    expect(optionTexts(container)).toEqual([...SUGGESTIONS, NFD])
    // zeta é a quinta do índice.
    for (let i = 0; i < 5; i++) press(container, 'ArrowDown')
    expect(activeOption(container)!.textContent).toBe('zeta')
    // A configuração põe a de grafia decomposta antes de zeta: zeta continua a ativa, agora a sexta.
    await respondConfig({ status: 200, body: OPTION_CONFIG })
    expect(optionTexts(container)).toEqual(SHOWN)
    expect(activeOption(container)!.textContent).toBe('zeta')
    expect(inputOf(container)!.getAttribute('aria-activedescendant')).toBe(activeOption(container)!.id)

    // Da sexta, a seta vai à primeira e depois a doing; done sobe para antes de doing.
    press(container, 'ArrowDown')
    press(container, 'ArrowDown')
    expect(activeOption(container)!.textContent).toBe('doing')
    rowsOf28px()
    const handle = handleOf(optionByText(container, 'done'))!
    down(handle, 70)
    move(handle, 30)
    up(handle, 30)
    await settle()
    expect(optionTexts(container)).toEqual(['todo', 'done', 'doing', 'dropped', NFD, 'zeta'])
    expect(activeOption(container)!.textContent).toBe('doing')
    // O Enter escolhe a ativa que está à vista.
    press(container, 'Enter')
    await settle()
    const valueCalls = calls.filter(c => c.url.endsWith('/properties'))
    expect(valueCalls).toHaveLength(1)
    expect(valueCalls[0].body).toMatchObject({ key: 'status', value: 'doing', expected: 'todo' })
  })

  it('a alça aparece no hover da linha e na opção ativa; no toque, sempre', () => {
    // Sem os comentários: um `{` ou `}` dentro de um deles atrapalharia a busca das regras.
    const css = readFileSync(join(process.cwd(), 'app/vault-content.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).toMatch(/\.vault-properties \.vault-prop-option \.vault-prop-option-handle \{[^}]*visibility: hidden/)
    const shown = (css.match(/([^{}]*)\{\s*visibility: visible;\s*\}/g) ?? []).join(' ')
    expect(shown).toContain('.vault-prop-option:hover .vault-prop-option-handle')
    expect(shown).toContain('.vault-prop-option.is-active .vault-prop-option-handle')
    expect(css).toMatch(
      /@media \(hover: none\) \{(?:[^{}]*\{[^{}]*\})*?\s*\.vault-properties \.vault-prop-option \.vault-prop-option-handle \{\s*visibility: visible;\s*\}/,
    )
    // Enquanto uma gravação corre, a alça fica montada e escondida, mesmo no hover, na ativa e no
    // toque: a regra vem depois das que a mostram (a do hover tem a mesma especificidade).
    const off = '.vault-properties .vault-prop-option .vault-prop-option-handle[aria-disabled="true"]'
    expect(css).toMatch(/\.vault-properties \.vault-prop-option \.vault-prop-option-handle\[aria-disabled="true"\] \{\s*visibility: hidden;\s*\}/)
    expect(css.indexOf(off)).toBeGreaterThan(css.indexOf('.vault-prop-option:hover .vault-prop-option-handle'))
    expect(css.indexOf(off)).toBeGreaterThan(css.indexOf('.vault-prop-option.is-drag-source .vault-prop-option-handle'))
    // Durante o arrasto, a linha arrastada fica apagada e uma barra mostra onde ela entra.
    expect(css).toMatch(/\.vault-properties \.vault-prop-option\.is-drag-source \{[^}]*opacity/)
    expect(css).toMatch(/\.vault-properties \.vault-prop-option\.is-drop-before \{[^}]*box-shadow/)
    expect(css).toMatch(/\.vault-properties \.vault-prop-option\.is-drop-after \{[^}]*box-shadow/)
  })
})
