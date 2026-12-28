import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

let mockToken: string | undefined
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (mockToken !== undefined ? { name, value: mockToken } : undefined),
  }),
}))
vi.mock('@/lib/auth', () => ({
  COOKIE_NAME: 'vault_session',
  verifyToken: async (t: string) => {
    if (t === 'admin') return { userId: 1, username: 'a', isAdmin: true }
    if (t === 'leitor') return { userId: 2, username: 'l', isAdmin: false }
    if (t === 'outro') return { userId: 3, username: 'o', isAdmin: false }
    return null
  },
}))
vi.mock('@/lib/db', () => ({ dbUserHasVaultAccess: (userId: number) => userId === 2 }))
vi.mock('@/lib/vault-config', () => ({
  getVaultBySlug: (slug: string) => (slug === 'v' ? { slug: 'v', path: 'x' } : undefined),
}))
const currentPageVersion = vi.fn()
vi.mock('@/lib/page-version', () => ({ currentPageVersion: (...a: unknown[]) => currentPageVersion(...a) }))
const getVaultIndex = vi.fn()
vi.mock('@/lib/vault', () => ({ getVaultIndex: (...a: unknown[]) => getVaultIndex(...a) }))
const getBuildState = vi.fn()
vi.mock('@/lib/rebuild', () => ({ getBuildState: (...a: unknown[]) => getBuildState(...a) }))

import { GET } from '@/app/api/vault/[slug]/page-version/route'

const idle = { running: null, queued: false, first: [], lastAttemptStartedAt: null }

function call(slug: string, qs = '?path=Pasta/Nova') {
  const req = new NextRequest(`http://localhost/api/vault/${slug}/page-version${qs}`)
  return GET(req, { params: Promise.resolve({ slug }) })
}

beforeEach(() => {
  mockToken = 'admin'
  currentPageVersion.mockReset()
  currentPageVersion.mockReturnValue('abc')
  getVaultIndex.mockReset()
  getVaultIndex.mockReturnValue(null)
  getBuildState.mockReset()
  getBuildState.mockReturnValue(idle)
})

describe('GET page-version', () => {
  it('401 sem token', async () => {
    mockToken = undefined
    expect((await call('v')).status).toBe(401)
  })
  it('401 com token inválido', async () => {
    mockToken = 'lixo'
    expect((await call('v')).status).toBe(401)
  })
  it('403 sem acesso ao vault', async () => {
    mockToken = 'outro'
    expect((await call('v')).status).toBe(403)
  })
  it('404 para vault desconhecido', async () => {
    expect((await call('zzz')).status).toBe(404)
  })
  it('400 sem path', async () => {
    expect((await call('v', '')).status).toBe(400)
  })
  it('200 com version, building e no-store', async () => {
    mockToken = 'leitor'
    const res = await call('v')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ version: 'abc', building: false, builtFrom: null })
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(currentPageVersion).toHaveBeenCalledWith('v', 'Pasta/Nova')
  })
  it('building verdadeiro com running', async () => {
    getBuildState.mockReturnValue({ ...idle, running: { startedAt: 1 } })
    expect((await (await call('v')).json()).building).toBe(true)
  })
  it('building verdadeiro com queued', async () => {
    getBuildState.mockReturnValue({ ...idle, queued: true })
    expect((await (await call('v')).json()).building).toBe(true)
  })
  it('builtFrom é o começo do último build que terminou, lido antes da versão', async () => {
    const startedAt = '2026-12-27T12:00:00.123Z'
    getVaultIndex.mockReturnValue({ startedAt, builtAt: '2026-12-27T12:00:09.000Z' })
    expect((await (await call('v')).json()).builtFrom).toBe(Date.parse(startedAt))
    expect(getVaultIndex.mock.invocationCallOrder[0]).toBeLessThan(currentPageVersion.mock.invocationCallOrder[0])
    getVaultIndex.mockReturnValue({ builtAt: startedAt })
    expect((await (await call('v')).json()).builtFrom).toBeNull()
  })
  it('version null passa como null', async () => {
    currentPageVersion.mockReturnValue(null)
    expect(await (await call('v')).json()).toEqual({ version: null, building: false, builtFrom: null })
  })
})
