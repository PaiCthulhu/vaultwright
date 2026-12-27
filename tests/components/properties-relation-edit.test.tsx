// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, cleanup, act, fireEvent } from '@testing-library/react'

// O I18nProvider de verdade usa o router (para o refresh ao trocar de idioma).
const router = { push: vi.fn(), refresh: vi.fn() }
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }))

import { I18nProvider } from '@/components/i18n/I18nProvider'
import { PropertiesBlock, type PropertiesEditContext } from '@/components/viewer/PropertiesBlock'
import type { PageProperty, RelationCandidate, RelationEntry } from '@/builder/types'
import { toPageProperty, type PropertyRenderContext } from '@/builder/plugins/properties'
import { LinkResolver } from '@/builder/link-resolver'
import { EMPTY_PROPERTY_CONFIG } from '@/builder/property-types'

const EDIT: PropertiesEditContext = { slug: 'my-vault', pagePath: 'Notes/My Note' }

const resolver = new LinkResolver([{ absolutePath: '/v/Notes/Other.md', relativePath: 'Notes/Other', title: 'Other' }])
const CTX: PropertyRenderContext = {
  renderWikilinks: s => resolver.replaceWikilinksEscaped(s, 'my-vault'),
  resolveImage: p => '/vault-assets/my-vault/' + p,
  config: { ...EMPTY_PROPERTY_CONFIG, relation: new Map([['related', 'Games']]) },
}
const relationRow = (value: unknown): PageProperty => toPageProperty('related', value, CTX)

const cand = (link: string, label: string, path: string): RelationCandidate => ({ link, label, path })
const BASE: RelationCandidate[] = [
  cand('[[Alpha]]', 'Alpha', 'Games/Alpha'),
  cand('[[Beta]]', 'Beta', 'Games/Beta'),
  cand('[[Games/Sub/Delta]]', 'Delta', 'Games/Sub/Delta'),
]

const view = (properties: PageProperty[]) => (
  <I18nProvider locale="pt-BR">
    <PropertiesBlock properties={properties} edit={EDIT} />
  </I18nProvider>
)

type Call = { url: string; method: string; body: Record<string, unknown> }
type Reply = { status: number; body: unknown }
let calls: Call[] = []
let valuesReply: Reply = { status: 200, body: { values: [] } }

const response = ({ status, body }: Reply) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function setRelation(candidates: RelationCandidate[], resolved: Record<string, string> = {}) {
  const relation: RelationEntry = { candidates, resolved }
  valuesReply = { status: 200, body: { values: candidates.map(c => c.link), relation } }
}

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    if (url.includes('/property-values?key=')) return Promise.resolve(response(valuesReply))
    calls.push({ url, method: String(init.method), body: JSON.parse(String(init.body)) })
    return new Promise<Response>(() => {})
  }))
}

const settle = () => act(async () => {
  for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0))
})

const rowOf = (el: HTMLElement) => el.querySelector<HTMLElement>('.vault-prop')!
const editorOf = (el: HTMLElement) => el.querySelector<HTMLElement>('.vault-prop-multiselect')!
const inputOf = (el: HTMLElement) => el.querySelector<HTMLInputElement>('input.vault-prop-list-input')!
const optionsOf = (el: HTMLElement) =>
  Array.from(el.querySelectorAll<HTMLElement>('.vault-prop-menu li[role="option"]:not([aria-disabled])'))
const optionTexts = (el: HTMLElement) => optionsOf(el).map(o => o.textContent)
// Os itens escolhidos, chip ou título de nota: o texto mostrado (sem o ×).
const editorChips = (el: HTMLElement) =>
  Array.from(editorOf(el).querySelectorAll(':scope > .vault-prop-chip, :scope > .vault-prop-note'))
    .map(c => c.firstChild!.textContent)
const removeLabels = (el: HTMLElement) =>
  Array.from(editorOf(el).querySelectorAll('button.vault-prop-chip-remove')).map(b => b.getAttribute('aria-label'))

async function open(el: HTMLElement) {
  fireEvent.click(rowOf(el).querySelector<HTMLElement>('.vault-prop-editable')!)
  await settle()
}
const typeIn = (el: HTMLElement, text: string) => { fireEvent.change(inputOf(el), { target: { value: text } }) }
const press = (el: HTMLElement, key: string) => { fireEvent.keyDown(inputOf(el), { key }) }
const clickOption = (el: HTMLElement, text: string) => {
  fireEvent.click(optionsOf(el).find(o => o.textContent === text)!)
}

