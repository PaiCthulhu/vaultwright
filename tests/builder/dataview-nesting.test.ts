import { describe, it, expect } from 'vitest'
import { createBodyRenderer } from '../../builder/body-renderer'
import { LinkResolver } from '../../builder/link-resolver'
import type { PageMeta } from '../../builder/types'

// O renderizador do corpo do pipeline (`createBodyRenderer`): o processamento de
// dataview roda DENTRO da recursão (antes de columns/callouts), de modo que
// blocos ```dataview / ```dataviewjs aninhados em callouts/columns — que só
// perdem o prefixo `> ` (ou as cercas de coluna) após o desempacotamento —
// também sejam renderizados em vez de sobreviverem como código bruto.

function makePage(overrides: Partial<PageMeta> & { path: string; title: string }): PageMeta {
  return {
    html: '',
    outlinks: [],
    tags: [],
    css: '',
    frontmatter: overrides.frontmatter ?? {},
    allFields: overrides.allFields ?? overrides.frontmatter ?? {},
    ...overrides,
  }
}

const stubs: PageMeta[] = [
  makePage({ path: 'Ensaios/Omicron', title: 'Omicron', frontmatter: { Tags: ['Ícone'] }, tags: ['Ícone'] }),
  makePage({ path: 'Ensaios/Outra', title: 'Outra', frontmatter: { Tags: ['Ícone'] }, tags: ['Ícone'] }),
]
const current = stubs[0]
const noopResolve = (p: string) => p

function renderBodyWith(css: string[]) {
  return createBodyRenderer({
    stubs,
    current,
    vaultSlug: 'myvault',
    linkResolver: new LinkResolver([]),
    resolveImage: noopResolve,
    css,
    nonce: 'n0',
  })
}

describe('dataview aninhado (fix do pipeline)', () => {
  it('um bloco ```dataview dentro de um callout renderiza .dataview-result, não código bruto', async () => {
    const css: string[] = []
    const renderBody = renderBodyWith(css)
    const md = [
      '> [!info]+ Páginas relacionadas',
      '> ```dataview',
      '> TABLE Tags FROM "Ensaios"',
      '> ```',
    ].join('\n')
    const html = await renderBody(md)
    expect(html).toContain('class="vault-callout"')
    expect(html).toContain('class="dataview-result"')
    expect(html).toContain('data-type="table"')
    // Não deve sobrar a query bruta dentro de um <pre>/<code>.
    expect(html).not.toMatch(/<pre|<code/)
    expect(html).not.toContain('TABLE Tags FROM')
  })

  it('um bloco ```dataview dentro de uma coluna renderiza .dataview-result', async () => {
    const css: string[] = []
    const renderBody = renderBodyWith(css)
    const md = [
      '````col',
      '```col-md',
      'flexGrow=1',
      '===',
      '```dataview',
      'TABLE Tags FROM "Ensaios"',
      '```',
      '```',
      '````',
    ].join('\n')
    const html = await renderBody(md)
    expect(html).toContain('class="vault-columns"')
    expect(html).toContain('class="dataview-result"')
    expect(html).not.toContain('TABLE Tags FROM')
  })

  it('dataview de topo continua renderizando (sem regressão)', async () => {
    const css: string[] = []
    const renderBody = renderBodyWith(css)
    const md = ['```dataview', 'TABLE Tags FROM "Ensaios"', '```'].join('\n')
    const html = await renderBody(md)
    expect(html).toContain('class="dataview-result"')
    expect(html).not.toContain('TABLE Tags FROM')
  })

  it('dataviewjs aninhado em callout captura CSS no array de contexto', async () => {
    const css: string[] = []
    const renderBody = renderBodyWith(css)
    const md = [
      '> [!info]+ Galeria',
      '> ```dataviewjs',
      '> const s = document.createElement("style")',
      '> s.textContent = ".x{color:red}"',
      '> document.head.appendChild(s)',
      '> dv.paragraph("oi")',
      '> ```',
    ].join('\n')
    const html = await renderBody(md)
    expect(html).toContain('class="vault-callout"')
    expect(html).toContain('oi')
    expect(css.join('\n')).toContain('.x{color:red}')
  })
})
