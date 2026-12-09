import { describe, it, expect } from 'vitest'
import { executeDQL, executeDataviewJS } from '../../../builder/plugins/dataview'
import type { PageMeta } from '../../../builder/types'
import { parseHtmlSegments } from '../../../lib/parse-html-segments'
import { LinkResolver } from '../../../builder/link-resolver'
import { applyObsidianCompat } from '../../../builder/plugins/obsidian-compat'
import { renderCaptions } from '../../../builder/plugins/captions'
import { renderMarkdown } from '../../../builder/markdown'
import { toHtml } from 'hast-util-to-html'
import { prepareDvBlock } from '../../../builder/dataview-slots'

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

const pages: PageMeta[] = [
  makePage({ path: 'Exemplares/Alfa', title: 'Alfa', frontmatter: { Tags: ['Exemplar'], Patamar: 'Ápice' }, tags: ['Exemplar'] }),
  makePage({ path: 'Exemplares/Sigma', title: 'Sigma', frontmatter: { Tags: ['Exemplar'], Patamar: 'Alto' }, tags: ['Exemplar'] }),
  makePage({ path: 'Ensaios/Gama', title: 'Gama', frontmatter: { Tags: ['Ensaio'], Patamar: 'Baixo' }, tags: ['Ensaio'] }),
]
const current = pages[0]

const noopResolve = (p: string) => p

// A saída de um bloco DataviewJS como entra na página: o `href` de `a.internal-link` é reescrito
// na árvore do bloco (`prepareDvBlock`), não por regex sobre o HTML serializado.
function asBlock(html: string, vaultSlug: string): string {
  const lr = new LinkResolver([])
  return toHtml(prepareDvBlock(html, { vaultSlug, wikilinks: t => lr.replaceWikilinksEscaped(t, vaultSlug), resolveImage: p => p }))
}

// O placeholder que o builder escreve, lido como o cliente lê (`parseHtmlSegments`).
function dqlTable(query: string, from: PageMeta[] = pages): { columns: string[]; rows: unknown[][] } {
  const segs = parseHtmlSegments(executeDQL(query, from, 'myvault'))
  expect(segs).toHaveLength(1)
  const seg = segs[0]
  if (seg.type !== 'dataview-table') throw new Error(`esperava dataview-table, veio ${seg.type}`)
  return { columns: seg.columns, rows: seg.rows }
}

function dqlList(query: string, from: PageMeta[] = pages): unknown[] {
  const segs = parseHtmlSegments(executeDQL(query, from, 'myvault'))
  expect(segs).toHaveLength(1)
  const seg = segs[0]
  if (seg.type !== 'dataview-list') throw new Error(`esperava dataview-list, veio ${seg.type}`)
  return seg.items
}

const link = (path: string, title: string) => `<a href="/vault/myvault/${path}">${title}</a>`

