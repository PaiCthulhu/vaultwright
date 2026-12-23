/**
 * Saída do Dataview fora dos passos de string do corpo.
 *
 * Cada bloco DataviewJS/DQL vira no markdown um marcador opaco (`slotMarker`), e o HTML do bloco
 * vai para um mapa da página como árvore hast (`prepareDvBlock`). `applyObsidianCompat`, legendas,
 * wikilinks em string e remark só veem o marcador; o `rehypeDvSlots` do `renderMarkdown` de fora
 * troca o marcador pelos nós do bloco, depois do `rehype-raw`. Por quê: esses passos não entendem
 * HTML e reescreviam o que o `El` escapou (um wikilink dentro de atributo virava tag, um texto
 * virava link markdown). Pelo mesmo motivo, nada entre a serialização do `El` e o `prepareDvBlock`
 * roda regex sobre o HTML: o que a saída do bloco ainda precisa (rewrite do `href` de
 * `a.internal-link`, embeds de imagem, wikilinks) é feito aqui, na árvore.
 *
 * Árvores percorridas à mão, com pilha explícita: `unist-util-visit` é só dependência transitiva.
 */
import { randomBytes } from 'node:crypto'
import { fromHtml } from 'hast-util-from-html'
import { toHtml } from 'hast-util-to-html'
import type { Element, ElementContent, Properties, Root, RootContent } from 'hast'
import { isScriptUrl } from './url-safety'
import { IMAGE_EMBED_RX, parseImageEmbed, type ImageEmbed } from './plugins/captions'

export interface DvSlots {
  nonce: string
  blocks: Map<string, Root>
  // O código de cada bloco, só com `dataview: 'off'`: uma cerca citada como texto (dentro de um
  // bloco de código) mostra o código, e não o HTML do aviso.
  sources?: Map<string, string>
}

// O que a saída de um bloco DataviewJS precisa da página: wikilinks e embeds de imagem nos nós de
// texto, e o slug para o `href` de `a.internal-link`. A saída do DQL não usa (`null`).
export interface DvJsContext {
  vaultSlug: string
  // `LinkResolver.replaceWikilinksEscaped`: devolve HTML com o texto escapado.
  wikilinks: (text: string) => string
  // Resolve e registra a imagem (é o que a põe no `assets.json`).
  resolveImage: (p: string) => string
}

// Um nonce por build de vault: uma nota não sabe o valor de antemão, então não forja um marcador.
export function newSlotNonce(): string {
  return randomBytes(8).toString('hex')
}

export function slotMarker(id: string): string {
  return `<div data-dv-slot="${id}"></div>`
}

// O mesmo marcador lido como texto (ver `replaceSlots`).
const MARKER_TEXT = /<div data-dv-slot="([^"]*)"><\/div>/g

// Elementos cujo texto o `hast-util-to-html` grava sem escapar (a lista dele).
const RAW_SERIALIZED = new Set(['iframe', 'noembed', 'noframes', 'plaintext', 'script', 'style', 'xmp'])

type Parent = Root | Element

// `push(...lista)` passa cada item como argumento e estoura com listas muito grandes (uma galeria
// com milhares de cartões num nível só): aqui é um laço.
function pushAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item)
}

// Propriedades hast que levam URL: `href`, `src`, `xlink:href`, `action`, `formaction`, `data`.
const URL_PROPS = ['href', 'src', 'xLinkHref', 'action', 'formAction', 'data'] as const

// Elementos cujo conteúdo o navegador lê como texto até a tag de fechar: os de texto cru e os
// RCDATA (`textarea`, `title`). Neles o wikilink e o embed ficam como estão. Além de não terem
// uso ali, um nó posto num RCDATA seria gravado como markup, e o serializador não escapa `<` em
// atributo: o parser já decodificou o `&lt;` do El, então um `</textarea>` no `src` de um embed
// fecharia o elemento no navegador e soltaria o resto do valor como markup.
const TEXT_ONLY_PARENTS = new Set([...RAW_SERIALIZED, 'textarea', 'title'])

// Filhos de um nó, incluindo o conteúdo de um <template> (que o hast guarda em `content`).
function childParents(node: Parent): Parent[] {
  const out: Parent[] = []
  if (node.type === 'element' && node.content) out.push(node.content)
  for (const child of node.children) if (child.type === 'element') out.push(child)
  return out
}

