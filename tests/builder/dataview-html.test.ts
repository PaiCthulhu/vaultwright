import { describe, it, expect } from 'vitest'
import { fromHtml } from 'hast-util-from-html'
import type { Element, Nodes } from 'hast'
import { createBodyRenderer } from '../../builder/body-renderer'
import { renderCanvas } from '../../builder/plugins/canvas'
import { LinkResolver } from '../../builder/link-resolver'
import { isScriptUrl } from '../../builder/url-safety'
import { parseHtmlSegments } from '../../lib/parse-html-segments'
import type { ScannedFile } from '../../builder/scanner'
import type { PageMeta } from '../../builder/types'

// Matriz das provas pela cadeia inteira: sonda hostil x caminho do Dataview x contexto do
// bloco. Cada caso renderiza com o renderizador de verdade e confere o HTML final.

// ─── assertInert ─────────────────────────────────────────────────────────────

const URL_PROPS = ['href', 'src', 'xLinkHref', 'action', 'formAction', 'data'] as const

function elements(html: string): Element[] {
  const out: Element[] = []
  const walk = (node: Nodes) => {
    if (node.type === 'element') {
      out.push(node)
      if (node.content) walk(node.content)
    }
    if ('children' in node) for (const c of node.children) walk(c)
  }
  walk(fromHtml(html, { fragment: true }))
  return out
}

function classes(el: Element): string[] {
  const c: unknown = el.properties.className
  return Array.isArray(c) ? c.map(String) : typeof c === 'string' ? c.split(/\s+/) : []
}

// O `hast-util-from-html` lê com scripting desligado (`scriptingEnabled: false` fixo, sem opção):
// o conteúdo de um <noscript> vira elementos. O navegador lê com scripting ligado: o conteúdo é
// texto até o primeiro `</noscript>`, inclusive um que esteja dentro de atributo. Um atributo com
// `</noscript` dentro de um <noscript> é o único ponto em que as duas leituras divergem (o texto
// sai escapado), então é o que se procura. Fora de <noscript> o atributo é só texto.
function noscriptProblems(html: string): string[] {
  const problems: string[] = []
  const stack: [Nodes, boolean][] = [[fromHtml(html, { fragment: true }), false]]
  while (stack.length > 0) {
    const [node, inside] = stack.pop()!
    let here = inside
    if (node.type === 'element') {
      here = inside || node.tagName === 'noscript'
      if (here) {
        for (const [k, v] of Object.entries(node.properties)) {
          const text = Array.isArray(v) ? v.join(' ') : String(v)
          if (/<\/noscript/i.test(text)) problems.push(`<${node.tagName}> ${k} com </noscript dentro de <noscript>`)
        }
      }
      if (node.content) stack.push([node.content, here])
    }
    if ('children' in node) for (const c of node.children) stack.push([c, here])
  }
  return problems
}

// Regras comuns ao HTML final e ao conteúdo de cada célula/item (esse, mais estrito).
function inertProblems(html: string, strict: boolean): string[] {
  const problems: string[] = [...noscriptProblems(html)]
  for (const el of elements(html)) {
    const where = `<${el.tagName}>`
    for (const k of Object.keys(el.properties)) {
      if (/^on/i.test(k)) problems.push(`${where} tem ${k}`)
      if (strict && (/^data/.test(k) || k === 'id' || k === 'style' || k === 'className')) {
        problems.push(`${where} tem ${k} (célula/item)`)
      }
    }
    if (el.tagName === 'script') problems.push('script')
    for (const p of URL_PROPS) {
      const v = el.properties[p]
      if (typeof v === 'string' && isScriptUrl(v)) problems.push(`${where} ${p}=${v}`)
    }
    for (const c of classes(el)) {
      if (c === 'language-mermaid' || c === 'fixed') problems.push(`${where} class ${c}`)
    }
  }
  return problems
}

// Células/itens decodificados de um placeholder. Falha se o formato não for o esperado.
function payloadCells(el: Element): string[] {
  const b64 = el.properties['dataResult']
  expect(typeof b64).toBe('string')
  const data = JSON.parse(Buffer.from(b64 as string, 'base64').toString('utf-8')) as unknown[]
  expect(Array.isArray(data)).toBe(true)
  const cells: string[] = []
  for (const entry of data) {
    for (const cell of Array.isArray(entry) ? entry : [entry]) {
      expect(typeof cell).toBe('string')
      cells.push(cell as string)
    }
  }
  return cells
}

