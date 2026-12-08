import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('@/lib/admin-guard', () => ({
  requireAdmin: async () => null,
  adminSession: async () => ({ userId: 1, username: 'root' }),
}))
const runRebuild = vi.fn()
vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (...a: unknown[]) => runRebuild(...a),
}))
// Nunca o users.db de verdade: o DELETE do vault apaga os acessos pelo banco
vi.mock('@/lib/db', () => ({ dbDeleteVaultPermissions: vi.fn(() => 0) }))

import { dbDeleteVaultPermissions } from '@/lib/db'
import { DELETE, PATCH } from '@/app/api/admin/vaults/[slug]/route'
import { POST } from '@/app/api/admin/vaults/route'
import { POST as rebuild } from '@/app/api/admin/vaults/[slug]/rebuild/route'
import { resetWriteLimit } from '@/lib/write-limit'

let tmp: string
let vaultDir: string
let configFile: string
let cwdSpy: ReturnType<typeof vi.spyOn>

function readVaults(): Array<Record<string, unknown>> {
  return JSON.parse(fs.readFileSync(configFile, 'utf-8')).vaults
}

function req(body: unknown) {
  return new Request('http://test.local/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as never
}

function patch(body: unknown) {
  return PATCH(req(body), { params: Promise.resolve({ slug: 'my-vault' }) })
}

beforeEach(() => {
  resetWriteLimit()
  runRebuild.mockReset()
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-vaults-'))
  vaultDir = path.join(tmp, 'vault')
  fs.mkdirSync(vaultDir)
  configFile = path.join(tmp, 'vaults.config.json')
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      vaults: [
        { slug: 'my-vault', name: 'My Vault', path: vaultDir, description: '', homePage: '', coverImage: null },
      ],
    }),
  )
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmp)
})

