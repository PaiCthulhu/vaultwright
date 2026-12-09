import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-guard'
import { getVaultBySlug } from '@/lib/vault-config'
import { listVaultImages, searchVaultImages } from '@/lib/vault-images'

const MAX_QUERY = 200

// Busca entre as imagens do vault (para escolher a capa). Só admin.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
) {
  const denied = await requireAdmin()
  if (denied) return denied

  const { slug } = await params
  const vault = getVaultBySlug(slug)
  if (!vault) return NextResponse.json({ error: 'Vault não encontrado' }, { status: 404 })

  const q = (request.nextUrl.searchParams.get('q') ?? '').slice(0, MAX_QUERY)
  let all: string[]
  try {
    all = listVaultImages(vault.path)
  } catch {
    return NextResponse.json({ error: 'Pasta do vault ilegível' }, { status: 503 })
  }
  return NextResponse.json(searchVaultImages(all, q), { headers: { 'Cache-Control': 'no-store' } })
}
