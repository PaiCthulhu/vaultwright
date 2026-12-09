import { describe, it, expect } from 'vitest'
import { fromHtml } from 'hast-util-from-html'
import { toHtml } from 'hast-util-to-html'
import type { Element, Nodes, Root } from 'hast'
import { createBodyRenderer, type BodyRendererContext } from '../../builder/body-renderer'
import { newSlotNonce, slotMarker, prepareDvBlock, type DvJsContext, type DvSlots } from '../../builder/dataview-slots'
import { renderMarkdown } from '../../builder/markdown'
import { renderCanvas } from '../../builder/plugins/canvas'
import { valueCitesImage } from '../../builder/plugins/properties'
import { LinkResolver } from '../../builder/link-resolver'
import type { ScannedFile } from '../../builder/scanner'
import type { PageMeta } from '../../builder/types'

// ─── Helpers sobre o HTML final ──────────────────────────────────────────────

const URL_PROPS = ['href', 'src', 'xLinkHref', 'action', 'formAction', 'data'] as const

// Todos os elementos, em ordem de documento (conteúdo de <template> incluso).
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

const tags = (html: string) => elements(html).map(e => e.tagName)

function find(html: string, tag: string): Element {
  const el = elements(html).find(e => e.tagName === tag)
  if (!el) throw new Error(`sem <${tag}> em: ${html}`)
  return el
}

const onAttrs = (html: string) => elements(html).flatMap(e => Object.keys(e.properties).filter(k => /^on/i.test(k)))

function urlAttrs(html: string): { tag: string; prop: string; value: unknown }[] {
  return elements(html).flatMap(e =>
    URL_PROPS.filter(p => e.properties[p] !== undefined).map(p => ({ tag: e.tagName, prop: p, value: e.properties[p] })),
  )
}

function toText(node: Nodes): string {
  if (node.type === 'text') return node.value
  if ('children' in node) return node.children.map(toText).join('')
  return ''
}

const js = (code: string) => '```dataviewjs\n' + code + '\n```'
const quote = (md: string) => md.split('\n').map(l => '> ' + l).join('\n')

// ─── Contexto de teste ───────────────────────────────────────────────────────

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

const linkResolver = new LinkResolver([{ title: 'Alvo', relativePath: 'Notes/Alvo' } as ScannedFile])
const current = makePage({
  path: 'Notes/My Note',
  title: 'My Note',
  frontmatter: { URL: '[[Alvo|<img src=x onerror=alert(1)>]]' },
})
const stubs: PageMeta[] = [current, makePage({ path: 'Notes/Alvo', title: 'Alvo' })]

function makeCtx(over: Partial<BodyRendererContext> = {}): BodyRendererContext {
  return {
    stubs,
    current,
    vaultSlug: 'test-vault',
    linkResolver,
    resolveImage: (p: string) => `/vault-assets/test-vault/${p}`,
    css: [],
    nonce: 'n0',
    ...over,
  }
}

const ctx = makeCtx()
const render = createBodyRenderer(ctx)

// ─── Renderizador do corpo ───────────────────────────────────────────────────

