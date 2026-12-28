// As rotas do histórico (`app/api/vault/[slug]/history/**`): listar, ver, listar as apagadas e
// restaurar. O banco, a nota e a fila do vault são de verdade; só o build é simulado.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { randomBytes } from 'crypto'
import { deflateSync } from 'zlib'
import { NextRequest } from 'next/server'
import type { RebuildResult } from '@/lib/rebuild'
import { agePending, forgetOpsState, livePending, makeRoot, makeVault, note, removeRoot, tree, type TestVault } from '../lib/property-ops-fixture'
import { breakPages } from '../lib/history-corrupt'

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
    if (t === 'bia') return { userId: 3, username: 'bia', isAdmin: true }
    if (t === 'sem-acesso') return { userId: 4, username: 'caio', isAdmin: false }
    if (t === 'apagado') return { userId: 99, username: 'ana', isAdmin: true }
    return null
  },
}))
const USERS: Record<number, { id: number; uid?: string; username: string; is_admin: number }> = {
  1: { id: 1, uid: 'uid-root', username: 'root', is_admin: 1 },
  2: { id: 2, uid: 'uid-ana', username: 'ana', is_admin: 0 },
  3: { id: 3, username: 'bia', is_admin: 0 },
  4: { id: 4, username: 'caio', is_admin: 0 },
}
vi.mock('@/lib/db', () => ({
  dbGetUserById: (id: number) => USERS[id],
  dbUserHasVaultAccess: (userId: number, slug: string) => slug === 'v' && (userId === 2 || userId === 3),
  dbGetUserVaultLevel: (userId: number, slug: string) =>
    slug !== 'v' ? null : userId === 2 ? 'editor' : userId === 3 ? 'reader' : null,
  dbGetPeople: (uids: string[]) =>
    new Map(Object.values(USERS).filter(u => u.uid && uids.includes(u.uid)).map(u => [u.uid, { username: u.username, displayName: u.id === 2 ? 'Ana Lima' : null }])),
}))
let v: TestVault
vi.mock('@/lib/vault-config', () => ({
  getVaultBySlug: (slug: string) => (slug === 'v' ? v.vault : undefined),
}))
const runRebuild = vi.fn<(...a: unknown[]) => Promise<RebuildResult>>()
vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (...a: unknown[]) => runRebuild(...a),
}))
// O resumo de verdade, contado: a lista o guarda em memória.
const view = vi.hoisted(() => ({ changes: 0, titles: 0, onChanges: () => {} }))
vi.mock('@/lib/history-view', async importActual => {
  const actual = await importActual<typeof import('@/lib/history-view')>()
  const versionChanges: typeof actual.versionChanges = (...a) => {
    view.changes++
    view.onChanges()
    return actual.versionChanges(...a)
  }
  const versionTitle: typeof actual.versionTitle = (...a) => {
    view.titles++
    return actual.versionTitle(...a)
  }
  return { ...actual, versionChanges, versionTitle }
})

// A escrita de verdade, com um gancho no último instante antes dela.
const disk = vi.hoisted(() => ({ beforeNew: () => {} }))
vi.mock('@/lib/vault-write', async importActual => {
  const actual = await importActual<typeof import('@/lib/vault-write')>()
  const writeNewFile: typeof actual.writeNewFile = (...a) => {
    disk.beforeNew()
    return actual.writeNewFile(...a)
  }
  return { ...actual, writeNewFile }
})

import { GET as listGet } from '@/app/api/vault/[slug]/history/route'
import { GET as versionGet } from '@/app/api/vault/[slug]/history/version/route'
import { GET as deletedGet } from '@/app/api/vault/[slug]/history/deleted/route'
import { POST as restorePost } from '@/app/api/vault/[slug]/history/restore/route'
import { buildVault } from '@/builder/pipeline'
import {
  CHANGES_MAX, CHANGE_TEXT_MAX, PAGE_SIZE, READ_PATIENCE_MS, SUMMARIES_MAX_CHARS, forgetSummaries, historyErrorResponse, summariesSize, summaryLimit,
} from '@/lib/history-api'
import { RESTORE_ATTEMPTS, restoreHooks } from '@/lib/history-restore'
import { closeHistory, hashOf, historyFile, readHistory, withHistory, type VersionMeta } from '@/lib/history-store'
import { sweepVault } from '@/lib/history-sweep'
import { opHooks, operationDone, startOperation } from '@/lib/property-ops'
import { withVaultLock } from '@/lib/vault-write'
import { resetWriteLimit } from '@/lib/write-limit'

const NOTE = 'Notes/My Note'
const FILE = `${NOTE}.md`
const V1 = note('status: todo\n', 'Um.\n')
const V2 = note('status: done\n', 'Um.\n')
const V3 = note('status: done\n', 'Dois.\n')
const b = (s: string) => Buffer.from(s, 'utf8')

let root: string
let warn: ReturnType<typeof vi.spyOn>

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = { status: number; json: any; headers: Headers }
type Handler = (req: NextRequest, ctx: { params: Promise<{ slug: string }> }) => Promise<Response>

async function call(handler: Handler, sub: string, init?: ConstructorParameters<typeof NextRequest>[1], slug = 'v'): Promise<Reply> {
  const req = new NextRequest(`http://localhost/api/vault/${slug}/history${sub}`, init)
  const res = await handler(req, { params: Promise.resolve({ slug }) })
  return { status: res.status, json: await res.json(), headers: res.headers }
}
const query = (q: Record<string, string | number>) =>
  `?${new URLSearchParams(Object.entries(q).map(([k, x]) => [k, String(x)]))}`
const list = (p = NOTE, extra: Record<string, string | number> = {}) => call(listGet, query({ path: p, ...extra }))
const show = (id: string | number, p = NOTE) => call(versionGet, `/version${query({ path: p, id })}`)
const deleted = () => call(deletedGet, '/deleted')
const post = (body: unknown, opts: { raw?: string; headers?: Record<string, string>; slug?: string } = {}) =>
  call(restorePost, '/restore', {
    method: 'POST',
    headers: opts.headers ?? { 'content-type': 'application/json' },
    body: opts.raw ?? JSON.stringify(body),
  }, opts.slug)
const restore = (version: number, p = NOTE) => post({ path: p, version })

/** Guarda um conteúdo como versão, sem tocar no disco. Devolve o id. */
const record = (content: string | Buffer, meta: VersionMeta = { source: 'external' }, p = NOTE): number =>
  withHistory(v.dir, h => h.record(p, Buffer.from(content), meta)!.id)
const versionsOf = (p = NOTE) => readHistory(v.dir, h => h.versions(p, { limit: 100 }).versions) ?? []
const contentsOf = (p = NOTE) =>
  versionsOf(p).map(x => (x.hash === null ? null : readHistory(v.dir, h => h.content(x.hash!))!.toString('utf8')))
