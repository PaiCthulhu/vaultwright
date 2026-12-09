import { escapeHtml } from '../link-resolver'

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif'])

function isImage(filePath: string): boolean {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? ''
  return IMAGE_EXTS.has(ext)
}

// `![[caminho]]`, `![[caminho|legenda]]`, `![[caminho|legenda|120x80]]`. Global: o chamador usa
// com `replace`, que reinicia o `lastIndex`.
export const IMAGE_EMBED_RX = /!\[\[([^\]|]+?)((?:\|[^\]|]*)*)\]\]/g

// O começo de um embed: `![[` e o alvo, até o primeiro `|`, `]` ou o fim do texto.
const EMBED_OPEN_RX = /!\[\[([^\]|]+)/g

/**
 * O texto tem um embed de imagem, fechado ou não: todo embed que `renderCaptions` e a saída do
 * DataviewJS trocam por imagem casa aqui, e também um que só se fecharia com o texto seguinte.
 */
export function hasImageEmbed(text: string): boolean {
  for (const m of text.matchAll(EMBED_OPEN_RX)) if (isImage(m[1].trim())) return true
  return false
}

// Um embed de imagem lido: o `src` já resolvido, a legenda (texto puro, como o alt do Obsidian) e o
// tamanho, se a última parte for `120` ou `120x80`. Os valores vêm crus: quem grava escapa.
export interface ImageEmbed {
  src: string
  caption: string
  width?: string
  height?: string
}

// As partes de um casamento de `IMAGE_EMBED_RX`; null quando o alvo não é imagem (`![[Nota]]`).
export function parseImageEmbed(
  imgPath: string,
  pipePart: string,
  resolveImage: (p: string) => string,
): ImageEmbed | null {
  if (!isImage(imgPath.trim())) return null
  const src = resolveImage(imgPath.trim())

  // pipePart é algo como "" ou "|legenda" ou "|legenda|120" — separa as partes.
  const parts: string[] = pipePart
    ? pipePart.split('|').slice(1) // remove o primeiro vazio antes do primeiro `|`
    : []

  // Se a ÚLTIMA parte for um tamanho (`120` ou `120x80`), trata como width/height.
  let width: string | undefined
  let height: string | undefined
  if (parts.length > 0) {
    const last = parts[parts.length - 1].trim()
    const sizeMatch = last.match(/^(\d+)(?:x(\d+))?$/)
    if (sizeMatch) {
      width = sizeMatch[1]
      height = sizeMatch[2]
      parts.pop()
    }
  }

  return { src, caption: parts.join('|').trim(), width, height }
}

export function renderCaptions(
  markdown: string,
  resolveImage: (p: string) => string,
): string {
  return markdown.replace(
    IMAGE_EMBED_RX,
    (original, imgPath, pipePart, offset: number, full: string) => {
      const embed = parseImageEmbed(imgPath, pipePart, resolveImage)
      if (!embed) return original

      // A legenda é texto puro (no Obsidian ela é só o alt) e o src é atributo: os dois saem
      // escapados, como texto e como atributo.
      const src = escapeHtml(embed.src)
      const caption = escapeHtml(embed.caption)
      const sizeAttrs =
        (embed.width ? ` width="${embed.width}"` : '') + (embed.height ? ` height="${embed.height}"` : '')

      let replacement: string
      if (caption) {
        // Figura com legenda (e tamanho opcional nos atributos do img).
        replacement =
          `<figure class="vault-figure">` +
          `<img src="${src}" alt="${caption}"${sizeAttrs} />` +
          `<figcaption>${caption}</figcaption>` +
          `</figure>`
      } else {
        // Sem legenda: img simples (com tamanho se houver).
        replacement = `<img src="${src}" alt=""${sizeAttrs} />`
      }

      // Fix 4: embed isolado no início de uma linha, seguido por uma linha não-vazia
      // (ex.: lista). O <img> vira um bloco HTML que, por CommonMark, engole as linhas
      // seguintes até uma linha em branco. Adiciona uma linha em branco para fechar o bloco.
      const atLineStart = offset === 0 || full[offset - 1] === '\n'
      const afterEnd = offset + original.length
      const rest = full.slice(afterEnd)
      const followedByLine = /^\n[ \t]*\S/.test(rest)
      if (atLineStart && followedByLine) {
        replacement += '\n'
      }

      return replacement
    },
  )
}
