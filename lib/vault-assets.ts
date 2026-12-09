import fs from 'fs'
import path from 'path'
import { IMAGE_EXTS } from '@/builder/scanner'

export const IMAGE_CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
}

/**
 * Resolve `rel` dentro de `root`; null se o resultado sair da raiz (ou for a
 * própria raiz).
 *
 * Os comentários `turbopackIgnore` valem só para o rastreio de arquivos do build: sem eles a
 * pasta `lib/` inteira entra na lista da rota de imagem (docs/auth-and-hosting.md).
 */
export function resolveInsideRoot(root: string, rel: string): string | null {
  const base = path.resolve(/* turbopackIgnore: true */ root)
  const abs = path.resolve(/* turbopackIgnore: true */ base, rel)
  return abs.startsWith(base + path.sep) ? abs : null
}

interface AssetIndex {
  mtimeMs: number
  size: number
  /** caminho em minúsculas -> caminho exato da lista */
  byLower: Map<string, string>
}

const cache = new Map<string, AssetIndex>()

/**
 * Procura `relPath` no `data/<slug>/assets.json` (lista de imagens citadas,
 * gravada pelo builder), sem diferenciar caixa, e devolve o caminho exato da
 * lista. Cache por slug, mtime e tamanho; JSON inválido (lido no meio da gravação)
 * mantém o cache anterior e não grava o mtime novo, para tentar de novo.
 */
export function lookupAsset(slug: string, relPath: string): string | null {
  const file = path.join(process.cwd(), 'data', slug, 'assets.json')
  let mtimeMs: number
  let size: number
  try {
    const st = fs.statSync(file)
    mtimeMs = st.mtimeMs
    size = st.size
  } catch {
    cache.delete(slug)
    return null
  }
  let entry = cache.get(slug)
  if (!entry || entry.mtimeMs !== mtimeMs || entry.size !== size) {
    try {
      const list: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'))
      if (!Array.isArray(list)) throw new Error('assets.json não é um array')
      const byLower = new Map<string, string>()
      for (const item of list) {
        if (typeof item === 'string' && !byLower.has(item.toLowerCase())) {
          byLower.set(item.toLowerCase(), item)
        }
      }
      entry = { mtimeMs, size, byLower }
      cache.set(slug, entry)
    } catch {
      // mantém o cache anterior (se houver) e tenta de novo na próxima requisição
    }
  }
  return entry?.byLower.get(relPath.toLowerCase()) ?? null
}

export interface ImageFile {
  abs: string
  headers: Record<string, string>
  size: number
}

const empty = (status: number) => new Response(null, { status })

/**
 * Arquivo comum com extensão de imagem, cabeçalhos e 304. Devolve uma resposta pronta (404 ou
 * 304) ou o `ImageFile` para o GET ler e o HEAD só responder. Quem chama já decidiu que o
 * caminho pode ser servido (sessão, assets.json ou admin).
 */
export function prepareImageFile(request: Request, abs: string): { response: Response } | ImageFile {
  const ext = path.extname(abs).toLowerCase()
  if (!IMAGE_EXTS.has(ext)) return { response: empty(404) }
  let st: fs.Stats
  try {
    st = fs.statSync(abs)
  } catch {
    return { response: empty(404) }
  }
  if (!st.isFile()) return { response: empty(404) }

  const headers: Record<string, string> = {
    ETag: `W/"${st.size}-${Math.floor(st.mtimeMs)}"`,
    'Last-Modified': new Date(st.mtimeMs).toUTCString(),
    'Cache-Control': 'private, no-cache',
  }
  const inm = request.headers.get('if-none-match')
  const ims = request.headers.get('if-modified-since')
  let notModified = false
  if (inm !== null) {
    notModified = inm.split(',').some((t) => t.trim() === headers.ETag)
  } else if (ims) {
    const t = Date.parse(ims)
    notModified = !Number.isNaN(t) && t >= Math.floor(st.mtimeMs / 1000) * 1000
  }
  if (notModified) return { response: new Response(null, { status: 304, headers }) }

  headers['Content-Type'] = IMAGE_CONTENT_TYPES[ext] ?? 'application/octet-stream'
  headers['X-Content-Type-Options'] = 'nosniff'
  if (ext === '.svg') {
    headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox"
  }
  return { abs, headers, size: st.size }
}

/** O arquivo é lido inteiro (imagens de poucos MB): um stream aberto vazaria o descritor se o cliente desistisse. */
export async function imageGetResponse(f: ImageFile): Promise<Response> {
  let data: Buffer
  try {
    // O comentário vale só para o rastreio de arquivos do build: sem ele o Turbopack, que não
    // avalia `f.abs`, põe o projeto inteiro na lista da rota (docs/auth-and-hosting.md).
    data = await fs.promises.readFile(/* turbopackIgnore: true */ f.abs)
  } catch {
    return empty(404)
  }
  return new Response(data as unknown as BodyInit, {
    status: 200,
    headers: { ...f.headers, 'Content-Length': String(data.length) },
  })
}

/** HEAD próprio: o que o Next deriva do GET vazava um descritor por requisição. */
export function imageHeadResponse(f: ImageFile): Response {
  return new Response(null, {
    status: 200,
    headers: { ...f.headers, 'Content-Length': String(f.size) },
  })
}
