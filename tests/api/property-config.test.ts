// A rota da configuração de uma base (`app/api/vault/[slug]/property-config`): leitura do estado
// para o menu e mudança síncrona com versão (409 com o estado atual), recusada enquanto há
// operação de estrutura na base.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import { NextRequest } from 'next/server'
import type { RebuildResult } from '@/lib/rebuild'
import { agePending, forgetOpsState, makeRoot, makeVault, note, type TestVault } from '../lib/property-ops-fixture'

let mockToken: string | undefined
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (mockToken !== undefined ? { name, value: mockToken } : undefined),
  }),
}))
vi.mock('@/lib/auth', () => ({
  COOKIE_NAME: 'vault_session',
  verifyToken: async (t: string) => {
    if (t === 'admin') return { userId: 1, username: 'root', isAdmin: true }
    if (t === 'ana') return { userId: 2, username: 'ana', isAdmin: false }
    if (t === 'bia') return { userId: 3, username: 'bia', isAdmin: false }
    if (t === 'sem-acesso') return { userId: 4, username: 'caio', isAdmin: false }
    if (t === 'apagado') return { userId: 99, username: 'ana', isAdmin: true }
    return null
  },
}))
const USERS: Record<number, { id: number; username: string; is_admin: number }> = {
  1: { id: 1, username: 'root', is_admin: 1 },
  2: { id: 2, username: 'ana', is_admin: 0 },
  3: { id: 3, username: 'bia', is_admin: 0 },
  4: { id: 4, username: 'caio', is_admin: 0 },
}
vi.mock('@/lib/db', () => ({
  dbGetUserById: (id: number) => USERS[id],
  dbUserHasVaultAccess: (userId: number, slug: string) => slug === 'v' && (userId === 2 || userId === 3),
  dbGetUserVaultLevel: (userId: number, slug: string) =>
    slug !== 'v' ? null : userId === 2 ? 'editor' : userId === 3 ? 'reader' : null,
}))
let v: TestVault
vi.mock('@/lib/vault-config', () => ({
  getVaultBySlug: (slug: string) => (slug === 'v' ? v.vault : undefined),
}))
const runRebuild = vi.fn<(...a: unknown[]) => Promise<RebuildResult>>(() => Promise.resolve({ ok: true, output: '' }))
vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (...a: unknown[]) => runRebuild(...a),
}))

import { GET, PATCH } from '@/app/api/vault/[slug]/property-config/route'
import { buildVault } from '@/builder/pipeline'
import { opHooks, operationDone, startOperation } from '@/lib/property-ops'
import { CONFIG_BUSY } from '@/lib/property-config'
import { withVaultLock } from '@/lib/vault-write'

const BASE = 'Notes/My Base.base'
const OTHER = 'Notes/Other.base'
const CONFIG_FILE = '.vaultwright/properties.json'
const CONFIG = {
  version: 2,
  properties: { status: { select: ['todo', 'done'], colors: { done: 'green' } }, ID: { readonly: true } },
  bases: {
    [BASE]: { order: ['rating'], properties: { cover: {} } },
    [OTHER]: { order: [], properties: { rating: { protected: true } } },
  },
}

let root: string

beforeEach(async () => {
  forgetOpsState()
  runRebuild.mockClear()
  root = makeRoot()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  v = makeVault(root, 'v')
  v.write(BASE, [
    'filters:', '  and:', '    - file.inFolder("Games")', '    - status',
    'views:', '  - type: table', '    name: T', '    order:', '      - note.rating', '',
  ].join('\n'))
  v.write(OTHER, 'filters:\n  and:\n    - file.inFolder("Other")\n')
  v.write('Notes/Bad.base', 'views: []\n')
  v.write('.obsidian/types.json', '{"types":{"rating":"number"}}')
  v.write(CONFIG_FILE, `${JSON.stringify(CONFIG, null, 2)}\n`)
  for (let i = 1; i <= 3; i++) v.write(`Games/N${i}.md`, note(`status: todo\nrating: ${i}\nID: ${i}\n'x"y': 1\n`))
  v.write('Other/O1.md', note('rating: 5\n'))
  await buildVault(v.vault, { dataRoot: path.join(root, 'data') })
  vi.mocked(console.log).mockClear()
  mockToken = 'ana'
})

