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
import { ContentPanel } from '@/components/viewer/ContentPanel'
import { parseHtmlSegments, PROPERTIES_SLOT } from '@/lib/parse-html-segments'
import type { PageProperty } from '@/builder/types'

const PAGE = 'Notes/My Note'
const EDIT: PropertiesEditContext = { slug: 'my-vault', pagePath: PAGE }
const MANAGE: PropertiesEditContext = { ...EDIT, base: 'Notes/My Base.base', manage: { base: 'Notes/My Base.base' } }

// Cópia nova com o mesmo conteúdo, como um router.refresh() entrega.
const fresh = (props: PageProperty[]): PageProperty[] => JSON.parse(JSON.stringify(props))

const view = (
  properties: PageProperty[],
  opts: { edit?: PropertiesEditContext; baseConflict?: string[]; locale?: 'pt-BR' | 'en' } = {},
) => (
  <I18nProvider locale={opts.locale ?? 'pt-BR'}>
    <PropertiesBlock properties={properties} edit={opts.edit} showLocks={opts.edit !== undefined} baseConflict={opts.baseConflict} />
  </I18nProvider>
)

// ─── fetch em stub: cada chamada fica pendente até o teste responder ─────────────
type Call = { url: string; method: string; body: Record<string, unknown> }
type Reply = { status: number; body: unknown }
let calls: Call[] = []
let pending: Array<(r: Reply) => void> = []

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    calls.push({ url, method: String(init.method), body: JSON.parse(String(init.body)) })
    return new Promise<Response>(resolve => {
      pending.push(({ status, body }) =>
        resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })))
    })
  }))
}

async function respond(reply: Reply) {
  const next = pending.shift()
  if (!next) throw new Error('nenhuma chamada pendente')
  await act(async () => {
    next(reply)
    for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0))
  })
}

// ─── consultas na tela ───────────────────────────────────────────────────────────
const keysShown = (el: HTMLElement) =>
  Array.from(el.querySelectorAll('.vault-prop .vault-prop-key')).map(k => k.textContent)
const rowOf = (el: HTMLElement, key: string) => {
  const row = Array.from(el.querySelectorAll<HTMLElement>('.vault-prop'))
    .find(r => r.querySelector('.vault-prop-key')?.textContent === key)
  if (!row) throw new Error('sem a linha ' + key)
  return row
}
const moreButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('button.vault-prop-more')
const inputOf = (el: HTMLElement) => el.querySelector<HTMLInputElement>('input.vault-prop-input')

beforeEach(() => {
  calls = []
  pending = []
  stubFetch()
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ícone do tipo', () => {
  const ROWS: [PageProperty, string, string][] = [
    [{ key: 'a', type: 'text', value: 'x', html: 'x' }, 'Texto', 'Text'],
    [{ key: 'b', type: 'number', value: 1, html: '1' }, 'Número', 'Number'],
    [{ key: 'c', type: 'checkbox', value: true, html: '' }, 'Caixa de seleção', 'Checkbox'],
    [{ key: 'd', type: 'date', value: '2024-01-02', html: '02/01/2024' }, 'Data', 'Date'],
    [{ key: 'e', type: 'datetime', value: '2024-01-02T08:00', html: '02/01/2024 08:00' }, 'Data e hora', 'Date & time'],
    [{ key: 'f', type: 'multitext', value: ['x'], html: 'x' }, 'Seleção múltipla', 'Multi-select'],
    [{ key: 'g', type: 'tags', value: ['x'], html: 'x' }, 'Tags', 'Tags'],
    [{ key: 'h', type: 'aliases', value: ['x'], html: 'x' }, 'Apelidos', 'Aliases'],
    [{ key: 'i', type: 'text', value: 'x', html: 'x', select: true }, 'Seleção', 'Select'],
    [{ key: 'j', type: 'multitext', value: [], html: '', relation: true }, 'Relação', 'Relation'],
    [{ key: 'k', type: 'text', value: 'https://a.b', html: 'x', format: 'url' }, 'URL', 'URL'],
    [{ key: 'l', type: 'text', value: 'a@b.c', html: 'x', format: 'email' }, 'E-mail', 'Email'],
    [{ key: 'm', type: 'text', value: '123', html: 'x', format: 'phone' }, 'Telefone', 'Phone'],
    [{ key: 'n', type: 'multitext', value: ['x'], html: 'x', format: 'multi-select' }, 'Seleção múltipla', 'Multi-select'],
  ]

  it.each(['pt-BR', 'en'] as const)('escondido do leitor de tela, com o nome do tipo no title (%s)', locale => {
    const { container } = render(view(ROWS.map(r => r[0]), { locale }))
    for (const [row, pt, en] of ROWS) {
      const key = rowOf(container, row.key).querySelector('.vault-prop-key')!
      const icon = key.querySelector<HTMLElement>('.vault-prop-icon')!
      expect(icon.getAttribute('aria-hidden')).toBe('true')
      expect(icon.getAttribute('title')).toBe(locale === 'pt-BR' ? pt : en)
      expect(icon.querySelector('svg')).not.toBeNull()
      // O ícone não muda o texto da chave.
      expect(key.textContent).toBe(row.key)
    }
  })

  it('o leitor também vê o ícone', () => {
    const { container } = render(view([ROWS[0][0]]))
    expect(container.querySelector('.vault-prop-icon')).not.toBeNull()
  })
})

