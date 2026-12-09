import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { NextRequest, NextResponse } from 'next/server'

let deny = false
const guard = vi.fn(async () => (deny ? NextResponse.json({ error: 'Proibido' }, { status: 403 }) : null))
vi.mock('@/lib/admin-guard', () => ({ requireAdmin: () => guard() }))

let parentDir: string
let vaultDir: string
vi.mock('@/lib/vault-config', () => ({
  getVaultBySlug: (slug: string) => (slug === 'my-vault' ? { slug, path: vaultDir } : undefined),
}))

import { GET, HEAD } from '@/app/api/admin/vaults/[slug]/image/route'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])

function req(p: string | undefined, headers: Record<string, string> = {}, slug = 'my-vault') {
  const url = `http://test.local/api/admin/vaults/${slug}/image${p === undefined ? '' : `?path=${encodeURIComponent(p)}`}`
  return [new NextRequest(url, { headers }), { params: Promise.resolve({ slug }) }] as const
}
const get = (p: string | undefined, headers: Record<string, string> = {}, slug = 'my-vault') => GET(...req(p, headers, slug))
const head = (p: string | undefined) => HEAD(...req(p))

beforeEach(() => {
  deny = false
  parentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vimg-one-'))
  vaultDir = path.join(parentDir, 'vault')
  fs.mkdirSync(vaultDir)
  vi.spyOn(process, 'cwd').mockReturnValue(parentDir)
  fs.mkdirSync(path.join(vaultDir, 'Imagens'))
  fs.mkdirSync(path.join(vaultDir, '.oculta'))
  fs.mkdirSync(path.join(vaultDir, 'Privada'))
  fs.writeFileSync(path.join(vaultDir, 'Imagens', 'capa #1.png'), PNG)
  fs.writeFileSync(path.join(vaultDir, 'Imagens', 'capa.png'), PNG)
  fs.writeFileSync(path.join(vaultDir, 'Imagens', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  fs.writeFileSync(path.join(vaultDir, '.oculta', 'c.png'), PNG)
  fs.writeFileSync(path.join(vaultDir, 'Privada', 'p.png'), PNG)
  fs.writeFileSync(path.join(vaultDir, '.viewerignore'), 'Privada/\n')
  fs.writeFileSync(path.join(vaultDir, 'nota.md'), '# nota')
  fs.writeFileSync(path.join(parentDir, 'fora.png'), PNG)
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(parentDir, { recursive: true, force: true })
})

describe('GET /api/admin/vaults/[slug]/image', () => {
  it('admin recebe a imagem com os cabeçalhos de sempre', async () => {
    const res = await get('Imagens/capa #1.png')
    expect(res.status).toBe(200)
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG)
    expect(res.headers.get('Content-Type')).toBe('image/png')
    expect(res.headers.get('Cache-Control')).toBe('private, no-cache')
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
  })
  it('SVG leva a CSP restritiva', async () => {
    const res = await get('Imagens/logo.svg')
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Security-Policy')).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox")
  })
  it('HEAD responde sem corpo e com o Content-Length', async () => {
    const res = await head('Imagens/capa.png')
    expect(res.status).toBe(200)
    expect(res.body).toBeNull()
    expect(res.headers.get('Content-Length')).toBe(String(PNG.length))
  })
  it('If-None-Match com o ETag dá 304', async () => {
    const first = await get('Imagens/capa.png')
    const etag = first.headers.get('ETag')!
    const res = await get('Imagens/capa.png', { 'If-None-Match': etag })
    expect(res.status).toBe(304)
  })
  it('não olha o assets.json: imagem que nenhuma nota cita sai igual', async () => {
    expect(fs.existsSync(path.join(parentDir, 'data', 'my-vault', 'assets.json'))).toBe(false)
    expect((await get('Imagens/capa.png')).status).toBe(200)
  })
  it.each([
    ['../fora.png'],
    ['Imagens/../Imagens/capa.png'],
    ['nota.md'],
    ['.oculta/c.png'],
    ['Privada/p.png'],
    [undefined],
  ])('404 sem corpo para %s', async (p) => {
    const res = await get(p as string | undefined)
    expect(res.status).toBe(404)
    expect(res.body).toBeNull()
  })
  it('slug desconhecido dá 404', async () => {
    const res = await get('Imagens/capa.png', {}, 'nao-existe')
    expect(res.status).toBe(404)
    expect(res.body).toBeNull()
  })
  it('não admin recebe 403', async () => {
    deny = true
    expect((await get('Imagens/capa.png')).status).toBe(403)
  })
})