describe('executeDQL', () => {
  it('TABLE retorna div.dataview-result com data-type=table', () => {
    const query = 'TABLE Patamar FROM "Exemplares"'
    const result = executeDQL(query, pages, 'myvault')
    expect(result).toContain('class="dataview-result"')
    expect(result).toContain('data-type="table"')
  })

  // O contrato do placeholder é o do dv.table: uma lista de linhas, cada linha um array
  // na ordem das colunas. O formato antigo (lista de objetos) derrubava a página.
  it('TABLE grava cada linha como array na ordem das colunas, com a coluna File do Dataview', () => {
    const { columns, rows } = dqlTable('TABLE Patamar AS "Escalão", file.name AS Nome FROM "Exemplares"')
    expect(columns).toEqual(['File', 'Escalão', 'Nome'])
    expect(rows).toEqual([
      [link('Exemplares/Alfa', 'Alfa'), 'Ápice', 'Alfa'],
      [link('Exemplares/Sigma', 'Sigma'), 'Alto', 'Sigma'],
    ])
  })

  it('TABLE aceita o rótulo do AS sem aspas', () => {
    const { columns, rows } = dqlTable('TABLE file.name AS Name, Patamar AS Nível FROM "Exemplares"')
    expect(columns).toEqual(['File', 'Name', 'Nível'])
    expect(rows[0]).toEqual([link('Exemplares/Alfa', 'Alfa'), 'Alfa', 'Ápice'])
  })

  it('TABLE WITHOUT ID não tem a coluna File', () => {
    const { columns, rows } = dqlTable('TABLE WITHOUT ID Patamar FROM "Exemplares"')
    expect(columns).toEqual(['Patamar'])
    expect(rows).toEqual([['Ápice'], ['Alto']])
  })

  it('TABLE sem colunas mostra só a coluna File', () => {
    const { columns, rows } = dqlTable('TABLE FROM "Ensaios"')
    expect(columns).toEqual(['File'])
    expect(rows).toEqual([[link('Ensaios/Gama', 'Gama')]])
  })

  it('o campo do frontmatter é achado sem diferenciar maiúsculas, como no Dataview', () => {
    const { columns, rows } = dqlTable('TABLE WITHOUT ID patamar FROM "Exemplares"')
    expect(columns).toEqual(['patamar'])
    expect(rows).toEqual([['Ápice'], ['Alto']])
  })

  it('campo ausente sai vazio e lista sai separada por vírgula', () => {
    const { rows } = dqlTable('TABLE WITHOUT ID Inexistente, Tags, file.folder FROM "Exemplares"')
    expect(rows[0]).toEqual(['', 'Exemplar', 'Exemplares'])
  })

  it('TABLE FROM filtra por pasta, sem pegar pasta de nome parecido', () => {
    const vizinha = makePage({ path: 'ExemplaresAntigos/Delta', title: 'Delta', frontmatter: { Patamar: 'Médio' } })
    const { rows } = dqlTable('TABLE WITHOUT ID file.name FROM "Exemplares"', [...pages, vizinha])
    expect(rows).toEqual([['Alfa'], ['Sigma']])
  })

  it('FROM com o caminho de uma nota pega a própria nota', () => {
    const { rows } = dqlTable('TABLE WITHOUT ID file.name FROM "Exemplares/Sigma"')
    expect(rows).toEqual([['Sigma']])
  })

  it('palavra-chave dentro das aspas do FROM não corta a consulta', () => {
    const p = makePage({ path: 'Sort and Limit/Beta', title: 'Beta', frontmatter: {} })
    const { rows } = dqlTable('TABLE WITHOUT ID file.name FROM "Sort and Limit"', [p])
    expect(rows).toEqual([['Beta']])
  })

  it('WHERE contains() filtra corretamente', () => {
    const { rows } = dqlTable('TABLE WITHOUT ID file.name FROM "Exemplares" WHERE contains(Patamar, "Ápice")')
    expect(rows).toEqual([['Alfa']])
  })

  it('SORT resolve file.name e aceita DESC', () => {
    const { rows } = dqlTable('TABLE WITHOUT ID file.name FROM "Exemplares" SORT file.name DESC')
    expect(rows).toEqual([['Sigma'], ['Alfa']])
  })

  it('SORT sem direção é ascendente', () => {
    const { rows } = dqlTable('TABLE WITHOUT ID file.name FROM "Exemplares" SORT Patamar')
    expect(rows).toEqual([['Sigma'], ['Alfa']]) // Alto < Ápice
  })

  it('SORT compara número como número', () => {
    const ps = [
      makePage({ path: 'N/Dez', title: 'Dez', frontmatter: { Ordem: 10 } }),
      makePage({ path: 'N/Nove', title: 'Nove', frontmatter: { Ordem: 9 } }),
    ]
    const { rows } = dqlTable('TABLE WITHOUT ID file.name FROM "N" SORT Ordem ASC', ps)
    expect(rows).toEqual([['Nove'], ['Dez']])
  })

  it('LIMIT corta o resultado', () => {
    const { rows } = dqlTable('TABLE WITHOUT ID file.name FROM "Exemplares" SORT file.name ASC LIMIT 1')
    expect(rows).toEqual([['Alfa']])
  })

  it('LIST retorna div.dataview-result com data-type=list', () => {
    const result = executeDQL('LIST FROM "Exemplares"', pages, 'myvault')
    expect(result).toContain('data-type="list"')
  })

  // O DataviewList aplica cada item como HTML: um objeto virava "[object Object]".
  it('LIST grava cada item como o link da nota', () => {
    expect(dqlList('LIST FROM "Exemplares"')).toEqual([link('Exemplares/Alfa', 'Alfa'), link('Exemplares/Sigma', 'Sigma')])
  })

  it('LIST com expressão mostra "link: valor"', () => {
    expect(dqlList('LIST Patamar FROM "Exemplares"')).toEqual([
      `${link('Exemplares/Alfa', 'Alfa')}: Ápice`,
      `${link('Exemplares/Sigma', 'Sigma')}: Alto`,
    ])
  })

  it('LIST WITHOUT ID com expressão mostra só o valor', () => {
    expect(dqlList('LIST WITHOUT ID Patamar FROM "Exemplares"')).toEqual(['Ápice', 'Alto'])
  })

  // Cláusula que o viewer não sabe avaliar vira aviso: listar a pasta inteira, ignorando o
  // filtro, mostraria um resultado que o Obsidian não mostra.
  describe('consulta fora do subconjunto suportado', () => {
    const unsupported = [
      ['WHERE com =', 'LIST FROM "Exemplares" WHERE Patamar = "Alto"'],
      ['contains() com this.file.link', 'LIST FROM "Exemplares" WHERE contains(Local, this.file.link)'],
      ['contains() junto de um predicado desconhecido', 'TABLE FROM "Exemplares" WHERE contains(Tags, "Exemplar") AND Patamar = "Alto"'],
      ['FROM por tag', 'LIST FROM #Exemplar'],
      ['GROUP BY', 'TABLE Patamar FROM "Exemplares" GROUP BY Patamar'],
      ['FLATTEN', 'TABLE Tags FROM "Exemplares" FLATTEN Tags'],
      ['coluna com função', 'TABLE length(file.outlinks) FROM "Exemplares"'],
      ['SORT com duas chaves', 'TABLE FROM "Exemplares" SORT Patamar ASC, file.name DESC'],
    ]
    it.each(unsupported)('%s vira aviso, sem resultado', (_, query) => {
      const html = executeDQL(query, pages, 'myvault')
      expect(html).not.toContain('dataview-result')
      expect(html).toContain('class="dataview-error"')
      expect(html).toContain('data-i18n="dv.unsupported"')
    })

    it.each([
      ['this.file.name num WHERE', 'LIST FROM "Exemplares" WHERE !contains(this.file.name, "A")'],
      ['this.file.name numa coluna', 'TABLE this.file.name FROM "Exemplares"'],
      ['campo de file que o viewer não tem', 'TABLE file.mtime FROM "Exemplares"'],
      ['SORT por campo de file que o viewer não tem', 'TABLE FROM "Exemplares" SORT file.mtime DESC'],
      ['file sozinho', 'TABLE file FROM "Exemplares"'],
      ['literal numérico numa coluna', 'TABLE 5 FROM "Exemplares"'],
      ['literal booleano numa coluna', 'TABLE true FROM "Exemplares"'],
      ['campo inválido no contains', 'LIST FROM "Exemplares" WHERE contains(.x, "a")'],
      ['LIMIT antes do SORT', 'TABLE FROM "Exemplares" LIMIT 1 SORT file.name DESC'],
      ['FROM depois do WHERE', 'LIST WHERE contains(Patamar, "A") FROM "Exemplares"'],
      ['LIST com AS', 'LIST Patamar AS "P" FROM "Exemplares"'],
      ['TABLE WITHOUT ID sem colunas', 'TABLE WITHOUT ID FROM "Exemplares"'],
    ])('%s vira aviso, sem resultado', (_, query) => {
      const html = executeDQL(query, pages, 'myvault')
      expect(html).not.toContain('dataview-result')
      expect(html).toContain('data-i18n="dv.unsupported"')
    })

    it('o aviso mostra a consulta escapada', () => {
      const html = executeDQL('LIST FROM "Exemplares" WHERE Patamar = "<b>"', pages, 'myvault')
      expect(decodeEntities(noticeCode(html))).toBe('WHERE Patamar = "<b>"')
      expect(html).not.toContain('<b>')
    })

    it('o aviso fica numa linha só, para o markdown não o partir', () => {
      const html = executeDQL('LIST FROM "Exemplares"\nWHERE Patamar = "Alto"\nSORT file.name ASC', pages, 'myvault')
      expect(html).not.toContain('\n')
    })

    // O aviso entra no markdown antes do obsidian-compat e dos wikilinks, que reescrevem
    // `[[x]]`, `==x==` e `**x**` sem saber que estão dentro de um <code>.
    it.each([
      ['LIST FROM [[Cidade]]', 'FROM [[Cidade]]'],
      ['LIST FROM "Exemplares" WHERE a == "x=="', 'WHERE a == "x=="'],
      ['LIST FROM "Exemplares" WHERE a = "**b**c"', 'WHERE a = "**b**c"'],
      ['LIST FROM "Exemplares" WHERE a = "![[img.png|legenda]]"', 'WHERE a = "![[img.png|legenda]]"'],
    ])('o aviso sai literal depois do resto do pipeline (%s)', async (query, expected) => {
      const html = await throughLegacyStringSteps(executeDQL(query, pages, 'myvault'))
      expect(html).not.toMatch(/<a |<mark>|<strong>|<img /)
      expect(decodeEntities(noticeCode(html))).toBe(expected)
    })
  })

  it('rótulo com ** chega inteiro à tabela depois do resto do pipeline', async () => {
    const html = await throughLegacyStringSteps(executeDQL('TABLE WITHOUT ID Patamar AS "**Nível** _x_ ~y~" FROM "Exemplares"', pages, 'myvault'))
    const seg = parseHtmlSegments(html).find(s => s.type === 'dataview-table')
    expect(seg).toMatchObject({ columns: ['**Nível** _x_ ~y~'] })
  })

  it('file.name é o nome do arquivo e file.path tem a extensão, como no Dataview', () => {
    const p = makePage({ path: 'P/arquivo-01', title: 'Título Bonito', frontmatter: {} })
    const { rows } = dqlTable('TABLE file.name, file.path, file.folder, file.ext FROM "P"', [p])
    expect(rows).toEqual([[link('P/arquivo-01', 'Título Bonito'), 'arquivo-01', 'P/arquivo-01.md', 'P', 'md']])
  })

  it('file.tags tem # e as tags-pai, e file.etags só as escritas, como no Dataview', () => {
    const p = makePage({ path: 'T/Jogo', title: 'Jogo', frontmatter: {}, tags: ['jogo/rpg', '#favorito'] })
    const { rows } = dqlTable('TABLE WITHOUT ID file.tags, file.etags FROM "T"', [p])
    expect(rows).toEqual([['#jogo, #jogo/rpg, #favorito', '#jogo/rpg, #favorito']])
    expect(dqlList('LIST FROM "T" WHERE contains(file.tags, "#jogo")', [p])).toHaveLength(1)
  })

  it('uma chave file no frontmatter não apaga a coluna File', () => {
    const p = makePage({ path: 'F/Nota', title: 'Nota', frontmatter: { file: 'texto' } })
    const { rows } = dqlTable('TABLE file.name FROM "F"', [p])
    expect(rows).toEqual([[link('F/Nota', 'Nota'), 'Nota']])
  })

  it('FROM com a extensão .md pega a nota', () => {
    const { rows } = dqlTable('TABLE WITHOUT ID file.name FROM "Exemplares/Sigma.md"')
    expect(rows).toEqual([['Sigma']])
  })

  it('data do YAML sai como no bloco Propriedades e ordena pela data', () => {
    const ps = [
      makePage({ path: 'D/A', title: 'A', frontmatter: { Data: new Date(Date.UTC(2024, 0, 2)) } }),
      makePage({ path: 'D/B', title: 'B', frontmatter: { Data: new Date(Date.UTC(2023, 0, 3, 10, 30)) } }),
      makePage({ path: 'D/C', title: 'C', frontmatter: { Data: new Date(Date.UTC(2022, 0, 5)) } }),
    ]
    const { rows } = dqlTable('TABLE WITHOUT ID file.name, Data FROM "D" SORT Data ASC', ps)
    expect(rows).toEqual([['C', '05/01/2022'], ['B', '03/01/2023 10:30'], ['A', '02/01/2024']])
  })

  it('SORT com número e texto misturados dá a mesma ordem em qualquer ordem de entrada', () => {
    const a = makePage({ path: 'M/a', title: 'a', frontmatter: { o: 9 } })
    const b = makePage({ path: 'M/b', title: 'b', frontmatter: { o: 10 } })
    const c = makePage({ path: 'M/c', title: 'c', frontmatter: { o: '5' } })
    const q = 'TABLE WITHOUT ID file.name FROM "M" SORT o ASC'
    const orders = [[a, b, c], [b, c, a], [c, a, b], [c, b, a]].map(ps => dqlTable(q, ps).rows.flat())
    expect(new Set(orders.map(o => o.join()))).toEqual(new Set(['a,b,c']))
  })

  it('contains lê \\" e \\\\ dentro da string', () => {
    const p = makePage({ path: 'E/x', title: 'x', frontmatter: { t: 'diz "oi" em a\\b' } })
    expect(dqlList('LIST FROM "E" WHERE contains(t, "\\"oi\\"")', [p])).toHaveLength(1)
    expect(dqlList('LIST FROM "E" WHERE contains(t, "a\\\\b")', [p])).toHaveLength(1)
  })
})

