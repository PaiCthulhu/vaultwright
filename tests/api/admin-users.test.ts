import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/lib/admin-guard', () => ({ requireAdmin: vi.fn(async () => null) }))
vi.mock('@/lib/auth', () => ({ hashPassword: vi.fn(async () => 'hash') }))
vi.mock('@/lib/vault-config', () => ({ getAllVaultSlugs: () => ['my-vault', 'test-vault'] }))
vi.mock('@/lib/db', () => ({
  dbGetAllUsers: vi.fn(),
  dbGetUserVaultPermissions: vi.fn(() => []),
  dbSetUserPermissions: vi.fn(),
  dbCreateUser: vi.fn(),
  dbGetUserById: vi.fn(),
  dbUpdateUser: vi.fn(),
  dbDeleteUser: vi.fn(),
  dbFindUsernameConflict: vi.fn(),
}))

import * as db from '@/lib/db'
import { requireAdmin } from '@/lib/admin-guard'
import { hashPassword } from '@/lib/auth'
import { NextResponse } from 'next/server'
import { GET, POST } from '@/app/api/admin/users/route'
import { PUT } from '@/app/api/admin/users/[id]/route'
import { PUT as PUT_PERMS } from '@/app/api/admin/users/[id]/permissions/route'

function req(body: unknown, method = 'POST'): NextRequest {
  return new NextRequest('http://test.local/api/admin/users', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const row = (extra: object = {}) => ({
  id: 1,
  uid: '01234567-89ab-cdef-0123-456789abcdef',
  username: 'ana',
  password_hash: 'h',
  is_admin: 0,
  created_at: '2026-01-01',
  display_name: null,
  ...extra,
})

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(requireAdmin).mockResolvedValue(null)
  vi.mocked(db.dbGetUserVaultPermissions).mockReturnValue([])
  vi.mocked(hashPassword).mockResolvedValue('hash')
})

describe('admin/users', () => {
  it('GET inclui displayName', async () => {
    vi.mocked(db.dbGetAllUsers).mockReturnValue([
      row({ display_name: 'Ana Souza' }),
      row({ id: 2, username: 'bob' }),
    ])
    const res = await GET()
    const { users } = await res.json()
    expect(users[0].displayName).toBe('Ana Souza')
    expect(users[1].displayName).toBeNull()
  })

  it('POST aceita displayName e recusa inválido', async () => {
    vi.mocked(db.dbCreateUser).mockReturnValue(row({ display_name: 'Ana' }))
    const ok = await POST(req({ username: 'ana', password: 'x', displayName: 'Ana' }))
    expect(ok.status).toBe(201)
    expect(db.dbCreateUser).toHaveBeenCalledWith('ana', 'hash', false, 'Ana')
    expect((await ok.json()).user.displayName).toBe('Ana')

    vi.mocked(db.dbCreateUser).mockClear()
    const bad = await POST(req({ username: 'ana', password: 'x', displayName: 'a'.repeat(81) }))
    expect(bad.status).toBe(400)
    expect((await bad.json()).code).toBe('display-name-invalid')
    expect(db.dbCreateUser).not.toHaveBeenCalled()
  })

  it('PUT grava, limpa e recusa displayName', async () => {
    vi.mocked(db.dbGetUserById).mockReturnValue(row())
    const put = (body: unknown) =>
      PUT(req(body, 'PUT'), { params: Promise.resolve({ id: '1' }) })

    expect((await put({ displayName: 'Ana' })).status).toBe(200)
    expect(db.dbUpdateUser).toHaveBeenLastCalledWith(1, { displayName: 'Ana' })

    expect((await put({ displayName: '' })).status).toBe(200)
    expect(db.dbUpdateUser).toHaveBeenLastCalledWith(1, { displayName: null })

    expect((await put({ username: 'x' })).status).toBe(200)
    const fields = vi.mocked(db.dbUpdateUser).mock.lastCall![1]
    expect(fields).toEqual({ username: 'x' })
    expect('displayName' in fields).toBe(false)

    vi.mocked(db.dbUpdateUser).mockClear()
    expect((await put({ displayName: 5 })).status).toBe(400)
    expect(db.dbUpdateUser).not.toHaveBeenCalled()
  })

  it('PUT com corpo que não é objeto responde 400 sem mexer no usuário', async () => {
    vi.mocked(db.dbGetUserById).mockReturnValue(row())
    for (const body of [5, 'x', true]) {
      const res = await PUT(req(body, 'PUT'), { params: Promise.resolve({ id: '1' }) })
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(await res.json()).toEqual({ error: 'Corpo inválido' })
    }
    expect(db.dbUpdateUser).not.toHaveBeenCalled()
  })

  it('PUT com JSON inválido ou null continua como corpo vazio', async () => {
    vi.mocked(db.dbGetUserById).mockReturnValue(row())
    const invalido = new NextRequest('http://test.local/api/admin/users/1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{nao é json',
    })
    expect((await PUT(invalido, { params: Promise.resolve({ id: '1' }) })).status).toBe(200)
    expect(db.dbUpdateUser).toHaveBeenLastCalledWith(1, {})
    expect((await PUT(req(null, 'PUT'), { params: Promise.resolve({ id: '1' }) })).status).toBe(200)
    expect(db.dbUpdateUser).toHaveBeenLastCalledWith(1, {})
  })

  it('GET devolve o nível de cada vault', async () => {
    vi.mocked(db.dbGetAllUsers).mockReturnValue([row()])
    vi.mocked(db.dbGetUserVaultPermissions).mockReturnValue([{ slug: 'my-vault', level: 'editor' }])
    const { users } = await (await GET()).json()
    expect(users[0].vaults).toEqual([{ slug: 'my-vault', level: 'editor' }])
    expect('vaultSlugs' in users[0]).toBe(false)
  })
})