const bytes = (rel = FILE) => fs.readFileSync(path.join(v.dir, rel))
const remove = (rel: string) => fs.rmSync(path.join(v.dir, rel), { recursive: true })
const markDeleted = (p = NOTE) => withHistory(v.dir, h => h.markDeleted(p))
/** Os bytes do banco e a lista dos arquivos ao lado dele. */
const historyState = () => {
  closeHistory()
  const dir = path.dirname(historyFile(v.dir))
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort().map(f => [f, fs.readFileSync(path.join(dir, f), 'hex')]) : null
}
function junction(target: string, rel: string, skip: (why: string) => void) {
  try {
    fs.symlinkSync(target, path.join(v.dir, rel), 'junction')
  } catch {
    skip('ambiente sem permissão para criar link')
  }
}
/** Estraga o banco: o arquivo existe e não é um SQLite. */
function corrupt() {
  closeHistory()
  fs.writeFileSync(historyFile(v.dir), 'não é um banco '.repeat(500))
}
/** Estraga no banco o conteúdo guardado de um texto; `data` null = some. */
function damage(content: string, data: Buffer | null = Buffer.from([1, 2, 3])) {
  closeHistory()
  const db = new Database(historyFile(v.dir))
  db.pragma('foreign_keys = OFF')
  const hash = hashOf(b(content))
  const done = data === null
    ? db.prepare('DELETE FROM blobs WHERE hash = ?').run(hash)
    : db.prepare('UPDATE blobs SET data = ? WHERE hash = ?').run(data, hash)
  db.close()
  expect(done.changes).toBe(1)
}

beforeEach(() => {
  forgetOpsState()
  resetWriteLimit()
  forgetSummaries()
  view.changes = view.titles = 0
  view.onChanges = () => {}
  runRebuild.mockReset()
  runRebuild.mockResolvedValue({ ok: true, output: '' })
  root = makeRoot()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  v = makeVault(root, 'v')
  v.write(FILE, V1)
  mockToken = 'ana'
})

afterEach(async () => {
  opHooks.beforeNote = () => {}
  restoreHooks.beforeCommit = () => {}
  disk.beforeNew = () => {}
  summaryLimit.maxChars = SUMMARIES_MAX_CHARS
  await operationDone('v').catch(() => {})
  vi.restoreAllMocks()
  forgetOpsState()
  removeRoot(root)
})

describe('quem pode', () => {
  const routes: [string, () => Promise<Reply>][] = [
    ['lista', () => list()],
    ['versão', () => show(1)],
    ['apagadas', () => deleted()],
    ['restaurar', () => restore(1)],
  ]
  it.each(routes)('%s: 401 sem sessão, 403 para leitora e para quem não tem acesso', async (_, run) => {
    record(V1)
    for (const [token, status] of [
      [undefined, 401], ['lixo', 401], ['apagado', 401], ['sem-acesso', 403], ['bia', 403],
    ] as const) {
      mockToken = token
      const res = await run()
      expect(res.status).toBe(status)
      expect(res.json).toEqual({ error: expect.any(String) })
      expect(res.headers.get('Cache-Control')).toBe('no-store')
    }
  })

  it('vault que não existe: 404 para o admin', async () => {
    mockToken = 'admin'
    expect((await call(listGet, query({ path: NOTE }), undefined, 'zzz')).status).toBe(404)
    expect((await call(deletedGet, '/deleted', undefined, 'zzz')).status).toBe(404)
    expect((await call(versionGet, `/version${query({ path: NOTE, id: 1 })}`, undefined, 'zzz')).status).toBe(404)
    expect((await post({ path: NOTE, version: 1 }, { slug: 'zzz' })).status).toBe(404)
  })

  it('a sessão vem antes do corpo', async () => {
    mockToken = 'bia'
    expect((await post(null, { raw: '{' })).status).toBe(403)
  })
})

describe('pedido malformado', () => {
  it('GET: path e números inválidos são 400', async () => {
    expect((await call(listGet, '')).status).toBe(400)
    for (const p of ['../fora', 'a\\b', 'Notes//x', '.obsidian/x', 'Notes::$INDEX_ALLOCATION/x']) {
      expect((await list(p)).status, p).toBe(400)
      expect((await show(1, p)).status, p).toBe(400)
    }
    for (const n of ['', '0', '-1', '1.5', 'x', '1e3', '99999999999999999999']) {
      expect((await list(NOTE, { before: n })).status, n).toBe(400)
      expect((await show(n)).status, n).toBe(400)
    }
    expect((await call(versionGet, `/version${query({ path: NOTE })}`)).status).toBe(400)
  })

  it('POST: 415, 413 e 400, sem gravar nada', async () => {
    const id = record(V2)
    const before = [tree(v.dir), historyState()]
    const raw = JSON.stringify({ path: NOTE, version: id })
    expect((await post(null, { raw, headers: { 'content-type': 'text/plain' } })).status).toBe(415)
    expect((await post({ path: NOTE, version: id, x: 'a'.repeat(200_000) })).status).toBe(413)
    for (const bad of ['{', '[]', 'null']) expect((await post(null, { raw: bad })).status).toBe(400)
    for (const body of [
      {}, { path: NOTE }, { version: id }, { path: 5, version: id }, { path: '../x', version: id },
      { path: NOTE, version: String(id) }, { path: NOTE, version: 0 }, { path: NOTE, version: 1.5 }, { path: NOTE, version: null },
    ]) expect((await post(body)).status, JSON.stringify(body)).toBe(400)
    expect([tree(v.dir), historyState()]).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })
})