beforeEach(() => {
  calls = []
  setRelation(BASE)
  stubFetch()
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('editor de relação', () => {
  it('lista os nomes em ordem e não mostra o candidato já escolhido por outra grafia', async () => {
    setRelation(BASE, { '[[alpha|A]]': 'Games/Alpha' })
    const { container } = render(view([relationRow(['[[alpha|A]]'])]))
    expect(relationRow([]).relation).toBe(true)
    await open(container)
    expect(optionTexts(container)).toEqual(['Beta', 'Games/Sub/Delta'])
  })

  it('com 60 candidatos: 50 opções e "Mais 10"; filtrar acha a nota', async () => {
    const many = Array.from({ length: 60 }, (_, i) => {
      const n = 'Nota ' + String(i).padStart(2, '0')
      return cand(`[[${n}]]`, n, 'Games/' + n)
    })
    setRelation(many)
    const { container } = render(view([relationRow([])]))
    await open(container)
    expect(optionsOf(container)).toHaveLength(50)
    expect(container.querySelector('.vault-prop-option.is-more')!.textContent).toBe('Mais 10: digite para filtrar')
    typeIn(container, 'nota 57')
    expect(optionTexts(container)).toEqual(['Nota 57'])
  })

  it('clicar um candidato e Enter no campo vazio grava o link; a ambígua grava o caminho', async () => {
    const { container } = render(view([relationRow([])]))
    await open(container)
    clickOption(container, 'Beta')
    clickOption(container, 'Games/Sub/Delta')
    expect(editorChips(container)).toEqual(['Beta', 'Games/Sub/Delta'])
    press(container, 'Enter')
    expect(calls).toHaveLength(1)
    const value = calls[0].body.value as string[]
    expect(value[0]).toBe('[[Beta]]')
    expect(value.at(-1)).toBe('[[Games/Sub/Delta]]')
  })

  it('digitar um nome novo mostra "Criar nota X"; escolher e Enter grava [[X]]', async () => {
    const { container } = render(view([relationRow([])]))
    await open(container)
    typeIn(container, 'Nova')
    expect(optionTexts(container)).toEqual(['Criar nota Nova'])
    clickOption(container, 'Criar nota Nova')
    expect(editorChips(container)).toEqual(['Nova'])
    press(container, 'Enter')
    expect(calls[0].body.value).toEqual(['[[Nova]]'])
  })

  it('nome inválido não oferece criar, e Enter não adiciona nada', async () => {
    const { container } = render(view([relationRow([])]))
    await open(container)
    typeIn(container, 'Foo|bar')
    expect(optionTexts(container)).toEqual([])
    typeIn(container, 'a#b')
    expect(optionTexts(container)).toEqual([])
    press(container, 'Enter')
    expect(editorChips(container)).toEqual([])
    expect(inputOf(container).value).toBe('a#b')
  })

  it('Enter no nome de uma nota já escolhida limpa o campo; nome inválido deixa o texto', async () => {
    setRelation(BASE, { '[[Games/Alpha|A]]': 'Games/Alpha' })
    const { container } = render(view([relationRow(['[[Games/Alpha|A]]'])]))
    await open(container)
    typeIn(container, 'Alpha')
    press(container, 'Enter')
    expect(editorChips(container)).toEqual(['A'])
    expect(inputOf(container).value).toBe('')
    typeIn(container, 'a#b')
    press(container, 'Enter')
    expect(editorChips(container)).toEqual(['A'])
    expect(inputOf(container).value).toBe('a#b')
  })

  it('item fora da pasta aparece pelo nome e não é sugerido', async () => {
    setRelation([...BASE, cand('[[Outside]]', 'Outside', 'Elsewhere/Outside')])
    const { container } = render(view([relationRow(['[[Outside]]'])]))
    await open(container)
    expect(editorChips(container)).toEqual(['Outside'])
    expect(optionTexts(container)).toEqual(['Alpha', 'Beta', 'Games/Sub/Delta'])
  })

  it('dois chips de mesmo nome têm × diferentes, ambos com "Remover Alpha"', async () => {
    const { container } = render(view([relationRow(['[[Alpha]]', '[[Games/Alpha|Alpha]]'])]))
    await open(container)
    const labels = removeLabels(container)
    expect(labels[0]).not.toBe(labels[1])
    for (const l of labels) expect(l!.startsWith('Remover Alpha')).toBe(true)
  })

  it('GET 500: sem sugestões e com "Criar nota X"', async () => {
    valuesReply = { status: 500, body: { error: 'x' } }
    const { container } = render(view([relationRow([])]))
    await open(container)
    expect(optionTexts(container)).toEqual([])
    typeIn(container, 'X')
    expect(optionTexts(container)).toEqual(['Criar nota X'])
  })
})

describe('relação: a nota aparece como título, sem chip', () => {
  const readView = (properties: PageProperty[]) => (
    <I18nProvider locale="pt-BR">
      <PropertiesBlock properties={properties} />
    </I18nProvider>
  )
  const itemsOf = (el: HTMLElement) => Array.from(editorOf(el).querySelectorAll<HTMLElement>(':scope > span'))

  it('na leitura, a nota é um link sem chip e o alias sai literal; o texto solto é chip', () => {
    const { container } = render(readView([relationRow(['[[Other]]', '[[Missing|a & <b>]]', 'solto'])]))
    const val = container.querySelector<HTMLElement>('.vault-prop-val')!
    const notes = Array.from(val.querySelectorAll(':scope > .vault-prop-note'))
    expect(notes.map(n => n.textContent)).toEqual(['Other', 'a & <b>'])
    expect(notes[0].querySelector('a')!.getAttribute('href')).toBe('/vault/my-vault/Notes/Other')
    expect(notes[1].querySelector('.vault-dead-link')).not.toBeNull()
    expect(Array.from(val.querySelectorAll('.vault-prop-chip')).map(c => c.textContent)).toEqual(['solto'])
  })

  it('o nome acessível do valor separa os títulos por vírgula', () => {
    const { container } = render(view([relationRow(['[[Other]]', '[[Missing]]', 'solto'])]))
    expect(rowOf(container).querySelector('.vault-prop-editable')!.getAttribute('aria-label'))
      .toBe('Editar related: Other, Missing, solto')
  })

  it('no editor, a nota escolhida é título com o ×; o texto solto continua chip', async () => {
    const { container } = render(view([relationRow(['[[Alpha]]', 'solto', '[[Outside]]'])]))
    await open(container)
    const items = itemsOf(container)
    expect(items.map(i => i.className)).toEqual(['vault-prop-note', 'vault-prop-chip', 'vault-prop-note'])
    expect(items[0].querySelector('.vault-prop-note-title')!.textContent).toBe('Alpha')
    expect(items[0].hasAttribute('data-color')).toBe(false)
    expect(items[2].hasAttribute('data-color')).toBe(false)
    expect(items[1].getAttribute('data-color')).not.toBeNull()
    expect(removeLabels(container)).toEqual(['Remover Alpha', 'Remover solto', 'Remover Outside'])
  })

  it('o × do título repetido mantém o "Remover {value} ({path})"', async () => {
    const { container } = render(view([relationRow(['[[Alpha]]', '[[Games/Alpha|Alpha]]'])]))
    await open(container)
    expect(itemsOf(container).every(i => i.className === 'vault-prop-note')).toBe(true)
    expect(removeLabels(container)).toEqual(['Remover Alpha (Games/Alpha)', 'Remover Alpha ([[Games/Alpha|Alpha]])'])
  })

  it('as opções do menu são títulos, e a ativa destaca a linha', async () => {
    const { container } = render(view([relationRow([])]))
    await open(container)
    const opts = optionsOf(container)
    expect(opts).toHaveLength(3)
    for (const o of opts) {
      expect(o.querySelector('.vault-prop-chip')).toBeNull()
      expect(o.querySelector(':scope > .vault-prop-note > .vault-prop-note-title')).not.toBeNull()
    }
    press(container, 'ArrowDown')
    expect(optionsOf(container)[0].classList.contains('is-active')).toBe(true)
  })

  it('"Criar nota {name}" mostra o nome como título', async () => {
    const { container } = render(view([relationRow([])]))
    await open(container)
    typeIn(container, 'Nova')
    const [create] = optionsOf(container)
    expect(create.textContent).toBe('Criar nota Nova')
    expect(create.querySelector('.vault-prop-chip')).toBeNull()
    expect(create.querySelector('.vault-prop-note > .vault-prop-note-title')!.textContent).toBe('Nova')
  })

  it('a linha provisória depois de salvar já mostra o título, sem chip', async () => {
    const { container } = render(view([relationRow(['solto'])]))
    await open(container)
    clickOption(container, 'Beta')
    press(container, 'Enter')
    expect(calls).toHaveLength(1)
    const val = rowOf(container).querySelector<HTMLElement>('.vault-prop-val')!
    expect(Array.from(val.querySelectorAll('.vault-prop-note')).map(n => n.textContent)).toEqual(['Beta'])
    expect(Array.from(val.querySelectorAll('.vault-prop-chip')).map(n => n.textContent)).toEqual(['solto'])
  })

  it('lista comum (sem relation) com wikilink: chip no editor, no menu e no "Criar", como antes', async () => {
    const plainCtx: PropertyRenderContext = { ...CTX, config: EMPTY_PROPERTY_CONFIG }
    valuesReply = { status: 200, body: { values: ['[[Alpha]]', '[[Beta]]'] } }
    const { container } = render(view([toPageProperty('related', ['[[Other]]'], plainCtx)]))
    expect(container.querySelector('.vault-prop-note')).toBeNull()
    await open(container)
    expect(itemsOf(container).map(i => i.className)).toEqual(['vault-prop-chip'])
    for (const o of optionsOf(container)) expect(o.querySelector(':scope > .vault-prop-chip')).not.toBeNull()
    typeIn(container, '[[Nova]]')
    const create = optionsOf(container).at(-1)!
    expect(create.querySelector('.vault-prop-chip')!.textContent).toBe('[[Nova]]')
    expect(container.querySelector('.vault-prop-note')).toBeNull()
  })
})

describe('relação: criar a nota pelo seletor', () => {
  const NOTE: PropertiesEditContext = { ...EDIT, canCreateNotes: true }
  const place = (folder: string, ask: string[] = []) => ({ folder, fill: [], ask })
  const editView = (properties: PageProperty[], edit: PropertiesEditContext = NOTE) => (
    <I18nProvider locale="pt-BR">
      <PropertiesBlock properties={properties} edit={edit} />
      <input data-testid="outside" />
    </I18nProvider>
  )

  // As respostas do PATCH, na ordem; sem mais nenhuma, o pedido fica no ar.
  let replies: Reply[] = []
  function setTarget(extra: Partial<RelationEntry>) {
    const relation: RelationEntry = { candidates: BASE, resolved: {}, outside: [], places: [place('Games')], ...extra }
    valuesReply = { status: 200, body: { values: [], relation } }
  }
  beforeEach(() => {
    replies = []
    setTarget({})
    vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
      if (url.includes('/property-values?key=')) return Promise.resolve(response(valuesReply))
      calls.push({ url, method: String(init.method), body: JSON.parse(String(init.body)) })
      const reply = replies.shift()
      return reply ? Promise.resolve(response(reply)) : new Promise<Response>(() => {})
    }))
  })

  const exists: Reply = { status: 409, body: { error: 'x', code: 'create-exists' } }
  const limited = (value: unknown): PageProperty => ({ ...relationRow(value), limit: 1 })
  const errorOf = (el: HTMLElement) => el.querySelector('.vault-prop-error')?.textContent ?? null
  const reasonOf = (el: HTMLElement) => el.querySelector('.vault-prop-reason')?.textContent ?? null
  const chips = (el: HTMLElement) => editorChips(el)
  async function start(row = relationRow([]), edit?: PropertiesEditContext) {
    const { container, getByTestId } = render(editView([row], edit))
    await open(container)
    return { container, outside: getByTestId('outside') }
  }
  async function addNova(container: HTMLElement) {
    typeIn(container, 'Nova')
    clickOption(container, 'Criar nota Nova')
  }

  it('um lugar: uma linha; salvar manda value e create num PATCH só', async () => {
    const { container } = await start()
    typeIn(container, 'Nova')
    expect(optionTexts(container)).toEqual(['Criar nota Nova'])
    press(container, 'Enter')
    expect(chips(container)).toEqual(['Nova'])
    expect(calls).toHaveLength(0)
    press(container, 'Enter')
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toMatchObject({ value: ['[[Nova]]'], create: [{ item: '[[Nova]]', folder: 'Games' }] })
  })

  it('dois lugares: duas linhas; o Enter sem opção ativa não cria, e a seta escolhe', async () => {
    setTarget({ places: [place('Mundo/Cidades'), place('/')] })
    const { container } = await start()
    typeIn(container, 'Nova')
    expect(optionTexts(container)).toEqual(['Criar Nova em Cidades', 'Criar Nova na raiz do vault'])
    press(container, 'Enter')
    expect(chips(container)).toEqual([])
    expect(inputOf(container).value).toBe('Nova')
    press(container, 'ArrowDown')
    press(container, 'ArrowDown')
    expect(inputOf(container).getAttribute('aria-activedescendant')).toBe(optionsOf(container)[1].id)
    press(container, 'Enter')
    press(container, 'Enter')
    expect(calls[0].body.create).toEqual([{ item: '[[Nova]]', folder: '/' }])
  })

  it('ask: a linha avisa, e o aviso faz parte do nome acessível', async () => {
    setTarget({ places: [place('Games', ['Tipo', 'Escala'])] })
    const { container } = await start()
    typeIn(container, 'Nova')
    const [create] = optionsOf(container)
    expect(create.querySelector('.vault-prop-option-hint')!.textContent).toBe('fica fora da base até preencher Tipo, Escala')
    expect(create.getAttribute('aria-label')).toBe('Criar nota Nova, fica fora da base até preencher Tipo, Escala')
  })

  it('Esc não chama a API', async () => {
    const { container } = await start()
    await addNova(container)
    press(container, 'Escape')
    await settle()
    expect(calls).toHaveLength(0)
    expect(editorOf(container)).toBeNull()
  })

  it('o × no item provisório tira o create dele', async () => {
    const { container } = await start()
    await addNova(container)
    typeIn(container, 'Outra')
    clickOption(container, 'Criar nota Outra')
    fireEvent.click(editorOf(container).querySelector('button.vault-prop-chip-remove')!)
    press(container, 'Enter')
    expect(calls[0].body).toMatchObject({ value: ['[[Outra]]'], create: [{ item: '[[Outra]]', folder: 'Games' }] })
  })

  it('sair do campo salva com o create', async () => {
    const { container, outside } = await start()
    await addNova(container)
    act(() => outside.focus())
    expect(calls).toHaveLength(1)
    expect(calls[0].body.create).toHaveLength(1)
  })

  it('refazer como nota um link morto que já estava no valor também salva', async () => {
    const { container, outside } = await start(relationRow(['[[Nova]]']))
    press(container, 'Backspace')
    await addNova(container)
    act(() => outside.focus())
    expect(calls[0].body).toMatchObject({ value: ['[[Nova]]'], create: [{ item: '[[Nova]]', folder: 'Games' }] })
  })

  it('sem canCreateNotes: uma linha, mesmo com dois lugares, e PATCH sem create', async () => {
    setTarget({ places: [place('A', ['Tipo']), place('B')] })
    const { container } = await start(relationRow([]), EDIT)
    typeIn(container, 'Nova')
    expect(optionTexts(container)).toEqual(['Criar nota Nova'])
    press(container, 'Enter')
    press(container, 'Enter')
    expect(calls[0].body.value).toEqual(['[[Nova]]'])
    expect(calls[0].body).not.toHaveProperty('create')
  })

  it('outside de nome igual aparece no lugar do Criar e grava o link', async () => {
    setTarget({ outside: [{ link: '[[Lost]]', label: 'Lost', path: 'Games/Lost', ask: ['Tipo'] }] })
    const { container } = await start()
    expect(optionTexts(container)).not.toContain('Lost')
    typeIn(container, 'lost')
    const [only, ...rest] = optionsOf(container)
    expect(rest).toEqual([])
    expect(only.getAttribute('aria-label')).toBe('Lost, já existe, fora da base: falta Tipo')
    fireEvent.click(only)
    press(container, 'Enter')
    expect(calls[0].body.value).toEqual(['[[Lost]]'])
    expect(calls[0].body).not.toHaveProperty('create')
  })

  it('problem mostra o motivo e não oferece Criar', async () => {
    setTarget({ candidates: [], places: [], problem: 'missing-target' })
    const { container } = await start()
    expect(reasonOf(container)).toContain('não existe')
    typeIn(container, 'Nova')
    expect(optionsOf(container)).toEqual([])
    expect(inputOf(container).getAttribute('aria-describedby')).toBe(container.querySelector('.vault-prop-reason')!.id)
    press(container, 'Enter')
    expect(inputOf(container).value).toBe('Nova')
  })

  it('a busca das notas falhou: diz que não dá para criar agora', async () => {
    valuesReply = { status: 500, body: { error: 'x' } }
    const { container } = await start()
    expect(reasonOf(container)).toBeNull()
    typeIn(container, 'Nova')
    expect(optionsOf(container)).toEqual([])
    expect(reasonOf(container)).toContain('não carregou')
  })

  it('até 20 notas novas por vez', async () => {
    const { container } = await start()
    for (let i = 0; i < 20; i++) {
      typeIn(container, 'Nova ' + i)
      press(container, 'Enter')
    }
    typeIn(container, 'Nova 20')
    expect(optionsOf(container)).toEqual([])
    expect(reasonOf(container)).toContain('20')
    typeIn(container, '')
    press(container, 'Enter')
    expect(calls[0].body.create).toHaveLength(20)
  })

  it('limite 1: escolher ou criar troca o item, e o create do trocado sai', async () => {
    const { container } = await start(limited(['[[Alpha]]']))
    await addNova(container)
    expect(chips(container)).toEqual(['Nova'])
    clickOption(container, 'Beta')
    expect(chips(container)).toEqual(['Beta'])
    press(container, 'Enter')
    expect(calls[0].body.value).toEqual(['[[Beta]]'])
    expect(calls[0].body).not.toHaveProperty('create')
  })

  it('create-exists: o erro aparece no editor, que volta com os itens, o texto e o foco', async () => {
    replies = [{ status: 409, body: { error: 'x', code: 'create-exists' } }]
    const { container } = await start(relationRow(['[[Alpha]]']))
    await addNova(container)
    press(container, 'Enter')
    await settle()
    expect(errorOf(container)).toBe('Já existe uma nota com esse nome.')
    expect(editorOf(container).contains(container.querySelector('.vault-prop-error'))).toBe(true)
    expect(chips(container)).toEqual(['Alpha', 'Nova'])
    expect(document.activeElement).toBe(inputOf(container))
    // Salvar de novo refaz o mesmo pedido, contra o mesmo valor de antes.
    press(container, 'Enter')
    expect(calls[1].body).toEqual(calls[0].body)
  })

  it('o texto que ficou no campo volta com o erro, e o foco de quem saiu fica onde está', async () => {
    replies = [{ status: 409, body: { error: 'x', code: 'create-exists' } }]
    const { container, outside } = await start()
    await addNova(container)
    typeIn(container, 'mais')
    act(() => outside.focus())
    await settle()
    expect(chips(container)).toEqual(['Nova'])
    expect(inputOf(container).value).toBe('mais')
    expect(document.activeElement).toBe(outside)
  })

  it('Esc depois do erro desiste: fecha, e o aviso some', async () => {
    replies = [{ status: 409, body: { error: 'x', code: 'create-exists' } }]
    const { container } = await start(relationRow(['[[Alpha]]']))
    await addNova(container)
    press(container, 'Enter')
    await settle()
    press(container, 'Escape')
    expect(editorOf(container)).toBeNull()
    expect(errorOf(container)).toBeNull()
    await open(container)
    expect(chips(container)).toEqual(['Alpha'])
    expect(calls).toHaveLength(1)
  })

  it('depois do erro, tirar a nota e dar Enter fecha sem pedido e sem aviso', async () => {
    replies = [{ status: 409, body: { error: 'x', code: 'create-exists' } }]
    const { container } = await start(relationRow(['[[Alpha]]']))
    await addNova(container)
    press(container, 'Enter')
    await settle()
    press(container, 'Backspace')
    expect(errorOf(container)).toBeNull()
    press(container, 'Enter')
    expect(editorOf(container)).toBeNull()
    expect(errorOf(container)).toBeNull()
    expect(calls).toHaveLength(1)
  })

  it('com outro editor aberto, o erro não o fecha, e a escolha volta ao reabrir a linha', async () => {
    let fail!: (r: Response) => void
    vi.stubGlobal('fetch', vi.fn((url: string) => url.includes('/property-values?key=')
      ? Promise.resolve(response(valuesReply)) : new Promise<Response>(r => { fail = r })))
    const { container } = render(editView([relationRow([]), { key: 'nota', type: 'text', value: 'x', html: 'x' }]))
    await open(container)
    await addNova(container)
    press(container, 'Enter')
    fireEvent.click(container.querySelectorAll<HTMLElement>('.vault-prop')[1].querySelector('.vault-prop-editable')!)
    fail(response({ status: 409, body: { error: 'x', code: 'create-exists' } }))
    await settle()
    expect(container.querySelector('input[type="text"].vault-prop-input:not(.vault-prop-list-input)')).not.toBeNull()
    expect(editorOf(container)).toBeNull()
    expect(errorOf(container)).toBe('Já existe uma nota com esse nome.')
    await open(container)
    expect(chips(container)).toEqual(['Nova'])
  })

  it('leftover mostra qual nota ficou', async () => {
    replies = [{ status: 500, body: { error: 'x', leftover: ['Games/Nova'] } }]
    const { container } = await start()
    await addNova(container)
    press(container, 'Enter')
    await settle()
    expect(errorOf(container)).toContain('Games/Nova')
  })

  it('conflito: junta o valor do disco com a escolha; o que o disco já cita não nasce outra vez', async () => {
    replies = [{ status: 409, body: { error: 'x', property: relationRow(['[[Alpha]]', '[[Beta]]']) } }]
    const { container } = await start(relationRow(['[[Alpha]]']))
    await addNova(container)
    press(container, 'Enter')
    await settle()
    expect(chips(container)).toEqual(['Alpha', 'Beta', 'Nova'])
    replies = [{ status: 409, body: { error: 'x', property: relationRow(['[[Alpha]]', '[[Beta]]', '[[Games/Nova]]']) } }]
    press(container, 'Enter')
    expect(calls[1].body).toMatchObject({ expected: ['[[Alpha]]', '[[Beta]]'] })
    await settle()
    expect(editorOf(container)).toBeNull()
  })

  it('o valor gravado é o da resposta, não o pedido', async () => {
    replies = [{ status: 200, body: { property: relationRow(['[[Games/Nova]]']), created: ['Games/Nova'] } }]
    const { container } = await start()
    await addNova(container)
    press(container, 'Enter')
    await settle()
    await open(container)
    press(container, 'Backspace')
    press(container, 'Enter')
    expect(calls[1].body).toMatchObject({ value: [], expected: ['[[Games/Nova]]'] })
  })

  it('limite 1 e o disco mudou: a linha do disco com o aviso, sem editor e sem segundo pedido', async () => {
    replies = [{ status: 409, body: { error: 'x', property: limited(['[[Beta]]']) } }]
    const { container, outside } = await start(limited(['[[Alpha]]']))
    await addNova(container)
    press(container, 'Enter')
    await settle()
    expect(editorOf(container)).toBeNull()
    expect(rowOf(container).querySelector('.vault-prop-editable')!.textContent).toBe('Beta')
    expect(errorOf(container)).toContain('mudado em outro lugar')
    act(() => outside.focus())
    await open(container)
    expect(chips(container)).toEqual(['Beta'])
    expect(calls).toHaveLength(1)
  })

  it('sair sem mudar nada desde o erro não reenvia: fecha, e o erro fica na linha', async () => {
    replies = [exists]
    const { container, outside } = await start(relationRow(['[[Alpha]]']))
    await addNova(container)
    press(container, 'Enter')
    await settle()
    // Só digitar não muda o pedido.
    typeIn(container, 'x')
    act(() => outside.focus())
    await settle()
    expect(calls).toHaveLength(1)
    expect(editorOf(container)).toBeNull()
    expect(rowOf(container).querySelector('.vault-prop-editable')!.textContent).toBe('Alpha')
    expect(errorOf(container)).toBe('Já existe uma nota com esse nome.')
    expect(document.activeElement).toBe(outside)
    await open(container)
    expect(chips(container)).toEqual(['Alpha'])
  })

  it('abrir o menu da propriedade não tira o erro de quem ainda tem o rascunho', async () => {
    let fail!: (r: Response) => void
    vi.stubGlobal('fetch', vi.fn((url: string) => url.includes('/property-values?key=')
      ? Promise.resolve(response(valuesReply)) : new Promise<Response>(r => { fail = r })))
    const base = 'Notes/My Base.base'
    const { container } = render(editView(
      [relationRow([]), { key: 'nota', type: 'text', value: 'x', html: 'x' }], { ...NOTE, base, manage: { base } }))
    await open(container)
    await addNova(container)
    press(container, 'Enter')
    // Com outro editor aberto, a falha não reabre este: o rascunho espera na linha.
    fireEvent.click(container.querySelectorAll<HTMLElement>('.vault-prop')[1].querySelector('.vault-prop-editable')!)
    fail(response({ status: 409, body: { error: 'x', code: 'create-exists' } }))
    await settle()
    fireEvent.click(rowOf(container).querySelector('.vault-prop-keybtn')!)
    await settle()
    expect(container.querySelector('.vault-prop-keymenu')).not.toBeNull()
    expect(errorOf(container)).toBe('Já existe uma nota com esse nome.')
  })

  it('sair depois de mudar algo desde o erro salva', async () => {
    replies = [exists]
    const { container, outside } = await start()
    await addNova(container)
    press(container, 'Enter')
    await settle()
    clickOption(container, 'Beta')
    act(() => outside.focus())
    expect(calls).toHaveLength(2)
    expect(calls[1].body.value).toEqual(['[[Nova]]', '[[Beta]]'])
  })

  it('reaberto sem o foco, o menu fica fechado; clicar na caixa leva o foco ao campo e o abre', async () => {
    replies = [exists]
    const { container, outside } = await start()
    await addNova(container)
    act(() => outside.focus())
    await settle()
    expect(container.querySelector('.vault-prop-menu')).toBeNull()
    expect(inputOf(container).getAttribute('aria-expanded')).toBe('false')
    fireEvent.mouseDown(editorOf(container))
    expect(document.activeElement).toBe(inputOf(container))
    expect(container.querySelector('.vault-prop-menu')).not.toBeNull()
    act(() => outside.focus())
    expect(editorOf(container)).toBeNull()
    expect(calls).toHaveLength(1)
  })

  it('link morto refeito como nota: a linha da resposta vale até chegar outro properties', async () => {
    const dead = relationRow(['[[Nova]]'])
    const alive = (href: string) => ({ ...dead, html: `<span class="vault-prop-note"><a href="${href}">Nova</a></span>` })
    replies = [{ status: 200, body: { property: alive('/a'), created: ['Games/Nova'] } }]
    const { container, rerender } = render(editView([dead]))
    await open(container)
    press(container, 'Backspace')
    await addNova(container)
    press(container, 'Enter')
    await settle()
    const href = () => rowOf(container).querySelector('.vault-prop-editable a')?.getAttribute('href')
    expect(href()).toBe('/a')
    rerender(editView([alive('/b')]))
    expect(href()).toBe('/b')
  })

  it('a linha da nota criada não volta sobre um properties novo quando a gravação seguinte falha', async () => {
    const dead = relationRow(['[[Nova]]'])
    const alive = (href: string) => ({ ...dead, html: `<span class="vault-prop-note"><a href="${href}">Nova</a></span>` })
    replies = [{ status: 200, body: { property: alive('/a'), created: ['Games/Nova'] } }]
    const { container, rerender } = render(editView([dead]))
    await open(container)
    press(container, 'Backspace')
    await addNova(container)
    press(container, 'Enter')
    await settle()
    let fail!: (r: Response) => void
    vi.stubGlobal('fetch', vi.fn((url: string) => url.includes('/property-values?key=')
      ? Promise.resolve(response(valuesReply)) : new Promise<Response>(r => { fail = r })))
    await open(container)
    clickOption(container, 'Beta')
    press(container, 'Enter')
    rerender(editView([alive('/b')]))
    fail(response({ status: 500, body: { error: 'x' } }))
    await settle()
    expect(errorOf(container)).not.toBeNull()
    expect(rowOf(container).querySelector('.vault-prop-editable a')!.getAttribute('href')).toBe('/b')
  })

  it('"São" com "Sao" escolhido: o Enter deixa o texto, que o menu oferece criar', async () => {
    const { container } = await start()
    typeIn(container, 'Sao')
    press(container, 'Enter')
    typeIn(container, 'São')
    expect(optionTexts(container)).toEqual(['Criar nota São'])
    press(container, 'Enter')
    expect(inputOf(container).value).toBe('São')
    expect(chips(container)).toEqual(['Sao'])
  })

  it('o erro diz de qual nota é', async () => {
    replies = [{ status: 409, body: { error: 'x', code: 'create-exists', item: '[[Outra]]' } }]
    const { container } = await start()
    await addNova(container)
    typeIn(container, 'Outra')
    press(container, 'Enter')
    press(container, 'Enter')
    await settle()
    expect(errorOf(container)).toBe('Já existe uma nota com o nome "Outra".')
  })

  it('a nota por criar se anuncia em texto', async () => {
    const { container } = await start(relationRow(['[[Alpha]]']))
    await addNova(container)
    const items = Array.from(editorOf(container).querySelectorAll(':scope > .vault-prop-note'))
    expect(items.map(i => i.querySelector('.vault-prop-sr')?.textContent)).toEqual([undefined, '(Nota nova: nasce ao salvar)'])
  })

  it('429: o cliente reenvia o mesmo pedido, e a nota é pedida uma vez por resposta aceita', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      replies = [
        { status: 429, body: { error: 'x' } },
        { status: 200, body: { property: relationRow(['[[Nova]]']), created: ['Games/Nova'] } },
      ]
      const { container } = await start()
      await addNova(container)
      press(container, 'Enter')
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      expect(calls).toHaveLength(2)
      expect(calls[1].body).toEqual(calls[0].body)
      expect(errorOf(container)).toBeNull()
      expect(editorOf(container)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
