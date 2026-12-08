// A parte do limite de escrita que depende de estado do vault (operação de estrutura rodando,
// fila de escritas cheia): `operationRunning` e `waitingWrites` são simulados, o resto é real.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { NextRequest } from 'next/server'
import type { VaultConfig } from '@/types'

let mockToken: string | undefined
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (mockToken !== undefined ? { name, value: mockToken } : undefined),
  }),
}))
vi.mock('@/lib/auth', () => ({
  COOKIE_NAME: 'vault_session',
  verifyToken: async (t: string) => (t === 'ana' ? { userId: 2, username: 'ana', isAdmin: false } : null),
}))
vi.mock('@/lib/db', () => ({
  dbGetUserById: (id: number) => (id === 2 ? { id: 2, username: 'ana', is_admin: 0 } : undefined),
  dbUserHasVaultAccess: (userId: number, slug: string) => slug === 'v' && userId === 2,
  dbGetUserVaultLevel: (userId: number, slug: string) => (slug === 'v' && userId === 2 ? 'editor' : null),
}))
let vault: VaultConfig
vi.mock('@/lib/vault-config', () => ({
  getVaultBySlug: (slug: string) => (slug === 'v' ? vault : undefined),
}))
const runRebuild = vi.fn()
vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (...a: unknown[]) => runRebuild(...a),
}))
let running = false
vi.mock('@/lib/property-ops', async importActual => ({
  ...(await importActual<typeof import('@/lib/property-ops')>()),
  operationRunning: () => running,
}))
let waiting = 0
vi.mock('@/lib/vault-write', async importActual => ({
  ...(await importActual<typeof import('@/lib/vault-write')>()),
  waitingWrites: () => waiting,
}))

import { POST as commentPost } from '@/app/api/vault/[slug]/comments/route'
import { PATCH as propertyPatch } from '@/app/api/vault/[slug]/properties/route'
import { PATCH as configPatch } from '@/app/api/vault/[slug]/property-config/route'
import { POST as opsStart } from '@/app/api/vault/[slug]/property-ops/route'
import { resetWriteLimit } from '@/lib/write-limit'

const NOTE_TEXT = '---\nstatus: ok\n---\nCorpo.\n'

let root: string

function files(dir = root, rel = ''): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? files(path.join(dir, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`],
  )
}
const snapshot = () => files().sort().map(f => [f, fs.readFileSync(path.join(root, f), 'utf-8')])

type Handler = (req: NextRequest, ctx: { params: Promise<{ slug: string }> }) => Promise<Response>
async function send(handler: Handler, method: string, body: unknown) {
  const req = new NextRequest('http://localhost/api/vault/v/x', {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const res = await handler(req, { params: Promise.resolve({ slug: 'v' }) })
  return { status: res.status, headers: res.headers }
}

beforeEach(() => {
  resetWriteLimit()
  running = false
  waiting = 0
  runRebuild.mockReset()
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'write-gate-'))
  fs.mkdirSync(path.join(root, 'Notas'))
  fs.writeFileSync(path.join(root, 'Notas', 'Nota.md'), NOTE_TEXT)
  vault = {
    slug: 'v', name: 'v', path: root, description: '', homePage: '', coverImage: null,
    comments: true, manageProperties: true,
  }
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  mockToken = 'ana'
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('operação de estrutura rodando', () => {
  it('comentário: 429 e nada gravado', async () => {
    running = true
    const before = snapshot()
    const res = await send(commentPost, 'POST', { parent: 'Notas/Nota', body: 'oi' })
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('1')
    expect(snapshot()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('propriedade: 429 e a nota não muda', async () => {
    running = true
    const before = snapshot()
    const res = await send(propertyPatch, 'PATCH', { path: 'Notas/Nota', key: 'status', value: 'novo', expected: 'ok' })
    expect(res.status).toBe(429)
    expect(snapshot()).toEqual(before)
  })

  it('sem operação rodando o gate deixa passar (o pedido chega às recusas da rota)', async () => {
    const res = await send(propertyPatch, 'PATCH', {})
    expect(res.status).toBe(400)
  })

  it('configuração da base e operações de estrutura não viram 429 por causa do gate', async () => {
    running = true
    expect((await send(configPatch, 'PATCH', {})).status).not.toBe(429)
    expect((await send(opsStart, 'POST', {})).status).not.toBe(429)
  })
})

describe('fila de escritas do vault cheia', () => {
  it('comentário: com 10 na fila é 429 e nada gravado; com 9 passa', async () => {
    waiting = 9
    expect((await send(commentPost, 'POST', {})).status).toBe(400)
    waiting = 10
    const before = snapshot()
    const res = await send(commentPost, 'POST', { parent: 'Notas/Nota', body: 'oi' })
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('1')
    expect(snapshot()).toEqual(before)
  })
})
