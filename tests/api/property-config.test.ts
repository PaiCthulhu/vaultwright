// A rota da configuração de uma base (`app/api/vault/[slug]/property-config`): leitura do estado
// para o menu e mudança síncrona com versão (409 com o estado atual), recusada enquanto há
// operação de estrutura na base.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import { NextRequest } from 'next/server'
import type { RebuildResult } from '@/lib/rebuild'
import { agePending, forgetOpsState, makeRoot, makeVault, note, removeRoot, type TestVault } from '../lib/property-ops-fixture'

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
import { nearestChipColor } from '@/lib/custom-color'
import { withVaultLock } from '@/lib/vault-write'
import { resetWriteLimit } from '@/lib/write-limit'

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
  resetWriteLimit()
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
  removeRoot(root)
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

  it('orphan: só quando a base não tem entrada e o arquivo tem entrada órfã (mudar criaria outra)', async () => {
    expect((await get()).json.orphan).toBe(false)
    v.write(CONFIG_FILE, JSON.stringify({ version: 2, properties: {}, bases: { 'Notes/Gone.base': { order: [], properties: {} } } }))
    const r = await get()
    expect(r.json.orphan).toBe(true)
    expect(JSON.stringify(r.json)).not.toContain('Gone')
    v.write(CONFIG_FILE, JSON.stringify({ version: 2, properties: {}, bases: { [BASE]: {}, 'Notes/Gone.base': {} } }))
    expect((await get()).json.orphan).toBe(false)
    v.write(CONFIG_FILE, JSON.stringify({ version: 2, properties: {} }))
    expect((await get()).json.orphan).toBe(false)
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

  it('entrada da chave que não é objeto: 503 e nada gravado', async () => {
    v.write(CONFIG_FILE, JSON.stringify({ version: 2, properties: {}, bases: { [BASE]: { order: [], properties: { rating: null } } } }))
    const before = configText()
    const r = await visibility('rating', 'hide')
    expect(r.status).toBe(503)
    expect(r.json.error).toBe('A configuração de propriedades do vault não pôde ser lida')
    expect(configText()).toBe(before)
    expect(logs()).toEqual([])
  })

  it('base com entrada órfã e sem entrada própria: 422 orphan', async () => {
    v.write(CONFIG_FILE, JSON.stringify({ version: 2, properties: {}, bases: { 'Notes/Gone.base': { order: [], properties: {} } } }))
    const r = await visibility('rating', 'hide')
    expect(r.status).toBe(422)
    expect(r.json.code).toBe('orphan')
    expect(JSON.stringify(r.json)).not.toContain('Gone')
  })

  it.each([
    ['sem base', { version: '', change: { kind: 'visibility', key: 'rating', visibility: 'hide' } }],
    ['sem versão', { base: BASE, change: { kind: 'visibility', key: 'rating', visibility: 'hide' } }],
    ['versão não texto', { base: BASE, version: 1, change: { kind: 'visibility', key: 'rating', visibility: 'hide' } }],
    ['sem mudança', { base: BASE, version: '' }],
    ['visibilidade com campo da ordem', { base: BASE, version: '', change: { kind: 'visibility', key: 'rating', visibility: 'hide', order: ['rating'] } }],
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

describe('ordem', () => {
  const order = async (keys: unknown, ver?: string) =>
    patch({ base: BASE, version: ver ?? (await version()), change: { kind: 'order', order: keys } })
  function gate() {
    let release!: () => void
    const p = new Promise<void>(res => { release = res })
    opHooks.beforeNote = () => p
    return release
  }

  it('grava a order, devolve o estado, loga e pede build', async () => {
    const r = await order(['status', 'rating', 'ID'])
    expect(r.status).toBe(200)
    expect(r.headers.get('cache-control')).toBe('no-store')
    expect(config().bases[BASE].order).toEqual(['status', 'rating', 'ID'])
    expect(r.json.base.order).toEqual(['status', 'rating', 'ID'])
    expect(r.json.version).toBe(await version())
    expect(logs()).toEqual([`[properties] config "ana" "v" "${BASE}" order "status" "rating" "ID"`])
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [] })
  })

  it('não cria entrada de chave nem options, mesmo com select geral', async () => {
    await order(['status', 'rating'])
    expect(config().bases[BASE].properties).toEqual({ cover: {} })
  })

  it('item da order velha que não veio fica depois do vizinho anterior que veio', async () => {
    v.write(CONFIG_FILE, JSON.stringify({ ...CONFIG, bases: { ...CONFIG.bases, [BASE]: { order: ['rating', 'sumida', 'ID'], properties: {} } } }))
    await order(['ID', 'rating', 'status'])
    expect(config().bases[BASE].order).toEqual(['ID', 'rating', 'sumida', 'status'])
  })

  it('a chave pode vir em outra caixa: vale a grafia da base ou das notas', async () => {
    expect((await order(['X"Y', 'Rating'])).status).toBe(200)
    expect(config().bases[BASE].order).toEqual(['x"y', 'rating'])
    expect(logs()).toEqual([`[properties] config "ana" "v" "${BASE}" order "x\\"y" "rating"`])
  })

  it('chave visível que só casa sem caixa com parent/order das notas: vale a grafia pedida, não é reserved', async () => {
    // `parent` numa nota comum é visível e entra nas chaves do grupo antes de `Parent`.
    v.write('Games/N1.md', note('status: todo\nrating: 1\nparent: x\n'))
    v.write('Games/N2.md', note('status: todo\nrating: 2\nParent: y\n'))
    await buildVault(v.vault, { dataRoot: path.join(root, 'data') })
    const r = await order(['Parent', 'rating'])
    expect(r.status).toBe(200)
    expect(config().bases[BASE].order).toEqual(['Parent', 'rating'])
    // `parent` como escrito continua reservado (a alça nunca o manda).
    expect((await order(['parent', 'rating'])).json.code).toBe('reserved')
  })

  it('a mesma order não grava: sem log, sem build', async () => {
    const before = configText()
    expect((await order(['rating'])).status).toBe(200)
    expect(configText()).toBe(before)
    expect(logs()).toEqual([])
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('chave que a base não tem: 422 name; escondida: 422 reserved; repetida: 400', async () => {
    const before = configText()
    const none = await order(['rating', 'nope'])
    expect(none.status).toBe(422)
    expect(none.json.code).toBe('name')
    const hidden = await order(['rating', 'cover'])
    expect(hidden.status).toBe(422)
    expect(hidden.json.code).toBe('reserved')
    expect((await order(['rating', 'Rating'])).status).toBe(400)
    expect(configText()).toBe(before)
    expect(logs()).toEqual([])
  })

  it('versão velha: 409 com a versão e a base atuais, sem gravar', async () => {
    const old = await version()
    await order(['status', 'rating'])
    const before = configText()
    const r = await order(['ID', 'rating'], old)
    expect(r.status).toBe(409)
    expect(r.json.base.order).toEqual(['status', 'rating'])
    expect(r.json.version).toBe(await version())
    expect(configText()).toBe(before)
  })

  it('order que não é lista no arquivo: 503 e nada gravado', async () => {
    v.write(CONFIG_FILE, JSON.stringify({ version: 2, properties: {}, bases: { [BASE]: { order: 'rating', properties: {} } } }))
    const before = configText()
    expect((await order(['status'])).status).toBe(503)
    expect(configText()).toBe(before)
  })

  it('base com entrada órfã e sem entrada própria: 422 orphan', async () => {
    v.write(CONFIG_FILE, JSON.stringify({ version: 2, properties: {}, bases: { 'Notes/Gone.base': { order: [], properties: {} } } }))
    const r = await order(['status'])
    expect(r.status).toBe(422)
    expect(r.json.code).toBe('orphan')
  })

  it('manageProperties desligado: 403, sem gravar', async () => {
    v.vault.manageProperties = undefined
    const before = configText()
    expect((await order(['status'], '')).status).toBe(403)
    expect(configText()).toBe(before)
  })

  it('leitora: 403', async () => {
    mockToken = 'bia'
    expect((await order(['status'], '')).status).toBe(403)
  })

  it('operação em andamento nesta base: 409 operation; noutra: 409 running', async () => {
    const ver = await version()
    const release = gate()
    await startOperation(v.vault, BASE, { kind: 'create', key: 'mood', format: 'text' }, { confirmedLost: 0, username: 'ana' })
    const before = configText()
    const here = await order(['status'], ver)
    expect(here.status).toBe(409)
    expect(here.json).toMatchObject({ error: CONFIG_BUSY, code: 'operation' })
    expect(configText()).toBe(before)
    release()
    await operationDone('v')
    const release2 = gate()
    await startOperation(v.vault, OTHER, { kind: 'create', key: 'mood2', format: 'text' }, { confirmedLost: 0, username: 'ana' })
    const there = await order(['status'], await version())
    expect(there.status).toBe(409)
    expect(there.json.code).toBe('running')
    release2()
    await operationDone('v')
  })

  it.each([
    ['order ausente', { kind: 'order' }],
    ['order não lista', { kind: 'order', order: 'status' }],
    ['order vazia', { kind: 'order', order: [] }],
    ['item não texto', { kind: 'order', order: ['status', 1] }],
    ['item vazio', { kind: 'order', order: [''] }],
    ['item longo demais', { kind: 'order', order: ['a'.repeat(1001)] }],
    ['itens demais', { kind: 'order', order: Array.from({ length: 1001 }, (_, i) => `k${i}`) }],
    ['campo a mais', { kind: 'order', order: ['status'], key: 'status' }],
  ])('%s: 400', async (_, change) => {
    const before = configText()
    expect((await patch({ base: BASE, version: '', change })).status).toBe(400)
    expect(configText()).toBe(before)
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

describe('opções', () => {
  const OPTIONS_CONFIG = {
    ...CONFIG,
    properties: { ...CONFIG.properties, topics: { colors: { space: 'blue' } } },
    bases: {
      ...CONFIG.bases,
      [BASE]: {
        order: ['rating'],
        properties: {
          cover: {},
          genre: {
            format: 'multi-select',
            options: [{ name: 'rpg', color: 'red', custom: { hex: '#ff0000', opacity: 50 } }, { name: 'fps' }],
          },
          guarded: { format: 'select', options: [{ name: 'a' }], protected: true },
        },
      },
    },
  }
  const change = async (c: unknown, ver?: string) => patch({ base: BASE, version: ver ?? (await version()), change: c })
  const baseProps = () => config().bases[BASE].properties
  function gate() {
    let release!: () => void
    const p = new Promise<void>(res => { release = res })
    opHooks.beforeNote = () => p
    return release
  }

  beforeEach(async () => {
    v.write(CONFIG_FILE, `${JSON.stringify(OPTIONS_CONFIG, null, 2)}\n`)
    v.write('Games/N1.md', note('status: todo\nrating: 1\ngenre:\n  - rpg\n  - indie\nguarded: a\ntopics:\n  - space\n  - ocean\n'))
    v.write('Games/N2.md', note('status: todo\nrating: 2\ngenre:\n  - fps\ntopics:\n  - zoo\n'))
    v.write('Games/N3.md', note('status: todo\nrating: 3\ngenre:\n  - ação\n'))
    await buildVault(v.vault, { dataRoot: path.join(root, 'data') })
    vi.mocked(console.log).mockClear()
    runRebuild.mockClear()
  })

  it('a leitura traz a lista de cada chave de seleção: as declaradas e depois as usadas, em pt-BR', async () => {
    const r = await get()
    expect(r.json.options.genre).toEqual([
      { name: 'rpg', color: 'red', custom: { hex: '#ff0000', opacity: 50 }, declared: true },
      { name: 'fps', declared: true },
      { name: 'ação', declared: false },
      { name: 'indie', declared: false },
    ])
    // Sem options na base: o select geral inteiro, com as cores, é o que a primeira mudança gravaria.
    expect(r.json.options.status).toEqual([{ name: 'todo', declared: true }, { name: 'done', color: 'green', declared: true }])
    // Sem select geral: os usados em pt-BR, com as cores gerais.
    expect(r.json.options.topics).toEqual([
      { name: 'ocean', declared: true }, { name: 'space', color: 'blue', declared: true }, { name: 'zoo', declared: true },
    ])
    expect(Object.hasOwn(r.json.options, 'rating')).toBe(false)
  })

  it('criar: acrescenta no fim, devolve a lista, loga e pede build', async () => {
    const r = await change({ kind: 'create-option', key: 'genre', name: ' moba ' })
    expect(r.status).toBe(200)
    expect(baseProps().genre.options).toEqual([
      { name: 'rpg', color: 'red', custom: { hex: '#ff0000', opacity: 50 } }, { name: 'fps' }, { name: 'moba' },
    ])
    expect(r.json.options.genre.map((o: { name: string }) => o.name)).toEqual(['rpg', 'fps', 'moba', 'ação', 'indie'])
    expect(logs()).toEqual([`[properties] config "ana" "v" "${BASE}" create-option "genre" "moba"`])
    expect(runRebuild).toHaveBeenCalledTimes(1)
  })

  it('a primeira mudança numa chave sem options grava a lista inteira antes', async () => {
    expect((await change({ kind: 'create-option', key: 'status', name: 'doing' })).status).toBe(200)
    expect(baseProps().status.options).toEqual([{ name: 'todo' }, { name: 'done', color: 'green' }, { name: 'doing' }])
    expect((await change({ kind: 'color-option', key: 'topics', name: 'zoo', color: 'pink' })).status).toBe(200)
    expect(baseProps().topics.options).toEqual([{ name: 'ocean' }, { name: 'space', color: 'blue' }, { name: 'zoo', color: 'pink' }])
  })

  it('criar um nome que já está na lista (em NFC, aparado, declarado ou só usado): 422 exists, nada gravado', async () => {
    const before = configText()
    for (const name of [' fps', 'indie', 'ação']) {
      const r = await change({ kind: 'create-option', key: 'genre', name })
      expect(r.status).toBe(422)
      expect(r.json).toMatchObject({ code: 'exists', error: 'Já existe uma opção com esse nome nesta propriedade' })
    }
    expect(configText()).toBe(before)
  })

  it.each([
    ['vazio', ''],
    ['só espaços', '   '],
    ['quebra de linha', 'a\nb'],
    ['longo demais', 'x'.repeat(10_001)],
    ['não texto', 5],
  ])('nome %s: 400 e nada gravado', async (_, name) => {
    const before = configText()
    expect((await change({ kind: 'create-option', key: 'genre', name })).status).toBe(400)
    expect((await change({ kind: 'color-option', key: 'genre', name, color: 'blue' })).status).toBe(400)
    expect((await change({ kind: 'order-options', key: 'genre', names: ['rpg', name] })).status).toBe(400)
    expect(configText()).toBe(before)
  })

  it('cor fora das 10, campo a mais ou lista vazia: 400', async () => {
    expect((await change({ kind: 'color-option', key: 'genre', name: 'rpg', color: 'teal' })).status).toBe(400)
    expect((await change({ kind: 'create-option', key: 'genre', name: 'x', color: 'red' })).status).toBe(400)
    expect((await change({ kind: 'order-options', key: 'genre', names: [] })).status).toBe(400)
  })

  it('reordenar: a lista inteira numa ordem nova; as usadas que vieram passam a ser declaradas', async () => {
    const r = await change({ kind: 'order-options', key: 'genre', names: ['indie', 'fps', 'ação', 'rpg'] })
    expect(r.status).toBe(200)
    expect(baseProps().genre.options).toEqual([
      { name: 'indie' }, { name: 'fps' }, { name: 'ação' }, { name: 'rpg', color: 'red', custom: { hex: '#ff0000', opacity: 50 } },
    ])
    expect(r.json.options.genre.every((o: { declared: boolean }) => o.declared)).toBe(true)
    expect(logs()).toEqual([`[properties] config "ana" "v" "${BASE}" order-options "genre" "indie" "fps" "ação" "rpg"`])
  })

  it.each([
    ['faltando uma', ['rpg', 'fps', 'ação']],
    ['com uma a mais', ['rpg', 'fps', 'ação', 'indie', 'moba']],
    ['repetida', ['rpg', 'fps', 'ação', 'indie', 'rpg']],
  ])('reordenar com nomes diferentes da lista (%s): 409 options com o estado atual, nada gravado', async (_, names) => {
    const before = configText()
    const r = await change({ kind: 'order-options', key: 'genre', names })
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('options')
    expect(r.json.version).toBe(await version())
    expect(r.json.options.genre).toHaveLength(4)
    expect(r.json.base.properties.genre.options).toHaveLength(2)
    expect(configText()).toBe(before)
  })

  it('colorir: troca a cor e tira o custom; uma usada não declarada entra no fim com a cor', async () => {
    expect((await change({ kind: 'color-option', key: 'genre', name: 'rpg', color: 'default' })).status).toBe(200)
    expect((await change({ kind: 'color-option', key: 'genre', name: 'indie', color: 'purple' })).status).toBe(200)
    expect(baseProps().genre.options).toEqual([
      { name: 'rpg', color: 'default' }, { name: 'fps' }, { name: 'indie', color: 'purple' },
    ])
    expect(logs()[1]).toBe(`[properties] config "ana" "v" "${BASE}" color-option "genre" "indie" "purple"`)
  })

  it('cor personalizada: grava custom com hex minúsculo e a cor com nome mais próxima; loga hex e opacidade', async () => {
    const r = await change({ kind: 'color-option', key: 'genre', name: 'fps', custom: { hex: '#1F8F5F', opacity: 40 } })
    expect(r.status).toBe(200)
    expect((await change({ kind: 'color-option', key: 'genre', name: 'indie', custom: { hex: '#aa2255', opacity: 0 } })).status).toBe(200)
    expect(baseProps().genre.options).toEqual([
      { name: 'rpg', color: 'red', custom: { hex: '#ff0000', opacity: 50 } },
      { name: 'fps', color: nearestChipColor('#1f8f5f'), custom: { hex: '#1f8f5f', opacity: 40 } },
      { name: 'indie', color: nearestChipColor('#aa2255'), custom: { hex: '#aa2255', opacity: 0 } },
    ])
    expect(r.json.options.genre[1]).toEqual({ name: 'fps', color: nearestChipColor('#1f8f5f'), custom: { hex: '#1f8f5f', opacity: 40 }, declared: true })
    expect(logs()[0]).toBe(`[properties] config "ana" "v" "${BASE}" color-option "genre" "fps" custom "#1f8f5f" 40`)
    // Escolher uma cor com nome, mesmo a que já está em color, tira o custom.
    expect((await change({ kind: 'color-option', key: 'genre', name: 'rpg', color: 'red' })).status).toBe(200)
    expect(baseProps().genre.options[0]).toEqual({ name: 'rpg', color: 'red' })
  })

  it('cor personalizada na primeira mudança de uma chave sem options grava a lista inteira antes', async () => {
    expect((await change({ kind: 'color-option', key: 'topics', name: 'zoo', custom: { hex: '#123456', opacity: 60 } })).status).toBe(200)
    expect(baseProps().topics.options).toEqual([
      { name: 'ocean' }, { name: 'space', color: 'blue' }, { name: 'zoo', color: nearestChipColor('#123456'), custom: { hex: '#123456', opacity: 60 } },
    ])
  })

  it.each([
    ['hex sem #', { hex: '1f8f5f', opacity: 40 }],
    ['hex curto', { hex: '#1f8', opacity: 40 }],
    ['hex com CSS', { hex: '#1f8f5f;color:red', opacity: 40 }],
    ['opacidade fracionária', { hex: '#1f8f5f', opacity: 40.5 }],
    ['opacidade acima de 100', { hex: '#1f8f5f', opacity: 101 }],
    ['opacidade negativa', { hex: '#1f8f5f', opacity: -1 }],
    ['opacidade em texto', { hex: '#1f8f5f', opacity: '40' }],
    ['campo a mais', { hex: '#1f8f5f', opacity: 40, alpha: 1 }],
    ['não objeto', '#1f8f5f'],
  ])('cor personalizada inválida (%s): 400 e nada gravado', async (_, custom) => {
    const before = configText()
    expect((await change({ kind: 'color-option', key: 'genre', name: 'fps', custom })).status).toBe(400)
    expect(configText()).toBe(before)
  })

  it('cor com nome e personalizada juntas, ou nenhuma das duas: 400', async () => {
    const before = configText()
    expect((await change({ kind: 'color-option', key: 'genre', name: 'fps', color: 'red', custom: { hex: '#123456', opacity: 5 } })).status).toBe(400)
    expect((await change({ kind: 'color-option', key: 'genre', name: 'fps' })).status).toBe(400)
    expect(configText()).toBe(before)
  })

  it('cor personalizada vale em chave protegida e passa pela versão do arquivo', async () => {
    expect((await change({ kind: 'color-option', key: 'guarded', name: 'a', custom: { hex: '#123456', opacity: 5 } })).status).toBe(200)
    expect(baseProps().guarded.options).toEqual([{ name: 'a', color: nearestChipColor('#123456'), custom: { hex: '#123456', opacity: 5 } }])
    const r = await change({ kind: 'color-option', key: 'guarded', name: 'a', custom: { hex: '#654321', opacity: 5 } }, 'velha')
    expect(r.status).toBe(409)
  })

  it('colorir uma opção que não está na lista: 422 option', async () => {
    const r = await change({ kind: 'color-option', key: 'genre', name: 'moba', color: 'blue' })
    expect(r.status).toBe(422)
    expect(r.json.code).toBe('option')
  })

  it('chave protegida: criar, reordenar e colorir passam', async () => {
    // Cada mudança vai com a versão que a anterior devolveu, como faz o cliente. Um GET antes de
    // cada uma refaria o estado inteiro (o arquivo recém-gravado, as bases, as notas do grupo) só
    // para ler a versão: com a máquina carregada, quase metade do tempo das requisições.
    let r = await change({ kind: 'create-option', key: 'guarded', name: 'b' })
    expect(r.status).toBe(200)
    r = await change({ kind: 'order-options', key: 'guarded', names: ['b', 'a'] }, r.json.version)
    expect(r.status).toBe(200)
    r = await change({ kind: 'color-option', key: 'guarded', name: 'a', color: 'yellow' }, r.json.version)
    expect(r.status).toBe(200)
    expect(baseProps().guarded).toEqual({ format: 'select', options: [{ name: 'b' }, { name: 'a', color: 'yellow' }], protected: true })
  })

  it('chave que não é de seleção: 422 option; chave que a base não tem: 422 name', async () => {
    const r = await change({ kind: 'create-option', key: 'rating', name: 'x' })
    expect(r.status).toBe(422)
    expect(r.json.code).toBe('option')
    expect((await change({ kind: 'create-option', key: 'nada', name: 'x' })).json.code).toBe('name')
  })

  it('chave com relation na entrada e sem format não é de seleção; a entrada volta com relation e limit', async () => {
    const cfg = config()
    cfg.bases[BASE].properties.topics = { relation: 'World/Places.base', limit: 1 }
    cfg.bases[BASE].properties.genre.relation = 'Games'
    v.write(CONFIG_FILE, `${JSON.stringify(cfg, null, 2)}\n`)
    const r = await get()
    expect(r.json.base.properties.topics).toEqual({ relation: 'World/Places.base', limit: 1 })
    expect(Object.hasOwn(r.json.options, 'topics')).toBe(false)
    // O formato de seleção declarado ganha da relation.
    expect(Object.hasOwn(r.json.options, 'genre')).toBe(true)
    const refusedChange = await change({ kind: 'create-option', key: 'topics', name: 'x' })
    expect(refusedChange.status).toBe(422)
    expect(refusedChange.json.code).toBe('option')
  })

  it('versão velha: 409 com a versão, a base e as opções atuais', async () => {
    const r = await change({ kind: 'create-option', key: 'genre', name: 'moba' }, 'velha')
    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ version: await version() })
    expect(r.json.options.genre).toHaveLength(4)
  })

  it('operação em andamento nesta base: 409 operation, nada gravado', async () => {
    const ver = await version()
    const release = gate()
    await startOperation(v.vault, BASE, { kind: 'create', key: 'mood', format: 'text' }, { confirmedLost: 0, username: 'ana' })
    const before = configText()
    for (const c of [
      { kind: 'create-option', key: 'genre', name: 'moba' },
      { kind: 'order-options', key: 'genre', names: ['fps', 'rpg', 'ação', 'indie'] },
      { kind: 'color-option', key: 'genre', name: 'fps', color: 'blue' },
      { kind: 'color-option', key: 'genre', name: 'fps', custom: { hex: '#123456', opacity: 50 } },
    ]) {
      const r = await change(c, ver)
      expect(r.status).toBe(409)
      expect(r.json.code).toBe('operation')
    }
    expect(configText()).toBe(before)
    release()
    await operationDone('v')
  })

  it('índice velho (o .vaultwright mudou depois do build): a lista vem das notas e a opção excluída não volta', async () => {
    await startOperation(v.vault, BASE, { kind: 'delete-option', key: 'genre', option: 'fps' }, { confirmedLost: 10, username: 'ana' })
    await operationDone('v')
    expect(baseProps().genre.options.map((o: { name: string }) => o.name)).toEqual(['rpg'])
    // Sem build no meio (o `runRebuild` é falso): o índice ainda traz `fps` em primeiro.
    const r = await get()
    expect(r.json.options.genre.map((o: { name: string }) => o.name)).toEqual(['rpg', 'ação', 'indie'])
    const color = await change({ kind: 'color-option', key: 'genre', name: 'fps', color: 'blue' })
    expect(color.status).toBe(422)
    expect(color.json.code).toBe('option')
    const stale = await change({ kind: 'order-options', key: 'genre', names: ['fps', 'rpg', 'ação', 'indie'] })
    expect(stale.status).toBe(409)
    expect(stale.json.code).toBe('options')
    expect((await change({ kind: 'order-options', key: 'genre', names: ['indie', 'rpg', 'ação'] })).status).toBe(200)
    expect((await change({ kind: 'create-option', key: 'genre', name: 'fps' })).status).toBe(200)
    expect(baseProps().genre.options.map((o: { name: string }) => o.name)).toEqual(['indie', 'rpg', 'ação', 'fps'])
  })

  it('índice atual (o build começou depois da última mudança do .vaultwright): a lista vem do índice', async () => {
    const past = new Date(Date.now() - 60_000)
    fs.utimesSync(path.join(v.vault.path, CONFIG_FILE), past, past)
    fs.utimesSync(path.join(v.vault.path, '.vaultwright'), past, past)
    // Uma nota mudada depois do build só entra na lista com o próximo build.
    v.write('Games/N2.md', note('status: todo\nrating: 2\ngenre:\n  - moba\n'))
    const r = await get()
    expect(r.json.options.genre.map((o: { name: string }) => o.name)).toEqual(['rpg', 'fps', 'ação', 'indie'])
  })

  it('a opção solta excluída não volta na leitura antes do build; um build que começou depois dela devolve o índice', async () => {
    // Excluir um valor usado e não declarado grava só as notas: o `.vaultwright` não muda (a base
    // já declara options), e pela regra do mtime o índice do build anterior pareceria atual.
    await startOperation(v.vault, BASE, { kind: 'delete-option', key: 'genre', option: 'indie' }, { confirmedLost: 10, username: 'ana' })
    await operationDone('v')
    const past = new Date(Date.now() - 60_000)
    fs.utimesSync(path.join(v.vault.path, CONFIG_FILE), past, past)
    fs.utimesSync(path.join(v.vault.path, '.vaultwright'), past, past)
    const names = async () => (await get()).json.options.genre.map((o: { name: string }) => o.name)
    expect(await names()).toEqual(['rpg', 'fps', 'ação'])
    // Um build que começou depois da operação vale de novo: a nota mudada depois dele não entra.
    await buildVault(v.vault, { dataRoot: path.join(root, 'data') })
    fs.utimesSync(path.join(v.vault.path, CONFIG_FILE), past, past)
    fs.utimesSync(path.join(v.vault.path, '.vaultwright'), past, past)
    v.write('Games/N2.md', note('status: todo\nrating: 2\ngenre:\n  - moba\n'))
    expect(await names()).toEqual(['rpg', 'fps', 'ação'])
  })

  it('renomear uma opção solta: o nome velho não volta na leitura antes do build', async () => {
    await startOperation(v.vault, BASE, { kind: 'rename-option', key: 'genre', option: 'indie', to: 'indy' }, { confirmedLost: 0, username: 'ana' })
    await operationDone('v')
    const past = new Date(Date.now() - 60_000)
    fs.utimesSync(path.join(v.vault.path, CONFIG_FILE), past, past)
    fs.utimesSync(path.join(v.vault.path, '.vaultwright'), past, past)
    const names = (await get()).json.options.genre.map((o: { name: string }) => o.name)
    expect(names).not.toContain('indie')
    expect(names).toContain('indy')
  })

  it('a mudança confere a lista nas notas do disco, mesmo com o índice atual: o valor que saiu das notas não volta', async () => {
    // Excluir um valor usado e não declarado não muda o `.vaultwright` (a base já declara options).
    await startOperation(v.vault, BASE, { kind: 'delete-option', key: 'genre', option: 'indie' }, { confirmedLost: 10, username: 'ana' })
    await operationDone('v')
    const past = new Date(Date.now() - 60_000)
    fs.utimesSync(path.join(v.vault.path, CONFIG_FILE), past, past)
    fs.utimesSync(path.join(v.vault.path, '.vaultwright'), past, past)
    // Um cliente com a leitura de antes da operação ainda manda `indie`; a mudança não a aceita nem a grava.
    const ver = await version()
    const stale = await change({ kind: 'order-options', key: 'genre', names: ['indie', 'fps', 'rpg', 'ação'] }, ver)
    expect(stale.status).toBe(409)
    expect(stale.json.code).toBe('options')
    expect(stale.json.options.genre.map((o: { name: string }) => o.name)).toEqual(['rpg', 'fps', 'ação'])
    const ok = await change({ kind: 'order-options', key: 'genre', names: ['fps', 'rpg', 'ação'] }, ver)
    expect(ok.status).toBe(200)
    expect(baseProps().genre.options.map((o: { name: string }) => o.name)).toEqual(['fps', 'rpg', 'ação'])
    expect(ok.json.options.genre.map((o: { name: string }) => o.name)).toEqual(['fps', 'rpg', 'ação'])
  })

  it('a leitura traz as travas das operações de opção: tags passa, protected trava', async () => {
    v.write('Games/N4.md', note('status: todo\ntags:\n  - a\n'))
    await buildVault(v.vault, { dataRoot: path.join(root, 'data') })
    const r = await get()
    expect(r.json.locks.tags).toBe('reserved')
    expect(Object.hasOwn(r.json.optionLocks, 'tags')).toBe(false)
    expect(r.json.optionLocks.guarded).toBe('protected')
  })

  it('itens número, booleano e data: a lista do índice e a do disco são a mesma, e colorir e ordenar aceitam', async () => {
    v.write('Games/N4.md', note('status: todo\nyears:\n  - 2019\n  - true\n  - 2024-01-05\n  - x\n'))
    await buildVault(v.vault, { dataRoot: path.join(root, 'data') })
    const fromDisk = (await get()).json.options.years
    const past = new Date(Date.now() - 60_000)
    fs.utimesSync(path.join(v.vault.path, CONFIG_FILE), past, past)
    fs.utimesSync(path.join(v.vault.path, '.vaultwright'), past, past)
    const fromIndex = (await get()).json.options.years
    expect(fromDisk).toEqual(fromIndex)
    expect(fromIndex.map((o: { name: string }) => o.name)).toEqual(['2019', '2024-01-05', 'true', 'x'])
    const color = await change({ kind: 'color-option', key: 'years', name: '2019', color: 'blue' })
    expect(color.status).toBe(200)
    const order = await change({ kind: 'order-options', key: 'years', names: ['x', 'true', '2024-01-05', '2019'] })
    expect(order.status).toBe(200)
    expect(baseProps().years.options.map((o: { name: string }) => o.name)).toEqual(['x', 'true', '2024-01-05', '2019'])
  })

  it('o build pedido pela mudança, ao terminar, torna o índice válido de novo', async () => {
    expect((await change({ kind: 'create-option', key: 'genre', name: 'moba' })).status).toBe(200)
    // O build que a mudança pede começa logo depois dela (bem menos que 2 s).
    const wrote = Date.now()
    while (Date.now() <= wrote + 1) { /* um milissegundo inteiro depois da gravação */ }
    await buildVault(v.vault, { dataRoot: path.join(root, 'data') })
    // Uma nota mudada depois do build só entra na lista com o próximo build.
    v.write('Games/N2.md', note('status: todo\nrating: 2\ngenre:\n  - novo\n'))
    const r = await get()
    expect(r.json.options.genre.map((o: { name: string }) => o.name)).toEqual(['rpg', 'fps', 'moba', 'ação', 'indie'])
  })

  it('o build que começou antes da mudança não vale', async () => {
    const before = Date.now() - 500
    expect((await change({ kind: 'create-option', key: 'genre', name: 'moba' })).status).toBe(200)
    const index = path.join(root, 'data', 'v', 'index.json')
    const meta = JSON.parse(fs.readFileSync(index, 'utf8'))
    meta.startedAt = new Date(before).toISOString()
    fs.writeFileSync(index, JSON.stringify(meta))
    v.write('Games/N2.md', note('status: todo\nrating: 2\ngenre:\n  - novo\n'))
    const r = await get()
    expect(r.json.options.genre.map((o: { name: string }) => o.name)).toContain('novo')
  })
})

describe('limite de escrita', () => {
  async function drain() {
    for (let i = 0; i < 30; i++) expect((await patch({})).status).toBe(400)
  }
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now()) // sem reposição de fichas durante o teste
  })

  it('a 31ª requisição seguida do mesmo usuário é 429 com Retry-After e o arquivo não muda', async () => {
    const ver = await version()
    await drain()
    const before = configText()
    const res = await patch({ base: BASE, version: ver, change: { kind: 'visibility', key: 'rating', visibility: 'hidden' } })
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('1')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(res.json.retryAfterMs).toBeGreaterThan(0)
    expect(configText()).toBe(before)
  })

  it('a checagem vem antes do corpo: Content-Type errado com o balde vazio é 429, não 415', async () => {
    await drain()
    expect((await patch(undefined, { headers: { 'content-type': 'text/plain' }, raw: '{}' })).status).toBe(429)
  })

  it('sem sessão é 401 e não consome ficha', async () => {
    mockToken = undefined
    for (let i = 0; i < 5; i++) expect((await patch({})).status).toBe(401)
    mockToken = 'ana'
    await drain()
    expect((await patch({})).status).toBe(429)
  })

  it('o GET não passa pelo limite: com o balde vazio segue 200', async () => {
    await drain()
    expect((await get()).status).toBe(200)
  })
})

describe('relação', () => {
  const PLACES = 'World/Places.base'
  const change = async (c: Record<string, unknown>, ver?: string) =>
    patch({ base: BASE, version: ver ?? (await version()), change: { kind: 'relation', ...c } })
  const entry = (key: string) => JSON.parse(configText()).bases[BASE].properties[key]

  beforeEach(async () => {
    v.write(PLACES, 'filters:\n  and:\n    - file.inFolder("World/Places")\n')
    v.write('World/Places/A.md', note('x: 1\n'))
    v.write('Árvores/T.md', note('x: 1\n'))
    v.write('Zoo/Z.md', note('x: 1\n'))
    const properties = {
      place: { format: 'relation', relation: 'World/Places', limit: 1 },
      kept: { format: 'relation', relation: 'World/Places', protected: true },
      ID: { format: 'relation', relation: 'World/Places' },
      plain: { format: 'multi-select' },
    }
    const general = { ...CONFIG.properties, broad: { relation: 'Zoo' } }
    v.write(CONFIG_FILE, `${JSON.stringify({ version: 2, properties: general, bases: { [BASE]: { order: [], properties } } }, null, 2)}\n`)
    v.write('Games/N1.md', note('status: todo\nplace:\n  - "[[A]]"\nbroad: []\ntags:\n  - a\n'))
    await buildVault(v.vault, { dataRoot: path.join(root, 'data') })
    vi.mocked(console.log).mockClear()
  })

  it('relationTargets: só bases suportadas e pastas com nota listada, em ordem pt-BR', async () => {
    expect((await get()).json.relationTargets).toEqual({
      bases: [BASE, OTHER, PLACES],
      folders: ['Árvores', 'Games', 'Other', 'World', 'World/Places', 'Zoo'],
    })
  })

  it('pasta só com canvas, ou só com aba de outra nota, não é alvo', async () => {
    v.write('Boards/Board.canvas', '{"nodes":[],"edges":[]}')
    v.write('Both/Note.md', note('x: 1\n'))
    v.write('Both/Note.canvas', '{"nodes":[],"edges":[]}')
    v.write('Tabs/Tab.md', note('note_type: tab\nparent: "[[Árvores/T]]"\n'))
    v.write('Tabs/Tab.canvas', '{"nodes":[],"edges":[]}')
    await buildVault(v.vault, { dataRoot: path.join(root, 'data') })
    const { folders } = (await get()).json.relationTargets
    expect(folders).toContain('Both')
    expect(folders).not.toContain('Boards')
    expect(folders).not.toContain('Tabs')
    for (const target of ['Boards', 'Tabs']) expect((await change({ key: 'place', target })).json.code).toBe('target')
  })

  it('relations: o alvo efetivo e o limite de cada chave de relação, com o alvo geral de reserva', async () => {
    expect((await get()).json.relations).toEqual({
      place: { target: 'World/Places', limit: 1 },
      kept: { target: 'World/Places' },
      ID: { target: 'World/Places' },
      broad: { target: 'Zoo' },
    })
    expect((await change({ key: 'broad', target: 'Zoo', limit: 1 })).json.relations.broad).toEqual({ target: 'Zoo', limit: 1 })
  })

  it('relations: a base movida sai com o caminho atual; o alvo que não existe, como está gravado', async () => {
    const cfg = JSON.parse(configText())
    cfg.bases[BASE].properties.place = { format: 'relation', relation: 'Old/Places.base' }
    cfg.bases[BASE].properties.broad = { format: 'relation', relation: 'Old/Gone.base' }
    v.write(CONFIG_FILE, JSON.stringify(cfg))
    expect((await get()).json.relations).toMatchObject({ place: { target: PLACES }, broad: { target: 'Old/Gone.base' } })
  })

  it('relations: com o types.json ilegível, o GET segue e não diz nenhuma', async () => {
    v.write('.obsidian/types.json', '{')
    // Com a configuração de data velha, o índice do build ainda vale: só a leitura dos tipos falha.
    const past = new Date(Date.now() - 3_600_000)
    fs.utimesSync(path.join(v.vault.path, CONFIG_FILE), past, past)
    fs.utimesSync(path.join(v.vault.path, '.vaultwright'), past, past)
    const r = await get()
    expect(r.status).toBe(200)
    expect(r.json.relations).toEqual({})
  })

  it('troca o alvo e o limite sem tocar nas notas, grava log e pede um build', async () => {
    const before = v.read('Games/N1.md')
    const r = await change({ key: 'place', target: 'world/places.base' })
    expect(r.status).toBe(200)
    expect(r.json.base.properties.place).toEqual({ format: 'relation', relation: PLACES })
    expect(entry('place')).toEqual({ format: 'relation', relation: PLACES })
    expect((await change({ key: 'place', target: 'Zoo', limit: 1 })).status).toBe(200)
    expect(entry('place')).toEqual({ format: 'relation', relation: 'Zoo', limit: 1 })
    expect(v.read('Games/N1.md')).toBe(before)
    expect(runRebuild).toHaveBeenCalledTimes(2)
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain('relation "place" "Zoo" limit 1')
  })

  it('relação só pela configuração geral ganha a entrada da base; a geral fica', async () => {
    expect((await change({ key: 'broad', target: PLACES, limit: 1 })).status).toBe(200)
    expect(entry('broad')).toEqual({ format: 'relation', relation: PLACES, limit: 1 })
    expect(JSON.parse(configText()).properties.broad).toEqual({ relation: 'Zoo' })
  })

  it('recusa a chave que não é relação, a protegida, a somente leitura e o alvo que não serve', async () => {
    const before = configText()
    const codes = async (key: string, target = PLACES) => {
      const r = await change({ key, target })
      return [r.status, r.json.code]
    }
    expect(await codes('plain')).toEqual([422, 'target'])
    expect(await codes('tags')).toEqual([422, 'target'])
    expect(await codes('kept')).toEqual([422, 'protected'])
    expect(await codes('ID')).toEqual([422, 'readonly'])
    expect(await codes('nope')).toEqual([422, 'name'])
    for (const target of ['Nope', 'World/Nope.base', 'Notes/Bad.base']) expect(await codes('place', target)).toEqual([422, 'target'])
    expect(configText()).toBe(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('versão velha é 409; forma inválida é 400', async () => {
    const old = await version()
    await change({ key: 'place', target: 'Zoo' })
    expect((await change({ key: 'place', target: PLACES }, old)).status).toBe(409)
    for (const c of [{ key: 'place' }, { key: 'place', target: '../x' }, { key: 'place', target: 'Zoo', limit: 2 }, { key: 'place', target: 'Zoo', limit: null }, { key: 'place', target: 'Zoo', x: 1 }]) {
      expect((await change(c)).status).toBe(400)
    }
  })
})