describe('createBodyRenderer: saída do Dataview em marcador', () => {
  it('o HTML final não tem marcador', async () => {
    const out = await render(js('dv.paragraph("x")'))
    expect(out).toContain('<p>x</p>')
    expect(out).not.toContain('data-dv-slot')
  })

  it('bloco dentro de callout é trocado', async () => {
    const out = await render('> [!info]\n' + quote(js('dv.paragraph("dentro")')))
    expect(out).toContain('class="vault-callout"')
    expect(out).toContain('dentro')
    expect(out).not.toContain('data-dv-slot')
  })

  it('bloco dentro de callout dentro de callout é trocado', async () => {
    const inner = '> [!note]\n' + quote(js('dv.paragraph("fundo")'))
    const out = await render('> [!info]\n' + quote(inner))
    expect(out).toContain('fundo')
    expect(out).not.toContain('data-dv-slot')
  })

  it('bloco dentro de colunas é trocado', async () => {
    const md = [
      '````col',
      '```col-md',
      'flexGrow=1',
      '===',
      js('dv.paragraph("coluna A")'),
      '```',
      '```col-md',
      'flexGrow=1',
      '===',
      js('dv.paragraph("coluna B")'),
      '```',
      '````',
    ].join('\n')
    const out = await render(md)
    expect(out).toContain('class="vault-columns"')
    expect(out).toContain('<p>coluna A</p>')
    expect(out).toContain('<p>coluna B</p>')
    expect(out).not.toContain('data-dv-slot')
  })

  it('atributo do El não atravessa os passos de string (prova 1)', async () => {
    const out = await render(js('const a = dv.container.createEl("a", { text: "site" }); a.href = String(dv.current().URL)'))
    expect(tags(out)).not.toContain('img')
    expect(onAttrs(out)).toEqual([])
    // O valor fica inteiro no atributo, como texto.
    expect(find(out, 'a').properties.href).toBe('[[Alvo|<img src=x onerror=alert(1)>]]')
  })

  it('atributo do El dentro de callout e de colunas também fica inerte (prova 4)', async () => {
    const block = js('const s = dv.container.createEl("span", { text: "t" }); s.title = String(dv.current().URL)')
    const cols = ['````col', '```col-md', '===', block, '```', '````'].join('\n')
    for (const md of ['> [!info]\n' + quote(block), cols]) {
      const out = await render(md)
      expect(tags(out)).not.toContain('img')
      expect(onAttrs(out)).toEqual([])
    }
  })

  it('wikilink em texto do El vira link com display escapado', async () => {
    const out = await render(js('dv.container.createEl("p", { text: "veja [[Alvo|<b>x</b>]]" })'))
    const a = find(out, 'a')
    expect(a.properties.href).toBe('/vault/test-vault/Notes/Alvo')
    expect(toText(a)).toBe('<b>x</b>')
    expect(tags(out)).not.toContain('b')
  })

  it('wikilink cortado no # não solta handler (prova 3)', async () => {
    const out = await render(js('dv.paragraph(\'[[<b title="[">x</b>]]" onmouseover="alert(2)" >oi\')'))
    expect(onAttrs(out)).toEqual([])
  })

  it('esquema proibido sai do que o script monta', async () => {
    const out = await render(js(`const d = dv.container.createEl("div"); d.innerHTML = '<a href=" JAVA\\nSCRIPT:x">a</a><img src="vbscript:x"><svg><a xlink:href="javascript:x">s</a></svg><form action="javascript:x"><button formaction="javascript:x">b</button></form><object data="javascript:x"></object><a href="obsidian://open?v=x">o</a>'`))
    expect(urlAttrs(out)).toEqual([{ tag: 'a', prop: 'href', value: 'obsidian://open?v=x' }])
  })

  it('texto do bloco não vira markdown (prova 2)', async () => {
    const out = await render(js('dv.span("[clique](javascript:alert(1))")'))
    expect(tags(out)).not.toContain('a')
    expect(out).toContain('[clique](javascript:alert(1))')
  })

  it('marcador digitado no corpo não é trocado', async () => {
    const out = await render('<div data-dv-slot="zz-0"></div>\n\n' + js('dv.paragraph("real")'))
    expect(out.match(/real/g)).toHaveLength(1)
    expect(out).toContain('<div data-dv-slot="zz-0"></div>')
  })

  it('cerca seguida de texto: igual ao antigo', async () => {
    const out = await render(js('dv.container.createEl("div", { text: "a" })') + '\nTexto *solto*')
    expect(out).toContain('Texto *solto*')
    expect(out).not.toContain('<em>')
  })

  it('bloco sem saída não deixa div', async () => {
    expect((await render(js('// nada'))).trim()).toBe('')
  })

  it('bloco sem saída não engole a linha seguinte', async () => {
    const out = await render(js('// nada') + '\nTexto *solto*')
    expect(out).toContain('<em>solto</em>')
  })

  it('o nonce não vaza', async () => {
    const md = js('dv.paragraph("x")') + '\n\n> [!note]\n' + quote(js('dv.span("y")'))
    const a = await createBodyRenderer({ ...ctx, nonce: 'aa' })(md)
    const b = await createBodyRenderer({ ...ctx, nonce: 'bb' })(md)
    expect(a).toBe(b)
    expect(a).not.toContain('aa-')
  })

  // A regex da cerca não conhece comentário nem atributo de HTML cru: o bloco roda e o marcador
  // chega ao rehype dentro deles. Cada build tem o seu nonce, então ele não pode ir para a saída.
  const N1 = 'aaaaaaaaaaaaaaaa'
  const N2 = 'bbbbbbbbbbbbbbbb'
  const twoNonces = async (md: string): Promise<string> => {
    const a = await createBodyRenderer({ ...ctx, nonce: N1 })(md)
    const b = await createBodyRenderer({ ...ctx, nonce: N2 })(md)
    expect(a).toBe(b)
    expect(a).not.toContain(N1)
    expect(b).not.toContain(N2)
    return a
  }

  // Bloco comentado ou dentro de valor de atributo some: um bloco comentado não aparece em lugar
  // nenhum, e a saída num atributo não tem uso. É o `<`/`>` cru em atributo, que o serializador
  // não escapa, que fecharia o comentário (`<!-->`) ou o elemento.
  it('o nonce não vaza: comentário no topo (o bloco some)', async () => {
    const out = await twoNonces('<!--\n' + js('dv.paragraph("x")') + '\n-->\n\ndepois')
    expect(out).toContain('<!--\n\n-->')
    expect(tags(out)).toEqual(['p'])
  })

  it('o nonce não vaza: comentário dentro de callout (o bloco some)', async () => {
    const out = await twoNonces('> [!note]\n' + quote('<!--\n' + js('dv.paragraph("x")') + '\n-->'))
    expect(out).toContain('<!--\n\n-->')
  })

  it('o nonce não vaza: atributo multilinha entre aspas duplas (o marcador quebra o atributo)', async () => {
    await twoNonces('<div title="\n' + js('dv.paragraph("x")') + '\n">a</div>')
  })

  it('o nonce não vaza: atributo multilinha entre aspas simples (o bloco some do valor)', async () => {
    const out = await twoNonces("<div title='\n" + js('dv.paragraph("x")') + "\n'>a</div>")
    expect(find(out, 'div').properties.title).toBe('\n\n')
  })

  it('o nonce não vaza: bloco com --> dentro de comentário some', async () => {
    const out = await twoNonces('<!--\n' + js('dv.paragraph("a --> <b>b</b>")') + '\n-->\n\ndepois')
    expect(out).not.toContain('<b>')
    expect(tags(out)).toEqual(['p'])
    expect(toText(find(out, 'p'))).toBe('depois')
  })

  it.each([
    ['<!-->', '<!--><img src=x onerror=alert(1)>'],
    ['<!--!>', '<!--!><img src=x onerror=alert(2)>'],
  ])('valor com %s num bloco comentado não fecha o comentário (S3)', async (_n, v) => {
    const cur = makePage({ path: 'Notes/My Note', title: 'My Note', frontmatter: { v } })
    const r = createBodyRenderer(makeCtx({ current: cur, stubs: [cur] }))
    const block = js('const a = dv.container.createEl("a", { text: "x" }); a.title = dv.current().v')
    for (const md of ['<!--\n' + block + '\n-->', '> [!info]\n' + quote('<!--\n' + block + '\n-->')]) {
      const out = await r(md)
      expect(tags(out)).not.toContain('img')
      expect(onAttrs(out)).toEqual([])
      expect(out).not.toContain('onerror')
    }
  })

  it('valor com <!--> num atributo multilinha: o bloco some do valor (S3b)', async () => {
    const cur = makePage({ path: 'Notes/My Note', title: 'My Note', frontmatter: { v: '<!--><img src=x onerror=alert(1)>' } })
    const r = createBodyRenderer(makeCtx({ current: cur, stubs: [cur] }))
    const out = await r("<div title='\n" + js('const a = dv.container.createEl("a", { text: "x" }); a.title = dv.current().v') + "\n'>a</div>")
    expect(find(out, 'div').properties.title).toBe('\n\n')
    expect(out).not.toContain('onerror')
  })

  // O navegador lê o <noscript> como texto até o primeiro </noscript>, inclusive um que esteja
  // dentro de atributo; o parse do build (scripting desligado) o lê como elementos.
  it('bloco com ancestral noscript some (S4)', async () => {
    const cur = makePage({ path: 'Notes/My Note', title: 'My Note', frontmatter: { v: '</noscript><img src=x onerror=alert(1)>' } })
    const r = createBodyRenderer(makeCtx({ current: cur, stubs: [cur] }))
    const block = js('const a = dv.container.createEl("a", { text: "x" }); a.title = dv.current().v')
    for (const md of [
      '<noscript>\n' + block + '\n</noscript>',
      // Ancestral, não pai: o marcador fica num <div> dentro do <noscript>.
      '<noscript>\n<div>\n\n' + block + '\n\n</div>\n</noscript>',
      '> [!info]\n' + quote('<noscript>\n' + block + '\n</noscript>'),
    ]) {
      const out = await r(md)
      expect(out).not.toContain('onerror')
      expect(out).not.toContain('<a')
      expect(out).not.toContain('data-dv-slot')
    }
    // Aqui o parser fecha o <p> (e o <noscript> dentro dele) antes do <div>: o bloco fica fora do
    // <noscript>, então entra, e o valor é só texto de um atributo fora dele.
    const out = await r('<noscript><div>\n\n' + block + '\n\n</div></noscript>')
    expect(out).toContain('<p><noscript></noscript></p>')
    expect(onAttrs(out)).toEqual([])
    expect(find(out, 'a').properties.title).toBe('</noscript><img src=x onerror=alert(1)>')
  })

  it('noscript sai da saída do bloco, com o conteúdo (S4)', async () => {
    const cur = makePage({ path: 'Notes/My Note', title: 'My Note', frontmatter: { v: '</noscript><img src=x onerror=alert(1)>' } })
    const r = createBodyRenderer(makeCtx({ current: cur, stubs: [cur] }))
    const out = await r(js(
      'const n = dv.container.createEl("noscript"); const b = n.createEl("b", { text: "x" }); b.title = dv.current().v;' +
      ' dv.container.createEl("div").innerHTML = "<noscript><i>y</i></noscript>"; dv.paragraph("fica")',
    ))
    expect(tags(out)).not.toContain('noscript')
    expect(out).not.toContain('onerror')
    expect(out).toContain('<p>fica</p>')
  })

  // `rewriteInternalLinks` era regex sobre o HTML serializado do El: um valor terminado em ` href=`
  // consumia as aspas do atributo seguinte, e o valor seguinte saía da tag.
  it.each([
    ['dois valores', { apelido: 'Fulano href=', descricao: ' onmouseover=alert(1) x' }, 'apelido', 'descricao'],
    ['o mesmo valor nos dois', { apelido: 'x onmouseover=alert(1) href=' }, 'apelido', 'apelido'],
  ])('valor em atributo de a.internal-link não desloca as aspas (S1): %s', async (_n, fm, k1, k2) => {
    const cur = makePage({ path: 'Notes/My Note', title: 'My Note', frontmatter: fm })
    const r = createBodyRenderer(makeCtx({ current: cur, stubs: [cur] }))
    const block = js(
      `const p = dv.current(); const a = dv.container.createEl('a', { cls: 'internal-link', text: 'abrir' });` +
      ` a.title = p.${k1}; a.setAttribute('aria-label', p.${k2}); a.setAttribute('href', 'Notes/Alvo'); dv.paragraph('depois')`,
    )
    const cols = ['````col', '```col-md', '===', block, '```', '````'].join('\n')
    for (const md of [block, '> [!info]\n' + quote(block), cols]) {
      const out = await r(md)
      expect(onAttrs(out)).toEqual([])
      const a = find(out, 'a')
      expect(a.properties.title).toBe((fm as Record<string, string>)[k1])
      expect(a.properties.ariaLabel).toBe((fm as Record<string, string>)[k2])
      expect(a.properties.href).toBe('/vault/test-vault/Notes/Alvo')
      expect(out).toContain('<p>depois</p>')
    }
  })

  it('galeria legítima: o href do a.internal-link é reescrito e o resto sai igual', async () => {
    const out = await render(js(
      `const c = dv.container.createEl('div', { cls: 'dv-card' });` +
      ` c.createEl('a', { cls: 'dv-card-name internal-link', text: 'Pasta & Cia', attr: { 'data-href': 'Pasta & Cia/Seção', href: 'Pasta & Cia/Seção' } });` +
      ` c.createEl('a', { cls: 'internal-link', text: 'A', attr: { href: '/vault/x/Y' } });` +
      ` c.createEl('a', { cls: 'internal-link', text: 'B', attr: { href: 'https://example.com' } });` +
      ` c.createEl('a', { cls: 'outra', text: 'C', attr: { href: 'Raw/Path' } })`,
    ))
    expect(out).toBe(
      '<div class="dv-card"><a class="dv-card-name internal-link" data-href="Pasta &#x26; Cia/Seção" href="/vault/test-vault/Pasta%20%26%20Cia/Se%C3%A7%C3%A3o">Pasta &#x26; Cia</a>' +
      '<a class="internal-link" href="/vault/x/Y">A</a><a class="internal-link" href="https://example.com">B</a>' +
      '<a class="outra" href="Raw/Path">C</a></div>',
    )
  })

  it('a.internal-link montado por innerHTML também tem o href reescrito', async () => {
    const out = await render(js(`dv.container.createEl('div').innerHTML = '<a class="internal-link" href="Notes/Alvo">Alvo</a>'`))
    expect(find(out, 'a').properties.href).toBe('/vault/test-vault/Notes/Alvo')
  })

  // `renderCaptions` rodava sobre a saída antiga: o embed de imagem no texto do bloco vira imagem
  // de novo, e a imagem entra no `assets.json` (pelo `resolveImage`).
  it('embed de imagem no texto do bloco vira <img> e passa pelo resolveImage (F2)', async () => {
    const seen: string[] = []
    const r = createBodyRenderer(makeCtx({ resolveImage: p => { seen.push(p); return `/vault-assets/test-vault/${p}` } }))
    expect(await r(js('dv.paragraph("![[capa.png]]")'))).toBe('<p><img src="/vault-assets/test-vault/capa.png" alt=""></p>')
    expect(await r(js('dv.container.createEl("div", { text: "a ![[ capa.png |120]] b" })')))
      .toBe('<div>a <img src="/vault-assets/test-vault/capa.png" alt="" width="120"> b</div>')
    expect(seen).toEqual(['capa.png', 'capa.png'])
  })

  // A regra das escritas (`valueCitesImage`) tem de pegar todo valor que o `dv.paragraph` transforma
  // em imagem, inclusive o embed escrito com entidades ou partido por markup que o sanitizador tira.
  it('todo valor que o dv.paragraph transforma em imagem, a regra das escritas recusa', async () => {
    const VALUES = [
      'x ![[capa.png]] y',
      '!&#91;&#91;capa.png&#93;&#93;',
      '!&#x5B;[capa.png]]',
      '!<!---->[[capa.png]]',
      '!<x></x>[[capa.png]]',
      '!<script>x</script>[[capa.png]]',
      '!&#91;<!-- -->&#91;capa.png|leg]]',
    ]
    for (const v of VALUES) {
      const cur = makePage({ path: 'Notes/My Note', title: 'My Note', frontmatter: { v } })
      const out = await createBodyRenderer(makeCtx({ current: cur, stubs: [cur] }))(js('dv.paragraph(dv.current().v)'))
      expect(tags(out), v).toContain('img')
      expect(valueCitesImage(v), v).toBe(true)
    }
  })

  it('embed de imagem com legenda vira figure, com a legenda como texto (F2)', async () => {
    const out = await render(js('dv.container.createEl("div", { text: "![[capa.png|<b>Leg</b> & co|120x80]]" })'))
    expect(out).toBe(
      '<div><figure class="vault-figure"><img src="/vault-assets/test-vault/capa.png" alt="<b>Leg</b> &#x26; co" width="120" height="80">' +
      '<figcaption>&#x3C;b>Leg&#x3C;/b> &#x26; co</figcaption></figure></div>',
    )
  })

  it('embed que não é imagem, script, style e DQL ficam como hoje (F2)', async () => {
    const out = await render(js('dv.paragraph("![[Alvo]]")'))
    expect(out).toBe('<p>!<a href="/vault/test-vault/Notes/Alvo">Alvo</a></p>')
    const raw = await render(js('dv.container.innerHTML = "<style>a{x:\\"![[i.png]]\\"}</style><script>var s = \\"![[i.png]]\\"</script>"'))
    expect(tags(raw)).not.toContain('img')
    const dql = await render('```dataview\nLIST FROM "Notes" WHERE a = "![[img.png|legenda]]"\n```')
    expect(tags(dql)).not.toContain('img')
    expect(tags(dql)).not.toContain('figure')
  })

  it('embed de imagem com src hostil fica no atributo (F2)', async () => {
    const out = await render(js('dv.paragraph(\'![[x" onerror="alert(1).png]]\')'))
    expect(onAttrs(out)).toEqual([])
    expect(find(out, 'img').properties.src).toBe('/vault-assets/test-vault/x" onerror="alert(1).png')
  })

  // `textarea` e `title` são RCDATA: o parser decodifica o `&lt;` que o El escreveu, e um `<img>`
  // posto ali levaria `</textarea>` cru no `src` (o serializador não escapa `<` em atributo), que
  // fecha o elemento no navegador. Neles e nos de texto cru, embed e wikilink ficam como texto.
  it('embed e wikilink dentro de textarea, title e elementos de texto cru ficam texto (F2)', async () => {
    for (const tag of ['textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']) {
      const v = `![[</${tag}><img src=x onerror=alert(1)>.png]] [[</${tag}><img src=x onerror=alert(2)>]] [[Alvo]] ![[capa.png]]`
      const out = await render(js(`dv.container.createEl("${tag}", { text: ${JSON.stringify(v)} })`))
      expect(onAttrs(out)).toEqual([])
      expect(tags(out)).toEqual([tag])
      if (tag === 'textarea' || tag === 'title') expect(toText(find(out, tag))).toBe(v)
    }
  })

  it('cerca dentro de bloco de código: o marcador vira o HTML do bloco, sem nonce', async () => {
    // A regex da cerca não conhece blocos de código: como antes, o bloco roda e a saída aparece
    // como texto do código. O marcador chega ao rehype como texto, e não pode levar o nonce.
    const fenced = (code: string) => ['````md', js(code), '````'].join('\n')
    const md = fenced('dv.paragraph("x")') + '\n\n> [!note]\n' + quote(fenced('dv.span("y")'))
    const a = await createBodyRenderer({ ...ctx, nonce: 'aa' })(md)
    const b = await createBodyRenderer({ ...ctx, nonce: 'bb' })(md)
    expect(a).toBe(b)
    expect(a).not.toContain('data-dv-slot')
    const codes = elements(a).filter(e => e.tagName === 'code').map(toText)
    expect(codes).toEqual(['<p>x</p>\n', '<span>y</span>\n'])
  })

  it('marcador em texto que sai cru (script) só some, sem fechar a tag', async () => {
    const block = js('const s = dv.container.createEl("span"); s.title = "</script><img src=x onerror=alert(1)>"')
    const out = await render('<script>\n' + block + '\n</script>\n\ndepois')
    expect(out).not.toContain('data-dv-slot')
    expect(tags(out)).not.toContain('img')
    expect(onAttrs(out)).toEqual([])
    expect(toText(find(out, 'script')).trim()).toBe('')
  })

  it('ordem dos blocos e do CSS', async () => {
    const css: string[] = []
    const r = createBodyRenderer(makeCtx({ css }))
    const block = (name: string) => js(
      `const s = document.createElement("style"); s.textContent = ".${name}{color:red}"; document.head.appendChild(s); dv.paragraph("bloco ${name}")`,
    )
    const out = await r(block('a') + '\n\nmeio\n\n' + block('b'))
    const ia = out.indexOf('bloco a')
    const im = out.indexOf('meio')
    const ib = out.indexOf('bloco b')
    expect(ia).toBeGreaterThanOrEqual(0)
    expect(ia).toBeLessThan(im)
    expect(im).toBeLessThan(ib)
    expect(css).toEqual(['.a{color:red}', '.b{color:red}'])
  })

  it('canvas: cada nó de texto troca os seus marcadores', async () => {
    const canvas = JSON.stringify({
      nodes: [
        { id: 't1', type: 'text', text: js('dv.paragraph("nó um")'), x: 0, y: 0, width: 100, height: 100 },
        { id: 't2', type: 'text', text: '# Título\n\n' + js('dv.paragraph("nó dois")'), x: 0, y: 200, width: 100, height: 100 },
      ],
    })
    const out = await renderCanvas(canvas, createBodyRenderer(makeCtx()), p => p, linkResolver, 'test-vault')
    expect(out).toContain('<p>nó um</p>')
    expect(out).toContain('<p>nó dois</p>')
    expect(out).not.toContain('data-dv-slot')
  })

  it('rótulo com ** no dv.table chega inteiro', async () => {
    const out = await render(js('dv.table(["**x**"], [[1]])'))
    const div = elements(out).find(e => e.tagName === 'div' && String(e.properties.className) === 'dataview-result')
    expect(div).toBeDefined()
    expect(JSON.parse(decodeURIComponent(String(div!.properties.dataColumns)))).toEqual(['**x**'])
  })

  it('DQL vira marcador e o placeholder chega intacto', async () => {
    const out = await render('```dataview\nTABLE file.name FROM "Notes"\n```')
    expect(out).toContain('class="dataview-result"')
    expect(out).toContain('data-type="table"')
    expect(out).not.toContain('data-dv-slot')
  })

  it('aviso de DQL não suportado continua texto, sem virar link', async () => {
    const out = await render('```dataview\nLIST FROM [[Alvo]]\n```')
    expect(out).toContain('dataview-error')
    expect(out).toContain('[[Alvo]]')
    expect(tags(out)).not.toContain('a')
  })

  it('cabeçalho do Dataview ganha id do rehype-slug', async () => {
    const out = await render(js('dv.header(2, "Seção Um")'))
    expect(find(out, 'h2').properties.id).toBe('seção-um')
  })
})