// Um embed de imagem como nós hast, na forma que `renderCaptions` + remark/rehype geravam: `<img>`
// (com `alt` vazio) ou, com legenda, `<figure class="vault-figure">` com o `<img>` e a
// `<figcaption>`. O `src` é atributo e a legenda é texto: nada aqui é lido como HTML.
function imageNode(embed: ImageEmbed): Element {
  const properties: Properties = { src: embed.src, alt: embed.caption }
  if (embed.width) properties.width = embed.width
  if (embed.height) properties.height = embed.height
  const img: Element = { type: 'element', tagName: 'img', properties, children: [] }
  if (!embed.caption) return img
  const caption: Element = {
    type: 'element', tagName: 'figcaption', properties: {}, children: [{ type: 'text', value: embed.caption }],
  }
  return { type: 'element', tagName: 'figure', properties: { className: ['vault-figure'] }, children: [img, caption] }
}

// Os nós de um texto da saída: cada embed de imagem (a regra de `renderCaptions`) vira imagem, e o
// texto entre eles passa pelos wikilinks (um embed que não é imagem, `![[Nota]]`, fica para eles,
// como antes: `!` mais o link).
function textNodes(value: string, js: DvJsContext): RootContent[] {
  const out: RootContent[] = []
  const plain = (text: string): void => {
    if (text === '') return
    if (text.includes('[[')) pushAll(out, fromHtml(js.wikilinks(text), { fragment: true }).children)
    else out.push({ type: 'text', value: text })
  }
  let last = 0
  for (const m of value.matchAll(IMAGE_EMBED_RX)) {
    const embed = parseImageEmbed(m[1], m[2], js.resolveImage)
    if (!embed) continue
    plain(value.slice(last, m.index))
    out.push(imageNode(embed))
    last = m.index + m[0].length
  }
  plain(value.slice(last))
  return out
}

// Troca cada nó de texto com `[[` (fora de `TEXT_ONLY_PARENTS`) pelos nós de `textNodes`. Os nós
// novos não são revisitados: o texto deles já saiu escapado do `wikilinks`.
function replaceTexts(root: Root, js: DvJsContext): void {
  const stack: Parent[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    const next = childParents(node)
    const rawText = node.type === 'element' && TEXT_ONLY_PARENTS.has(node.tagName)
    if (!rawText && node.children.some(c => c.type === 'text' && c.value.includes('[['))) {
      const children: RootContent[] = []
      for (const child of node.children) {
        if (child.type === 'text' && child.value.includes('[[')) pushAll(children, textNodes(child.value, js))
        else children.push(child)
      }
      node.children = children as ElementContent[]
    }
    pushAll(stack, next)
  }
}

// Tira todo `<noscript>` da saída, com o conteúdo. O navegador (scripting ligado) lê o conteúdo
// como texto até o primeiro `</noscript>`, inclusive um que esteja dentro de atributo, que o
// serializador não escapa; o parse do build (scripting desligado) o lê como elementos. O viewer
// exige JavaScript, e com ele o `<noscript>` não mostra nada.
function dropNoscript(root: Root): void {
  const stack: Parent[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.children.some(c => c.type === 'element' && c.tagName === 'noscript')) {
      node.children = node.children.filter(c => !(c.type === 'element' && c.tagName === 'noscript')) as ElementContent[]
    }
    pushAll(stack, childParents(node))
  }
}

// Tira, com o conteúdo, todo `style` e `script` que tenha ancestral `math`. O `hast-util-to-html`
// grava cru o texto deles em qualquer espaço que não seja o SVG (o MathML conta como HTML para ele),
// mas o navegador os lê no MathML como elementos comuns: um `</style>` no texto, que o parse do
// build já decodificou do `&lt;` do El, fecharia o elemento, e o `<img>` seguinte sairia do
// conteúdo estrangeiro. No SVG o serializador escapa o texto, então ali nada muda.
function dropMathRawText(root: Root): void {
  const stack: [Parent, boolean][] = [[root, false]]
  while (stack.length > 0) {
    const [node, inMath] = stack.pop()!
    if (inMath && node.children.some(c => c.type === 'element' && (c.tagName === 'style' || c.tagName === 'script'))) {
      node.children = node.children.filter(c => !(c.type === 'element' && (c.tagName === 'style' || c.tagName === 'script'))) as ElementContent[]
    }
    if (node.type === 'element' && node.content) stack.push([node.content, inMath])
    for (const child of node.children) {
      if (child.type === 'element') stack.push([child, inMath || child.tagName === 'math'])
    }
  }
}