// Defesa redundante: os passos de string que, antes do `createBodyRenderer`, rodavam sobre a saída
// do Dataview. Hoje ela vira marcador e o DQL não passa mais por eles (o render de verdade está em
// `dataview-slots.test.ts`); o helper continua conferindo que o aviso do DQL sobreviveria a eles,
// caso um passo de string volte a ver a saída.
async function throughLegacyStringSteps(md: string): Promise<string> {
  const lr = new LinkResolver([{ absolutePath: '/v/Cidade.md', relativePath: 'Notas/Cidade', title: 'Cidade' }])
  return renderMarkdown(lr.replaceWikilinks(renderCaptions(applyObsidianCompat(md), p => p), 'myvault'))
}

function noticeCode(html: string): string {
  const m = /<div class="dataview-error">[\s\S]*?<code>([\s\S]*?)<\/code><\/div>/.exec(html)
  if (!m) throw new Error(`sem aviso em: ${html}`)
  return m[1]
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
}

describe('executeDataviewJS', () => {
  it('dv.table() produz placeholder .dataview-result interativo', async () => {
    const code = `dv.table(["Nome", "Patamar"], dv.pages().map(p => [p.file.name, p.Patamar]))`
    const { html } = await executeDataviewJS(code, pages, current, 'myvault', noopResolve)
    expect(html).toContain('class="dataview-result"')
    expect(html).toContain('data-type="table"')
    // Colunas codificadas em data-columns
    const colsEnc = html.match(/data-columns="([^"]+)"/)?.[1] ?? ''
    const cols = JSON.parse(decodeURIComponent(colsEnc))
    expect(cols).toEqual(['Nome', 'Patamar'])
    // Linhas codificadas em base64 dentro de data-result
    const b64 = html.match(/data-result="([^"]+)"/)?.[1] ?? ''
    const rows = JSON.parse(Buffer.from(b64, 'base64').toString('utf-8'))
    expect(rows.some((r: string[]) => r[0] === 'Alfa')).toBe(true)
  })

  it('dv.pages() filtra por pasta', async () => {
    const code = `
      const ps = dv.pages('"Exemplares"')
      dv.table(["N"], ps.map(p => [p.file.name]))
    `
    const { html } = await executeDataviewJS(code, pages, current, 'myvault', noopResolve)
    const b64 = html.match(/data-result="([^"]+)"/)?.[1] ?? ''
    const rows = JSON.parse(Buffer.from(b64, 'base64').toString('utf-8')) as string[][]
    const flat = rows.flat()
    expect(flat).toContain('Alfa')
    expect(flat).not.toContain('Gama')
  })

  it('dv.pages().where() filtra com predicado', async () => {
    const code = `
      const ps = dv.pages().where(p => p.Patamar === 'Ápice')
      dv.list(ps.map(p => p.file.name))
    `
    const { html } = await executeDataviewJS(code, pages, current, 'myvault', noopResolve)
    const b64 = html.match(/data-result="([^"]+)"/)?.[1] ?? ''
    const items = JSON.parse(Buffer.from(b64, 'base64').toString('utf-8'))
    expect(items).toContain('Alfa')
    expect(items).not.toContain('Sigma')
  })

  it('dv.list() produz placeholder .dataview-result interativo', async () => {
    const code = `dv.list(["Alpha", "Beta"])`
    const { html } = await executeDataviewJS(code, pages, current, 'myvault', noopResolve)
    expect(html).toContain('class="dataview-result"')
    expect(html).toContain('data-type="list"')
    const b64 = html.match(/data-result="([^"]+)"/)?.[1] ?? ''
    const items = JSON.parse(Buffer.from(b64, 'base64').toString('utf-8'))
    expect(items).toEqual(['Alpha', 'Beta'])
  })

  it('dv.current() retorna dados da página atual', async () => {
    const code = `dv.paragraph(dv.current().file.name)`
    const { html } = await executeDataviewJS(code, pages, current, 'myvault', noopResolve)
    expect(html).toContain('Alfa')
  })

  it('captura CSS injetado via document.createElement("style")', async () => {
    const code = `
      const s = document.createElement('style')
      s.innerHTML = '.foo { color: red }'
      document.head.appendChild(s)
    `
    const { css } = await executeDataviewJS(code, pages, current, 'myvault', noopResolve)
    expect(css).toContain('.foo { color: red }')
  })

  it('retorna div.dataview-error em caso de erro de script', async () => {
    const code = `throw new Error("teste")`
    const { html } = await executeDataviewJS(code, pages, current, 'myvault', noopResolve)
    expect(html).toContain('dataview-error')
  })

  it('.array() retorna um array JS puro (sem métodos DvArray)', async () => {
    const code = `
      const out = []
      const arr = dv.pages('"Exemplares"').where(p => p.Patamar === 'Ápice').array()
      out.push('isArray=' + Array.isArray(arr))
      out.push('len=' + arr.length)
      out.push('hasWhere=' + (typeof arr.where))
      out.push('name=' + arr[0].file.name)
      dv.paragraph(out.join('|'))
    `
    const { html } = await executeDataviewJS(code, pages, current, 'myvault', noopResolve)
    expect(html).toContain('isArray=true')
    expect(html).toContain('len=1')
    expect(html).toContain('hasWhere=undefined')
    expect(html).toContain('name=Alfa')
  })

  it('.values é um alias para o array plano', async () => {
    const code = `
      const v = dv.pages('"Exemplares"').values
      dv.paragraph('isArray=' + Array.isArray(v) + '|len=' + v.length)
    `
    const { html } = await executeDataviewJS(code, pages, current, 'myvault', noopResolve)
    expect(html).toContain('isArray=true')
    expect(html).toContain('len=2')
  })

  it('p.file.folder: aninhado e top-level; p.file.ext = md', async () => {
    const localPages = [
      ...pages,
      makePage({ path: 'TopLevel', title: 'TopLevel', frontmatter: {} }),
    ]
    const code = `
      const lines = dv.pages().map(p => p.file.name + '=>' + p.file.folder + ':' + p.file.ext)
      dv.list(lines)
    `
    const { html } = await executeDataviewJS(code, localPages, current, 'myvault', noopResolve)
    const b64 = html.match(/data-result="([^"]+)"/)?.[1] ?? ''
    const items = JSON.parse(Buffer.from(b64, 'base64').toString('utf-8'))
    expect(items).toContain('Alfa=>Exemplares:md')
    expect(items).toContain('TopLevel=>:md')
  })

  it('reescreve href de anchors internal-link (caminho cru -> /vault/)', async () => {
    const code = `
      const card = dv.container.createEl('div', { cls: 'dv-card' })
      card.createEl('a', {
        cls: 'dv-card-name internal-link',
        text: 'Lambda',
        attr: { 'data-href': 'Ensaios/Subpasta/Lambda', href: 'Ensaios/Subpasta/Lambda' },
      })
    `
    const { html: raw } = await executeDataviewJS(code, pages, current, 'my-vault', noopResolve)
    const html = asBlock(raw, 'my-vault')
    expect(html).toContain('href="/vault/my-vault/Ensaios/Subpasta/Lambda"')
    // The standalone href is rewritten (data-href may stay raw, which is fine).
    expect(html).not.toMatch(/(\s)href="Ensaios\/Subpasta\/Lambda"/)
  })

  it('decodifica entidades HTML no href antes de codificar a URL', async () => {
    // O serializador de El escapa `&` -> `&amp;` no valor do atributo. O rewrite
    // deve decodificar a entidade antes de encodeURIComponent, produzindo
    // `%26%20` (& seguido de espaço), NÃO `%26amp%3B`.
    const code = `
      const card = dv.container.createEl('div', { cls: 'dv-card' })
      card.createEl('a', {
        cls: 'internal-link',
        text: 'Nota',
        attr: { href: 'Pasta & Cia/Seção Ação/Nota Exemplo' },
      })
    `
    const { html: raw } = await executeDataviewJS(code, pages, current, 'my-vault', noopResolve)
    const html = asBlock(raw, 'my-vault')
    expect(html).toContain(
      'href="/vault/my-vault/Pasta%20%26%20Cia/Se%C3%A7%C3%A3o%20A%C3%A7%C3%A3o/Nota%20Exemplo"',
    )
    expect(html).not.toContain('%26amp%3B')
  })

  it('não mexe em hrefs já absolutos ou http em internal-link', async () => {
    const code = `
      const c = dv.container.createEl('div', { cls: 'dv-card' })
      c.createEl('a', { cls: 'internal-link', text: 'A', attr: { href: '/vault/x/Y' } })
      c.createEl('a', { cls: 'internal-link', text: 'B', attr: { href: 'https://example.com' } })
    `
    const { html } = await executeDataviewJS(code, pages, current, 'my-vault', noopResolve)
    expect(html).toContain('href="/vault/x/Y"')
    expect(html).toContain('href="https://example.com"')
  })

  it('dv.el() retorna elemento mutável (empty/createEl) refletido no output', async () => {
    const code = `
      const gallery = dv.el('div', '', { cls: 'dv-gallery' })
      gallery.empty()
      const card = gallery.createEl('div', { cls: 'dv-card' })
      card.createEl('span', { text: 'oi' })
    `
    const { html } = await executeDataviewJS(code, pages, current, 'myvault', noopResolve)
    expect(html).toContain('class="dv-gallery"')
    expect(html).toContain('class="dv-card"')
    expect(html).toContain('<span>oi</span>')
  })

  it('não reescreve anchors sem classe internal-link', async () => {
    const code = `
      const c = dv.container.createEl('div')
      c.createEl('a', { cls: 'outra-classe', text: 'A', attr: { href: 'Raw/Path' } })
    `
    const { html } = await executeDataviewJS(code, pages, current, 'my-vault', noopResolve)
    expect(html).toContain('href="Raw/Path"')
  })

  it('dv.table reescreve internal-links nas células ANTES do base64', async () => {
    // Célula contendo um <a class="internal-link"> com href cru de vault. O href
    // deve ser reescrito para /vault/... DENTRO do payload base64 (o rewrite final
    // de output não cobre o conteúdo base64).
    const code = `
      const link = '<a class="internal-link" href="Ensaios/Subpasta/Lambda">Lambda</a>'
      dv.table(["Lugar"], [[link]])
    `
    const { html } = await executeDataviewJS(code, pages, current, 'my-vault', noopResolve)
    expect(html).toContain('class="dataview-result"')
    expect(html).toContain('data-type="table"')
    const b64 = html.match(/data-result="([^"]+)"/)?.[1] ?? ''
    const rows = JSON.parse(Buffer.from(b64, 'base64').toString('utf-8'))
    expect(rows[0][0]).toContain('href="/vault/my-vault/Ensaios/Subpasta/Lambda"')
    expect(rows[0][0]).not.toMatch(/href="Ensaios\/Subpasta\/Lambda"/)
  })

  it('dv.table normaliza células de array via renderCell', async () => {
    const code = `dv.table(["Tags"], [[["a", "b", "c"]]])`
    const { html } = await executeDataviewJS(code, pages, current, 'myvault', noopResolve)
    const b64 = html.match(/data-result="([^"]+)"/)?.[1] ?? ''
    const rows = JSON.parse(Buffer.from(b64, 'base64').toString('utf-8'))
    expect(rows[0][0]).toBe('a, b, c')
  })
})