afterEach(async () => {
  opHooks.beforeNote = () => {}
  await operationDone('v').catch(() => {})
  vi.restoreAllMocks()
  forgetOpsState()
  fs.rmSync(root, { recursive: true, force: true })
})

async function get(base: string | null = BASE, slug = 'v') {
  const q = base === null ? '' : `?base=${encodeURIComponent(base)}`
  const res = await GET(new NextRequest(`http://localhost/api/vault/${slug}/property-config${q}`), {
    params: Promise.resolve({ slug }),
  })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, json: (await res.json()) as any, headers: res.headers }
}

async function patch(body: unknown, opts: { slug?: string; raw?: string; headers?: Record<string, string> } = {}) {
  const slug = opts.slug ?? 'v'
  const req = new NextRequest(`http://localhost/api/vault/${slug}/property-config`, {
    method: 'PATCH',
    headers: opts.headers ?? { 'content-type': 'application/json' },
    body: opts.raw ?? JSON.stringify(body),
  })
  const res = await PATCH(req, { params: Promise.resolve({ slug }) })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, json: (await res.json()) as any, headers: res.headers }
}

const version = async () => (await get()).json.version as string
const visibility = async (key: string, vis: string, ver?: string) =>
  patch({ base: BASE, version: ver ?? (await version()), change: { kind: 'visibility', key, visibility: vis } })
const configText = () => v.read(CONFIG_FILE)
const config = () => JSON.parse(configText())
const logs = () =>
  vi.mocked(console.log).mock.calls.map(c => c[0]).filter(m => typeof m === 'string' && m.startsWith('[properties]'))

describe('quem pode', () => {
  it.each([
    ['sem sessão', undefined, 'v', 401],
    ['token inválido', 'lixo', 'v', 401],
    ['usuário apagado com token ainda válido', 'apagado', 'v', 401],
    ['sem acesso ao vault', 'sem-acesso', 'v', 403],
    ['vault que não existe (admin)', 'admin', 'x', 404],
    ['leitora', 'bia', 'v', 403],
  ])('%s: recusa a leitura e a mudança', async (_, token, slug, status) => {
    const before = configText()
    mockToken = token
    expect((await get(BASE, slug)).status).toBe(status)
    expect((await patch({ base: BASE, version: '', change: { kind: 'visibility', key: 'rating', visibility: 'hide' } }, { slug })).status).toBe(status)
    expect(configText()).toBe(before)
    expect(logs()).toEqual([])
  })

  it('manageProperties desligado: 403 na leitura e na mudança', async () => {
    v.vault.manageProperties = undefined
    const before = configText()
    const g = await get()
    expect(g.status).toBe(403)
    expect(g.json.error).toBe('A gestão de propriedades está desligada neste vault')
    expect((await patch({ base: BASE, version: '', change: { kind: 'visibility', key: 'rating', visibility: 'hide' } })).status).toBe(403)
    expect(configText()).toBe(before)
  })
})

describe('leitura', () => {
  it('o estado da base, sem cache', async () => {
    const r = await get()
    expect(r.status).toBe(200)
    expect(r.headers.get('cache-control')).toBe('no-store')
    expect(r.json.version).toMatch(/^[0-9a-f]{40}$/)
    expect(r.json.base).toEqual({ order: ['rating'], properties: { cover: {} } })
    expect(r.json.uses.rating).toEqual({ filter: false, viewFilter: false, formula: false, view: true })
    expect(r.json.uses.status).toMatchObject({ filter: true })
    expect(r.json.locks).toMatchObject({ status: 'filter', ID: 'readonly', cover: 'reserved' })
    expect(Object.hasOwn(r.json.locks, 'rating')).toBe(false)
    expect(r.json.otherBase).toEqual({ rating: OTHER })
  })

  it('sem base: 400; base que não existe: 404', async () => {
    expect((await get(null)).status).toBe(400)
    expect((await get('Notes/Nope.base')).status).toBe(404)
  })

  it('base não suportada ou que ainda não passou por um build: 422 unsupported-base', async () => {
    const bad = await get('Notes/Bad.base')
    expect(bad.status).toBe(422)
    expect(bad.json.code).toBe('unsupported-base')
    v.write('Notes/New.base', 'filters:\n  and:\n    - file.inFolder("Games")\n')
    const fresh = await get('Notes/New.base')
    expect(fresh.status).toBe(422)
    expect(fresh.json.code).toBe('unsupported-base')
  })
})