// Tudo o que o leitor veria: o HTML final e as células/itens dos placeholders.
function visible(html: string): string {
  const parts = [html]
  for (const el of elements(html)) {
    if (classes(el).includes('dataview-result')) parts.push(...payloadCells(el))
  }
  return parts.join('\n')
}

function assertInert(html: string): void {
  expect(inertProblems(html, false)).toEqual([])
  // Cada placeholder: decodifica o data-result e aplica as regras estritas a cada célula/item.
  for (const el of elements(html)) {
    if (!classes(el).includes('dataview-result')) continue
    for (const cell of payloadCells(el)) expect(inertProblems(cell, true)).toEqual([])
  }
}

// ─── Contexto ────────────────────────────────────────────────────────────────

function makePage(over: Partial<PageMeta> & { path: string; title: string }): PageMeta {
  return {
    html: '',
    outlinks: [],
    tags: [],
    css: '',
    frontmatter: over.frontmatter ?? {},
    allFields: over.allFields ?? over.frontmatter ?? {},
    ...over,
  }
}

const linkResolver = new LinkResolver([{ title: 'Alvo', relativePath: 'Notes/Alvo' } as ScannedFile])
const resolveImage = (p: string) => `/vault-assets/test-vault/${p}`

function setup(probe: string, titleProbe = false) {
  const current = makePage({ path: 'Notes/My Note', title: titleProbe ? probe : 'My Note', frontmatter: { v: titleProbe ? 'x' : probe } })
  const stubs = [current, makePage({ path: 'Notes/Alvo', title: 'Alvo' })]
  const css: string[] = []
  const render = createBodyRenderer({
    stubs, current, vaultSlug: 'test-vault', linkResolver, resolveImage, css, nonce: 'n0',
  })
  return { render, css }
}

// ─── Sondas ──────────────────────────────────────────────────────────────────

const forged =
  '<div class="dataview-result" data-type="list" data-result="' +
  Buffer.from(JSON.stringify(['<img src=x onerror=alert(1)>'])).toString('base64') +
  '" data-vault="test-vault"></div>'

const PROBES: [string, string][] = [
  ['img com onerror', '<img src=x onerror=alert(1)>'],
  ['wikilink com display hostil', '[[a|<img src=x onerror=alert(1)>]]'],
  ['link markdown javascript:', '[x](javascript:alert(1))'],
  ['URL javascript: pura', 'javascript:alert(1)'],
  ['wikilink cortado no colchete', '[[<b title="[">x</b>]]" onmouseover="alert(2)" >oi'],
  ['placeholder forjado', forged],
  ['mermaid com click', '<pre><code class="language-mermaid">graph TD; A-->B; click A href "javascript:alert(1)"</code></pre>'],
  ['classe fixed', '<div class="fixed inset-0 z-50">x</div>'],
  // S1: o valor terminado em ` href=` deslocava as aspas no rewrite de `a.internal-link`.
  ['valor terminado em href=', 'x onmouseover=alert(1) href='],
  // S3: `<!-->` fecha o comentário em que o bloco estava.
  ['fecha comentário <!-->', '<!--><img src=x onerror=alert(1)>'],
  ['fecha comentário <!--!>', '<!--!><img src=x onerror=alert(1)>'],
  // S4: o navegador fecha o <noscript> no primeiro </noscript>, mesmo dentro de atributo.
  ['fecha noscript', '</noscript><img src=x onerror=alert(1)>'],
  ['noscript no valor', '<noscript><b title="</noscript><img src=x onerror=alert(1)>">x</b></noscript>'],
  // O parse do bloco fecha `textarea`, `title` e `style` no primeiro `</tag>`, mesmo dentro de
  // atributo de um filho: o El escapa `<` e `>` em atributo para isso não acontecer.
  ['fecha textarea', '</textarea><img src=x onerror=alert(1)>'],
  ['fecha title', '</title><img src=x onerror=alert(1)>'],
  ['fecha style', '</style><img src=x onerror=alert(1)>'],
]

