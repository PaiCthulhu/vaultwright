// Desfazer uma operação pelas rotas (`property-ops/undo`), e o que a tela lê em volta dele: o
// `undoable` do estado e a `operation` das versões. O motor e o banco são de verdade; só o build é
// simulado.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'crypto'
import fs from 'fs'
import path from 'path'
import { NextRequest } from 'next/server'
import type { RebuildResult } from '@/lib/rebuild'
import { agePending, forgetOpsState, makeRoot, makeVault, note, removeRoot, tree, type TestVault } from '../lib/property-ops-fixture'

let mockToken: string | undefined
// Os nomes de agora da ana; null = a conta foi apagada.
let ana: { username: string; displayName: string | null } | null = { username: 'ana', displayName: null }
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (mockToken !== undefined ? { name, value: mockToken } : undefined),
  }),
}))
const USERS: Record<string, { id: number; uid: string; username: string; is_admin: number }> = {
  root: { id: 1, uid: 'uid-root', username: 'root', is_admin: 1 },
  ana: { id: 2, uid: 'uid-ana', username: 'ana', is_admin: 0 },
  bia: { id: 3, uid: 'uid-bia', username: 'bia', is_admin: 0 },
  caio: { id: 4, uid: 'uid-caio', username: 'caio', is_admin: 0 },
}
vi.mock('@/lib/auth', () => ({
  COOKIE_NAME: 'vault_session',
  verifyToken: async (t: string) => (Object.hasOwn(USERS, t) ? { userId: USERS[t].id, username: t, isAdmin: false } : null),
}))
vi.mock('@/lib/db', () => ({
  dbGetUserById: (id: number) => Object.values(USERS).find(u => u.id === id),
  dbUserHasVaultAccess: (userId: number) => userId === 2 || userId === 3,
  dbGetUserVaultLevel: (userId: number) => (userId === 2 ? 'editor' : userId === 3 ? 'reader' : null),
  dbGetPeople: (uids: string[]) => new Map(ana && uids.includes('uid-ana') ? [['uid-ana', ana]] : []),
}))
let v: TestVault
let other: TestVault
vi.mock('@/lib/vault-config', () => ({
  getVaultBySlug: (slug: string) => (slug === 'v' ? v.vault : slug === 'w' ? other.vault : undefined),
}))
const runRebuild = vi.fn<(...a: unknown[]) => Promise<RebuildResult>>(() => Promise.resolve({ ok: true, output: '' }))
vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (...a: unknown[]) => runRebuild(...a),
}))
// As consultas ao registro das operações, contadas.
const reads = vi.hoisted(() => ({ lists: 0 }))
vi.mock('@/lib/property-undo', async importActual => {
  const actual = await importActual<typeof import('@/lib/property-undo')>()
  const listOperations: typeof actual.listOperations = (...a) => {
    reads.lists++
    return actual.listOperations(...a)
  }
  return { ...actual, listOperations }
})

import { GET as listGet } from '@/app/api/vault/[slug]/history/route'
import { GET as versionGet } from '@/app/api/vault/[slug]/history/version/route'
import { GET as getState, POST as start } from '@/app/api/vault/[slug]/property-ops/route'
import { POST as preview } from '@/app/api/vault/[slug]/property-ops/preview/route'
import { POST as resume } from '@/app/api/vault/[slug]/property-ops/resume/route'
import { GET as undoPreview, POST as undo } from '@/app/api/vault/[slug]/property-ops/undo/route'
import { forgetSummaries } from '@/lib/history-api'
import Database from 'better-sqlite3'
import { closeHistory, historyFile, readHistory } from '@/lib/history-store'
import { opHooks, operationDone } from '@/lib/property-ops'
import { opsErrorResponse } from '@/lib/property-ops-api'
import { WRITE_BURST, resetWriteLimit } from '@/lib/write-limit'
import { config as proxyConfig } from '@/proxy'

const BASE = 'Notes/My Base.base'
const RENAME = { kind: 'rename', key: 'rating', to: 'score' }
const N1 = note('status: todo\nrating: 1\n')

let root: string

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = { status: number; json: any; headers: Headers }
type Handler = (req: NextRequest, ctx: { params: Promise<{ slug: string }> }) => Promise<Response>

