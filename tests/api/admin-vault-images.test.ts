import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { NextRequest, NextResponse } from 'next/server'

let deny = false
const guard = vi.fn(async () => (deny ? NextResponse.json({ error: 'Proibido' }, { status: 403 }) : null))
vi.mock('@/lib/admin-guard', () => ({ requireAdmin: () => guard() }))

let vaultDir: string
vi.mock('@/lib/vault-config', () => ({
  getVaultBySlug: (slug: string) => (slug === 'my-vault' ? { slug, path: vaultDir } : undefined),
}))

import { GET } from '@/app/api/admin/vaults/[slug]/images/route'

async function get(q?: string, slug = 'my-vault') {
  const url = `http://test.local/api/admin/vaults/${slug}/images${q === undefined ? '' : `?q=${encodeURIComponent(q)}`}`
  return GET(new NextRequest(url), { params: Promise.resolve({ slug }) })
}

beforeEach(() => {
  deny = false
  guard.mockClear()
  vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vimg-api-'))
  fs.mkdirSync(path.join(vaultDir, 'Imagens'))
  fs.writeFileSync(path.join(vaultDir, 'Imagens', 'capa.png'), 'x')
  fs.writeFileSync(path.join(vaultDir, 'Imagens', 'outra.png'), 'x')
})
afterEach(() => fs.rmSync(vaultDir, { recursive: true, force: true }))

describe('GET /api/admin/vaults/[slug]/images', () => {
  it('admin busca por trecho', async () => {
    const res = await get('capa')
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await res.json()).toEqual({ images: ['Imagens/capa.png'], matched: 1, total: 2 })
  })
  it('não admin recebe 403', async () => {
    deny = true
    // Pasta que daria 503 se fosse lida: o 403 prova que nada foi lido
    fs.rmSync(vaultDir, { recursive: true, force: true })
    const res = await get('capa')
    expect(res.status).toBe(403)
    expect(await res.json()).not.toHaveProperty('images')
  })
  it('slug desconhecido dá 404', async () => {
    const res = await get('capa', 'nao-existe')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Vault não encontrado' })
  })
  it('pasta apagada dá 503', async () => {
    fs.rmSync(vaultDir, { recursive: true, force: true })
    const res = await get('capa')
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'Pasta do vault ilegível' })
  })
  it('q longo é cortado em 200 caracteres', async () => {
    fs.writeFileSync(path.join(vaultDir, `${'a'.repeat(200)}.png`), 'x')
    const res = await get('a'.repeat(200) + 'b'.repeat(300))
    expect(res.status).toBe(200)
    expect((await res.json()).matched).toBe(1)
  })
})
