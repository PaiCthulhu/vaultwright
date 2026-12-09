import { NextRequest } from 'next/server'
import { requireAdmin } from '@/lib/admin-guard'
import { getVaultBySlug } from '@/lib/vault-config'
import { vaultImageFile } from '@/lib/vault-images'
import { imageGetResponse, imageHeadResponse, prepareImageFile } from '@/lib/vault-assets'

type Params = { params: Promise<{ slug: string }> }

const empty = (status: number) => new Response(null, { status })

// Serve uma imagem do vault ao admin (a miniatura da escolha da capa). Não olha o assets.json:
// a capa pode ser uma imagem que nenhuma nota cita.
async function prepare(request: NextRequest, { params }: Params) {
  const denied = await requireAdmin()
  if (denied) return { response: denied }

  const { slug } = await params
  const vault = getVaultBySlug(slug)
  const rel = request.nextUrl.searchParams.get('path')
  if (!vault || !rel) return { response: empty(404) }
  const file = vaultImageFile(vault.path, rel)
  if (!file) return { response: empty(404) }
  return prepareImageFile(request, file.abs)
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