describe('visibilidade', () => {
  const ROWS: PageProperty[] = [
    { key: 'status', type: 'text', value: 'ok', html: 'ok' },
    { key: 'segredo', type: 'text', value: 'x', html: 'x', visibility: 'hide' },
    { key: 'nota', type: 'number', value: null, html: '', visibility: 'hide-empty' },
    { key: 'prazo', type: 'date', value: '2024-01-02', html: '02/01/2024', visibility: 'hide-empty' },
    { key: 'fim', type: 'text', value: 'y', html: 'y' },
  ]

  it('hide e hide-empty vazia ficam atrás de "Mais N propriedades"; hide-empty com valor aparece', () => {
    const { container } = render(view(ROWS))
    expect(keysShown(container)).toEqual(['status', 'prazo', 'fim'])
    const more = moreButton(container)!
    expect(more.textContent).toBe('Mais 2 propriedades')
    expect(more.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(more)
    expect(keysShown(container)).toEqual(['status', 'prazo', 'fim', 'segredo', 'nota'])
    expect(moreButton(container)!.textContent).toBe('Ocultar 2 propriedades')
    expect(moreButton(container)!.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(moreButton(container)!)
    expect(keysShown(container)).toEqual(['status', 'prazo', 'fim'])
  })

  it('singular e inglês', () => {
    const { container } = render(view(ROWS.slice(0, 2), { locale: 'en' }))
    expect(moreButton(container)!.textContent).toBe('1 more property')
    fireEvent.click(moreButton(container)!)
    expect(moreButton(container)!.textContent).toBe('Hide 1 property')
    cleanup()
    const pt = render(view(ROWS.slice(0, 2)))
    expect(moreButton(pt.container)!.textContent).toBe('Mais 1 propriedade')
    fireEvent.click(moreButton(pt.container)!)
    expect(moreButton(pt.container)!.textContent).toBe('Ocultar 1 propriedade')
  })

  it('sem linha escondida, sem botão', () => {
    const { container } = render(view([ROWS[0], ROWS[3]]))
    expect(moreButton(container)).toBeNull()
  })

  it('o leitor vê o mesmo, sem controle de edição', () => {
    const reader = render(view(ROWS))
    const editor = render(view(ROWS, { edit: EDIT }))
    expect(keysShown(reader.container)).toEqual(keysShown(editor.container))
    expect(moreButton(reader.container)!.textContent).toBe(moreButton(editor.container)!.textContent)
    fireEvent.click(moreButton(reader.container)!)
    expect(keysShown(reader.container)).toEqual(['status', 'prazo', 'fim', 'segredo', 'nota'])
    expect(reader.container.querySelector('.vault-prop-editable, input, .vault-prop-lock')).toBeNull()
    expect(Array.from(reader.container.querySelectorAll('button')).map(b => b.className)).toEqual(['vault-prop-more'])
  })

  it('o estado aberto sobrevive ao router.refresh', () => {
    const html = `<article class="vault-content"><h1 class="vault-page-title">My Note</h1>${PROPERTIES_SLOT}<p>corpo</p></article>`
    const panel = (properties: PageProperty[]) => (
      <I18nProvider locale="pt-BR">
        <ContentPanel
          segments={parseHtmlSegments(html, { properties: true })}
          css="" articleClass="vault-article" slug="my-vault" pagePath={PAGE} properties={properties}
        />
      </I18nProvider>
    )
    const { container, rerender } = render(panel(ROWS))
    fireEvent.click(moreButton(container)!)
    rerender(panel(fresh(ROWS)))
    expect(keysShown(container)).toEqual(['status', 'prazo', 'fim', 'segredo', 'nota'])
    expect(moreButton(container)!.textContent).toBe('Ocultar 2 propriedades')
  })

  it('editar uma linha escondida e revelada: grava, e com valor ela sobe', async () => {
    const { container } = render(view(ROWS, { edit: EDIT }))
    fireEvent.click(moreButton(container)!)
    fireEvent.click(rowOf(container, 'nota').querySelector('.vault-prop-editable')!)
    fireEvent.change(inputOf(container)!, { target: { value: '5' } })
    fireEvent.keyDown(inputOf(container)!, { key: 'Enter' })
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toEqual({ path: PAGE, key: 'nota', value: 5, expected: null })
    // A linha provisória já tem valor: sai das escondidas.
    expect(keysShown(container)).toEqual(['status', 'nota', 'prazo', 'fim', 'segredo'])
    expect(moreButton(container)!.textContent).toBe('Ocultar 1 propriedade')
    await respond({
      status: 200,
      body: { property: { key: 'nota', type: 'number', value: 5, html: '5', visibility: 'hide-empty' } },
    })
    expect(rowOf(container, 'nota').querySelector('.vault-prop-val')!.textContent).toBe('5')
    expect(keysShown(container)).toEqual(['status', 'nota', 'prazo', 'fim', 'segredo'])
  })

  it('esvaziar uma hide-empty com as escondidas fechadas: o foco vai para o botão, não para o body', () => {
    const { container } = render(view(ROWS, { edit: EDIT }))
    fireEvent.click(rowOf(container, 'prazo').querySelector('.vault-prop-editable')!)
    const input = inputOf(container)!
    act(() => { input.focus() })
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(calls[0].body).toEqual({ path: PAGE, key: 'prazo', value: null, expected: '2024-01-02' })
    // A linha provisória está vazia: foi para trás do botão, que ganha o foco.
    expect(keysShown(container)).toEqual(['status', 'fim'])
    expect(document.activeElement).toBe(moreButton(container))
  })
})

describe('chave gerida ausente (missing)', () => {
  const MISSING: PageProperty = { key: 'prazo', type: 'date', value: null, html: '', missing: true }
  const OTHER: PageProperty = { key: 'status', type: 'text', value: 'ok', html: 'ok' }

  it('aparece vazia para todos', () => {
    for (const edit of [undefined, EDIT, MANAGE]) {
      const { container } = render(view([OTHER, MISSING], { edit }))
      expect(rowOf(container, 'prazo').textContent).toContain('Vazio')
      cleanup()
    }
  })

  it('sem manageProperties, não tem controle de edição', () => {
    const { container } = render(view([OTHER, MISSING], { edit: EDIT }))
    expect(rowOf(container, 'prazo').querySelector('.vault-prop-editable, input')).toBeNull()
    expect(rowOf(container, 'status').querySelector('.vault-prop-editable')).not.toBeNull()
  })

  it('com manageProperties, preencher manda o valor vazio como expected', async () => {
    const { container } = render(view([OTHER, MISSING], { edit: MANAGE }))
    fireEvent.click(rowOf(container, 'prazo').querySelector('.vault-prop-editable')!)
    fireEvent.change(inputOf(container)!, { target: { value: '2024-02-03' } })
    fireEvent.keyDown(inputOf(container)!, { key: 'Enter' })
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toEqual({ path: PAGE, key: 'prazo', value: '2024-02-03', expected: null })
    await respond({ status: 200, body: { property: { key: 'prazo', type: 'date', value: '2024-02-03', html: '03/02/2024' } } })
    expect(rowOf(container, 'prazo').querySelector('.vault-prop-val')!.textContent).toBe('03/02/2024')
  })

  it('409 com a chave criada em outra grafia: a linha volta a vazia, com o aviso, até o refresh trazer a outra', async () => {
    const props = [OTHER, MISSING]
    const { container, rerender } = render(view(props, { edit: MANAGE }))
    fireEvent.click(rowOf(container, 'prazo').querySelector('.vault-prop-editable')!)
    fireEvent.change(inputOf(container)!, { target: { value: '2024-02-03' } })
    fireEvent.keyDown(inputOf(container)!, { key: 'Enter' })
    await respond({
      status: 409,
      body: { error: 'mudou', property: { key: 'Prazo', type: 'date', value: '2024-05-06', html: '06/05/2024' } },
    })
    expect(keysShown(container)).toEqual(['status', 'prazo'])
    const row = rowOf(container, 'prazo')
    expect(row.textContent).toContain('Vazio')
    expect(row.querySelector('[role="alert"]')).not.toBeNull()
    // O refresh traz a linha da outra grafia, e a ausente some.
    rerender(view([OTHER, { key: 'Prazo', type: 'date', value: '2024-05-06', html: '06/05/2024' }], { edit: MANAGE }))
    expect(keysShown(container)).toEqual(['status', 'Prazo'])
    expect(rowOf(container, 'Prazo').querySelector('.vault-prop-val')!.textContent).toBe('06/05/2024')
  })
})

describe('ContentPanel: a flag e o conflito chegam ao bloco, fora do PageMeta', () => {
  const html = `<article class="vault-content"><h1 class="vault-page-title">My Note</h1>${PROPERTIES_SLOT}<p>corpo</p></article>`
  const ROWS: PageProperty[] = [{ key: 'prazo', type: 'date', value: null, html: '', missing: true }]
  const panel = (opts: { manage?: boolean; edit?: boolean }) => (
    <I18nProvider locale="pt-BR">
      <ContentPanel
        segments={parseHtmlSegments(html, { properties: true })}
        css="" articleClass="vault-article" slug="my-vault" pagePath={PAGE} properties={ROWS}
        editProperties={opts.edit} manageProperties={opts.manage} propertyBase="Notes/My Base.base"
        propertyBaseConflict={['Notes/A.base', 'Notes/B.base']}
      />
    </I18nProvider>
  )

  it('com manageProperties, a linha ausente é editável; sem, não', () => {
    const on = render(panel({ edit: true, manage: true }))
    expect(rowOf(on.container, 'prazo').querySelector('.vault-prop-editable')).not.toBeNull()
    expect(on.container.querySelector('.vault-prop-conflict')).not.toBeNull()
    cleanup()
    const off = render(panel({ edit: true }))
    expect(rowOf(off.container, 'prazo').querySelector('.vault-prop-editable')).toBeNull()
    cleanup()
    // `manageProperties` sem `editProperties` não liga nada: a página só o passa a quem edita.
    const reader = render(panel({ manage: true }))
    expect(reader.container.querySelector('.vault-prop-editable, .vault-prop-conflict')).toBeNull()
  })
})

describe('nota em duas bases (baseConflict)', () => {
  const ROWS: PageProperty[] = [{ key: 'status', type: 'text', value: 'ok', html: 'ok' }]
  const BASES = ['Notes/A.base', 'Notes/B.base']

  it('quem edita vê o aviso, com as bases', () => {
    const { container } = render(view(ROWS, { edit: EDIT, baseConflict: BASES }))
    const notice = container.querySelector('.vault-prop-conflict')!
    expect(notice.textContent).toBe(
      'Esta nota entra em mais de uma base (Notes/A.base, Notes/B.base); as configurações das bases não valem para ela.',
    )
  })

  it('em inglês', () => {
    const { container } = render(view(ROWS, { edit: EDIT, baseConflict: BASES, locale: 'en' }))
    expect(container.querySelector('.vault-prop-conflict')!.textContent).toBe(
      'This note is in more than one base (Notes/A.base, Notes/B.base), so no base settings apply to it.',
    )
  })

  it('o leitor não vê o aviso, e sem conflito não há aviso', () => {
    expect(render(view(ROWS, { baseConflict: BASES })).container.querySelector('.vault-prop-conflict')).toBeNull()
    cleanup()
    expect(render(view(ROWS, { edit: EDIT })).container.querySelector('.vault-prop-conflict')).toBeNull()
  })
})
