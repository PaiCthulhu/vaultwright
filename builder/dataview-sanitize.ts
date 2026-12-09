/**
 * Limpeza do HTML que o Dataview produz a partir de valores de propriedade (que um editor pode
 * ter gravado). Tags do `defaultSchema`; nenhum `class`, `id`, `name`, `style` nem `data-*`
 * (assim um valor não forja o placeholder `.dataview-result` nem colide com ids do app);
 * `script` e `style` saem com o conteúdo; `href` só se `isSafeUrl`; `src` só se for imagem do vault
 * (`isVaultAssetSrc`: relativo, sob `/vault-assets/`, sem segmento de ponto), e `srcset` nunca. Um `src` relativo
 * qualquer faria o navegador de quem lê pedir, com o cookie dele, outra rota do site.
 */
import { fromHtml } from 'hast-util-from-html'
import { toHtml } from 'hast-util-to-html'
import { defaultSchema, sanitize } from 'hast-util-sanitize'
import type { Schema } from 'hast-util-sanitize'
import type { Nodes } from 'hast'
import { isSafeUrl, isVaultAssetSrc } from './url-safety'

type AttrEntry = NonNullable<NonNullable<Schema['attributes']>[string]>[number]

const BANNED = (name: string) => /^(className|id|name|style|data.*)$/.test(name)

function entryName(e: AttrEntry): string {
  return Array.isArray(e) ? String(e[0]) : String(e)
}

function buildSchema(): Schema {
  const attributes: NonNullable<Schema['attributes']> = {}
  for (const [tag, list] of Object.entries(defaultSchema.attributes ?? {})) {
    attributes[tag] = (list ?? []).filter(e => !BANNED(entryName(e)))
  }
  return { ...defaultSchema, attributes, strip: ['script', 'style'] }
}

const SCHEMA = buildSchema()

// Níveis de elemento aceitos. `sanitize` e `toHtml` são recursivos: um valor com milhares de
// `<b>` estoura a pilha, e um editor grava até 10.000 caracteres pela Property API; a exceção
// derrubaria o build do vault inteiro.
export const MAX_DATAVIEW_NESTING = 100

// Profundidade de elementos, com pilha explícita (sem recursão).
function nestingDepth(root: Nodes): number {
  let max = 0
  const stack: [Nodes, number][] = [[root, 0]]
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!
    const d = node.type === 'element' ? depth + 1 : depth
    if (d > max) max = d
    if ('children' in node) for (const child of node.children) stack.push([child, d])
  }
  return max
}

// O `sanitize` aceita `//host` como relativo e qualquer `src` relativo; esta volta à mão corrige
// isso. Iterativa.
function checkUrls(root: Nodes): void {
  const stack: Nodes[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.type === 'element') {
      const props = node.properties
      if (typeof props.href === 'string' && !isSafeUrl(props.href)) delete props.href
      if (typeof props.src === 'string' && !isVaultAssetSrc(props.src)) delete props.src
      // O `srcset` de um `<source>` num `<picture>` também é pedido sozinho, e nenhuma imagem do
      // vault o usa.
      delete props.srcSet
    }
    if ('children' in node) for (const child of node.children) stack.push(child)
  }
}

// Valor inteiro como texto escapado: inerte e legível.
function escapedFallback(html: string): string {
  return html.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function sanitizeDataviewHtml(html: string): string {
  if (!html.includes('<')) return html
  try {
    const parsed = fromHtml(html, { fragment: true })
    if (nestingDepth(parsed) > MAX_DATAVIEW_NESTING) return escapedFallback(html)
    const tree = sanitize(parsed, SCHEMA)
    checkUrls(tree)
    return toHtml(tree)
  } catch (err) {
    // Como o fallback dos comentários: o valor sai como texto, e o log diz o porquê.
    console.warn(`[dataview] a limpeza do valor falhou, mostrado como texto: ${(err as Error).message}`)
    return escapedFallback(html)
  }
}
