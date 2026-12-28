import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { ReactElement, ReactNode } from 'react'
import { NextRequest } from 'next/server'

let mockToken: string | undefined
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'vault_session' && mockToken !== undefined ? { name, value: mockToken } : undefined,
  }),
  headers: async () => new Headers(),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error('redirect:' + to)
  },
}))

// Os ids são preenchidos no beforeAll. O nome e o papel do token são sempre falsos, para provar
// que a sessão os lê do banco.
const ids: Record<string, number> = {}
vi.mock('@/lib/auth', () => ({
  COOKIE_NAME: 'vault_session',
  verifyToken: async (t: string) => {
    if (t === 'ana') return { userId: ids.ana, username: 'nome-antigo', isAdmin: true }
    if (t === 'apagado') return { userId: 99999, username: 'ana', isAdmin: true }
    return null
  },
}))

type Db = typeof import('@/lib/db')
let tmpDir: string
let db: Db
let PATCH: typeof import('@/app/api/profile/route').PATCH
let ProfilePage: typeof import('@/app/(app)/profile/page').default
let limit: typeof import('@/lib/write-limit')

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-profile-'))
  vi.spyOn(process, 'cwd').mockReturnValue(tmpDir)
  vi.resetModules()
  db = await import('@/lib/db')
  limit = await import('@/lib/write-limit')
  ;({ PATCH } = await import('@/app/api/profile/route'))
  ProfilePage = (await import('@/app/(app)/profile/page')).default
  ids.ana = db.dbCreateUser('ana', 'hash').id
  ids.bia = db.dbCreateUser('bia', 'hash', false, 'Bia B').id
})

beforeEach(() => {
  mockToken = 'ana'
  limit.resetWriteLimit()
  db.dbUpdateUser(ids.ana, { displayName: 'Ana' })
})

afterAll(() => {
  db.getDb().close()
  vi.restoreAllMocks()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

async function send(body: unknown, type = 'application/json') {
  const req = new NextRequest('http://localhost/api/profile', {
    method: 'PATCH',
    headers: { 'content-type': type },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const res = await PATCH(req)
  return { status: res.status, headers: res.headers, data: await res.json() }
}
const row = (name: 'ana' | 'bia') => db.dbGetUserById(ids[name])!

describe('PATCH /api/profile', () => {
  it('grava o nome aparado só na própria conta', async () => {
    const bia = row('bia')
    const res = await send({ displayName: '  Ana Souza  ' })
    expect(res.status).toBe(200)
    expect(res.data).toEqual({ displayName: 'Ana Souza' })
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(row('ana').display_name).toBe('Ana Souza')
    expect(row('bia')).toEqual(bia)
  })

  it('vazio e null tiram o nome', async () => {
    for (const displayName of ['   ', null]) {
      db.dbUpdateUser(ids.ana, { displayName: 'Ana' })
      expect((await send({ displayName })).data).toEqual({ displayName: null })
      expect(row('ana').display_name).toBeNull()
    }
  })

  it('outros campos do corpo não mudam nada', async () => {
    const before = row('ana')
    const bia = row('bia')
    const res = await send({
      displayName: 'Nova', username: 'bia2', isAdmin: true, is_admin: 1, password: 'x', id: ids.bia,
    })
    expect(res.status).toBe(200)
    expect(row('ana')).toEqual({ ...before, display_name: 'Nova' })
    expect(row('bia')).toEqual(bia)
  })

  it.each([
    ['ausente', {}],
    ['número', { displayName: 5 }],
    ['longo', { displayName: 'a'.repeat(81) }],
    ['invisível', { displayName: 'a\u202eb' }],
  ])('400 com código: %s', async (_, body) => {
    const res = await send(body)
    expect(res.status).toBe(400)
    expect(res.data.code).toBe('display-name-invalid')
    expect(typeof res.data.error).toBe('string')
    expect(row('ana').display_name).toBe('Ana')
  })

  it('401 sem cookie, com token inválido e com conta apagada', async () => {
    for (const token of [undefined, 'lixo', 'apagado']) {
      mockToken = token
      expect((await send({ displayName: 'x' })).status).toBe(401)
    }
    expect(row('ana').display_name).toBe('Ana')
  })

  it('415 sem JSON e 413 grande demais', async () => {
    expect((await send('displayName=x', 'application/x-www-form-urlencoded')).status).toBe(415)
    expect((await send({ displayName: 'x', junk: 'a'.repeat(200_000) })).status).toBe(413)
    expect(row('ana').display_name).toBe('Ana')
  })

  it('a sessão vem antes do limite, e o limite antes do corpo', async () => {
    for (let i = 0; i < limit.WRITE_BURST; i++) limit.takeWrite(ids.ana)
    // Sem ficha, o corpo que daria 415 recebe 429
    expect((await send('x', 'text/plain')).status).toBe(429)
    // Sem sessão, 401 e não 415
    mockToken = undefined
    expect((await send('x', 'text/plain')).status).toBe(401)
  })
})

// Procura na árvore de elementos o que a página montou, sem renderizar
function findAll(node: ReactNode, name: string): Record<string, unknown>[] {
  if (Array.isArray(node)) return node.flatMap((n) => findAll(n, name))
  if (typeof node !== 'object' || node === null || !('props' in node)) return []
  const el = node as ReactElement<Record<string, unknown>>
  const own = typeof el.type === 'function' && el.type.name === name ? [el.props] : []
  return [...own, ...findAll(el.props.children as ReactNode, name)]
}

describe('página /profile', () => {
  it('sem sessão ou com a conta apagada vai para o login', async () => {
    for (const token of [undefined, 'lixo', 'apagado']) {
      mockToken = token
      await expect(ProfilePage()).rejects.toThrow('redirect:/login')
    }
  })

  it('usa a conta do banco, não o nome nem o papel do token', async () => {
    const tree = await ProfilePage()
    expect(findAll(tree, 'Topbar')).toEqual([{ username: 'ana', isAdmin: false }])
    expect(findAll(tree, 'ProfileForm')).toEqual([{ username: 'ana', displayName: 'Ana' }])
  })
})