async function call(handler: Handler, query: string, init?: ConstructorParameters<typeof NextRequest>[1], slug = 'v'): Promise<Reply> {
  const res = await handler(new NextRequest(`http://localhost/api/vault/${slug}/x${query}`, init), { params: Promise.resolve({ slug }) })
  return { status: res.status, json: await res.json(), headers: res.headers }
}
const post = (handler: Handler, body: unknown, opts: { raw?: string; type?: string; slug?: string } = {}) =>
  call(handler, '', {
    method: 'POST', headers: { 'content-type': opts.type ?? 'application/json' }, body: opts.raw ?? JSON.stringify(body),
  }, opts.slug)
const see = (id: string, slug?: string) => call(undoPreview, `?id=${encodeURIComponent(id)}`, undefined, slug)
const undoIt = (id: unknown, slug?: string) => post(undo, { id }, { slug })
const status = async () => (await call(getState, '')).json
/** Muda o banco por fora, com o histórico fechado. */
function alter(sql: string) {
  closeHistory()
  const db = new Database(historyFile(v.dir))
  db.pragma('foreign_keys = OFF')
  db.exec(sql)
  db.close()
}
const versions = async (p = 'Games/N1') => (await call(listGet, `?path=${encodeURIComponent(p)}`)).json.versions

/** Uma operação pela rota, até o fim. Devolve o id. */
async function run(op: unknown = RENAME, base = BASE): Promise<string> {
  expect((await post(start, { base, op, confirmedLost: 99 })).status).toBe(202)
  const s = await operationDone('v')
  expect(s).toMatchObject({ state: 'done', failures: [] })
  return s.id!
}
const historyBytes = () => {
  closeHistory()
  const dir = path.dirname(historyFile(v.dir))
  return fs.readdirSync(dir).sort().map(f => [f, fs.readFileSync(path.join(dir, f), 'hex')])
}
function corrupt() {
  closeHistory()
  fs.writeFileSync(historyFile(v.dir), 'não é um banco '.repeat(500))
}

/** Um desfazer que cai depois da primeira nota. */
async function stopped(op?: unknown): Promise<{ id: string; undoId: string }> {
  const id = await run(op)
  opHooks.afterNote = () => {
    throw new Error('queda')
  }
  expect((await undoIt(id)).status).toBe(202)
  await operationDone('v').catch(() => {})
  opHooks.afterNote = () => {}
  forgetOpsState()
  agePending(root, 'v')
  return { id, undoId: (await status()).id }
}

beforeEach(() => {
  forgetOpsState()
  resetWriteLimit()
  forgetSummaries()
  reads.lists = 0
  runRebuild.mockClear()
  root = makeRoot()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  v = makeVault(root, 'v')
  other = makeVault(root, 'w')
  v.write(BASE, 'filters:\n  and:\n    - file.inFolder("Games")\n')
  v.write('.obsidian/types.json', '{"types":{"rating":"number"}}')
  for (let i = 1; i <= 3; i++) v.write(`Games/N${i}.md`, note(`status: todo\nrating: ${i}\n`))
  mockToken = 'ana'
})

afterEach(async () => {
  opHooks.beforeNote = opHooks.afterNote = () => {}
  await operationDone('v').catch(() => {})
  vi.restoreAllMocks()
  forgetOpsState()
  removeRoot(root)
})

describe('quem pode', () => {
  it.each([
    ['sem sessão', undefined, 'v', 401],
    ['token inválido', 'lixo', 'v', 401],
    ['sem acesso', 'caio', 'v', 403],
    ['leitora', 'bia', 'v', 403],
    ['vault que não existe', 'root', 'zzz', 404],
  ])('%s: recusa antes do corpo e do id, sem gravar', async (_, token, slug, code) => {
    const id = await run()
    const before = tree(root)
    mockToken = token
    for (const r of [await see(id, slug), await see('x', slug), await undoIt(id, slug), await post(undo, null, { raw: '{', slug })]) {
      expect(r.status).toBe(code)
      expect(r.json).toEqual({ error: expect.any(String) })
      expect(r.headers.get('cache-control')).toBe('no-store')
    }
    expect(tree(root)).toEqual(before)
  })

  it('manageProperties desligado: 403, e nada se oferece', async () => {
    const id = await run()
    v.vault.manageProperties = false
    for (const r of [await see(id), await undoIt(id), await post(undo, null, { raw: '{' })]) {
      expect([r.status, r.json]).toEqual([403, { error: 'A gestão de propriedades está desligada neste vault', code: 'disabled' }])
    }
    expect((await versions())[0].operation).toEqual({ id, op: RENAME, notes: 3, undoable: false })
  })

  it('o proxy cobre a rota nova', () => {
    expect(new RegExp(`^${proxyConfig.matcher[0]}$`).test('/api/vault/v/property-ops/undo')).toBe(true)
  })
})