describe('listar', () => {
  it('da mais nova para a mais velha, com o que mudou e o nome de exibição', async () => {
    const [a, c, d] = [
      record(V1, { source: 'baseline' }),
      record(V2, { source: 'app', username: 'nome-antigo', userUid: 'uid-ana' }),
      record(V3, { source: 'operation', username: 'root', userUid: 'uid-root', operationId: 'op-1' }),
    ]
    v.write(FILE, V3)
    const res = await list()
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(res.json).toEqual({
      current: 'saved',
      versions: [
        { id: d, at: expect.any(Number), source: 'operation', username: 'root', displayName: null, operationId: 'op-1', changes: [{ kind: 'body' }] },
        {
          id: c, at: expect.any(Number), source: 'app', username: 'ana', displayName: 'Ana Lima', operationId: null,
          changes: [{ kind: 'property', key: 'status', before: 'todo', after: 'done' }],
        },
        { id: a, at: expect.any(Number), source: 'baseline', username: null, displayName: null, operationId: null, changes: [{ kind: 'created' }] },
      ],
      next: null,
    })
  })

  it('sem o id, ou de conta que não existe mais: o nome gravado, mesmo com outra conta com ele hoje', async () => {
    record(V1, { source: 'app', username: 'ana' })
    record(V2, { source: 'app', username: 'ana', userUid: 'uid-apagada' })
    const { versions } = (await list()).json
    for (const x of versions) expect(x).toMatchObject({ username: 'ana', displayName: null })
    expect(versions).toHaveLength(2)
    expect(JSON.stringify(versions)).not.toMatch(/uid/i)
  })

  it('uma mudança que não se vê sai com a lista vazia', async () => {
    record(V1)
    record(V1.replace(/\n/g, '\r\n'))
    expect((await list()).json.versions[0].changes).toEqual([])
  })

  it('páginas de 50: `next` leva à seguinte, sem repetir nem pular', async () => {
    const ids = withHistory(v.dir, h => Array.from({ length: PAGE_SIZE + 3 }, (_, i) => h.record(NOTE, b(`t${i}\n`), { source: 'external' })!.id))
    expect(PAGE_SIZE).toBe(50)
    const first = (await list()).json
    expect(first.versions).toHaveLength(50)
    const second = (await list(NOTE, { before: first.next })).json
    expect(second.next).toBeNull()
    expect([...first.versions, ...second.versions].map((x: { id: number }) => x.id)).toEqual([...ids].reverse())
    // A última da primeira página se compara com a primeira da seguinte.
    expect(first.versions[49].changes).toEqual([{ kind: 'body' }])
    expect(second.versions[2].changes).toEqual([{ kind: 'created' }])
  })

  it('o resumo se guarda: a segunda lista não compara de novo', async () => {
    for (const t of [V1, V2, V3]) record(t)
    const first = (await list()).json
    expect(view.changes).toBe(3)
    expect((await list()).json).toEqual(first)
    expect(view.changes).toBe(3)
  })

  it('banco trocado, com os mesmos números de versão: vale o conteúdo novo', async () => {
    record(V1)
    record(V2)
    expect((await list()).json.versions[0].changes[0]).toMatchObject({ after: 'done' })
    closeHistory()
    fs.rmSync(historyFile(v.dir))
    record(V1)
    record(note('status: later\n', 'Um.\n'))
    expect((await list()).json.versions[0].changes).toEqual([{ kind: 'property', key: 'status', before: 'todo', after: 'later' }])
  })

  it('cede o event loop entre versões', async () => {
    for (let i = 0; i < 20; i++) record(`t${i}\n`)
    let turn = 0
    let running = true
    const tick = () => { turn++; if (running) setImmediate(tick) }
    setImmediate(tick)
    const seen: number[] = []
    view.onChanges = () => { seen.push(turn) }
    await list()
    running = false
    // Cada comparação numa volta diferente.
    expect(new Set(seen).size).toBe(20)
  })

  it('o texto de um valor longo sai cortado', async () => {
    record(V1)
    record(note(`status: ${'a'.repeat(5000)}\n`, 'Um.\n'))
    const [change] = (await list()).json.versions[0].changes
    expect(change.before).toBe('todo')
    expect(change.after).toBe(`${'a'.repeat(CHANGE_TEXT_MAX)}…`)
  })

  it('sem banco: lista vazia, e nada é criado', async () => {
    const before = fs.readdirSync(v.dir)
    expect((await list()).json).toEqual({ current: 'unsaved', versions: [], next: null })
    expect((await deleted()).json).toEqual({ notes: [] })
    expect((await show(1)).status).toBe(404)
    expect(fs.readdirSync(v.dir)).toEqual(before)
  })

  it('edição externa sem varredura: `unsaved`, e nenhum GET muda o banco', async () => {
    const id = record(V1)
    v.write(FILE, V2)
    const before = historyState()
    expect((await list()).json.current).toBe('unsaved')
    expect((await show(id)).json.isCurrent).toBe(false)
    await deleted()
    expect(historyState()).toEqual(before)
  })

  it('arquivo que sumiu, marcado ou ainda não: `deleted`', async () => {
    record(V1)
    remove(FILE)
    expect((await list()).json).toMatchObject({ current: 'deleted', versions: [{ changes: [{ kind: 'created' }] }] })
    markDeleted()
    expect((await list()).json).toMatchObject({
      current: 'deleted', versions: [{ changes: [{ kind: 'deleted' }] }, { changes: [{ kind: 'created' }] }],
    })
  })

  it('outra caixa no pedido: vale o caminho do disco', async ({ skip }) => {
    if (!fs.existsSync(path.join(v.dir, 'notes'))) skip('o disco diferencia caixa')
    const id = record(V1)
    expect((await list('notes/my note')).json.versions).toHaveLength(1)
    expect((await show(id, 'notes/my note')).json.isCurrent).toBe(true)
  })

  it('banco corrompido: 503, com um aviso sem caminho', async () => {
    record(V1)
    corrupt()
    for (const res of [await list(), await show(1), await deleted()]) {
      expect(res.status).toBe(503)
      expect(res.json).toEqual({ error: expect.any(String), code: 'unavailable' })
    }
    for (const args of warn.mock.calls) {
      expect(args).toHaveLength(1)
      expect(args[0]).toMatch(/^\[history\] /)
      expect(args[0]).not.toContain(path.basename(root))
    }
  })
})

describe('banco preso por outro programa', () => {
  // Folga para a máquina ocupada; sem o limite, cada leitura esperava 7 s ou mais.
  const SLACK_MS = 3000
  // `BEGIN EXCLUSIVE` tranca também as leituras.
  const locked = async (fn: () => Promise<void>) => {
    const other = new Database(historyFile(v.dir))
    other.exec('BEGIN EXCLUSIVE')
    try {
      await fn()
    } finally {
      other.exec('ROLLBACK')
      other.close()
    }
  }

  it.each([['aberto', false], ['com a conexão do servidor já aberta', true]])(
    'ler: 503 depois de uma espera curta, ao todo: banco %s', async (_, warm) => {
      v.write(FILE, V2)
      const id = record(V1)
      closeHistory()
      if (warm) await list()
      await locked(async () => {
        for (const read of [() => list(), () => show(id), () => show('current'), deleted]) {
          const started = performance.now()
          const r = await read()
          expect([r.status, r.json.code]).toEqual([503, 'unavailable'])
          expect(performance.now() - started).toBeLessThan(READ_PATIENCE_MS + SLACK_MS)
        }
      })
      expect((await list()).status).toBe(200)
    }, 30_000)

  it('preso no meio da lista: a espera é uma só, e não uma por versão', async () => {
    for (let i = 0; i < 20; i++) record(note(`n: ${i}\n`))
    const other = new Database(historyFile(v.dir))
    view.onChanges = () => {
      if (!other.inTransaction) other.exec('BEGIN EXCLUSIVE')
    }
    const started = performance.now()
    try {
      expect((await list()).status).toBe(503)
      expect(performance.now() - started).toBeLessThan(READ_PATIENCE_MS + SLACK_MS)
    } finally {
      view.onChanges = () => {}
      other.exec('ROLLBACK')
      other.close()
    }
  }, 30_000)
})