// Surrogate solto vira U+FFFD: o `encodeURIComponent` lançaria e derrubaria o build do vault.
function wellFormed(s: string): string {
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
}

// O `href` cru de um `a.internal-link` (caminho do vault, como as galerias o montam) vira a URL do
// viewer. Por atributo, na árvore: a regex de antes, sobre o HTML serializado do El, deslocava as
// aspas com um valor terminado em ` href=`, e o valor seguinte saía da tag. As regras são as de
// antes: só `a` cuja classe tem `internal-link` (com `\b`), e um `href` que não começa com `/` nem
// com `http(s):`; cada segmento entre `/` passa por `encodeURIComponent`.
function rewriteInternalLinks(root: Root, vaultSlug: string): void {
  const stack: Parent[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.type === 'element' && node.tagName === 'a') {
      const cls = node.properties.className
      const classText = Array.isArray(cls) ? cls.join(' ') : typeof cls === 'string' ? cls : ''
      const href = node.properties.href
      if (/\binternal-link\b/.test(classText) && typeof href === 'string' && href !== '' && !href.startsWith('/') && !/^https?:/i.test(href)) {
        node.properties.href = `/vault/${vaultSlug}/${wellFormed(href).split('/').map(encodeURIComponent).join('/')}`
      }
    }
    pushAll(stack, childParents(node))
  }
}

// Tira de todo elemento a URL que, lida como o navegador lê, começa com `javascript:` ou
// `vbscript:`. É lista de proibidos porque vale para o que os scripts montam: uma galeria pode
// usar `obsidian://`.
function dropScriptUrls(root: Root): void {
  const stack: Parent[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.type === 'element') {
      const props = node.properties
      for (const prop of URL_PROPS) {
        const value = props[prop]
        if (value === undefined || value === null) continue
        const text = Array.isArray(value) ? value.join(' ') : String(value)
        if (isScriptUrl(text)) delete props[prop]
      }
    }
    pushAll(stack, childParents(node))
  }
}

// O HTML de um bloco como fragmento hast, pronto para entrar na árvore da página: sem `<noscript>`,
// sem `style`/`script` dentro de `math`, e com checagem de esquema em todo elemento. Na saída do DataviewJS (`js`), também o `href` de
// `a.internal-link` reescrito e, nos nós de texto (fora de `TEXT_ONLY_PARENTS`), embeds de imagem
// e wikilinks. Com `js` nulo, o texto fica como está (a saída do DQL, que nunca passou por eles).
export function prepareDvBlock(html: string, js: DvJsContext | null): Root {
  const root = fromHtml(html, { fragment: true })
  dropNoscript(root)
  dropMathRawText(root)
  if (js) {
    rewriteInternalLinks(root, js.vaultSlug)
    replaceTexts(root, js)
  }
  dropScriptUrls(root)
  return root
}

// Troca, numa string, cada marcador com id no mapa pelo HTML do bloco (ou por nada, com `vanish`).
// Com `sources`, pelo código do bloco.
function substituteMarkers(
  value: string, { blocks, sources }: Pick<DvSlots, 'blocks' | 'sources'>, vanish: boolean,
): string {
  if (!value.includes('data-dv-slot')) return value
  return value.replace(MARKER_TEXT, (marker, id: string) => {
    const block = blocks.get(id)
    if (!block) return marker
    return vanish ? '' : sources?.get(id) ?? toHtml(block)
  })
}