describe('pedido malformado', () => {
  const BAD_IDS = ['', 'x', '1', '../x', `${randomUUID()}x`, `${randomUUID()}\n`]

  it('id que não é um UUID: 400 sem tocar no banco', async () => {
    corrupt500()
    expect((await call(undoPreview, '')).status).toBe(400)
    for (const id of BAD_IDS) {
      expect((await see(id)).status, id).toBe(400)
      expect((await undoIt(id)).status, id).toBe(400)
    }
    for (const id of [null, 1, {}, [randomUUID()]]) expect((await undoIt(id)).status).toBe(400)
    expect((await see(randomUUID())).status).toBe(503)
  })
  // Com o banco estragado, quem chegasse a ele responderia 503.
  function corrupt500() {
    fs.mkdirSync(path.dirname(historyFile(v.dir)), { recursive: true })
    corrupt()
  }

  it('corpo: 415, 413 e 400', async () => {
    const id = await run()
    const before = tree(root)
    expect((await post(undo, { id }, { type: 'text/plain' })).status).toBe(415)
    expect((await post(undo, { id }, { type: 'application/x-www-form-urlencoded' })).status).toBe(415)
    expect((await post(undo, { id, x: 'a'.repeat(200_000) })).status).toBe(413)
    for (const raw of ['{', '[]', 'null']) expect((await post(undo, null, { raw })).status).toBe(400)
    for (const body of [{}, { id, force: true }]) expect((await post(undo, body)).status).toBe(400)
    expect(tree(root)).toEqual(before)
  })
})

describe('limite', () => {
  it('sem fichas: 429 nas duas, como a prévia das operações, antes do corpo', async () => {
    const id = await run()
    resetWriteLimit()
    for (let i = 0; i < WRITE_BURST; i++) await see('x')
    for (const r of [await see(id), await undoIt(id), await post(undo, null, { raw: '{' }), await post(preview, { base: BASE, op: RENAME })]) {
      expect(r.status).toBe(429)
      expect(r.headers.get('retry-after')).toBeTruthy()
    }
  })
})

