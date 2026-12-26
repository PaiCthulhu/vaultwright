// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { createBodyRenderer } from '../../builder/body-renderer'
import { LinkResolver } from '../../builder/link-resolver'
import { renderCanvas } from '../../builder/plugins/canvas'
import type { PageMeta } from '../../builder/types'

// HTML cru de uma nota não troca a base das URLs nem encobre o que é de `document` e `window`.

const links = new LinkResolver([])

function renderer(dataview: 'run' | 'off' = 'run') {
  const current: PageMeta = { path: 'N', title: 'N', frontmatter: {}, allFields: {}, html: '', outlinks: [], tags: [], css: '' }
  return createBodyRenderer({
    stubs: [], current, vaultSlug: 'v', linkResolver: links, resolveImage: p => p, css: [], nonce: 'abc', dataview,
  })
}

function load(html: string): Document {
  const doc = document.implementation.createHTMLDocument()
  doc.body.innerHTML = html
  return doc
}

// As propriedades que o documento ganha dos elementos, pela regra da especificação ("named elements" de
// Document). O jsdom não a implementa: nele `document.createElement` nunca é encoberto.
function exposed(doc: Document): string[] {
  const named = [...doc.querySelectorAll('embed[name], form[name], iframe[name], img[name], object[name]')]
  const byId = [...doc.querySelectorAll('object[id], img[name][id]')]
  return [...named.map(el => el.getAttribute('name')!), ...byId.map(el => el.id)]
}

const TAGS = ['embed', 'form', 'iframe', 'img', 'object']
const BAD = '<base href="https://x.test/" target="_top">' +
  TAGS.map(t => `<${t} name="createElement" id="createElement"></${t}>`).join('')
const canvas = (text: string) => renderCanvas(
  JSON.stringify({ nodes: [{ id: '1', type: 'text', x: 0, y: 0, width: 9, height: 9, text }] }), renderer(), p => p, links, 'v')

describe('HTML cru que alcançaria o documento', () => {
  it('sem tratamento, cada um encobriria o método', () => {
    for (const t of TAGS) expect(exposed(load(`<${t} name="createElement"></${t}>`)), t).toEqual(['createElement'])
    expect(exposed(load('<object id="createElement"></object>'))).toEqual(['createElement'])
  })

  it.each([
    ['corpo', () => renderer()(BAD)],
    ['no meio de um parágrafo', () => renderer()(`a ${BAD} b`)],
    ['callout', () => renderer()(`> [!info] ${BAD}\n> ${BAD}`)],
    ['coluna', () => renderer()('````col\n```col-md\n' + BAD + '\n```\n````')],
    ['saída do DataviewJS', () => renderer()('```dataviewjs\ndv.container.createEl("div").innerHTML = ' + JSON.stringify(BAD) + '\n```')],
    ['valor na saída do Dataview', () => renderer()('```dataviewjs\ndv.paragraph(' + JSON.stringify(BAD) + ')\n```')],
    ['legenda', () => renderer()(`![[a.png|${BAD}]]`)],
    ['nó de canvas', () => canvas(BAD)],
    ['versão do histórico', () => renderer('off')(BAD)],
  ])('%s', async (_, render) => {
    const doc = load(await render())
    expect(doc.querySelector('base')).toBeNull()
    expect(typeof doc.createElement).toBe('function')
    expect(exposed(doc)).toEqual([])
  })

  it('dentro de um <template> também', async () => {
    const doc = load(await renderer()('<template><base href="/x"><img name="body"></template>'))
    expect(doc.querySelector('template')!.innerHTML).toBe('<img>')
  })
})

// Um campo esconde do formulário dele a propriedade com o seu `name` ou `id`, e uma imagem dentro do
// formulário também. O jsdom não faz isso, então a regra da especificação é conferida aqui à mão.
// Os membros vêm do jsdom, para a lista do builder não ficar para trás. Fora os que só espelham um
// atributo: ninguém os lê ao subir a árvore, e um campo `id` ou `role` é comum em busca externa.
const REFLECTED = /^(aria[A-Z].*|id|part|prefix|role|slot)$/
const MEMBERS = [EventTarget, Node, Element]
  .flatMap(c => Object.getOwnPropertyNames(c.prototype))
  .filter(n => !/^(on.*|[A-Z_]+|constructor)$/.test(n) && !REFLECTED.test(n))