describe('conteúdo danificado no banco', () => {
  it.each([
    ['que não se descomprime', Buffer.from([1, 2, 3])],
    ['que sumiu', null],
    ['trocado por outro', deflateSync(b('outro texto\n'))],
  ])('%s: só aquela versão sai danificada, e nada disso se guarda', async (_, data) => {
    const ids = [V1, V2, V3].map(t => record(t))
    damage(V2, data)
    const res = await list()
    expect(res.status).toBe(200)
    expect(res.json.next).toBeNull()
    expect(res.json.versions).toMatchObject([
      { id: ids[2], changes: [{ kind: 'body' }] }, // a anterior não se lê: só se sabe que mudou
      { id: ids[1], changes: [], damaged: true },
      { id: ids[0], changes: [{ kind: 'created' }] },
    ])
    expect(res.json.versions[0]).not.toHaveProperty('damaged')
    expect(summariesSize().entries).toBe(1)
    for (const r of [await show(ids[1]), await restore(ids[1])]) {
      expect(r.status).toBe(422)
      expect(r.json).toEqual({ error: expect.any(String), code: 'damaged' })
    }
    expect(bytes()).toEqual(b(V1))
    expect(runRebuild).not.toHaveBeenCalled()
    // A seguinte se vê e se restaura.
    expect((await show(ids[2])).status).toBe(200)
    expect((await restore(ids[2])).status).toBe(200)
  })

  it.each([['estragado', Buffer.from([1, 2, 3])], ['trocado por outro', deflateSync(b('outro'))], ['que sumiu', null]])(
    '%s, e igual ao texto de hoje: restaurar outra versão o conserta antes, e ele volta com os bytes exatos',
    async (_, data) => {
      const [other, mine] = [record(V2), record(V1)]
      damage(V1, data)
      expect((await list()).json.versions[0].damaged).toBe(true)
      expect((await restore(other)).status).toBe(200)
      expect(bytes()).toEqual(b(V2))
      for (const item of (await list()).json.versions) expect(item).not.toHaveProperty('damaged')
      expect((await show(mine)).status).toBe(200)
      expect((await restore(mine)).status).toBe(200)
      expect(bytes()).toEqual(b(V1))
    },
  )

  it('página estragada no meio do conteúdo (SQLITE_CORRUPT): sai danificada, e o texto de hoje nunca se perde', async () => {
    const big = randomBytes(40_000)
    const other = record(V2)
    const mine = record(big)
    v.write(FILE, big)
    breakPages(v.dir, big)
    expect((await list()).json.versions).toMatchObject([{ damaged: true }, { changes: [{ kind: 'created' }] }])
    expect((await show(mine)).json.code).toBe('damaged')
    // Regravar passa pela mesma cadeia estragada: sem poder guardar o texto de hoje, recusa.
    const res = await restore(other)
    expect([res.status, res.json.code]).toEqual([503, 'unavailable'])
    expect(bytes()).toEqual(big)
  })

  it('nas apagadas, o título cai para o nome do arquivo', async () => {
    v.vault.titleProperty = 'name'
    const text = note('name: O Título\n')
    record(text, undefined, 'Old/Other')
    record(note('name: Inteira\n'), undefined, 'Old/Whole')
    markDeleted('Old/Other')
    markDeleted('Old/Whole')
    damage(text)
    const res = await deleted()
    expect(res.status).toBe(200)
    expect(res.json.notes.map((n: { title: string }) => n.title)).toEqual(['Inteira', 'Other'])
    expect(summariesSize().entries).toBe(1)
  })
})

describe('limites do resumo', () => {
  it('no máximo 50 mudanças por versão: ficam a renomeação, o corpo e as primeiras propriedades', async () => {
    const fm = (x: string) => Array.from({ length: 60 }, (_, i) => `k${i}: ${x}${i}\n`).join('')
    record(note(fm('a'), 'Um.\n'), undefined, 'Notes/Old')
    withHistory(v.dir, h => h.rename('Notes/Old', NOTE))
    // A renomeação e a edição numa versão só: a de antes tem outro caminho e outro texto.
    closeHistory()
    const db = new Database(historyFile(v.dir))
    db.exec('DELETE FROM versions WHERE id = (SELECT MAX(id) FROM versions)')
    db.close()
    record(note(fm('b'), 'Dois.\n'))
    const [item, first] = (await list()).json.versions
    expect(CHANGES_MAX).toBe(50)
    expect(item.changes).toHaveLength(50)
    expect(item.changes.slice(0, 2)).toEqual([
      { kind: 'renamed', from: 'Notes/Old' }, { kind: 'property', key: 'k0', before: 'a0', after: 'b0' },
    ])
    expect(item.changes[48].key).toBe('k47')
    expect(item.changes[49]).toEqual({ kind: 'body' }) // depois delas, e sem cair no corte
    expect(item.moreChanges).toBe(12)
    expect(first).not.toHaveProperty('moreChanges')
  })

  it('a memória tem limite: sai a mais velha, e o total desce', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => record(`t${i}\n`))
    await list()
    const full = summariesSize()
    expect(full.entries).toBe(30)
    summaryLimit.maxChars = Math.floor(full.chars / 2)
    const extra = record('extra\n')
    await show(extra)
    const after = summariesSize()
    expect(after.chars).toBeLessThanOrEqual(summaryLimit.maxChars)
    expect(after.entries).toBeLessThan(30)
    view.changes = 0
    await show(ids[0]) // a lista vai da mais nova à mais velha: esta entrou por último
    expect(view.changes).toBe(0)
    await show(ids[29]) // e esta, primeiro
    expect(view.changes).toBe(1)
  })

  it('um resumo maior que um décimo do limite não se guarda', async () => {
    record(V1)
    await list()
    const { entries, chars } = summariesSize()
    expect(entries).toBe(1)
    forgetSummaries()
    summaryLimit.maxChars = chars * 10 - 1
    expect((await list()).json.versions[0].changes).toEqual([{ kind: 'created' }])
    expect(summariesSize()).toEqual({ entries: 0, chars: 0 })
    summaryLimit.maxChars = chars * 10
    await list()
    expect(summariesSize()).toEqual({ entries: 1, chars })
  })
})

describe('erro inesperado', () => {
  it('500, e o log não leva a mensagem nem o caminho', async () => {
    const secret = path.join(v.dir, 'x')
    for (const err of [new Error(secret), Object.assign(new Error(secret), { code: 'EIO' }), secret]) {
      const res = historyErrorResponse(err, 'v')
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ error: 'Erro no histórico' })
    }
    record(V1)
    v.write(FILE, V2)
    runRebuild.mockRejectedValue(new Error(secret))
    await restore(1)
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledTimes(4))
    const logged = vi.mocked(console.error).mock.calls
    for (const args of logged) for (const a of args) {
      expect(a).toBeTypeOf('string')
      expect(a).not.toContain(path.basename(root))
    }
    expect(logged[1].join(' ')).toContain('EIO')
  })
})