describe('executeDataviewJS — data-props em .dv-card', () => {
  const cardPages: PageMeta[] = [
    makePage({
      path: 'Exemplares/Alfa',
      title: 'Alfa',
      tags: ['Exemplar', 'Ícone'],
      frontmatter: {
        Agrupamento: 'Primeiro Grupo',
        Patamar: 'Ápice',
        Feição: ['[[Gama]]'],
        Correlatos: ['[[Exemplares/Sigma|Sigma, o Segundo]]'],
        cover: 'Midia/alfa-banner.png',
        ID: 'abc-123',
        Created: '2020-01-01',
        URL: 'https://example.com/alfa',
        Notas: '',
      },
    }),
    makePage({
      path: 'Exemplares/Sigma',
      title: 'Sigma',
      tags: ['Exemplar'],
      frontmatter: {
        Agrupamento: 'Primeiro Grupo',
        Patamar: 'Alto',
        cover: 'Midia/sigma.png',
      },
    }),
  ]

  // Builds two .dv-card elements with internal-link anchors pointing at the two
  // pages above via data-href (raw vault paths).
  const GALLERY = `
    const gallery = dv.container.createEl("div", { cls: "dv-gallery" });
    for (const page of dv.pages('"Exemplares"')) {
      const card = gallery.createEl("div", { cls: "dv-card" });
      const body = card.createEl("div", { cls: "dv-card-body" });
      body.createEl("a", {
        cls: "dv-card-name internal-link",
        text: page.file.name,
        attr: { "data-href": page.file.path, href: page.file.path },
      });
    }
  `

  function decodeProps(html: string): Record<string, string[]>[] {
    const matches = [...html.matchAll(/data-props="([^"]+)"/g)]
    return matches.map(m => JSON.parse(decodeURIComponent(m[1])))
  }

  it('estampa data-props com chaves incluídas, normalizadas e Tags', async () => {
    const { html } = await executeDataviewJS(GALLERY, cardPages, cardPages[0], 'my-vault', noopResolve)
    const props = decodeProps(html)
    expect(props).toHaveLength(2)

    const alfa = props.find(p => p.Patamar?.[0] === 'Ápice')!
    expect(alfa).toBeDefined()
    expect(alfa.Agrupamento).toEqual(['Primeiro Grupo'])
    expect(alfa.Patamar).toEqual(['Ápice'])
    // Wikilink simples -> último segmento
    expect(alfa.Feição).toEqual(['Gama'])
    // Wikilink com alias -> alias
    expect(alfa.Correlatos).toEqual(['Sigma, o Segundo'])
    // Tags vêm de page.tags
    expect(alfa.Tags).toEqual(['Exemplar', 'Ícone'])
  })

  it('exclui chaves de cover/ID/Created/URL e strings vazias', async () => {
    const { html } = await executeDataviewJS(GALLERY, cardPages, cardPages[0], 'my-vault', noopResolve)
    const alfa = decodeProps(html).find(p => p.Patamar?.[0] === 'Ápice')!
    expect(alfa.cover).toBeUndefined()
    expect(alfa.ID).toBeUndefined()
    expect(alfa.Created).toBeUndefined()
    expect(alfa.URL).toBeUndefined()
    expect(alfa.Notas).toBeUndefined() // string vazia ignorada
  })

  it('cartões em document.body também são estampados', async () => {
    const code = `
      const gallery = document.body.createEl("div", { cls: "dv-gallery" });
      const card = gallery.createEl("div", { cls: "dv-card" });
      card.createEl("a", {
        cls: "internal-link",
        text: "Alfa",
        attr: { "data-href": "Exemplares/Alfa" },
      });
    `
    const { html } = await executeDataviewJS(code, cardPages, cardPages[0], 'my-vault', noopResolve)
    const props = decodeProps(html)
    expect(props).toHaveLength(1)
    expect(props[0].Patamar).toEqual(['Ápice'])
  })

  it('usa o data-href cru (não o href reescrito) para resolver a página', async () => {
    // Mesmo com o href reescrito na árvore do bloco, data-props deve ter sido
    // resolvido pelo caminho cru e estar presente.
    const { html: raw } = await executeDataviewJS(GALLERY, cardPages, cardPages[0], 'my-vault', noopResolve)
    const html = asBlock(raw, 'my-vault')
    expect(html).toContain('href="/vault/my-vault/Exemplares/Alfa"')
    expect(html).toContain('data-props=')
  })

  it('cartão sem página correspondente é ignorado silenciosamente', async () => {
    const code = `
      const card = dv.container.createEl("div", { cls: "dv-card" });
      card.createEl("a", {
        cls: "internal-link",
        text: "Inexistente",
        attr: { "data-href": "Nao/Existe" },
      });
    `
    const { html } = await executeDataviewJS(code, cardPages, cardPages[0], 'my-vault', noopResolve)
    expect(html).toContain('class="dv-card"')
    expect(html).not.toContain('data-props=')
  })
})