describe('de ponta a ponta', () => {
  it('faz, mostra a prévia sem gravar nada, desfaz, e o vault volta byte a byte', async () => {
    const before = tree(v.dir)
    const id = await run()
    expect(await status()).toMatchObject({ state: 'done', id, undoable: true })
    expect(tree(v.dir)).not.toEqual(before)

    const files = tree(root)
    const bytes = historyBytes()
    const p = await see(id)
    expect(p.status).toBe(200)
    expect(p.headers.get('cache-control')).toBe('no-store')
    expect(p.json).toEqual({
      id, base: BASE, op: RENAME, username: 'ana', displayName: null, at: expect.any(Number),
      whole: 3, keys: 0, kept: 0, keptNotes: [], deleted: 0, done: 0, failing: 0,
      files: [{ file: 'base', result: 'same' }, { file: 'types', result: 'back' }, { file: 'config', result: expect.any(String) }],
    })
    expect(tree(root)).toEqual(files)
    expect(historyBytes()).toEqual(bytes)

    runRebuild.mockClear()
    const r = await undoIt(id)
    expect(r.status).toBe(202)
    expect(r.headers.get('cache-control')).toBe('no-store')
    expect(r.json).toMatchObject({ state: 'running', undoOf: id, base: BASE, op: RENAME, total: 3 })
    expect(r.json).not.toHaveProperty('undoable')
    expect(r.json.id).not.toBe(id)
    await operationDone('v')
    const end = await status()
    expect(end).toMatchObject({ state: 'done', undoOf: id, back: 3, kept: 0, keptNotes: [], deleted: 0, failures: [] })
    expect(end.files.map((f: { file: string }) => f.file)).toEqual(['base', 'types', 'config'])
    expect(end).not.toHaveProperty('undoable')
    expect(tree(v.dir)).toEqual(before)
    expect(runRebuild).toHaveBeenCalledTimes(1)
    expect(vi.mocked(console.log).mock.calls.map(c => String(c[0]))).toContain(
      `[properties] undo "ana" "v" "${BASE}" rename "rating" "score" 3/3 falhas 0`,
    )

    // O mesmo pedido de novo: já desfeita.
    const again = await undoIt(id)
    expect([again.status, again.json]).toEqual([409, { error: expect.any(String), code: 'not-undoable' }])
    expect((await see(id)).json.refusal).toEqual({ code: 'not-undoable' })
    // As versões dizem o que houve: só a da operação tem o registro.
    const [back, made] = await versions()
    expect(back).toMatchObject({ source: 'undo', operationId: end.id })
    expect(back).not.toHaveProperty('operation')
    expect(made).toMatchObject({ source: 'operation', operation: { id, op: RENAME, notes: 3, undoable: false } })
  })

  it('dois pedidos juntos: um começa, o outro é 409 running', async () => {
    const id = await run()
    const replies = await Promise.all([undoIt(id), undoIt(id)])
    expect(replies.map(r => r.status).sort()).toEqual([202, 409])
    expect(replies.find(r => r.status === 409)!.json.code).toBe('running')
    await operationDone('v')
    expect(v.read('Games/N1.md')).toBe(N1)
  })

  it('nota com a chave editada depois: fica, com o motivo na prévia e no estado', async () => {
    const id = await run({ kind: 'delete', key: 'rating' })
    v.write('Games/N2.md', note('status: todo\nrating: 9\n'))
    const kept = [{ path: 'Games/N2', reason: 'key-edited' }]
    expect((await see(id)).json).toMatchObject({ whole: 2, kept: 1, keptNotes: kept })
    expect((await undoIt(id)).status).toBe(202)
    await operationDone('v')
    expect(await status()).toMatchObject({ state: 'done', back: 2, kept: 1, keptNotes: kept, failures: [] })
  })
})