describe('notas que as rotas não mostram', () => {
  async function expectHidden(id: number, p: string) {
    const before = [tree(v.dir), historyState()]
    for (const res of [await list(p), await show(id, p), await restore(id, p)]) {
      expect(res.status).toBe(404)
      expect(res.json).toEqual({ error: expect.any(String), code: 'note' })
    }
    expect((await deleted()).json.notes.map((n: { path: string }) => n.path)).not.toContain(p)
    expect([tree(v.dir), historyState()]).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  }

  it('que não existe, nem no disco nem no histórico', () => expectHidden(record(V1), 'Notes/Nenhuma'))

  it('escondida pelo .viewerignore, viva ou apagada, pelo arquivo ou pela pasta', async () => {
    const id = record(V2)
    v.write('.viewerignore', `${FILE}\n`)
    await expectHidden(id, NOTE)
    v.write('.viewerignore', 'Notes/\n')
    await expectHidden(id, NOTE)
    remove(FILE)
    markDeleted()
    await expectHidden(id, NOTE)
  })

  it('dentro de _comments/, mesmo que o banco a tenha', async () => {
    v.write('_comments/c1.md', V1)
    await expectHidden(record(V2, undefined, '_comments/c1'), '_comments/c1')
    remove('_comments/c1.md')
    markDeleted('_comments/c1')
    await expectHidden(1, '_comments/c1')
  })

  it('que virou comentário', async () => {
    const id = record(V2)
    v.write(FILE, note('note_type: comment\nparent: "[[Mother]]"\n'))
    await expectHidden(id, NOTE)
  })

  it('alcançada por uma junção', async ({ skip }) => {
    const id = record(V2, undefined, 'Atalho/My Note')
    junction(path.join(v.dir, 'Notes'), 'Atalho', skip)
    for (const res of [await list('Atalho/My Note'), await show(id, 'Atalho/My Note'), await restore(id, 'Atalho/My Note')]) {
      expect([res.status, res.json.code]).toEqual([404, 'note'])
    }
    expect(bytes()).toEqual(b(V1))
    expect(runRebuild).not.toHaveBeenCalled()
  })
})

describe('ver uma versão', () => {
  it('traz a versão, o render e se é a do disco', async () => {
    const [a, c] = [record(V1), record(V2, { source: 'app', username: 'ana' })]
    v.write(FILE, V2)
    const res = await show(c)
    expect(res.status).toBe(200)
    expect(res.json.isCurrent).toBe(true)
    expect(res.json.version).toEqual((await list()).json.versions[0])
    expect(res.json.rendered).toMatchObject({ title: 'My Note', raw: null })
    expect(res.json.rendered.html).toContain('Um.')
    expect(res.json.rendered.properties).toEqual([
      expect.objectContaining({ key: 'status', value: 'done' }),
    ])
    expect(Object.keys(res.json.rendered).sort()).toEqual(['css', 'html', 'properties', 'raw', 'title'])
    const old = (await show(a)).json
    expect(old.isCurrent).toBe(false)
  })

  it('conteúdo igual ao do disco é o atual, seja a versão que for', async () => {
    const a = record(V1)
    record(V2)
    record(V1)
    expect((await show(a)).json.isCurrent).toBe(true)
  })

  it('frontmatter acima da guarda do YAML: sai cru', async () => {
    const heavy = note(`a: &a x\nb: [${Array(101).fill('*a').join(', ')}]\n`)
    const id = record(heavy)
    expect((await show(id)).json.rendered).toMatchObject({ html: '', raw: heavy, properties: [] })
    expect((await list()).status).toBe(200)
  })

  it('id de outra nota, ou que não existe: 404', async () => {
    record(V1)
    v.write('Notes/Other.md', V2)
    const other = record(V2, undefined, 'Notes/Other')
    for (const id of [other, 9999]) {
      for (const res of [await show(id), await restore(id)]) {
        expect(res.status).toBe(404)
        expect(res.json.code).toBe('version')
      }
    }
    expect(bytes()).toEqual(b(V1))
  })

  it('a marca de apagada não tem conteúdo: 422 ao ver e ao restaurar', async () => {
    record(V1)
    markDeleted()
    const [mark] = versionsOf()
    remove(FILE)
    for (const res of [await show(mark.id), await restore(mark.id)]) {
      expect(res.status).toBe(422)
      expect(res.json.code).toBe('no-content')
    }
    expect(v.exists(FILE)).toBe(false)
  })

  it('nota renomeada: a versão de antes é dela, pelo caminho de hoje', async () => {
    const id = record(V1)
    withHistory(v.dir, h => h.rename(NOTE, 'Notes/New Name'))
    fs.renameSync(path.join(v.dir, FILE), path.join(v.dir, 'Notes/New Name.md'))
    v.write('Notes/New Name.md', V2)
    expect((await list('Notes/New Name')).json.versions[0].changes).toEqual([{ kind: 'renamed', from: NOTE }])
    expect((await show(id, 'Notes/New Name')).status).toBe(200)
    expect((await show(id)).status).toBe(404)
    const res = await restore(id, 'Notes/New Name')
    expect(res.json).toEqual({ path: 'Notes/New Name' })
    expect(bytes('Notes/New Name.md')).toEqual(b(V1))
    expect(v.exists(FILE)).toBe(false)
  })
})

describe('ver o estado atual (`id=current`)', () => {
  it('renderiza o arquivo de hoje, mesmo sem banco, e não grava nada', async () => {
    v.write(FILE, V3)
    const before = tree(v.dir)
    const res = await show('current')
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ version: null, isCurrent: true, rendered: { title: 'My Note', raw: null } })
    expect(res.json.rendered.html).toContain('Dois.')
    expect(res.json.rendered.properties).toEqual([expect.objectContaining({ key: 'status', value: 'done' })])
    expect(tree(v.dir)).toEqual(before)
    expect(historyState()).toBeNull()
  })

  it('com o disco à frente da última versão, vale o disco, e o banco fica como estava', async () => {
    record(V1)
    v.write(FILE, V3)
    const before = historyState()
    expect((await show('current')).json.rendered.html).toContain('Dois.')
    expect(historyState()).toEqual(before)
  })

  it('nota que não está no disco: 404, mesmo com versões', async () => {
    record(V1)
    remove(FILE)
    for (const p of [NOTE, 'Notes/Nenhuma']) {
      const res = await show('current', p)
      expect(res.status).toBe(404)
      expect(res.json.code).toBe('note')
    }
  })

  it('as mesmas recusas da versão: caminho, escondida, comentário, leitor e banco ilegível', async () => {
    expect((await show('current', '../fora')).json.code).toBe('path')
    v.write('.viewerignore', 'Private/\n')
    v.write('Private/N.md', V1)
    expect((await show('current', 'Private/N')).status).toBe(404)
    v.write('Notes/C.md', note(`note_type: comment\nparent: "[[${NOTE}]]"\n`))
    expect((await show('current', 'Notes/C')).status).toBe(404)
    mockToken = 'bia'
    expect((await show('current')).status).toBe(403)
    mockToken = 'ana'
    record(V1)
    corrupt()
    expect((await show('current')).json.code).toBe('unavailable')
  })

  it('frontmatter acima da guarda do YAML: sai cru, sem marcas', async () => {
    const heavy = note(`a: &a x\nb: [${Array(101).fill('*a').join(', ')}]\n`)
    v.write(FILE, heavy)
    const res = await show('current')
    expect(res.json).toMatchObject({ marks: null, rendered: { html: '', raw: heavy } })
  })
})

