import { NextRequest } from 'next/server'
import { cookies } from 'next/headers'
import { verifyToken, COOKIE_NAME } from '@/lib/auth'
import { dbUserHasVaultAccess } from '@/lib/db'
import { assetAccessStatus } from '@/lib/asset-guard'
import { getVaultBySlug } from '@/lib/vault-config'
import {
  imageGetResponse,
  imageHeadResponse,
  lookupAsset,
  prepareImageFile,
  resolveInsideRoot,
} from '@/lib/vault-assets'

const empty = (status: number) => new Response(null, { status })

const SLUG_RE = /^[a-zA-Z0-9_-]+$/

type Params = { params: Promise<{ slug: string; path: string[] }> }

function badSegment(s: string): boolean {
  return s === '' || s === '.' || s === '..' || s.includes('\\') || s.includes('\0')
}

/** Valida o caminho já juntado (um `%2F` decodificado pode criar `..`). */
function badPath(joined: string): boolean {
  return joined.split('/').some(badSegment)
}

/**
 * Todas as checagens (passos 1 a 6) e os cabeçalhos. Devolve uma resposta de
 * erro/304 pronta, ou o `ImageFile` para o GET ler e o HEAD só responder
 * (passos 5 e 6 em `lib/vault-assets.ts`).
 */
async function prepare(request: NextRequest, { params }: Params) {
  const { slug, path: segments } = await params

  // 1. Sessão. O proxy já barra antes; aqui confere de novo.
  const cookieStore = await cookies()
  const token = cookieStore.get(COOKIE_NAME)?.value
  const user = token ? await verifyToken(token) : null
  const status = assetAccessStatus(slug, user, dbUserHasVaultAccess)
  if (status !== 200) return { response: empty(status) }

  // 2. Slug válido e configurado.
  if (!SLUG_RE.test(slug)) return { response: empty(404) }
  const vault = getVaultBySlug(slug)
  if (!vault) return { response: empty(404) }

  // 3. Segmentos suspeitos, por segmento e no caminho juntado.
  if (!segments?.length || segments.some(badSegment) || badPath(segments.join('/'))) {
    return { response: empty(404) }
  }

  // 4. Só serve o que está no assets.json. Tenta como chegou e, se não achar,
  // decodificado (tanto faz se o Next entrega os segmentos já decodificados).
  let rel = lookupAsset(slug, segments.join('/'))
  if (!rel) {
    let decoded: string
    try {
      decoded = segments.map(decodeURIComponent).join('/')
    } catch {
      return { response: empty(404) }
    }
    if (badPath(decoded)) return { response: empty(404) }
    rel = lookupAsset(slug, decoded)
  }
  if (!rel) return { response: empty(404) }

  // 5 e 6. Dentro da raiz do vault; arquivo comum de imagem, cabeçalhos e 304.
  const abs = resolveInsideRoot(vault.path, rel)
  if (!abs) return { response: empty(404) }
  return prepareImageFile(request, abs)
}

export async function GET(request: NextRequest, ctx: Params) {
  const r = await prepare(request, ctx)
  if ('response' in r) return r.response
  return imageGetResponse(r)
}

export async function HEAD(request: NextRequest, ctx: Params) {
  const r = await prepare(request, ctx)
  if ('response' in r) return r.response
  return imageHeadResponse(r)
}