describe('recusas', () => {
  it('id desconhecido, de outro vault, ou vault sem histórico: 404 no-operation', async () => {
    const id = await run()
    mockToken = 'root'
    for (const r of [await see(randomUUID()), await undoIt(randomUUID()), await see(id, 'w'), await undoIt(id, 'w')]) {
      expect([r.status, r.json]).toEqual([404, { error: expect.any(String), code: 'no-operation' }])
    }
    expect(v.read('Games/N1.md')).toContain('score: 1')
  })

  it('não é a mais nova: 409 not-latest, e a prévia traz a recusa dentro', async () => {
    const first = await run()
    const second = await run({ kind: 'create', key: 'mood', format: 'text' })
    const r = await undoIt(first)
    const blockedBy = {
      id: second, base: BASE, op: { kind: 'create', key: 'mood', format: 'text' }, username: 'ana', displayName: null, at: expect.any(Number),
    }
    expect([r.status, r.json]).toEqual([409, { error: expect.any(String), code: 'not-latest', blockedBy }])
    const p = await see(first)
    expect([p.status, p.json.refusal]).toEqual([200, { code: 'not-latest', blockedBy }])
    // O pedido dela estragado no banco: `op` sai null nas duas.
    alter(`UPDATE operations SET op = '{' WHERE id = '${second}'`)
    expect((await undoIt(first)).json.blockedBy).toEqual({ ...blockedBy, op: null })
    expect((await see(first)).json.refusal.blockedBy).toEqual({ ...blockedBy, op: null })
    // Quem não pode desfazer não a recebe.
    mockToken = 'bia'
    for (const x of [await undoIt(first), await see(first)]) expect(Object.keys(x.json)).toEqual(['error'])
    mockToken = 'ana'
    const [, older] = await versions()
    expect(older.operation).toMatchObject({ id: first, undoable: false })
    expect((await versions())[0].operation).toMatchObject({ id: second, undoable: true })
  })

  it('a que trava não gravou nota nenhuma: a recusa leva até ela', async () => {
    v.write('.vaultwright/properties.json', JSON.stringify({
      version: 2, properties: {}, bases: { [BASE]: { order: [], properties: { status: { format: 'select', options: [{ name: 'todo' }, { name: 'livre' }] } } } },
    }))
    const first = await run()
    const empty = await run({ kind: 'delete-option', key: 'status', option: 'livre' })
    expect((await versions()).map((x: { operationId: string }) => x.operationId)).not.toContain(empty)
    const { blockedBy } = (await undoIt(first)).json
    expect(blockedBy.id).toBe(empty)
    expect((await undoIt(blockedBy.id)).status).toBe(202)
    await operationDone('v')
    expect(await status()).toMatchObject({ state: 'done', undoOf: empty, total: 0 })
    expect((await undoIt(first)).status).toBe(202)
  })

  it('banco que não existe: 404 no-operation, e nenhum é criado', async () => {
    for (const r of [await see(randomUUID()), await undoIt(randomUUID())]) {
      expect([r.status, r.json]).toEqual([404, { error: 'Operação não encontrada', code: 'no-operation' }])
    }
    expect(fs.existsSync(historyFile(v.dir))).toBe(false)
  })

  it('sem o histórico: 503 no formato do histórico, sem caminho; o estado e a operação seguem', async () => {
    const id = await run()
    corrupt()
    for (const r of [await see(id), await undoIt(id)]) {
      expect([r.status, r.json]).toEqual([503, { error: 'O histórico deste vault não está disponível agora', code: 'unavailable' }])
    }
    const s = await call(getState, '')
    expect(s.status).toBe(200)
    expect(s.json).toMatchObject({ state: 'done', id })
    expect(s.json).not.toHaveProperty('undoable')
    for (const c of vi.mocked(console.warn).mock.calls) expect(String(c[0])).not.toContain(path.basename(root))
  })

  it('erro do sistema: 500 sem caminho nem mensagem', async () => {
    const id = await run()
    opHooks.beforePending = () => {
      throw Object.assign(new Error(`EIO: ${root}`), { code: 'EIO' })
    }
    const r = await undoIt(id)
    opHooks.beforePending = () => {}
    expect([r.status, r.json]).toEqual([500, { error: 'Erro na operação de propriedades' }])
    // O log também: só o código, ou o tipo de um erro sem código.
    expect(vi.mocked(console.error).mock.calls).toEqual([['[properties] erro na operação de estrutura em "v": EIO']])
    opsErrorResponse(new TypeError(`ruim em ${root}`), 'v')
    expect(vi.mocked(console.error).mock.calls[1]).toEqual(['[properties] erro na operação de estrutura em "v": erro inesperado (TypeError)'])
  })
})