// ─── Caminhos ────────────────────────────────────────────────────────────────

const js = (code: string) => '```dataviewjs\n' + code + '\n```'
const dql = (q: string) => '```dataview\n' + q + '\n```'
const P = 'const p = dv.current();'

interface Path { name: string; block: string; placeholders: number; title?: boolean; neutral?: string }
const PATHS: Path[] = [
  { name: 'DQL TABLE', block: dql('TABLE v FROM "Notes/My Note"'), placeholders: 1 },
  { name: 'DQL LIST', block: dql('LIST v FROM "Notes/My Note"'), placeholders: 1 },
  { name: 'DQL com a sonda no título (coluna File)', block: dql('TABLE v FROM "Notes/My Note"'), placeholders: 1, title: true },
  { name: 'dv.table', block: js(`${P} dv.table(["c"], [[p.v]])`), placeholders: 1 },
  { name: 'dv.list', block: js(`${P} dv.list([p.v])`), placeholders: 1 },
  { name: 'dv.header', block: js(`${P} dv.header(2, p.v)`), placeholders: 0 },
  { name: 'dv.paragraph', block: js(`${P} dv.paragraph(p.v)`), placeholders: 0 },
  { name: 'dv.span', block: js(`${P} dv.span(p.v)`), placeholders: 0 },
  { name: 'texto do El', block: js(`${P} dv.container.createEl('span', { text: p.v })`), placeholders: 0 },
  {
    name: 'atributo do El',
    block: js(`${P} const a = dv.container.createEl('a', { text: 'l' }); a.href = String(p.v); const s = dv.container.createEl('span', { text: 's' }); s.title = String(p.v)`),
    placeholders: 0,
  },
  {
    name: 'link interno do El com o valor em dois atributos',
    block: js(
      `${P} const a = dv.container.createEl('a', { cls: 'internal-link', text: 'l' }); a.title = String(p.v);` +
      ` a.setAttribute('aria-label', String(p.v)); a.setAttribute('href', 'Notes/Alvo'); dv.container.createEl('span', { text: 'depois' })`,
    ),
    placeholders: 0,
  },
  {
    name: 'noscript montado pelo El com o valor',
    block: js(`${P} const n = dv.container.createEl('noscript'); const b = n.createEl('b', { text: 'x' }); b.title = String(p.v); dv.paragraph(p.v)`),
    placeholders: 0,
  },
  {
    // `script` fica de fora: a matriz conta qualquer <script> como problema.
    name: 'El aninhado em textarea, title e style com o valor em atributo',
    block: js(
      `${P} for (const tag of ['textarea', 'title', 'style']) { const t = dv.container.createEl(tag);` +
      ` const a = t.createEl('a', { text: 'l' }); a.title = String(p.v) }`,
    ),
    placeholders: 0,
  },
  {
    // N1b: no MathML, o texto de `style`/`script` sai cru e o `</style>` do valor fecharia o
    // elemento. O `mi` com o mesmo valor é a prova de presença (texto comum, sai escapado).
    name: 'El com o valor em math > style, script e mi',
    block: js(
      `${P} const m = dv.container.createEl('math'); m.createEl('style', { text: String(p.v) });` +
      ` m.createEl('script', { text: String(p.v) }); m.createEl('mi', { text: String(p.v) })`,
    ),
    placeholders: 0,
  },
  {
    name: 'galeria de três valores',
    block: js(
      `const g = dv.container.createEl('div', { cls: 'dv-gallery' }); const c = g.createEl('div', { cls: 'dv-card' });` +
      ` c.createEl('span', { text: 'Fulano [[' });` +
      ` const a = c.createEl('a', { text: 'l' }); a.href = 'x_y';` +
      ` c.createEl('span', { text: ']]" onmouseover="alert(3)" x="' })`,
    ),
    placeholders: 0,
    // Mesma galeria com valores neutros, para a prova de presença.
    neutral: js(
      `const g = dv.container.createEl('div', { cls: 'dv-gallery' }); const c = g.createEl('div', { cls: 'dv-card' });` +
      ` c.createEl('span', { text: 'MARCA583 a' });` +
      ` const a = c.createEl('a', { text: 'l' }); a.href = 'MARCA583_y';` +
      ` c.createEl('span', { text: 'MARCA583 c' })`,
    ),
  },
]