describe('marcas dos valores', () => {
  const marks = async (content: string) => new Map<string, string>((await show(record(content))).json.marks)

  it('iguais para o mesmo valor, diferentes para o que a linha não mostra (segundos, tipo)', async () => {
    const a = await marks(note('when: 2026-10-20T10:30:15\nn: 5\nsame: [x, y]\ngone:\n'))
    const c = await marks(note('when: 2026-10-20T10:30:40\nn: "5"\nsame:\n  - x\n  - y\n'))
    expect(a.get('same')).toBe(c.get('same'))
    expect(a.get('when')).not.toBe(c.get('when'))
    expect(a.get('n')).not.toBe(c.get('n'))
    expect([a.has('gone'), c.has('gone')]).toEqual([true, false])
  })
})

describe('notas apagadas', () => {
  it('a mais recente primeiro, com a última versão que tem conteúdo', async () => {
    const a = record(V1)
    const c = record(V2, undefined, 'Old/Other')
    remove(FILE)
    markDeleted()
    markDeleted('Old/Other')
    const res = await deleted()
    expect(res.status).toBe(200)
    expect(res.json).toEqual({
      notes: [
        { path: 'Old/Other', title: 'Other', at: expect.any(Number), versionId: c },
        { path: NOTE, title: 'My Note', at: expect.any(Number), versionId: a },
      ],
    })
    expect((await show(c, 'Old/Other')).status).toBe(200)
  })

  it('com `titleProperty`, o título é o da nota, lido uma vez', async () => {
    v.vault.titleProperty = 'name'
    record(note('name: O Título\n'), undefined, 'Old/Other')
    markDeleted('Old/Other')
    expect((await deleted()).json.notes[0].title).toBe('O Título')
    await deleted()
    expect(view.titles).toBe(1)
  })

  it('uma que já voltou ao disco não aparece', async () => {
    record(V1)
    markDeleted()
    expect((await deleted()).json.notes).toEqual([])
  })
})