describe('nome de exibição', () => {
  afterEach(() => {
    ana = { username: 'ana', displayName: null }
  })

  it('vai na prévia, em quem vem antes e nas recusas; sem nome, null; nunca na pendência', async () => {
    const id = await run()
    expect((await see(id)).json).toMatchObject({ username: 'ana', displayName: null })
    ana = { username: 'ana.lima', displayName: 'Ana Lima' }
    expect((await see(id)).json).toMatchObject({ username: 'ana.lima', displayName: 'Ana Lima' })
    const newer = await run({ kind: 'create', key: 'mood', format: 'select' })
    const block = { id: newer, username: 'ana.lima', displayName: 'Ana Lima' }
    expect((await see(id)).json).toMatchObject({ displayName: 'Ana Lima', refusal: { blockedBy: block } })
    expect((await undoIt(id)).json).toMatchObject({ code: 'not-latest', blockedBy: block })
    const c = JSON.parse(v.read('.vaultwright/properties.json'))
    c.bases[BASE].properties.mood.options = [{ name: 'minha' }]
    v.write('.vaultwright/properties.json', JSON.stringify(c))
    expect((await undoIt(newer)).json).toMatchObject({ code: 'settings-changed', preview: { displayName: 'Ana Lima' } })
    for (const r of [await see(id), await undoIt(id), await undoIt(newer)]) expect(JSON.stringify(r.json)).not.toMatch(/uid/i)
  })

  it('conta apagada, ou operação sem o id: o nome gravado, sem nome de exibição', async () => {
    const id = await run()
    ana = null
    expect((await see(id)).json).toMatchObject({ username: 'ana', displayName: null })
    ana = { username: 'ana', displayName: 'Outra Ana' }
    alter('UPDATE operations SET user_uid = NULL')
    expect((await see(id)).json).toMatchObject({ username: 'ana', displayName: null })
  })

  it('as rotas de começar, desfazer e continuar gravam o id de quem pediu', async () => {
    const { undoId } = await stopped()
    mockToken = 'root'
    expect((await post(resume, { action: 'continue', confirmedLost: 0, id: undoId })).status).toBe(202)
    await operationDone('v')
    const who = (p: string) => readHistory(v.dir, h => h.versions(p, { limit: 9 }))!.versions.map(x => [x.source, x.username, x.userUid])
    expect(who('Games/N1').slice(0, 2)).toEqual([['undo', 'ana', 'uid-ana'], ['operation', 'ana', 'uid-ana']])
    expect(who('Games/N3')[0]).toEqual(['undo', 'root', 'uid-root'])
  })

  it('nem no estado, nem na pendência de um desfazer parado', async () => {
    ana = { username: 'ana', displayName: 'Ana Lima' }
    await stopped()
    expect(JSON.stringify(await status())).not.toContain('Ana Lima')
    expect(fs.readFileSync(path.join(root, 'data', 'v', 'pending-operation.json'), 'utf8')).not.toContain('Ana Lima')
  })
})

describe('desfazer parado', () => {
  it('o estado, a prévia do que falta e Continuar passam pelas rotas que já existem', async () => {
    const { id, undoId } = await stopped()
    const s = await status()
    expect(s).toMatchObject({ state: 'incomplete', undoOf: id, kept: 0, keptNotes: [], deleted: 0, files: [] })
    expect(s).not.toHaveProperty('undoable')
    const again = await undoIt(id)
    expect([again.status, again.json.code]).toEqual([409, 'pending'])
    expect((await see(id)).json.refusal).toEqual({ code: 'pending' })
    expect((await post(preview, { resume: true })).json).toMatchObject({ total: 3, lost: 0, kept: 0 })
    const r = await post(resume, { action: 'continue', confirmedLost: 0, id: undoId })
    expect([r.status, r.json.undoOf]).toEqual([202, id])
    await operationDone('v')
    expect(await status()).toMatchObject({ state: 'done', undoOf: id, back: 3 })
    expect(v.read('Games/N1.md')).toBe(N1)
  })

  it('Abandonar diz quantas voltaram, e a operação segue desfazível', async () => {
    const { id, undoId } = await stopped()
    const r = await post(resume, { action: 'abandon', id: undoId })
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ state: 'done', undoOf: id, back: 1, failures: [{ reason: 'untreated' }, { reason: 'untreated' }] })
    // O campo é da operação desfeita (`undoOf`): dá para pedir a prévia dela de novo.
    expect(r.json).toMatchObject({ abandoned: true, undoable: true })
    expect(await status()).toMatchObject({ abandoned: true, undoable: true })
    expect((await versions('Games/N3'))[0].operation).toMatchObject({ id, undoable: true })
    expect((await undoIt(id)).status).toBe(202)
  })
})

