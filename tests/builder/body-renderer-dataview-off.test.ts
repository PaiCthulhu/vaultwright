import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createBodyRenderer, type BodyRendererContext } from '../../builder/body-renderer'
import { executeDQL, executeDataviewJS } from '../../builder/plugins/dataview'
import { LinkResolver } from '../../builder/link-resolver'
import { en } from '../../lib/i18n/en'
import { ptBR } from '../../lib/i18n/pt-BR'
import type { PageMeta } from '../../builder/types'

// Com `dataview: 'off'` (o render de uma versão antiga, dentro do servidor), nada do vault roda:
// os executores nem são chamados, e no lugar de cada bloco sai um aviso.

// Os executores de verdade, só observados.
vi.mock('../../builder/plugins/dataview', async importOriginal => {
  const real = await importOriginal<typeof import('../../builder/plugins/dataview')>()
  return { ...real, executeDQL: vi.fn(real.executeDQL), executeDataviewJS: vi.fn(real.executeDataviewJS) }
})

const NOTICE =
  '<div class="vault-history-dataview" data-i18n="history.dataviewOff">' +
  'Conteúdo gerado pelo Dataview: não aparece em versões antigas</div>'

const current: PageMeta = {
  path: 'Notas/A', title: 'A', frontmatter: {}, allFields: {}, html: '', outlinks: [], tags: [], css: '',
}

function render(md: string, dataview?: BodyRendererContext['dataview'], css: string[] = []): Promise<string> {
  return createBodyRenderer({
    stubs: [current], current, vaultSlug: 'v', linkResolver: new LinkResolver([]), resolveImage: p => p, css, nonce: 'n0',
    ...(dataview ? { dataview } : {}),
  })(md)
}

const ran = () => (globalThis as { __ran?: unknown }).__ran
const count = (html: string) => html.split(NOTICE).length - 1

// O bloco marca o realm do servidor pelo construtor de um objeto dele, guarda CSS e lança.
const JS = [
  '```dataviewjs',
  'globalThis.__ran = true',
  'dv.container.constructor.constructor("globalThis.__ran = true")()',
  'dv.paragraph("saida-secreta")',
  'throw new Error("estourou")',
  '```',
]
const DQL = ['```dataview', 'LIST FROM "Notas"', '```']
const quote = (lines: string[]) => lines.map(l => `> ${l}`)

beforeEach(() => {
  delete (globalThis as { __ran?: unknown }).__ran
  vi.mocked(executeDQL).mockClear()
  vi.mocked(executeDataviewJS).mockClear()
})

function expectNothingRan(html: string): void {
  expect(executeDQL).not.toHaveBeenCalled()
  expect(executeDataviewJS).not.toHaveBeenCalled()
  expect(ran()).toBeUndefined()
  for (const code of ['__ran', 'saida-secreta', 'estourou', 'LIST FROM', 'dataview-result', 'dataview-error', 'n0-']) {
    expect(html).not.toContain(code)
  }
}

describe("createBodyRenderer com dataview: 'off'", () => {
  it('controle: sem a opção, o bloco de teste roda mesmo', async () => {
    const html = await render(JS.join('\n'))
    expect(executeDataviewJS).toHaveBeenCalledTimes(1)
    expect(html).toContain('estourou')
  })

  it('no corpo, dataview e dataviewjs viram o aviso, e o texto em volta fica', async () => {
    const css: string[] = []
    const html = await render(['antes', '', ...JS, '', '**meio**', '', ...DQL, '', 'depois'].join('\n'), 'off', css)
    expect(count(html)).toBe(2)
    expect(html).toContain('<p>antes</p>')
    expect(html).toContain('<strong>meio</strong>')
    expect(html).toContain('<p>depois</p>')
    expect(css).toEqual([])
    expectNothingRan(html)
  })

  it('dentro de um callout, e de um callout dentro de outro', async () => {
    const html = await render(
      ['> [!info] Fora', ...quote(DQL), '> > [!note] Dentro', ...quote(quote(JS))].join('\n'), 'off',
    )
    expect(html).toContain('class="vault-callout"')
    expect(count(html)).toBe(2)
    expectNothingRan(html)
  })

  it('dentro de uma coluna', async () => {
    const html = await render(
      ['````col', '```col-md', 'flexGrow=1', '===', ...JS, '```', '```col-md', 'flexGrow=1', '===', ...DQL, '```', '````'].join('\n'),
      'off',
    )
    expect(html).toContain('class="vault-columns"')
    expect(count(html)).toBe(2)
    expectNothingRan(html)
  })

  it('com CRLF e bloco vazio', async () => {
    const html = await render('```dataview\r\nLIST FROM "Notas"\r\n```\r\n\r\n```dataviewjs\n```\n', 'off')
    expect(count(html)).toBe(2)
    expectNothingRan(html)
  })

  it('cerca citada num bloco de código mostra o código dela, também num callout', async () => {
    const quoted = ['````md', ...DQL, '', '```dataviewjs', 'dv.span("<b>$&</b>")', '```', '````']
    for (const md of [quoted, ['> [!info] C', ...quote(quoted)]]) {
      const html = await render(md.join('\n'), 'off')
      expect(html).toContain('```dataview\nLIST FROM "Notas"\n```')
      expect(html).toContain('dv.span("&#x3C;b>$&#x26;&#x3C;/b>")')
      expect(html).not.toContain('vault-history-dataview')
      expect(html).not.toContain('n0-')
      expect(executeDataviewJS).not.toHaveBeenCalled()
      expect(executeDQL).not.toHaveBeenCalled()
    }
  })

  it("'run' e sem a opção dão a mesma saída, sem aviso", async () => {
    const md = ['# T', '', ...DQL, '', '> [!info] C', ...quote(DQL), '', '```dataviewjs', 'dv.paragraph("oi")', '```'].join('\n')
    const html = await render(md)
    expect(await render(md, 'run')).toBe(html)
    expect(html).toContain('class="dataview-result"')
    expect(html).toContain('oi')
    expect(html).not.toContain('vault-history-dataview')
  })

  it('o aviso tem o texto nos dois dicionários', () => {
    expect(NOTICE).toContain(`>${ptBR['history.dataviewOff']}<`)
    expect(en['history.dataviewOff']).toBeTruthy()
  })
})