describe('admin/users/[id]/permissions', () => {
  const putPerms = (body: unknown, id = '1') =>
    PUT_PERMS(req(body, 'PUT'), { params: Promise.resolve({ id }) })

  beforeEach(() => {
    vi.mocked(db.dbGetUserById).mockReturnValue(row())
  })

  it('PUT de permissões sem admin devolve a resposta do guard e não grava', async () => {
    const denied = NextResponse.json({ error: 'Proibido' }, { status: 403 })
    vi.mocked(requireAdmin).mockResolvedValueOnce(denied)
    const res = await putPerms({ vaults: [{ slug: 'my-vault', level: 'editor' }] })
    expect(res).toBe(denied)
    expect(db.dbGetUserById).not.toHaveBeenCalled()
    expect(db.dbSetUserPermissions).not.toHaveBeenCalled()
  })

  it('PUT de permissões grava slug e nível', async () => {
    const res = await putPerms({
      vaults: [
        { slug: 'my-vault', level: 'editor' },
        { slug: 'test-vault', level: 'reader', extra: 1 },
      ],
    })
    const expected = [
      { slug: 'my-vault', level: 'editor' },
      { slug: 'test-vault', level: 'reader' },
    ]
    expect(res.status).toBe(200)
    expect(db.dbSetUserPermissions).toHaveBeenCalledWith(1, expected)
    expect(await res.json()).toEqual({ success: true, vaults: expected })
  })

  it('PUT de permissões filtra slug desconhecido', async () => {
    const res = await putPerms({
      vaults: [
        { slug: 'nao-existe', level: 'reader' },
        { slug: 'my-vault', level: 'reader' },
      ],
    })
    const expected = [{ slug: 'my-vault', level: 'reader' }]
    expect(db.dbSetUserPermissions).toHaveBeenCalledWith(1, expected)
    expect(await res.json()).toEqual({ success: true, vaults: expected })
  })

  it('PUT de permissões recusa nível inválido sem gravar', async () => {
    for (const slug of ['my-vault', 'nao-existe']) {
      for (const item of [
        { slug, level: 'Editor' },
        { slug, level: 'admin' },
        { slug },
        { slug, level: null },
      ]) {
        const res = await putPerms({ vaults: [item] })
        expect(res.status, JSON.stringify(item)).toBe(400)
        expect(await res.json()).toEqual({ error: 'Nível inválido (use reader ou editor)' })
      }
    }
    expect(db.dbSetUserPermissions).not.toHaveBeenCalled()
  })

  it('PUT de permissões recusa corpo malformado', async () => {
    const cases: [unknown, string][] = [
      [{ vaultSlugs: ['my-vault'] }, 'vaults deve ser um array'],
      [{}, 'vaults deve ser um array'],
      [5, 'vaults deve ser um array'],
      [{ vaults: 'x' }, 'vaults deve ser um array'],
      [{ vaults: [5] }, 'Item inválido em vaults'],
      [{ vaults: [{ level: 'reader' }] }, 'Item inválido em vaults'],
      [
        { vaults: [{ slug: 'my-vault', level: 'reader' }, { slug: 'my-vault', level: 'editor' }] },
        'Vault repetido em vaults',
      ],
    ]
    for (const [body, error] of cases) {
      const res = await putPerms(body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(await res.json()).toEqual({ error })
    }
    expect(db.dbSetUserPermissions).not.toHaveBeenCalled()
  })

  it('PUT de permissões: id inválido 400, usuário inexistente 404', async () => {
    expect((await putPerms({ vaults: [] }, 'abc')).status).toBe(400)
    vi.mocked(db.dbGetUserById).mockReturnValue(undefined)
    expect((await putPerms({ vaults: [] })).status).toBe(404)
    expect(db.dbSetUserPermissions).not.toHaveBeenCalled()
  })
})

describe('nome de usuário no painel', () => {
  const put = (body: unknown) => PUT(req(body, 'PUT'), { params: Promise.resolve({ id: '1' }) })
  const taken = { error: 'Username já existe', code: 'username-taken' }
  const sqlite = (code: string) => Object.assign(new Error(code), { code })

  it('POST: nome recusado responde 400 com o código', async () => {
    for (const [username, code] of [[' ana', 'username-edge-space'], ['a\nb', 'username-invisible'], [5, 'username-required'], ['a'.repeat(65), 'username-too-long']]) {
      const res = await POST(req({ username, password: 'x' }))
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: expect.any(String), code })
    }
    expect(db.dbCreateUser).not.toHaveBeenCalled()
  })

  it('POST: conflito responde 409 e grava o nome em NFC', async () => {
    vi.mocked(db.dbFindUsernameConflict).mockReturnValueOnce(row())
    const res = await POST(req({ username: 'Ana', password: 'x' }))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual(taken)
    expect(db.dbCreateUser).not.toHaveBeenCalled()

    vi.mocked(db.dbCreateUser).mockReturnValue(row())
    await POST(req({ username: 'Jose\u0301', password: 'x' }))
    expect(db.dbCreateUser).toHaveBeenCalledWith('Jos\u00e9', 'hash', false, null)
  })

  it('POST: password ausente ou que não é texto responde 400', async () => {
    for (const password of [undefined, '', 5, ['x'], {}]) {
      const res = await POST(req({ username: 'ana', password }))
      expect(res.status, JSON.stringify(password)).toBe(400)
    }
    expect((await POST(req(null))).status).toBe(400)
    expect(db.dbCreateUser).not.toHaveBeenCalled()
  })

  it('POST: só a violação de unicidade vira 409', async () => {
    vi.mocked(db.dbCreateUser).mockImplementation(() => {
      throw sqlite('SQLITE_CONSTRAINT_UNIQUE')
    })
    const res = await POST(req({ username: 'ana', password: 'x' }))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual(taken)

    vi.mocked(db.dbCreateUser).mockImplementation(() => {
      throw sqlite('SQLITE_FULL')
    })
    await expect(POST(req({ username: 'ana', password: 'x' }))).rejects.toThrow('SQLITE_FULL')
  })

  it('PUT: o nome atual reenviado não é validado, mesmo fora da regra', async () => {
    vi.mocked(db.dbGetUserById).mockReturnValue(row({ username: ' ana' }))
    expect((await put({ username: ' ana', displayName: 'Ana' })).status).toBe(200)
    expect(db.dbUpdateUser).toHaveBeenLastCalledWith(1, { displayName: 'Ana' })
    expect(db.dbFindUsernameConflict).not.toHaveBeenCalled()
  })

  it('PUT: outro nome é validado e o conflito ignora a própria conta', async () => {
    vi.mocked(db.dbGetUserById).mockReturnValue(row())
    expect((await put({ username: 'Ana' })).status).toBe(200)
    expect(db.dbFindUsernameConflict).toHaveBeenLastCalledWith('Ana', 1)
    expect(db.dbUpdateUser).toHaveBeenLastCalledWith(1, { username: 'Ana' })
  })

  it('PUT: nada é gravado quando um campo é recusado', async () => {
    vi.mocked(db.dbGetUserById).mockReturnValue(row())
    for (const username of ['', ' bia', null]) {
      expect((await put({ username, displayName: 'Ana', password: 'x' })).status).toBe(400)
    }
    expect((await put({ username: 'bia', displayName: 5 })).status).toBe(400)
    expect((await put({ username: 'bia', password: 5 })).status).toBe(400)
    vi.mocked(db.dbFindUsernameConflict).mockReturnValue(row({ id: 2, username: 'bia' }))
    const res = await put({ username: 'Bia', displayName: 'Ana', password: 'x' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual(taken)
    expect(db.dbUpdateUser).not.toHaveBeenCalled()
  })

  it('PUT: só a violação de unicidade vira 409', async () => {
    vi.mocked(db.dbGetUserById).mockReturnValue(row())
    vi.mocked(db.dbUpdateUser).mockImplementation(() => {
      throw sqlite('SQLITE_CONSTRAINT_UNIQUE')
    })
    expect((await put({ username: 'bia' })).status).toBe(409)
    vi.mocked(db.dbUpdateUser).mockImplementation(() => {
      throw sqlite('SQLITE_FULL')
    })
    await expect(put({ username: 'bia' })).rejects.toThrow('SQLITE_FULL')
  })
})

describe('nome de exibição já gravado', () => {
  const put = (body: unknown) => PUT(req(body, 'PUT'), { params: Promise.resolve({ id: '1' }) })

  it('PUT: o valor atual reenviado não é validado nem trocado', async () => {
    vi.mocked(db.dbGetUserById).mockReturnValue(row({ display_name: 'Ana\u200b' }))
    expect((await put({ displayName: 'Ana\u200b', password: 'x' })).status).toBe(200)
    expect(db.dbUpdateUser).toHaveBeenLastCalledWith(1, { passwordHash: 'hash' })

    vi.mocked(db.dbUpdateUser).mockClear()
    expect((await put({ displayName: 'Bia\u200b' })).status).toBe(400)
    expect(db.dbUpdateUser).not.toHaveBeenCalled()
  })
})