// ─── Peças do marcador ───────────────────────────────────────────────────────

describe('dataview-slots', () => {
  const wl: DvJsContext = {
    vaultSlug: 'test-vault',
    wikilinks: t => linkResolver.replaceWikilinksEscaped(t, 'test-vault'),
    resolveImage: p => `/vault-assets/test-vault/${p}`,
  }

  it('newSlotNonce dá 16 dígitos hex, diferentes a cada chamada', () => {
    const a = newSlotNonce()
    expect(a).toMatch(/^[0-9a-f]{16}$/)
    expect(newSlotNonce()).not.toBe(a)
  })

  it('slotMarker monta o div', () => {
    expect(slotMarker('ab-3')).toBe('<div data-dv-slot="ab-3"></div>')
  })

  // N1b: o `hast-util-to-html` grava cru o texto de `style`/`script` também no MathML, onde o
  // navegador os lê como elementos comuns: um `</style>` no texto fecha o elemento, e o `<img>`
  // que vem depois sai do conteúdo estrangeiro. No SVG o serializador já escapa o texto.
  it('prepareDvBlock tira style e script com ancestral math, com o conteúdo (N1b)', () => {
    const html = toHtml(prepareDvBlock(
      '<math><mi>x</mi><style>&lt;/style&gt;&lt;img src=x onerror=alert(1)&gt;</style>' +
      '<mrow><script>&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;</script></mrow></math>' +
      '<svg><style>&lt;/style&gt;&lt;img src=x&gt;</style></svg><style>a{}</style>',
      null,
    ))
    expect(html).toBe(
      '<math><mi>x</mi><mrow></mrow></math><svg><style>&#x3C;/style>&#x3C;img src=x></style></svg><style>a{}</style>',
    )
  })

  it('prepareDvBlock não troca wikilink dentro de script e style', () => {
    const tree = prepareDvBlock('<style>a[x="[[Alvo]]"]{}</style><script>var s = "[[Alvo]]"</script><p>[[Alvo]]</p>', wl)
    const html = toHtml(tree)
    expect(html).toContain('<style>a[x="[[Alvo]]"]{}</style>')
    expect(html).toContain('<script>var s = "[[Alvo]]"</script>')
    expect(html).toContain('<p><a href="/vault/test-vault/Notes/Alvo">Alvo</a></p>')
  })

  it('prepareDvBlock alcança o conteúdo de <template>', () => {
    const tree = prepareDvBlock('<template><a href="javascript:x">[[Alvo]]</a></template>', wl)
    const html = toHtml(tree)
    expect(html).not.toContain('javascript:')
    expect(html).toContain('href="/vault/test-vault/Notes/Alvo"')
  })

  it('prepareDvBlock mantém o esquema permitido e a URL relativa', () => {
    const tree = prepareDvBlock('<a href="https://x.test/">a</a><img src="/vault-assets/v/i.png"><a href="obsidian://open">o</a>', wl)
    expect(urlAttrs(toHtml(tree)).map(u => u.value)).toEqual(['https://x.test/', '/vault-assets/v/i.png', 'obsidian://open'])
  })

  it('renderMarkdown sem dvSlots deixa o marcador como está', async () => {
    const out = await renderMarkdown(slotMarker('n0-0'))
    expect(out).toContain('<div data-dv-slot="n0-0"></div>')
  })

  it('prepareDvBlock sem wikilinks (null) não mexe no texto, mas confere o esquema', () => {
    const html = toHtml(prepareDvBlock('<p>[[Alvo]]</p><a href="javascript:x">[[Alvo]]</a>', null))
    expect(html).toBe('<p>[[Alvo]]</p><a>[[Alvo]]</a>')
  })

  it('renderMarkdown com dvSlots troca os ids do mapa; com o nonce certo e id ausente, o marcador some', async () => {
    const blocks = new Map<string, Root>([['n0-0', prepareDvBlock('<p>trocado</p>', wl)]])
    const slots: DvSlots = { nonce: 'n0', blocks }
    const md = [slotMarker('n0-0'), slotMarker('zz-9'), slotMarker('n0-9')].join('\n\n')
    const out = await renderMarkdown(md, { dvSlots: slots })
    expect(out).toContain('<p>trocado</p>')
    // Outro nonce: não é marcador deste build, fica como está.
    expect(out).toContain('<div data-dv-slot="zz-9"></div>')
    expect(out).not.toContain('n0-')
  })

  it('o mesmo id duas vezes: cada ocorrência recebe a sua cópia', async () => {
    const blocks = new Map<string, Root>([['n0-0', prepareDvBlock('<h2>Seção</h2>', wl)]])
    const out = await renderMarkdown(`${slotMarker('n0-0')}\n\n${slotMarker('n0-0')}`, { dvSlots: { nonce: 'n0', blocks } })
    // Com os mesmos nós nos dois lugares, o rehype-slug daria `seção-1` aos dois.
    expect(elements(out).filter(e => e.tagName === 'h2').map(e => e.properties.id)).toEqual(['seção', 'seção-1'])
  })
})

describe('createBodyRenderer: ids que escondem globais', () => {
  it('dv.header com valor __next_f ganha prefixo', async () => {
    const cur = makePage({ path: 'Notes/My Note', title: 'My Note', frontmatter: { v: '__next_f' } })
    const r = createBodyRenderer(makeCtx({ current: cur, stubs: [cur] }))
    const out = await r(js('dv.header(2, dv.current().v)'))
    expect(out).toContain('id="user-content-__next_f"')
    expect(out).not.toContain('id="__next_f"')
  })
})