afterEach(() => {
  cwdSpy.mockRestore()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('flag comments do vault', () => {
  it('PATCH grava comments true e depois false', async () => {
    let res = await patch({ comments: true })
    expect(res.status).toBe(200)
    expect(readVaults()[0].comments).toBe(true)

    res = await patch({ comments: false })
    expect(res.status).toBe(200)
    expect(readVaults()[0].comments).toBe(false)
  })

  it('PATCH recusa comments não booleano', async () => {
    const before = fs.readFileSync(configFile, 'utf-8')
    const res = await patch({ comments: 'sim' })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('comments deve ser booleano')
    expect(fs.readFileSync(configFile, 'utf-8')).toBe(before)
  })

  it('PATCH sem comments não cria a chave', async () => {
    const res = await patch({ name: 'Outro' })
    expect(res.status).toBe(200)
    const v = readVaults()[0]
    expect(v.name).toBe('Outro')
    expect('comments' in v).toBe(false)
  })

  it('POST grava comments, padrão false', async () => {
    let res = await POST(req({ name: 'Com', path: vaultDir, comments: true }))
    expect(res.status).toBe(200)
    expect(readVaults().find((v) => v.name === 'Com')?.comments).toBe(true)

    res = await POST(req({ name: 'Sem', path: vaultDir }))
    expect(res.status).toBe(200)
    expect(readVaults().find((v) => v.name === 'Sem')?.comments).toBe(false)

    const before = fs.readFileSync(configFile, 'utf-8')
    res = await POST(req({ name: 'Ruim', path: vaultDir, comments: 1 }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('comments deve ser booleano')
    expect(fs.readFileSync(configFile, 'utf-8')).toBe(before)
  })
})

describe('flag manageProperties do vault', () => {
  it('PATCH grava manageProperties true e, com false, tira a chave do JSON', async () => {
    let res = await patch({ manageProperties: true })
    expect(res.status).toBe(200)
    expect(readVaults()[0].manageProperties).toBe(true)
    expect((await res.json()).vault.manageProperties).toBe(true)

    res = await patch({ manageProperties: false })
    expect(res.status).toBe(200)
    expect('manageProperties' in readVaults()[0]).toBe(false)
    expect('manageProperties' in (await res.json()).vault).toBe(false)
  })

  it('PATCH recusa manageProperties não booleano, sem gravar nada', async () => {
    const before = fs.readFileSync(configFile, 'utf-8')
    for (const value of ['true', 1, null]) {
      const res = await patch({ manageProperties: value, name: 'Outro' })
      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('manageProperties deve ser booleano')
    }
    expect(fs.readFileSync(configFile, 'utf-8')).toBe(before)
  })

  it('PATCH sem manageProperties não cria a chave nem mexe na existente', async () => {
    let res = await patch({ name: 'Outro' })
    expect(res.status).toBe(200)
    expect('manageProperties' in readVaults()[0]).toBe(false)

    await patch({ manageProperties: true })
    res = await patch({ comments: true })
    expect(res.status).toBe(200)
    expect(readVaults()[0].manageProperties).toBe(true)
  })

  it('POST grava manageProperties só quando true; recusa o que não é booleano', async () => {
    let res = await POST(req({ name: 'Com', path: vaultDir, manageProperties: true }))
    expect(res.status).toBe(200)
    expect(readVaults().find((v) => v.name === 'Com')?.manageProperties).toBe(true)

    res = await POST(req({ name: 'Falsa', path: vaultDir, manageProperties: false }))
    expect(res.status).toBe(200)
    expect('manageProperties' in readVaults().find((v) => v.name === 'Falsa')!).toBe(false)

    res = await POST(req({ name: 'Sem', path: vaultDir }))
    expect(res.status).toBe(200)
    expect('manageProperties' in readVaults().find((v) => v.name === 'Sem')!).toBe(false)

    const before = fs.readFileSync(configFile, 'utf-8')
    res = await POST(req({ name: 'Ruim', path: vaultDir, manageProperties: 'sim' }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('manageProperties deve ser booleano')
    expect(fs.readFileSync(configFile, 'utf-8')).toBe(before)
  })
})

describe('DELETE do vault', () => {
  const del = (slug: string) =>
    DELETE(new Request('http://test.local/api', { method: 'DELETE' }) as never, {
      params: Promise.resolve({ slug }),
    })

  beforeEach(() => {
    vi.mocked(dbDeleteVaultPermissions).mockReset().mockReturnValue(0)
  })

  it('apaga os acessos do slug, só depois de tirar o vault da config', async () => {
    let naConfig: boolean | undefined
    vi.mocked(dbDeleteVaultPermissions).mockImplementation((slug: string) => {
      naConfig = readVaults().some((v) => v.slug === slug)
      return 2
    })
    const res = await del('my-vault')
    expect(res.status).toBe(200)
    expect(dbDeleteVaultPermissions).toHaveBeenCalledTimes(1)
    expect(dbDeleteVaultPermissions).toHaveBeenCalledWith('my-vault')
    expect(naConfig).toBe(false)
    expect(readVaults()).toEqual([])
  })

  it('slug inválido ou vault desconhecido: não mexe nos acessos', async () => {
    expect((await del('a b')).status).toBe(400)
    expect((await del('nao-existe')).status).toBe(404)
    expect(dbDeleteVaultPermissions).not.toHaveBeenCalled()
  })

  it('falha ao gravar a config: 500 e não mexe nos acessos', async () => {
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw new Error('disco cheio')
    })
    try {
      expect((await del('my-vault')).status).toBe(500)
    } finally {
      spy.mockRestore()
    }
    expect(dbDeleteVaultPermissions).not.toHaveBeenCalled()
    expect(readVaults().map((v) => v.slug)).toEqual(['my-vault'])
  })

  it('falha ao apagar os acessos: 500, com o vault já fora da config e o build apagado', async () => {
    vi.mocked(dbDeleteVaultPermissions).mockImplementation(() => {
      throw new Error('banco travado')
    })
    const dataDir = path.join(tmp, 'data', 'my-vault')
    fs.mkdirSync(dataDir, { recursive: true })
    const res = await del('my-vault')
    expect(fs.existsSync(dataDir)).toBe(false)
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({
      error: 'Vault removido, mas os acessos a ele não foram apagados',
    })
    expect(readVaults()).toEqual([])
  })
})

describe('limite de escrita do rebuild', () => {
  const callRebuild = () => rebuild(req({}), { params: Promise.resolve({ slug: 'my-vault' }) })

  it('a 31ª chamada seguida é 429 com Retry-After e não chama runRebuild', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now()) // sem reposição de fichas durante o teste
    runRebuild.mockResolvedValue({ ok: true, output: '' })
    for (let i = 0; i < 30; i++) expect((await callRebuild()).status).toBe(200)
    expect(runRebuild).toHaveBeenCalledTimes(30)
    const res = await callRebuild()
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('1')
    expect((await res.json()).retryAfterMs).toBeGreaterThan(0)
    expect(runRebuild).toHaveBeenCalledTimes(30)
  })
})
