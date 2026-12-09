import fs from 'fs'
import path from 'path'
import { cleanUrl, hasDotSegment, isDotSegment } from './url-safety'

// Caractere de controle (NUL incluído) ou caractere que o Windows recusa em nome de arquivo:
// a mesma classe do `safePagePath` (lib/pending-page.ts), que um teste mantém igual. `/` e `\`
// são separadores e valem aqui; o ImageHandler troca `\` por `/`.
const INVALID_PATH_CHARS = /[<>:"|?*\x00-\x1f]/
// Limites de comprimento, em bytes UTF-8: um nome de arquivo (segmento) e o caminho inteiro.
const MAX_SEGMENT_BYTES = 255
const MAX_PATH_BYTES = 4096

// Texto que pode ser caminho de imagem no vault. Um inválido nem é procurado: com NUL, o
// stat lançaria e derrubaria o build do vault inteiro; um nome longo demais não existe em
// nenhum disco.
export function isValidImagePath(p: string): boolean {
  if (INVALID_PATH_CHARS.test(p)) return false
  if (Buffer.byteLength(p, 'utf8') > MAX_PATH_BYTES) return false
  return p.split(/[\\/]/).every(seg => Buffer.byteLength(seg, 'utf8') <= MAX_SEGMENT_BYTES)
}

// O caminho sem os segmentos de ponto, lidos como o navegador os lê (`hasDotSegment`); sem
// nenhum, o mesmo texto. Com algum, o caminho sai como o navegador o leria (`cleanUrl`), e só a
// parte antes do primeiro `?` ou `#` perde segmentos.
function withoutDotSegments(p: string): string {
  if (!hasDotSegment(p)) return p
  const url = cleanUrl(p)
  const end = url.search(/[?#]/)
  const pathPart = end < 0 ? url : url.slice(0, end)
  return pathPart.split('/').filter(s => !isDotSegment(s)).join('/') + (end < 0 ? '' : url.slice(end))
}

export class ImageHandler {
  private resolved = new Map<string, string>() // imagePath original → URL pública
  private found = new Set<string>() // relPaths que existem como arquivo dentro do vault

  constructor(
    private vaultPath: string,
    private vaultSlug: string,
    private imageIndex: Map<string, string>, // lowercase filename → relPath in vault
  ) {}

  // Resolve um caminho de imagem para a URL /vault-assets/[slug]/[relPath]. Não copia
  // nada: a rota do viewer serve direto da pasta do vault, e assets() lista o que existe.
  // Accepts: full relative path ("Midia/Capas/Alfa.png"), bare filename ("Alfa.png"),
  // or Obsidian wikilink syntax ("[[Midia/Capas/Alfa.png]]")
  resolve(imagePath: string): string {
    // Strip Obsidian wikilink brackets if present
    const stripped = imagePath.replace(/^\[\[(.+)\]\]$/, '$1')
    if (stripped !== imagePath) return this.resolve(stripped)

    if (this.resolved.has(imagePath)) return this.resolved.get(imagePath)!

    let relPath = imagePath.replace(/\\/g, '/')
    let found: string | null = null
    // Caminho inválido não é procurado (nenhuma chamada a fs, nada em assets()); a URL sai
    // como sempre saiu, menos os segmentos de ponto.
    if (isValidImagePath(imagePath)) {
      // Tenta como caminho completo primeiro, depois como nome de arquivo. Só conta arquivo
      // dentro do vault: um `../x.png` que existe fora dele não impede a busca pelo nome.
      let normalized = this.insideVaultFile(relPath)
      if (!normalized) {
        const byName = this.imageIndex.get(path.basename(imagePath).toLowerCase())
        if (byName) {
          relPath = byName
          normalized = this.insideVaultFile(relPath)
        }
      }
      if (normalized) this.found.add((found = normalized))
    }

    // A URL nunca sai de `/vault-assets/<slug>/`: a imagem achada vai pela forma do assets(), e o
    // caminho de uma não achada perde os segmentos de ponto. Com eles, o navegador de quem lê
    // faria um GET com o cookie dele a outra rota do site (`../../api/...`).
    const publicUrl = `/vault-assets/${this.vaultSlug}/${withoutDotSegments(found ?? relPath)}`
    this.resolved.set(imagePath, publicUrl)
    return publicUrl
  }

  // relPaths resolvidos que existem como arquivo dentro do vault; únicos e ordenados.
  assets(): string[] {
    return [...this.found].sort()
  }

  // Forma normalizada (relativa ao vault, com `/`) se for arquivo dentro do vault; senão null.
  // Os comentários `turbopackIgnore` valem só para o rastreio de arquivos do build do Next: sem
  // eles a pasta `builder/` inteira entra na lista das rotas que importam este módulo
  // (docs/auth-and-hosting.md).
  private insideVaultFile(relPath: string): string | null {
    const root = path.resolve(/* turbopackIgnore: true */ this.vaultPath)
    const abs = path.resolve(/* turbopackIgnore: true */ root, relPath)
    if (!abs.startsWith(root + path.sep)) return null
    // Rede de segurança: um erro do stat (ELOOP, EACCES, EPERM...) conta como "não existe",
    // e a imagem fica fora do assets.json em vez de derrubar o build do vault.
    let stat: fs.Stats | undefined
    try {
      stat = fs.statSync(abs, { throwIfNoEntry: false })
    } catch {
      return null
    }
    if (!(stat?.isFile() ?? false)) return null
    return path.relative(root, abs).replace(/\\/g, '/')
  }
}
