import { NextRequest, NextResponse } from 'next/server'
import fs from 'fs'
import path from 'path'
import { requireAdmin } from '@/lib/admin-guard'
import { dbDeleteVaultPermissions } from '@/lib/db'
import { runRebuild } from '@/lib/rebuild'
import { validateCoverImage } from '@/lib/vault-images'
import type { VaultsConfigFile } from '@/types'

/**
 * Validate/normalize an incoming titleProperty value.
 * Returns `{ value }` (string|null) when valid, or `{ error }` when invalid.
 * Pure helper — unit tested in tests/api/title-property.test.ts.
 */
export function validateTitleProperty(
  input: unknown,
): { value: string | null } | { error: string } {
  if (input === null) return { value: null }
  if (typeof input !== 'string') return { error: 'titleProperty deve ser string ou null' }
  const trimmed = input.trim()
  if (trimmed === '') return { value: null }
  if (!/^[\w .\-]{1,40}$/.test(trimmed)) {
    return { error: 'titleProperty inválido (use até 40 caracteres: letras, números, espaço, ponto, hífen)' }
  }
  return { value: trimmed }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
) {
  const denied = await requireAdmin()
  if (denied) return denied

  const { slug } = await params

  // --- Validate body (partial set of editable fields) ---
  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Corpo inválido' }, { status: 400 })
  }

  const updates: Record<string, unknown> = {}

  if ('name' in body) {
    if (typeof body.name !== 'string' || body.name.trim() === '') {
      return NextResponse.json({ error: 'Nome deve ser uma string não-vazia' }, { status: 400 })
    }
    updates.name = body.name.trim()
  }

  if ('path' in body) {
    if (typeof body.path !== 'string' || body.path.trim() === '') {
      return NextResponse.json({ error: 'Caminho deve ser uma string não-vazia' }, { status: 400 })
    }
    if (!fs.existsSync(body.path)) {
      return NextResponse.json({ error: 'Caminho não existe no servidor' }, { status: 400 })
    }
    updates.path = body.path
  }

  if ('description' in body) {
    if (typeof body.description !== 'string') {
      return NextResponse.json({ error: 'Descrição deve ser string' }, { status: 400 })
    }
    updates.description = body.description
  }

  if ('homePage' in body) {
    if (typeof body.homePage !== 'string') {
      return NextResponse.json({ error: 'Página inicial deve ser string' }, { status: 400 })
    }
    updates.homePage = body.homePage
  }

  if ('titleProperty' in body) {
    const validated = validateTitleProperty(body.titleProperty)
    if ('error' in validated) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }
    updates.titleProperty = validated.value
  }

  if ('coverProperty' in body) {
    if (body.coverProperty !== null && typeof body.coverProperty !== 'string') {
      return NextResponse.json({ error: 'Propriedade de capa deve ser string ou null' }, { status: 400 })
    }
    const cover = typeof body.coverProperty === 'string' ? body.coverProperty.trim() : null
    if (cover && !/^[\w.\- ]{1,40}$/.test(cover)) {
      return NextResponse.json(
        { error: 'Propriedade de capa inválida (use até 40 caracteres: letras, números, espaço, ponto, hífen)' },
        { status: 400 },
      )
    }
    updates.coverProperty = cover === '' ? null : cover
  }

  if ('comments' in body) {
    if (typeof body.comments !== 'boolean') {
      return NextResponse.json({ error: 'comments deve ser booleano' }, { status: 400 })
    }
    updates.comments = body.comments
  }

  if ('manageProperties' in body && typeof body.manageProperties !== 'boolean') {
    return NextResponse.json({ error: 'manageProperties deve ser booleano' }, { status: 400 })
  }
  if ('createNotes' in body && typeof body.createNotes !== 'boolean') {
    return NextResponse.json({ error: 'createNotes deve ser booleano' }, { status: 400 })
  }

  // --- Read fresh, mutate, write back ---
  const filePath = path.join(process.cwd(), 'vaults.config.json')
  let config: VaultsConfigFile
  try {
    config = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as VaultsConfigFile
  } catch {
    return NextResponse.json({ error: 'Falha ao ler vaults.config.json' }, { status: 500 })
  }

  const vault = config.vaults.find((v) => v.slug === slug)
  if (!vault) return NextResponse.json({ error: 'Vault não encontrado' }, { status: 404 })

  // A capa é conferida contra a pasta que o vault terá depois deste PATCH, e só aqui, com o vault
  // achado: precisa da capa salva e do caminho. O 400 sai antes de gravar qualquer coisa.
  if ('coverImage' in body) {
    const validated = validateCoverImage(
      body.coverImage,
      (updates.path as string | undefined) ?? vault.path,
      vault.coverImage ?? null,
    )
    if ('error' in validated) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }
    updates.coverImage = validated.value
  }

  const coverChanged = typeof updates.coverImage === 'string' && updates.coverImage !== (vault.coverImage ?? null)

  // Apply provided fields only (never change the slug).
  Object.assign(vault, updates)
  // `manageProperties` e `createNotes` só existem no JSON ligadas: false tira a chave.
  for (const flag of ['manageProperties', 'createNotes'] as const) {
    if (body[flag] === true) vault[flag] = true
    else if (body[flag] === false) delete vault[flag]
  }

  try {
    fs.writeFileSync(filePath, JSON.stringify(config, null, 2) + '\n', 'utf-8')
  } catch {
    return NextResponse.json({ error: 'Falha ao gravar vaults.config.json' }, { status: 500 })
  }

  // O card da lista lê a capa pela rota dos leitores, que só serve o que o assets.json lista, e o
  // builder só registra a capa num build: uma capa nova pede um build do vault.
  if (coverChanged) void runRebuild(slug, { first: [] })

  return NextResponse.json({ ok: true, vault })
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
) {
  const denied = await requireAdmin()
  if (denied) return denied

  const { slug } = await params

  // Sanitize before any filesystem path use.
  if (!/^[a-zA-Z0-9_-]+$/.test(slug)) {
    return NextResponse.json({ error: 'Slug inválido' }, { status: 400 })
  }

  const filePath = path.join(process.cwd(), 'vaults.config.json')
  let config: VaultsConfigFile
  try {
    config = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as VaultsConfigFile
  } catch {
    return NextResponse.json({ error: 'Falha ao ler vaults.config.json' }, { status: 500 })
  }

  const idx = config.vaults.findIndex((v) => v.slug === slug)
  if (idx === -1) return NextResponse.json({ error: 'Vault não encontrado' }, { status: 404 })

  config.vaults.splice(idx, 1)

  try {
    fs.writeFileSync(filePath, JSON.stringify(config, null, 2) + '\n', 'utf-8')
  } catch {
    return NextResponse.json({ error: 'Falha ao gravar vaults.config.json' }, { status: 500 })
  }

  // Os acessos saem só agora, com o vault já fora da config (se a gravação acima falha, ninguém
  // perde acesso a um vault que continua existindo). Sem isso, recriar um vault com o mesmo nome
  // (o slug é determinístico) devolveria os acessos antigos, editor inclusive.
  let grantsFailed = false
  try {
    dbDeleteVaultPermissions(slug)
  } catch {
    grantsFailed = true
  }

  // Remoção best-effort dos dados do build (inclui o assets.json; as imagens
  // ficam na pasta do vault e não são copiadas).
  try {
    fs.rmSync(path.join(process.cwd(), 'data', slug), { recursive: true, force: true })
  } catch {
    /* não fatal */
  }

  if (grantsFailed) {
    return NextResponse.json(
      { error: 'Vault removido, mas os acessos a ele não foram apagados' },
      { status: 500 },
    )
  }
  return NextResponse.json({ ok: true })
}