describe('restaurar', () => {
  it('volta os bytes exatos, guarda o que havia e pede o build com a nota na frente', async () => {
    const old = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), b(V1.replace(/\n/g, '\r\n')), Buffer.from([0xff, 0xfe])])
    const id = record(old)
    v.write(FILE, V3) // editado por fora, ainda não guardado
    const res = await restore(id)
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(res.json).toEqual({ path: NOTE })
    expect(bytes()).toEqual(old)
    expect(versionsOf().map(x => [x.source, x.username, x.userUid])).toEqual([['restore', 'ana', 'uid-ana'], ['external', null, null], ['external', null, null]])
    expect(contentsOf()[1]).toBe(V3)
    expect(runRebuild.mock.calls).toEqual([['v', { first: [NOTE] }]])
    expect((await list()).json.current).toBe('saved')
    expect(fs.readdirSync(path.join(v.dir, 'Notes'))).toEqual(['My Note.md'])
  })

  it('restaurar a restauração volta ao que era', async () => {
    const id = record(V1)
    v.write(FILE, V3)
    await restore(id)
    const saved = versionsOf().find(x => x.source === 'external' && x.id > id)!
    expect((await restore(saved.id)).status).toBe(200)
    expect(bytes()).toEqual(b(V3))
    expect(contentsOf()).toEqual([V3, V1, V3, V1])
  })

  it('igual ao disco: 200 sem gravar nem pedir build', async () => {
    const id = record(V1)
    const before = [fs.statSync(path.join(v.dir, FILE)).mtimeMs, historyState()]
    expect((await restore(id)).json).toEqual({ path: NOTE })
    expect([fs.statSync(path.join(v.dir, FILE)).mtimeMs, historyState()]).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('a nota muda no meio: tenta de novo e guarda a edição', async () => {
    const id = record(V1)
    v.write(FILE, V2)
    let n = 0
    restoreHooks.beforeCommit = file => { if (n++ === 0) fs.writeFileSync(file, V3) }
    expect((await restore(id)).status).toBe(200)
    expect(bytes()).toEqual(b(V1))
    expect(contentsOf()).toEqual([V1, V3, V2, V1])
  })

  // A troca chega ao disco e o erro vem depois: a versão da restauração entra assim mesmo.
  const failAfterRename = (code: string) => {
    const rename = fsp.rename.bind(fsp)
    vi.spyOn(fsp, 'rename').mockImplementationOnce(async (from, to) => {
      await rename(from, to)
      throw Object.assign(new Error('rede'), { code })
    })
  }

  it.each([['EIO', 500], ['ENOENT', 500], ['EBUSY', 200]])('a troca chega ao disco com %s: a versão entra', async (code, status) => {
    const id = record(V1)
    v.write(FILE, V2)
    failAfterRename(code)
    expect((await restore(id)).status).toBe(status)
    expect(bytes()).toEqual(b(V1))
    expect(versionsOf().map(x => x.source)).toEqual(['restore', 'external', 'external'])
    expect(contentsOf()).toEqual([V1, V2, V1])
    // Respondeu que restaurou: a página não pode ficar com o texto antigo.
    if (status === 200) expect(runRebuild.mock.calls).toEqual([['v', { first: [NOTE] }]])
  })

  it('e a nota não se lê: a varredura põe a versão, com quem restaurou', async () => {
    const id = record(V1)
    v.write(FILE, V2)
    failAfterRename('EIO')
    const read = fsp.readFile
    let reads = 0
    const spy = vi.spyOn(fsp, 'readFile').mockImplementation(((file: string, ...rest: unknown[]) =>
      // Depois da troca, o disco tem V1 e já não se lê.
      String(file).endsWith('My Note.md') && fs.readFileSync(file, 'utf8') === V1 && ++reads
        ? Promise.reject(Object.assign(new Error('rede'), { code: 'EIO' }))
        : read(file, ...(rest as []))) as typeof fsp.readFile)
    expect((await restore(id)).status).toBe(500)
    expect(reads).toBeGreaterThan(0)
    expect(contentsOf()).toEqual([V2, V1])
    spy.mockRestore()
    await sweepVault(v.vault, () => Date.now() + 10_000)
    expect(versionsOf()[0]).toMatchObject({ source: 'restore', username: 'ana' })
    expect(contentsOf()).toEqual([V1, V2, V1])
  })

  it('a nota não para de mudar: 409 depois de 4 tentativas, e fica como o outro a deixou', async () => {
    const id = record(V1)
    v.write(FILE, V2)
    let n = 0
    restoreHooks.beforeCommit = file => fs.writeFileSync(file, `edição ${++n}\n`)
    const res = await restore(id)
    expect(RESTORE_ATTEMPTS).toBe(4)
    expect(n).toBe(4)
    expect([res.status, res.json.code]).toEqual([409, 'changed'])
    expect(bytes()).toEqual(b('edição 4\n'))
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('banco corrompido: 503 e a nota intacta', async () => {
    const id = record(V1)
    v.write(FILE, V2)
    corrupt()
    const res = await restore(id)
    expect([res.status, res.json.code]).toEqual([503, 'unavailable'])
    expect(bytes()).toEqual(b(V2))
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('banco preso por outro programa: lê, mas não guarda o estado atual: 503 e a nota intacta', async () => {
    const id = record(V1)
    v.write(FILE, V2)
    const other = new Database(historyFile(v.dir))
    try {
      other.exec('BEGIN IMMEDIATE')
      const res = await restore(id)
      expect([res.status, res.json.code]).toEqual([503, 'unavailable'])
    } finally {
      other.close()
    }
    expect(bytes()).toEqual(b(V2))
    expect(runRebuild).not.toHaveBeenCalled()
  }, 20_000)
})

describe('recuperar uma nota apagada', () => {
  const DEEP = 'Old/Sub/Gone'
  const FILE2 = `${DEEP}.md`
  let id: number
  beforeEach(() => {
    id = record(V2, undefined, DEEP)
    markDeleted(DEEP)
  })
  const nothingWritten = () => {
    expect(versionsOf(DEEP).map(x => x.hash === null)).toEqual([true, false])
    expect(runRebuild).not.toHaveBeenCalled()
  }

  it('numa pasta que não existe mais: volta com os bytes, e sai da lista das apagadas', async () => {
    const res = await restore(id, DEEP)
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ path: DEEP })
    expect(bytes(FILE2)).toEqual(b(V2))
    expect(versionsOf(DEEP)[0]).toMatchObject({ source: 'restore', username: 'ana' })
    expect(runRebuild.mock.calls).toEqual([['v', { first: [DEEP] }]])
    expect((await deleted()).json.notes).toEqual([])
    // A varredura não vê nada de novo nela.
    v.write('Notes/x.md', 'x')
    await sweepVault(v.vault, () => Date.now() + 10_000)
    expect(versionsOf(DEEP)).toHaveLength(3)
  })

  it('criada com erro na resposta: 409, e a versão entra', async () => {
    const link = fsp.link.bind(fsp)
    vi.spyOn(fsp, 'link').mockImplementationOnce(async (...a) => {
      await link(...a)
      throw Object.assign(new Error('rede'), { code: 'EIO' })
    })
    expect((await restore(id, DEEP)).status).toBe(409)
    expect(bytes(FILE2)).toEqual(b(V2))
    expect(versionsOf(DEEP)[0]).toMatchObject({ source: 'restore', username: 'ana' })
  })

  it('a pasta existe em outra caixa: volta nela, com o caminho do disco e um histórico só', async ({ skip }) => {
    if (!fs.existsSync(path.join(v.dir, 'notes'))) skip('o disco diferencia caixa')
    v.write('OLD/x.md', 'x')
    const res = await restore(id, DEEP)
    expect(res.json).toEqual({ path: 'OLD/Sub/Gone' })
    expect(runRebuild.mock.calls).toEqual([['v', { first: ['OLD/Sub/Gone'] }]])
    await sweepVault(v.vault, () => Date.now() + 10_000)
    expect((await list('OLD/Sub/Gone')).json).toMatchObject({ current: 'saved', versions: [{}, { source: 'restore' }, {}, { id }] })
  })

  it('apagada que a varredura ainda não viu: a marca entra antes', async () => {
    const mine = record(V1)
    remove(FILE)
    expect((await restore(mine)).status).toBe(200)
    expect(contentsOf()).toEqual([V1, null, V1])
  })

  it('destino ocupado: 409, e o arquivo fica intacto', async () => {
    v.write(FILE2, 'outra nota\n')
    const res = await restore(id, DEEP)
    expect([res.status, res.json.code]).toEqual([409, 'exists'])
    expect(bytes(FILE2)).toEqual(b('outra nota\n'))
    nothingWritten()
  })

  it('destino ocupado no último instante: 409, e o arquivo fica intacto', async () => {
    restoreHooks.beforeCommit = file => fs.writeFileSync(file, 'chegou antes\n')
    const res = await restore(id, DEEP)
    expect([res.status, res.json.code]).toEqual([409, 'exists'])
    expect(bytes(FILE2)).toEqual(b('chegou antes\n'))
    nothingWritten()
  })

  it('um arquivo no lugar da pasta: 409', async () => {
    v.write('Old', 'x')
    const res = await restore(id, DEEP)
    expect([res.status, res.json.code]).toEqual([409, 'exists'])
    nothingWritten()
  })

  it.each([
    ['a pasta', 'Old/Sub'],
    ['uma pasta acima, com o resto por criar', 'Old'],
  ])('%s é uma junção para fora do vault: 404 e nada gravado', async (_, link) => {
    const outside = path.join(root, 'fora')
    fs.mkdirSync(outside)
    if (link.includes('/')) fs.mkdirSync(path.join(v.dir, 'Old'))
    fs.symlinkSync(outside, path.join(v.dir, link), 'junction')
    const res = await restore(id, DEEP)
    expect([res.status, res.json.code]).toEqual([404, 'note'])
    expect(fs.readdirSync(outside)).toEqual([])
    nothingWritten()
  })

  it('junção para dentro do próprio vault, ou para um lugar que não existe: 404', async () => {
    fs.mkdirSync(path.join(v.dir, 'Old'))
    fs.symlinkSync(path.join(v.dir, 'Notes'), path.join(v.dir, 'Old/Sub'), 'junction')
    expect((await restore(id, DEEP)).status).toBe(404)
    expect(fs.readdirSync(path.join(v.dir, 'Notes'))).toEqual(['My Note.md'])
    fs.rmSync(path.join(v.dir, 'Old/Sub'))
    fs.symlinkSync(path.join(root, 'nada'), path.join(v.dir, 'Old/Sub'), 'junction')
    expect((await restore(id, DEEP)).status).toBe(404)
    expect(fs.existsSync(path.join(root, 'nada'))).toBe(false)
    nothingWritten()
  })

  describe('a pasta vira uma junção para fora no meio da gravação: 404, e nada fica lá', () => {
    let outside: string
    const swap = () => {
      fs.rmSync(path.join(v.dir, 'Old/Sub'), { recursive: true })
      fs.symlinkSync(outside, path.join(v.dir, 'Old/Sub'), 'junction')
    }
    beforeEach(() => {
      outside = path.join(root, 'fora')
      fs.mkdirSync(outside)
    })
    async function expectRefused(left: string[] = []) {
      const res = await restore(id, DEEP)
      expect([res.status, res.json.code]).toEqual([404, 'note'])
      expect(fs.lstatSync(path.join(v.dir, 'Old/Sub')).isSymbolicLink()).toBe(true)
      expect(fs.readdirSync(outside)).toEqual(left)
      nothingWritten()
    }

    const expectStrayWarning = () => {
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toMatch(/^\[history\] /)
      expect(warn.mock.calls[0].join(' ')).not.toContain(path.basename(root))
    }

    it('logo depois do mkdir', async () => {
      const mkdir = fsp.mkdir.bind(fsp)
      vi.spyOn(fsp, 'mkdir').mockImplementationOnce(async (...a) => {
        const made = await mkdir(...a)
        swap()
        return made
      })
      await expectRefused()
    })

    it('no beforeCommit', async () => {
      const create = vi.fn()
      disk.beforeNew = create
      restoreHooks.beforeCommit = swap
      await expectRefused()
      expect(create).not.toHaveBeenCalled()
    })

    it('depois da última conferência: o arquivo criado lá fora sai', async () => {
      fs.writeFileSync(path.join(outside, 'alheio.md'), V2)
      disk.beforeNew = swap
      await expectRefused(['alheio.md'])
    })

    it('já com o arquivo gravado: um que já estava lá fora, com os mesmos bytes, não se apaga', async () => {
      const theirs = path.join(outside, 'Gone.md')
      fs.writeFileSync(theirs, V2)
      const link = fsp.link.bind(fsp)
      vi.spyOn(fsp, 'link').mockImplementationOnce(async (...a) => {
        await link(...a)
        swap()
      })
      await expectRefused(['Gone.md'])
      expectStrayWarning()
    })

    it('o arquivo lá fora está preso, e outro toma o lugar dele: o outro fica, com um aviso', async () => {
      const theirs = path.join(outside, 'Gone.md')
      const busy = () => {
        fs.renameSync(theirs, path.join(outside, 'nosso.md'))
        fs.writeFileSync(theirs, 'de outra pessoa\n')
        throw Object.assign(new Error(theirs), { code: 'EBUSY' })
      }
      const [unlink, unlinkSync] = [fsp.unlink.bind(fsp), fs.unlinkSync.bind(fs)]
      let tries = 0
      const isIt = (p: unknown) => path.basename(String(p)) === 'Gone.md'
      vi.spyOn(fsp, 'unlink').mockImplementation(async p => (isIt(p) && tries++ === 0 ? busy() : unlink(p)))
      vi.spyOn(fs, 'unlinkSync').mockImplementation(p => (isIt(p) && tries++ === 0 ? busy() : unlinkSync(p)))
      disk.beforeNew = swap
      await expectRefused(['Gone.md', 'nosso.md'])
      expect(tries).toBe(1)
      expect(fs.readFileSync(theirs, 'utf8')).toBe('de outra pessoa\n')
      expectStrayWarning()
    })
  })

  it('banco preso: 503, sem criar nem a pasta', async () => {
    const other = new Database(historyFile(v.dir))
    try {
      other.exec('BEGIN IMMEDIATE')
      expect((await restore(id, DEEP)).status).toBe(503)
    } finally {
      other.close()
    }
    expect(v.exists('Old')).toBe(false)
  }, 20_000)

  it('caminho reusado com outra caixa: a apagada se vê, mas não se recupera por cima da viva', async ({ skip }) => {
    if (!fs.existsSync(path.join(v.dir, 'notes'))) skip('o disco diferencia caixa')
    v.write('Old/Sub/GONE.md', V3)
    const live = record(V3, undefined, 'Old/Sub/GONE')
    expect((await deleted()).json.notes.map((n: { path: string }) => n.path)).toEqual([DEEP])
    expect((await show(id, DEEP)).status).toBe(200)
    expect((await list(DEEP)).json).toMatchObject({ current: 'deleted', versions: [{}, { id }] })
    expect((await show(id, 'Old/Sub/GONE')).status).toBe(404)
    expect((await show(live, 'Old/Sub/GONE')).json.isCurrent).toBe(true)
    expect((await restore(id, DEEP)).json.code).toBe('exists')
    expect(bytes('Old/Sub/GONE.md')).toEqual(b(V3))
  })
})

describe('com operação de estrutura', () => {
  const BASE = 'Notes/My Base.base'
  let id: number
  beforeEach(async () => {
    v.write(BASE, 'filters:\n  and:\n    - file.inFolder("Notes")\n')
    await buildVault(v.vault, { dataRoot: path.join(root, 'data') })
    id = record(V2)
  })
  const start = () => startOperation(v.vault, BASE, { kind: 'create', key: 'mood', format: 'text' }, { confirmedLost: 0, username: 'ana' })
  async function pause() {
    opHooks.beforeNote = () => { throw new Error('queda simulada') }
    await start()
    await expect(operationDone('v')).rejects.toThrow('queda simulada')
    opHooks.beforeNote = () => {}
    forgetOpsState()
    agePending(root, 'v')
  }

  it('rodando: 429, sem ler o corpo nem gravar', async () => {
    let release!: () => void
    opHooks.beforeNote = () => new Promise<void>(r => { release = r })
    await start()
    const res = await post(null, { raw: '{' })
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('1')
    expect(bytes()).toEqual(b(V1))
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    release()
    await operationDone('v')
  })

  it('parada: 409, e a nota fica como está; ver e listar continuam', async () => {
    await pause()
    const before = [tree(v.dir), historyState()]
    const res = await restore(id)
    expect([res.status, res.json.code]).toEqual([409, 'pending'])
    expect([tree(v.dir), historyState()]).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
    expect((await list()).status).toBe(200)
    expect((await show(id)).status).toBe(200)
  })

  it('rodando noutro processo: 409 running', async () => {
    await pause()
    livePending(root, 'v')
    const res = await restore(id)
    expect([res.status, res.json.code]).toEqual([409, 'running'])
    expect(bytes()).toEqual(b(V1))
  })

  it('uma operação que ficou atrás na fila não recusa a restauração', async () => {
    let open!: () => void
    const held = withVaultLock('v', () => new Promise<void>(r => { open = r }))
    const restoring = restore(id)
    await vi.waitFor(async () => expect((await import('@/lib/vault-write')).waitingWrites('v')).toBe(1))
    const started = start()
    open()
    await held
    expect((await restoring).status).toBe(200)
    await started
    await operationDone('v')
    expect(contentsOf()).toContain(V2)
  })
})