describe('visibilidade', () => {
  it('grava, devolve a versão nova, loga e pede build', async () => {
    const r = await visibility('rating', 'hide-empty')
    expect(r.status).toBe(200)
    expect(r.headers.get('cache-control')).toBe('no-store')
    expect(config().bases[BASE].properties.rating).toEqual({ visibility: 'hide-empty' })
    expect(r.json.base.properties.rating).toEqual({ visibility: 'hide-empty' })
    expect(r.json.version).toBe((await get()).json.version)
    expect(logs()).toEqual([`[properties] config "ana" "v" "${BASE}" visibility "rating" "hide-empty"`])
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [] })
  })

  it('chave com select geral leva a lista inteira como options; sem select, nenhuma options', async () => {
    expect((await visibility('status', 'hide')).status).toBe(200)
    expect(config().bases[BASE].properties.status).toEqual({
      options: [{ name: 'todo' }, { name: 'done', color: 'green' }], visibility: 'hide',
    })
    expect((await visibility('rating', 'hide')).status).toBe(200)
    expect(Object.hasOwn(config().bases[BASE].properties.rating, 'options')).toBe(false)
  })

  it('a chave pode vir em outra caixa; o nome no log é texto escapado', async () => {
    expect((await visibility('X"Y', 'hide')).status).toBe(200)
    expect(config().bases[BASE].properties['x"y']).toEqual({ visibility: 'hide' })
    expect(logs()).toEqual([`[properties] config "ana" "v" "${BASE}" visibility "x\\"y" "hide"`])
  })

  it('always numa chave sem entrada não muda nada: sem gravar, sem log, sem build', async () => {
    const before = configText()
    const r = await visibility('rating', 'always')
    expect(r.status).toBe(200)
    expect(configText()).toBe(before)
    expect(logs()).toEqual([])
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('always tira o campo de uma chave que o tinha', async () => {
    await visibility('rating', 'hide')
    await visibility('rating', 'always')
    expect(config().bases[BASE].properties.rating).toEqual({})
  })

  it('versão velha: 409 com a versão e a base atuais, sem gravar', async () => {
    const old = await version()
    await visibility('rating', 'hide')
    const before = configText()
    const r = await visibility('status', 'hide', old)
    expect(r.status).toBe(409)
    expect(r.json.version).toBe(await version())
    expect(r.json.base.properties.rating).toEqual({ visibility: 'hide' })
    expect(typeof r.json.error).toBe('string')
    expect(configText()).toBe(before)
  })

  it('chave que a base não tem: 422 name; chave escondida: 422 reserved', async () => {
    const before = configText()
    const none = await visibility('nope', 'hide')
    expect(none.status).toBe(422)
    expect(none.json.code).toBe('name')
    const hidden = await visibility('cover', 'hide')
    expect(hidden.status).toBe(422)
    expect(hidden.json.code).toBe('reserved')
    expect(configText()).toBe(before)
  })

  it('base com entrada órfã e sem entrada própria: 422 orphan', async () => {
    v.write(CONFIG_FILE, JSON.stringify({ version: 2, properties: {}, bases: { 'Notes/Gone.base': { order: [], properties: {} } } }))
    const r = await visibility('rating', 'hide')
    expect(r.status).toBe(422)
    expect(r.json.code).toBe('orphan')
  })

  it.each([
    ['sem base', { version: '', change: { kind: 'visibility', key: 'rating', visibility: 'hide' } }],
    ['sem versão', { base: BASE, change: { kind: 'visibility', key: 'rating', visibility: 'hide' } }],
    ['versão não texto', { base: BASE, version: 1, change: { kind: 'visibility', key: 'rating', visibility: 'hide' } }],
    ['sem mudança', { base: BASE, version: '' }],
    ['kind de outra Task', { base: BASE, version: '', change: { kind: 'order', order: ['rating'] } }],
    ['kind desconhecido', { base: BASE, version: '', change: { kind: 'x', key: 'rating' } }],
    ['visibilidade desconhecida', { base: BASE, version: '', change: { kind: 'visibility', key: 'rating', visibility: 'never' } }],
    ['chave vazia', { base: BASE, version: '', change: { kind: 'visibility', key: '', visibility: 'hide' } }],
    ['campo a mais na mudança', { base: BASE, version: '', change: { kind: 'visibility', key: 'rating', visibility: 'hide', x: 1 } }],
    ['campo a mais no corpo', { base: BASE, version: '', change: { kind: 'visibility', key: 'rating', visibility: 'hide' }, x: 1 }],
  ])('%s: 400', async (_, body) => {
    const before = configText()
    expect((await patch(body)).status).toBe(400)
    expect(configText()).toBe(before)
  })

  it('415, 413 e 400 do corpo', async () => {
    expect((await patch(undefined, { headers: { 'content-type': 'text/plain' }, raw: '{}' })).status).toBe(415)
    expect((await patch(undefined, { raw: JSON.stringify({ x: 'a'.repeat(200_000) }) })).status).toBe(413)
    expect((await patch(undefined, { raw: '{' })).status).toBe(400)
  })
})