const GALLERY_SCRIPT = `
const STYLE_ID = "dv-fotos-style";
if (!document.getElementById(STYLE_ID)) {
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = \`
        .dv-fotos { display: grid; grid-template-columns: repeat(3, 1fr); }
        .dv-fotos-card { padding: 4px; background: var(--background-secondary); }
    \`;
    document.head.appendChild(style);
}

const page = dv.current();
const fotos = page["Fotos"] ?? [];
const grid = dv.container.createEl("div", { cls: "dv-fotos" });

for (const foto of fotos) {
    const alvo = typeof foto === "string" ? foto : foto?.path;
    if (typeof alvo !== "string") continue;
    const file = app.metadataCache.getFirstLinkpathDest(alvo, page.file.path);
    if (!file) continue;
    const card = grid.createEl("div", { cls: "dv-fotos-card" });
    card.createEl("img", { attr: { src: app.vault.adapter.getResourcePath(file.path), alt: "" } });
}
`

describe('executeDataviewJS — galeria de imagens inline', () => {
  const galleryPage = makePage({
    path: 'Exemplares/Theta',
    title: 'Theta',
    frontmatter: {
      Fotos: ['[[Midia/Fotos/X_1.png]]', '[[Midia/Fotos/X_2.png]]'],
    },
  })
  const galleryPages = [galleryPage]

  it('renderiza duas imagens com src resolvido e classe da galeria', async () => {
    const resolved: string[] = []
    const resolveImage = (p: string) => {
      resolved.push(p)
      return `/vault-assets/my-vault/${p}`
    }
    const { html, css } = await executeDataviewJS(
      GALLERY_SCRIPT,
      galleryPages,
      galleryPage,
      'my-vault',
      resolveImage,
    )

    // Duas imagens
    const imgMatches = html.match(/<img/g) ?? []
    expect(imgMatches).toHaveLength(2)
    // Classe da galeria presente
    expect(html).toContain('dv-fotos')
    expect(html).toContain('dv-fotos-card')
    // src resolvido (sem brackets de wikilink)
    expect(html).toContain('src="/vault-assets/my-vault/Midia/Fotos/X_1.png"')
    expect(html).toContain('src="/vault-assets/my-vault/Midia/Fotos/X_2.png"')
    // resolveImage chamado com os caminhos limpos
    expect(resolved).toContain('Midia/Fotos/X_1.png')
    expect(resolved).toContain('Midia/Fotos/X_2.png')
    // img é void element: sem </img>
    expect(html).not.toContain('</img>')
    // CSS capturado
    expect(css).toContain('.dv-fotos')
    expect(css).toContain('--background-secondary')
  })

  it('dedup: getElementById impede injeção dupla de CSS quando o script roda duas vezes', async () => {
    const resolveImage = (p: string) => `/vault-assets/my-vault/${p}`
    // Roda o mesmo script duas vezes no MESMO contexto (mesma página).
    // Cada execução é envolvida em um bloco para isolar as declarações `const`,
    // mas o estado de `document` (head/getElementById) é compartilhado.
    const doubled = `{${GALLERY_SCRIPT}}\n{${GALLERY_SCRIPT}}`
    const { css } = await executeDataviewJS(
      doubled,
      galleryPages,
      galleryPage,
      'my-vault',
      resolveImage,
    )
    // O guard de getElementById deve impedir a segunda injeção do <style>
    const occurrences = css.split('.dv-fotos-card').length - 1
    expect(occurrences).toBe(1)
  })
})

