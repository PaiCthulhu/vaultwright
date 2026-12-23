// O título e o banner de uma página: o que o build (`pipeline.ts`) e o render de uma versão antiga
// (`lib/history-view.ts`) têm em comum. Módulo à parte para o servidor não carregar o build inteiro.
import { fromHtml } from 'hast-util-from-html'
import { toHtml } from 'hast-util-to-html'
import { escapeTitleText } from './plugins/banners'

// Normalize a rendered <h1>'s text (or a plain title) for a tolerant comparison:
// strip tags, decode common entities, unify dash/quote variants, collapse
// whitespace, lowercase. So "NOTA ALFA — Exemplo" matches "Nota Alfa - Exemplo".
// O rehype grava `&` e `<` como `&#x26;` e `&#x3C;`: as numéricas também são decodificadas,
// numa passada só (`&amp;#x26;` vira `&#x26;`, não `&`).
const NAMED_TEXT_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeTextEntity(m: string, hex: string | undefined, dec: string | undefined, name: string | undefined): string {
  if (name !== undefined) return NAMED_TEXT_ENTITIES[name.toLowerCase()] ?? m
  const code = hex !== undefined ? parseInt(hex, 16) : parseInt(dec!, 10)
  return code <= 0x10ffff ? String.fromCodePoint(code) : m
}

function htmlToText(s: string): string {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, decodeTextEntity)
    .replace(/[‐-―−]/g, '-') // hyphen/dash/minus variants → '-'
    .replace(/[‘’]/g, "'") // curly single quotes → '
    .replace(/[“”]/g, '"') // curly double quotes → "
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

// O valor de um atributo `id` como o rehype-stringify o grava entre aspas duplas (as mesmas
// opções padrão do `hast-util-to-html`), para o título herdar o id byte a byte, mais `<` como
// `&#x3C;` e `>` como `&#x3E;`, que o serializador deixa crus em atributo. O cliente corta o
// banner no primeiro `</h1></div>` e o slot de Propriedades no primeiro `</h1>`
// (`parseHtmlSegments`), e um id vindo de valor (`h.id = valor` num <h1> do El) com esses
// caracteres cortava ali e soltava o resto como markup num segmento. O rehype-slug nunca os gera.
function serializedId(id: string): string {
  const html = toHtml({ type: 'element', tagName: 'h1', properties: { id }, children: [] })
  return html.slice('<h1 id="'.length, -'"></h1>'.length).replace(/</g, '&#x3C;').replace(/>/g, '&#x3E;')
}

// Se o corpo começa por um <h1> cujo texto bate com o título, devolve o id dele (já escapado para
// atributo entre aspas duplas) e o corpo sem ele; senão, null. A leitura é estrutural, pela árvore
// com as posições na string, porque o serializador não escapa `<` nem `>` em atributo entre aspas
// duplas: a regex de antes cortava num `</h1>` de dentro de um atributo e soltava o resto como
// markup. O corpo restante é a string original fatiada no fim do <h1> (mais os espaços que a regex
// engolia), sem reserializar, então uma página legítima sai byte a byte igual.
export function splitTitleHeading(bodyHtml: string, title: string): { titleId: string; body: string } | null {
  // Atalho: sem isto no começo, a árvore também não teria o <h1> como primeiro filho.
  if (!/^\s*<h1\b/.test(bodyHtml)) return null
  const tree = fromHtml(bodyHtml, { fragment: true, verbose: true })
  const first = tree.children.find(c => !(c.type === 'text' && /^\s*$/.test(c.value)))
  if (!first || first.type !== 'element' || first.tagName !== 'h1') return null
  const start = first.position?.start.offset
  const end = first.position?.end.offset
  const tags = first.data?.position
  // Só um <h1> no começo da string (nada de nó movido pelo parser) e com `</h1>` explícito.
  if (start === undefined || end === undefined || !tags?.opening || !tags.closing) return null
  if (!/^\s*$/.test(bodyHtml.slice(0, start))) return null
  const contentStart = tags.opening.end.offset
  const contentEnd = tags.closing.start.offset
  if (contentStart === undefined || contentEnd === undefined) return null
  // A mesma comparação de antes, sobre o conteúdo entre as tags de abrir e de fechar.
  if (htmlToText(bodyHtml.slice(contentStart, contentEnd)) !== htmlToText(title)) return null
  const id = first.properties.id
  return {
    titleId: typeof id === 'string' && id !== '' ? serializedId(id) : '',
    body: bodyHtml.slice(end).replace(/^\s*/, ''),
  }
}

// Resolve a page's display title from the configured frontmatter property.
// When `titleProperty` is a non-empty string and the frontmatter has a
// non-empty value for it, use that; otherwise fall back to the filename title.
export function resolveTitle(
  frontmatter: Record<string, unknown>,
  filenameTitle: string,
  titleProperty?: string | null,
): string {
  if (typeof titleProperty === 'string' && titleProperty.trim() !== '') {
    const raw = frontmatter[titleProperty]
    if (raw != null) {
      const value = String(raw).trim()
      if (value !== '') return value
    }
  }
  return filenameTitle
}

/**
 * Põe o título na página. Um <h1> no começo do corpo com o texto do título se funde com ele: sai do
 * corpo, e o título mostrado herda o id (as âncoras da página continuam valendo). Com banner, o
 * título é o <h1> do banner e `titleHtml` é ''; sem banner, `titleHtml` é o `vault-page-title`.
 *
 * Só o id vem do <h1> do corpo (escapado de novo por `serializedId`, entre aspas duplas); o texto é
 * sempre o `title` escapado. O substituto é função: `$&`/`$'` num id não são padrões do
 * String.replace.
 */
export function placeTitle(
  bannerHtml: string,
  title: string,
  bodyHtml: string,
): { banner: string; titleHtml: string; bodyHtml: string } {
  const merged = splitTitleHeading(bodyHtml, title)
  const titleId = merged?.titleId ?? ''
  const body = merged?.body ?? bodyHtml
  if (!bannerHtml) {
    const id = titleId ? ` id="${titleId}"` : ''
    return { banner: '', titleHtml: `<h1 class="vault-page-title"${id}>${escapeTitleText(title)}</h1>`, bodyHtml: body }
  }
  const banner = titleId
    ? bannerHtml.replace('<h1 class="vault-banner-title">', () => `<h1 class="vault-banner-title" id="${titleId}">`)
    : bannerHtml
  return { banner, titleHtml: '', bodyHtml: body }
}