describe('com operação de estrutura', () => {
  function gate() {
    let release!: () => void
    const p = new Promise<void>(res => { release = res })
    opHooks.beforeNote = () => p
    return release
  }

  it('em andamento nesta base: 409 com mensagem própria, sem gravar', async () => {
    const ver = await version()
    const release = gate()
    await startOperation(v.vault, BASE, { kind: 'create', key: 'mood', format: 'text' }, { confirmedLost: 0, username: 'ana' })
    const before = configText()
    const r = await visibility('rating', 'hide', ver)
    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ error: CONFIG_BUSY, code: 'operation' })
    expect(configText()).toBe(before)
    release()
    await operationDone('v')
  })

  it('rodando noutra base: 409 running, sem esperar a operação', async () => {
    const ver = await version()
    const release = gate()
    await startOperation(v.vault, OTHER, { kind: 'create', key: 'mood', format: 'text' }, { confirmedLost: 0, username: 'ana' })
    const r = await visibility('rating', 'hide', ver)
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('running')
    release()
    await operationDone('v')
  })

  it('operação iniciada enquanto a mudança esperava na fila: 409 running, sem gravar', async () => {
    const ver = await version()
    let releaseLock!: () => void
    const held = withVaultLock('v', () => new Promise<void>(r => { releaseLock = r }))
    const before = configText()
    const pending = visibility('rating', 'hide', ver)
    await new Promise(r => setTimeout(r, 50))
    const started = startOperation(v.vault, OTHER, { kind: 'create', key: 'mood', format: 'text' }, { confirmedLost: 0, username: 'ana' })
    await new Promise(r => setTimeout(r, 20))
    releaseLock()
    await held
    const r = await pending
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('running')
    expect(configText()).toBe(before)
    await started
    await operationDone('v')
  })

  it('parada nesta base: 409; parada noutra base: a mudança passa', async () => {
    let n = 0
    opHooks.beforeNote = () => {
      if (++n === 1) throw new Error('queda simulada')
    }
    await startOperation(v.vault, OTHER, { kind: 'create', key: 'mood', format: 'text' }, { confirmedLost: 0, username: 'ana' })
    await expect(operationDone('v')).rejects.toThrow('queda simulada')
    opHooks.beforeNote = () => {}
    forgetOpsState()
    agePending(root, 'v')
    const ok = await visibility('rating', 'hide')
    expect(ok.status).toBe(200)
    const blocked = await patch({
      base: OTHER, version: await version(), change: { kind: 'visibility', key: 'rating', visibility: 'hide' },
    })
    expect(blocked.status).toBe(409)
    expect(blocked.json.code).toBe('operation')
  })
})