describe('valores de propriedade (TASK-583)', () => {
  const PROBE = '<img src=x onerror=alert(1)>'
  const stubs: PageMeta[] = [
    makePage({ path: 'Notes/Sonda', title: 'Sonda', frontmatter: { v: PROBE } }),
    makePage({ path: 'Notes/Ok', title: 'Ok', frontmatter: { v: '<b>ok</b>' } }),
    makePage({ path: 'Notes/Hostil/Nota', title: 'A <b>&</b>', frontmatter: {} }),
  ]
  const run = (code: string) => executeDataviewJS(code, stubs, stubs[0], 'test-vault', p => p)
  const tableFrom = (html: string) => {
    const b64 = html.match(/data-result="([^"]+)"/)?.[1] ?? ''
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf-8')) as unknown[]
  }

  it('DQL TABLE limpa a célula', () => {
    const rows = dqlTable('TABLE v FROM "Notes/Sonda"', stubs).rows
    const cell = String(rows[0][1])
    expect(cell).not.toMatch(/onerror/i)
    // `x` é relativo mas não é imagem do vault: o src sai também.
    expect(cell).toContain('<img>')
  })

  it('DQL LIST limpa o item', () => {
    expect(JSON.stringify(dqlList('LIST v FROM "Notes/Sonda"', stubs))).not.toMatch(/onerror/i)
  })

  it('file.link escapa o título', () => {
    const item = String(dqlList('LIST FROM "Notes/Hostil"', stubs)[0])
    // O título é texto: nenhum <b> vivo; o limpador só reserializa as entidades.
    expect(item).not.toContain('<b>')
    expect(decodeEntities(item.replace(/^<a [^>]*>|<\/a>$/g, ''))).toBe('A <b>&</b>')
  })

  it('dv.table e dv.list limpam', async () => {
    const { html } = await run(`dv.table(["v"], dv.pages('"Notes/Sonda"').map(p => [p.v])); dv.list(dv.pages('"Notes/Sonda"').map(p => p.v))`)
    expect(JSON.stringify(tableFrom(html))).not.toMatch(/onerror/i)
    expect(html).toContain('data-type="list"')
  })

  it('dv.list mantém file.link concatenado com HTML simples', async () => {
    const { html } = await run(`dv.list(dv.pages('"Notes/Ok"').map(p => p.file.link + " — " + p.v))`)
    const items = tableFrom(html.slice(html.indexOf('data-type="list"')))
    expect(items[0]).toBe('<a href="/vault/test-vault/Notes/Ok">Ok</a> — <b>ok</b>')
  })

  it('header, paragraph e span limpam', async () => {
    const { html } = await run('const v = dv.current().v; dv.header(2, v); dv.paragraph(v); dv.span(v)')
    expect(html).not.toMatch(/onerror/i)
  })

  it('header com texto puro não muda', async () => {
    expect((await run('dv.header(2, "Título")')).html).toBe('<h2 class="dataview-header">Título</h2>')
  })

  // S5: o nível ia cru para o nome da tag (`h${level}`).
  it.each([
    ['2 onmouseover=alert(1) x', 'h1'],
    ['"3"', 'h3'],
    ['2.7', 'h2'],
    ['0', 'h1'],
    ['-4', 'h1'],
    ['9', 'h6'],
    ['null', 'h1'],
    ['undefined', 'h1'],
    ['Infinity', 'h1'],
    ['NaN', 'h1'],
    ['[]', 'h1'],
  ])('nível do header vira 1 a 6 (%s → %s)', async (level, tag) => {
    const stubsNivel = [makePage({ path: 'Notes/N', title: 'N', frontmatter: { nivel: '2 onmouseover=alert(1) x' } })]
    const code = level.startsWith('2 on') ? 'dv.header(dv.current().nivel, "Seção")' : `dv.header(${level}, "Seção")`
    const { html } = await executeDataviewJS(code, stubsNivel, stubsNivel[0], 'test-vault', p => p)
    expect(html).toBe(`<${tag} class="dataview-header">Seção</${tag}>`)
  })

  it.each([1, 2, 3, 4, 5, 6])('nível numérico válido sai como antes (%i)', async level => {
    expect((await run(`dv.header(${level}, "S")`)).html).toBe(`<h${level} class="dataview-header">S</h${level}>`)
  })

  // Um `</textarea>` cru num atributo fecharia o pai `textarea` (ou `title`, `script`…) quando a
  // saída do bloco é parseada; com `<` e `>` escapados, o valor fica inteiro no atributo.
  it('o El escapa &, aspas, < e > em atributo', async () => {
    const { html } = await run(
      `const t = dv.container.createEl("textarea"); const a = t.createEl("a"); a.title = '</textarea><img src=x onerror=alert(1)> & "q"'`,
    )
    expect(html).toBe('<textarea><a title="&lt;/textarea&gt;&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot;"></a></textarea>')
  })

  // F1: `String(undefined)` mostrava "undefined".
  it('header, paragraph e span com undefined ou null saem vazios', async () => {
    expect((await run('dv.paragraph(dv.current().semcampo)')).html).toBe('<p></p>')
    expect((await run('dv.header(3, null)')).html).toBe('<h3 class="dataview-header"></h3>')
    expect((await run('dv.span(undefined)')).html).toBe('<span></span>')
    expect((await run('dv.span(null); dv.paragraph(null); dv.header(2)')).html).toBe('<span></span><p></p><h2 class="dataview-header"></h2>')
  })

  it('header, paragraph e span com 0 e false mostram "0" e "false"', async () => {
    expect((await run('dv.span(0); dv.paragraph(false); dv.header(2, 0)')).html)
      .toBe('<span>0</span><p>false</p><h2 class="dataview-header">0</h2>')
  })

  // S1: a regex das células roda antes da limpeza, que reparseia e filtra; um deslocamento de
  // aspas ali não solta handler.
  it('célula com a.internal-link e valor terminado em " href=" sai sem handler', async () => {
    const cell = '<a class="internal-link" title="Fulano href=" aria-label=" onmouseover=alert(1) x" href="Notes/Ok">abrir</a>'
    const { html } = await run(`dv.table(["c"], [[${JSON.stringify(cell)}]]); dv.list([${JSON.stringify(cell)}])`)
    const all = [...html.matchAll(/data-result="([^"]+)"/g)].map(m => Buffer.from(m[1], 'base64').toString('utf-8'))
    expect(all).toHaveLength(2)
    for (const payload of all) {
      expect(payload).not.toMatch(/onmouseover/i)
      expect(payload).not.toMatch(/\son\w+=/i)
    }
  })

  it('célula DQL com a.internal-link e valor terminado em " href=" sai sem handler', () => {
    const v = '<a class="internal-link" title="Fulano href=" aria-label=" onmouseover=alert(1) x" href="Notes/Ok">abrir</a>'
    const s = [makePage({ path: 'Notes/C', title: 'C', frontmatter: { v } })]
    const cell = String(dqlTable('TABLE v FROM "Notes/C"', s).rows[0][1])
    expect(cell).not.toMatch(/onmouseover/i)
  })

  it('número em text: não derruba o bloco', async () => {
    const { html } = await run('dv.container.createEl("b", { text: 7 }); dv.el("i", 8)')
    expect(html).toContain('<b>7</b>')
    expect(html).toMatch(/<i[^>]*>8<\/i>/)
  })

  it('mensagem de erro sai escapada', async () => {
    const { html } = await run('throw new Error("<img src=x onerror=alert(1)>")')
    expect(html).toContain('&lt;img')
    expect(html).not.toContain('<img')
  })

  it('CSS capturado não fecha o <style>', async () => {
    const { css } = await run(`
      const s = document.createElement('style')
      s.innerHTML = 'a{} </STYLE><img src=x onerror=alert(1)>'
      document.head.appendChild(s)
    `)
    expect(css).not.toMatch(/<\/style/i)
    expect(css).toContain('<\\/STYLE')
  })
})
