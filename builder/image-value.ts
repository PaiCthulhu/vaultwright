// Quando um valor de propriedade cita imagem do vault. Sem `node:fs`.
import { hasImageEmbed } from './plugins/captions'
import { fromHtml } from 'hast-util-from-html'
import type { Nodes as HastNodes } from 'hast'
import { sanitizeDataviewHtml } from './dataview-sanitize'

// Wikilink de imagem: `[[pasta/img.png]]` ou `[[img.png|alias]]`.
const IMAGE_WIKILINK_RE = /^\[\[(.+\.(?:png|jpe?g|gif|webp|svg|avif))(?:\|[^\]]*)?\]\]$/i
// Caminho de imagem solto (sem colchetes), terminado numa extensão de imagem.
export const IMAGE_PATH_RE = /^.+\.(?:png|jpe?g|gif|webp|svg|avif)$/i

// Valor que é, inteiro, uma URL http(s). O Obsidian não tem tipo "URL": uma
// propriedade de texto cujo valor é uma URL só aparece como link clicável.
export const URL_RE = /^https?:\/\/\S+$/

/**
 * Caminho da imagem do vault que o valor cita, ou null. Uma URL nunca é imagem do vault.
 * Também decide o que conta como capa do banner (`banners.ts`).
 */
export function imageTarget(value: string): string | null {
  const s = value.trim()
  if (URL_RE.test(s)) return null
  const wl = IMAGE_WIKILINK_RE.exec(s)
  if (wl) return wl[1]
  return !s.includes('[[') && IMAGE_PATH_RE.test(s) ? s : null
}

// O texto de um valor como a saída do DataviewJS o lê (`dv.paragraph`, `dv.span`, `dv.header`): o
// HTML limpo pelo sanitizador e lido de novo, com as entidades decodificadas e sem tags nem
// comentários, o texto de todos os nós colado. Colar nós de elementos diferentes só acrescenta
// casos, do lado seguro.
function dataviewText(value: string): string {
  if (!value.includes('<') && !value.includes('&')) return value
  let text = ''
  const stack: HastNodes[] = [fromHtml(sanitizeDataviewHtml(value), { fragment: true })]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.type === 'text') text += node.value
    // Na pilha em ordem inversa, para o texto sair na ordem do documento.
    if ('children' in node) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i])
    if (node.type === 'element' && node.content) stack.push(node.content)
  }
  return text
}

/**
 * O valor cita imagem do vault para quem grava: um texto, ou um item de lista, que é imagem inteiro
 * (`imageTarget`) ou tem um embed de imagem, mesmo sem fechar, no texto cru ou no texto que a saída
 * do DataviewJS lê dele (`![[` escrito com entidades ou partido por um comentário); numa lista,
 * também os itens colados sem separador. A API de propriedades e as operações de estrutura não
 * gravam um valor assim. Não depende do tipo nem do formato da linha, como a trava de exibição: o
 * código DataviewJS do vault pode ler o valor como imagem, e um embed no texto da saída dele vira
 * `<img>` e entra no `assets.json`, mesmo que nenhuma página cite a imagem. O código do vault que
 * monta texto juntando valores de outro jeito (duas propriedades, cortes) é do vault, confiável.
 */
export function valueCitesImage(value: unknown): boolean {
  const embeds = (s: string) => hasImageEmbed(s) || hasImageEmbed(dataviewText(s))
  if (typeof value === 'string') return imageTarget(value) !== null || embeds(value)
  if (!Array.isArray(value)) return false
  const items = value.filter((v): v is string => typeof v === 'string')
  return items.some(s => imageTarget(s) !== null || embeds(s)) || embeds(items.join(''))
}