const CONTROLS = ['button', 'fieldset', 'input', 'object', 'output', 'select', 'textarea']

function hiddenFromForm(doc: Document): string[] {
  const els = [...doc.querySelectorAll([...CONTROLS, 'img'].join())]
  return els.flatMap(el => [el.id, el.getAttribute('name') ?? '']).filter(n => MEMBERS.includes(n))
}

describe('campo que esconderia uma propriedade do formulário', () => {
  // `<input name="parentNode">` fazia o React subir do formulário para o campo e de volta, sem fim.
  const FIELDS = [...CONTROLS, 'img'].flatMap(t => [`<${t} name="parentNode"></${t}>`, `<${t} id="parentNode"></${t}>`]).join('')
  const FORM = `<form id="f"><b>x</b>${FIELDS}</form>`

  it('sem tratamento, todos esconderiam', () => {
    expect(hiddenFromForm(load(FORM))).toHaveLength(16)
  })

  it.each([
    ['corpo', () => renderer()(FORM)],
    ['campo fora do formulário, ligado por `form`', () => renderer()('<form id="f"></form>\n\n<button form="f" name="parentNode">x</button>')],
    ['callout', () => renderer()(`> [!info] T\n> ${FORM}`)],
    ['coluna', () => renderer()('````col\n```col-md\n' + FORM + '\n```\n````')],
    ['saída do DataviewJS', () => renderer()('```dataviewjs\ndv.container.createEl("div").innerHTML = ' + JSON.stringify(FORM) + '\n```')],
    ['nó de canvas', () => canvas(FORM)],
    ['versão do histórico', () => renderer('off')(FORM)],
  ])('%s', async (_, render) => {
    const doc = load(await render())
    expect(doc.querySelector('form')).not.toBeNull()
    expect(hiddenFromForm(doc)).toEqual([])
  })

  it('todo membro de EventTarget, Node e Element', async () => {
    const html = await renderer()(`<form>${MEMBERS.map(n => `<input name="${n}"><input id="${n}">`).join('')}</form>`)
    expect(hiddenFromForm(load(html))).toEqual([])
  })

  it('o rótulo e o link continuam achando o campo', async () => {
    const doc = load(await renderer()('> [!info] T\n> <form><label for="children">r</label><input id="children"></form>\n\n[ir](#children)'))
    expect(doc.getElementById(doc.querySelector('label')!.htmlFor)?.localName).toBe('input')
    expect(doc.getElementById('children')!.nextElementSibling?.localName).toBe('input')
    expect(doc.querySelectorAll('#children')).toHaveLength(1)
  })

  it('botões de rádio do mesmo grupo continuam no mesmo grupo', async () => {
    const doc = load(await renderer()('<form><input type="radio" name="children"><input type="radio" name="children"></form>'))
    const [a, b] = [...doc.querySelectorAll('input')].map(el => el.name)
    expect(a).toBe(b)
    expect(a).not.toBe('')
  })
})

describe('o que usa `name` e `id` de verdade continua', () => {
  it('âncora legada: o link acha o <a name>', async () => {
    const doc = load(await renderer()('<a name="secao"></a>\n\n[ir](#secao)'))
    const href = doc.querySelector('a[href]')!.getAttribute('href')!
    expect(doc.getElementsByName(href.slice(1))[0].localName).toBe('a')
  })

  it('o id de um <object> passa para uma âncora logo antes dele', async () => {
    const html = await renderer()('> [!info] T\n> <object id="video" data="v.mp4"></object>')
    expect(html).toContain('<span id="video"></span><object data="v.mp4"></object>')
    expect(html.match(/<span id=/g)).toHaveLength(1)
  })

  it.each([
    '<input type="radio" name="g">',
    '<details name="g"><summary>s</summary></details>',
    '<map name="m"><area shape="default"></map>',
    '<meta name="k" content="v">',
    '<svg><g name="n" id="k"></g></svg>',
    '<img id="foto">',
    '<form id="createElement"></form>',
    '<form action="https://x.test/"><label for="q">b</label><input id="q" name="q"><input name="id"><input name="title"></form>',
    '<p id="children">t</p>',
  ])('%s sai igual', async html => {
    expect(await renderer()(`<div>${html}</div>`)).toBe(`<div>${html}</div>`)
  })
})