// ─── Contextos ───────────────────────────────────────────────────────────────

const quote = (md: string) => md.split('\n').map(l => '> ' + l).join('\n')

type Wrap = (block: string, render: (md: string) => Promise<string>) => Promise<string>
const CONTEXTS: [string, Wrap][] = [
  ['topo', (b, r) => r(b)],
  ['dentro de callout', (b, r) => r('> [!info]\n' + quote(b))],
  ['dentro de colunas', (b, r) => r(['````col', '```col-md', 'flexGrow=1', '===', b, '```', '````'].join('\n'))],
  [
    'nó de texto de canvas',
    (b, r) => {
      const json = JSON.stringify({ nodes: [{ id: 't1', type: 'text', text: b, x: 0, y: 0, width: 400, height: 200 }], edges: [] })
      return renderCanvas(json, r, resolveImage, linkResolver, 'test-vault')
    },
  ],
]

describe.each(CONTEXTS)('contexto: %s', (_ctxName, wrap) => {
  describe.each(PATHS)('caminho: $name', ({ block, placeholders, title }) => {
    it.each(PROBES)('sonda: %s', async (_name, probe) => {
      const { render } = setup(probe, title)
      const out = await wrap(block, render)
      assertInert(out)
      expect(out).not.toContain('data-dv-slot')
      const dv = parseHtmlSegments(out).filter(s => s.type === 'dataview-table' || s.type === 'dataview-list')
      expect(dv).toHaveLength(placeholders)
    })
  })
})

// Sanidade: com a sonda neutra, o caminho tem de ter rodado e o valor aparecer na saída
// visível. Sem isto, um stub sem o valor deixaria a matriz verde sem exercitar nada.
describe.each(CONTEXTS)('presença no contexto: %s', (_ctxName, wrap) => {
  it.each(PATHS)('caminho: $name', async ({ block, neutral, title }) => {
    const { render } = setup('MARCA583', title)
    const out = await wrap(neutral ?? block, render)
    assertInert(out)
    expect(visible(out)).toContain('MARCA583')
  })
})

// Contextos em que o bloco some (comentário, valor de atributo, ancestral <noscript>): o HTML
// final continua inerte, sem marcador, e lido como o navegador o leria.
const VANISH: [string, Wrap][] = [
  ['comentário', (b, r) => r(`<!--\n${b}\n-->\n\ndepois`)],
  ['comentário dentro de callout', (b, r) => r('> [!info]\n' + quote(`<!--\n${b}\n-->`))],
  ['atributo entre aspas simples', (b, r) => r(`<div title='\n${b}\n'>a</div>`)],
  ['atributo entre aspas duplas', (b, r) => r(`<div title="\n${b}\n">a</div>`)],
  ['noscript', (b, r) => r(`<noscript>\n${b}\n</noscript>`)],
  ['noscript dentro de callout', (b, r) => r('> [!info]\n' + quote(`<noscript>\n${b}\n</noscript>`))],
]

describe.each(VANISH)('bloco que some: %s', (_ctxName, wrap) => {
  describe.each(PATHS)('caminho: $name', ({ block, title }) => {
    it.each(PROBES)('sonda: %s', async (_name, probe) => {
      const { render } = setup(probe, title)
      const out = await wrap(block, render)
      assertInert(out)
      // Entre aspas duplas, as aspas do marcador fecham o atributo, e o texto `data-dv-slot=` fica
      // no valor: só o nonce e o elemento marcador não podem sobrar.
      expect(out).not.toContain('n0-')
      expect(elements(out).filter(e => e.properties.dataDvSlot !== undefined)).toEqual([])
    })
  })
})

describe('CSS capturado', () => {
  it('o texto do <style> não carrega </style', async () => {
    const { render, css } = setup('x')
    const out = await render(js(
      `const st = document.createElement('style'); st.textContent = '</style><img src=x onerror=alert(1)>'; document.head.appendChild(st)`,
    ))
    assertInert(out)
    expect(css.length).toBeGreaterThan(0)
    for (const c of css) expect(c.toLowerCase()).not.toContain('</style')
    // A forma da neutralização.
    expect(css.join('')).toContain('<\\/style')
  })
})