// Troca cada marcador cujo id está no mapa pelos filhos do bloco. Não desce no que acabou de
// inserir: um bloco não contém marcador legítimo. Um id ausente do mapa fica como está.
//
// A regex da cerca não conhece blocos de código, comentários nem atributos de HTML cru, então uma
// cerca ```dataviewjs dentro deles roda como antes, e o marcador chega aqui como texto, como valor
// de comentário ou como valor de atributo. Como texto (uma cerca dentro de bloco de código), ele
// vira o HTML do bloco, escapado (era o que aparecia antes), para o nonce não ir para a saída: com
// ele, cada build daria um HTML diferente. Nos outros lugares o bloco some:
// - em comentário e em valor de atributo: um bloco comentado não aparece em lugar nenhum, a saída
//   num atributo não tem uso, e o serializador não escapa `<` nem `>` em atributo, então um
//   `<!-->` do bloco fecharia o comentário (o handler de comentário troca os trechos perigosos com
//   regex sem sobreposição);
// - com um ancestral `<noscript>`: o navegador o lê como texto até o primeiro `</noscript>`, até
//   um que esteja dentro de atributo (o build o lê como elementos, com scripting desligado);
// - em elemento cujo texto sai cru (`script`, `style`…): o HTML do bloco fecharia a tag.
function replaceSlots(tree: Root, slots: DvSlots): void {
  const { blocks } = slots
  const used = new Set<string>()
  // Cada nó com a informação de ter (ou ser) um `<noscript>` acima dele.
  const stack: [Parent, boolean][] = [[tree, false]]
  while (stack.length > 0) {
    const [node, inNoscript] = stack.pop()!
    if (node.type === 'element') {
      if (node.content) stack.push([node.content, inNoscript])
      for (const [name, value] of Object.entries(node.properties)) {
        if (typeof value === 'string') node.properties[name] = substituteMarkers(value, slots, true)
        else if (Array.isArray(value)) {
          node.properties[name] = value.map(v => (typeof v === 'string' ? substituteMarkers(v, slots, true) : v))
        }
      }
    }
    const textVanishes = inNoscript || (node.type === 'element' && RAW_SERIALIZED.has(node.tagName))
    let changed = false
    const children: RootContent[] = []
    for (const child of node.children) {
      if (child.type === 'text') child.value = substituteMarkers(child.value, slots, textVanishes)
      else if (child.type === 'comment') child.value = substituteMarkers(child.value, slots, true)
      const id = child.type === 'element' && child.tagName === 'div' ? child.properties.dataDvSlot : undefined
      const block = typeof id === 'string' ? blocks.get(id) : undefined
      if (block && typeof id === 'string') {
        if (!inNoscript) {
          // Um mesmo id duas vezes recebe uma cópia: o rehype-slug muda os nós no lugar.
          pushAll(children, used.has(id) ? structuredClone(block.children) : block.children)
          used.add(id)
        }
        changed = true
        continue
      }
      children.push(child)
      if (child.type === 'element') stack.push([child, inNoscript || child.tagName === 'noscript'])
    }
    if (changed) node.children = children as ElementContent[]
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Rede de segurança depois das trocas: o nonce deste build (`<nonce>-`) não pode sobrar em texto,
// comentário, nome ou valor de propriedade, nem num marcador de elemento. Sobra quando o marcador
// chega numa forma não prevista (as aspas dele fecham um atributo entre aspas duplas, e o id vira
// nome de atributo) ou com um id ausente do mapa. A ocorrência sai: o marcador inteiro, senão o
// `<nonce>-<n>`; a propriedade cujo nome o contém; o elemento marcador. Um marcador com outro nonce
// (digitado numa nota) não é deste build e fica como está.
function sweepNonce(tree: Root, nonce: string): void {
  const token = `${nonce}-`
  const leftover = new RegExp(`${escapeRegExp(nonce)}-\\d*`, 'g')
  const strip = (value: string): string => {
    if (!value.includes(token)) return value
    return value.replace(MARKER_TEXT, (marker, id: string) => (id.startsWith(token) ? '' : marker)).replace(leftover, '')
  }
  const stack: Parent[] = [tree]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.type === 'element') {
      if (node.content) stack.push(node.content)
      for (const [name, value] of Object.entries(node.properties)) {
        if (name.includes(token)) delete node.properties[name]
        else if (typeof value === 'string') node.properties[name] = strip(value)
        else if (Array.isArray(value)) node.properties[name] = value.map(v => (typeof v === 'string' ? strip(v) : v))
      }
    }
    let changed = false
    const children: RootContent[] = []
    for (const child of node.children) {
      if (child.type === 'text' || child.type === 'comment') child.value = strip(child.value)
      const id = child.type === 'element' && child.tagName === 'div' ? child.properties.dataDvSlot : undefined
      if (typeof id === 'string' && id.startsWith(token)) {
        changed = true
        continue
      }
      children.push(child)
      if (child.type === 'element') stack.push(child)
    }
    if (changed) node.children = children as ElementContent[]
  }
}

// Plugin unified: lê `file.data.dvSlots` (só o render de fora o passa) e troca os marcadores.
// O arquivo é tipado só pelo que se lê dele: o `vfile` é dependência transitiva.
export function rehypeDvSlots() {
  return (tree: Root, file: { data: object }): void => {
    const slots = (file.data as { dvSlots?: DvSlots }).dvSlots
    if (!slots) return
    replaceSlots(tree, slots)
    // Sem bloco, nenhum marcador deste build foi gerado.
    if (slots.blocks.size > 0) sweepNonce(tree, slots.nonce)
  }
}