describe('ajustes feitos depois da prévia', () => {
  const CONFIG = '.vaultwright/properties.json'
  const settings = () => {
    const c = JSON.parse(v.read(CONFIG))
    c.bases[BASE].properties.mood.options = [{ name: 'minha' }]
    v.write(CONFIG, JSON.stringify(c))
  }
  const create = () => run({ kind: 'create', key: 'mood', format: 'select' })

  it('o início sem `confirmedDrops` é 409 settings-changed com a prévia nova; com ele, desfaz', async () => {
    const id = await create()
    settings()
    const before = tree(v.dir)
    const r = await undoIt(id)
    expect([r.status, r.json.code]).toEqual([409, 'settings-changed'])
    expect(r.json.error).toEqual(expect.any(String))
    expect(r.json.preview).toEqual((await see(id)).json)
    expect(r.json.preview.files).toContainEqual(expect.objectContaining({ dropsSettings: true }))
    expect(tree(v.dir)).toEqual(before)
    expect((await post(undo, { id, confirmedDrops: true })).status).toBe(202)
    expect(await operationDone('v')).toMatchObject({ state: 'done' })
    expect(v.read(CONFIG)).not.toContain('minha')
  })

  it('Continuar: o mesmo, com a prévia do que falta', async () => {
    const { undoId } = await stopped({ kind: 'create', key: 'mood', format: 'select' })
    settings()
    const seen = (await post(preview, { resume: true })).json
    expect(seen).toMatchObject({ dropsSettings: true })
    const body = { action: 'continue', confirmedLost: 0, id: undoId }
    const r = await post(resume, body)
    expect([r.status, r.json.code, r.json.preview]).toEqual([409, 'settings-changed', seen])
    expect((await status()).state).toBe('incomplete')
    expect((await post(resume, { ...body, confirmedDrops: true })).status).toBe(202)
    expect(await operationDone('v')).toMatchObject({ state: 'done' })
  })

  it('`confirmedDrops` só aceita true, e Abandonar não o leva', async () => {
    const id = await create()
    for (const x of [false, 1, 'true', null]) {
      expect((await post(undo, { id, confirmedDrops: x })).status).toBe(400)
      expect((await post(resume, { action: 'continue', confirmedLost: 0, id, confirmedDrops: x })).status).toBe(400)
    }
    expect((await post(resume, { action: 'abandon', id, confirmedDrops: true })).status).toBe(400)
  })
})

describe('desfazer parado: casos raros', () => {
  // Uma queda no começo, com a pendência ainda sem as notas decididas.
  function preparing() {
    const file = path.join(root, 'data', 'v', 'pending-operation.json')
    const p = JSON.parse(fs.readFileSync(file, 'utf8'))
    fs.writeFileSync(file, JSON.stringify({ ...p, preparing: true, notes: [], remaining: [], written: [], undo: { ...p.undo, notes: [] } }))
  }

  it('ainda preparando: a prévia do que falta vem sem `kept`, e Continuar é 409 not-started', async () => {
    const { id, undoId } = await stopped()
    preparing()
    expect(await status()).toMatchObject({ state: 'incomplete', undoOf: id, total: 0, back: 0, preparing: true })
    expect((await post(preview, { resume: true })).json).toEqual({
      total: 0, changed: 0, lost: 0, failing: 0, left: 0, outside: 0, skipped: [], warnings: [],
    })
    const r = await post(resume, { action: 'continue', confirmedLost: 0, id: undoId })
    expect([r.status, r.json]).toEqual([409, {
      error: 'O desfazer parou antes de começar e nada foi gravado; comece de novo', code: 'not-started', undoOf: id,
    }])
    expect((await see(id)).json.refusal).toBeUndefined()
  })

  it('banco que sumiu: Continuar é 503 sem criar outro, e Abandonar funciona', async () => {
    const { undoId } = await stopped()
    closeHistory()
    fs.rmSync(historyFile(v.dir))
    for (const r of [await post(preview, { resume: true }), await post(resume, { action: 'continue', confirmedLost: 0, id: undoId })]) {
      expect([r.status, r.json]).toEqual([503, { error: expect.any(String), code: 'unavailable' }])
    }
    expect(fs.existsSync(historyFile(v.dir))).toBe(false)
    expect((await post(resume, { action: 'abandon', id: undoId })).status).toBe(200)
    expect((await post(start, { base: BASE, op: { kind: 'create', key: 'mood', format: 'text' }, confirmedLost: 0 })).status).toBe(202)
  })

  it('o registro da operação sumiu: 409 not-undoable', async () => {
    const { undoId } = await stopped()
    alter('DELETE FROM operations')
    for (const r of [await post(preview, { resume: true }), await post(resume, { action: 'continue', confirmedLost: 0, id: undoId })]) {
      expect([r.status, r.json]).toEqual([409, { error: expect.any(String), code: 'not-undoable' }])
    }
  })

  it('sem o banco: 503 unavailable, e Abandonar funciona', async () => {
    const { undoId } = await stopped()
    corrupt()
    for (const r of [await post(preview, { resume: true }), await post(resume, { action: 'continue', confirmedLost: 0, id: undoId })]) {
      expect([r.status, r.json]).toEqual([503, { error: expect.any(String), code: 'unavailable' }])
    }
    expect((await post(resume, { action: 'abandon', id: undoId })).status).toBe(200)
  })

  it('pedido guardado que não se lê: `op` sai {} na prévia e no estado do desfazer', async () => {
    const id = await run()
    alter(`UPDATE operations SET op = '{'`)
    expect((await see(id)).json.op).toEqual({})
    expect((await undoIt(id)).json.op).toEqual({})
    await operationDone('v')
    expect(await status()).toMatchObject({ state: 'done', op: {}, back: 3 })
  })
})

describe('undoable no estado', () => {
  it.each([['aberto', false], ['fechado', true]])('banco travado por outro processo, histórico %s: sai sem o campo, sem esperar', async (_, closed) => {
    const id = await run()
    if (closed) closeHistory()
    else await versions()
    const db = new Database(historyFile(v.dir))
    db.exec('BEGIN EXCLUSIVE')
    const start = performance.now()
    const s = await status()
    const took = performance.now() - start
    db.close()
    expect(s).toMatchObject({ state: 'done', id })
    expect(s).not.toHaveProperty('undoable')
    expect(took).toBeLessThan(1000)
    expect(await status()).toMatchObject({ undoable: true })
  })

  it('operação parada não o traz; abandonada, traz', async () => {
    v.write('Games/N3.md', note('status: todo\nrating: 3\nRating: 4\n'))
    expect((await post(start, { base: BASE, op: RENAME, confirmedLost: 0 })).status).toBe(202)
    await operationDone('v')
    const s = await status()
    expect(s.state).toBe('incomplete')
    expect(s).not.toHaveProperty('undoable')
    const r = await post(resume, { action: 'abandon', id: s.id })
    expect(r.json).toMatchObject({ state: 'done', id: s.id, undoable: true })
    expect(await status()).toMatchObject({ undoable: true })
  })

  it('sem operação, sem o campo', async () => {
    expect(await status()).toEqual({ state: 'idle', done: 0, written: 0, total: 0, failures: [] })
    expect(reads.lists).toBe(0)
  })
})

describe('a operação na lista de versões', () => {
  it('só nas versões de origem `operation`, com uma consulta por página', async () => {
    const first = await run()
    const second = await run({ kind: 'create', key: 'mood', format: 'text' })
    reads.lists = 0
    const [b, a, base] = await versions()
    expect(reads.lists).toBe(1)
    expect(b.operation).toEqual({ id: second, op: { kind: 'create', key: 'mood', format: 'text' }, notes: 3, undoable: true })
    expect(a.operation).toEqual({ id: first, op: RENAME, notes: 3, undoable: false })
    expect(base).not.toHaveProperty('operation')
    // Ver uma versão traz o mesmo.
    expect((await call(versionGet, `?path=Games/N1&id=${b.id}`)).json.version.operation).toEqual(b.operation)
  })

  it.each([
    ['pedido guardado que não se lê: op null', `UPDATE operations SET op = '{"kind":"explode"}'`, { op: null, notes: 3 }],
    ['registro que sumiu: sem o campo', 'DELETE FROM operations', undefined],
    ['tabela estragada: sem o campo', 'DROP TABLE operations', undefined],
  ])('%s, e a lista segue', async (_, sql, expected) => {
    await run()
    alter(sql)
    const list = await versions()
    expect(list).toHaveLength(2)
    if (expected) expect(list[0].operation).toMatchObject(expected)
    else expect(list[0]).not.toHaveProperty('operation')
    if (!expected) expect(await status()).not.toHaveProperty('undoable')
  })

  it('nota sem versão de operação não consulta o registro', async () => {
    await run()
    v.write('Fora.md', 'x\n')
    reads.lists = 0
    await versions('Fora')
    expect(reads.lists).toBe(0)
  })
})
