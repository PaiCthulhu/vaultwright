// As rotas das operações de estrutura (`app/api/vault/[slug]/property-ops/**`): sessão, corpo,
// flag `manageProperties`, mapa das recusas do motor para status HTTP e a linha de log.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import { NextRequest } from 'next/server'
import type { RebuildResult } from '@/lib/rebuild'
import { forgetOpsState, makeRoot, makeVault, note, removeRoot, tree, type TestVault } from '../lib/property-ops-fixture'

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
    if (t === 'eve') return { userId: 5, username: 'eve', isAdmin: false }
    if (t === 'apagado') return { userId: 99, username: 'ana', isAdmin: true }
    return null
  },
}))
const HOSTILE = 'eve"\n[properties] falso'
const USERS: Record<number, { id: number; username: string; is_admin: number }> = {
  1: { id: 1, username: 'root', is_admin: 1 },
  2: { id: 2, username: 'ana', is_admin: 0 },
  3: { id: 3, username: 'bia', is_admin: 0 },
  4: { id: 4, username: 'caio', is_admin: 0 },
  5: { id: 5, username: HOSTILE, is_admin: 0 },
}
vi.mock('@/lib/db', () => ({
  dbGetUserById: (id: number) => USERS[id],
  dbUserHasVaultAccess: (userId: number, slug: string) => slug === 'v' && [2, 3, 5].includes(userId),
  dbGetUserVaultLevel: (userId: number, slug: string) =>
    slug !== 'v' ? null : userId === 2 || userId === 5 ? 'editor' : userId === 3 ? 'reader' : null,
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

import { GET as getState, POST as start } from '@/app/api/vault/[slug]/property-ops/route'
import { POST as preview } from '@/app/api/vault/[slug]/property-ops/preview/route'
import { POST as resume } from '@/app/api/vault/[slug]/property-ops/resume/route'
import { HistoryUnavailable } from '@/lib/history-store'
import { OperationRefused, opHooks, operationDone } from '@/lib/property-ops'
import { opsErrorResponse } from '@/lib/property-ops-api'
import { main as script } from '@/scripts/properties'
import { resetWriteLimit } from '@/lib/write-limit'

const BASE = 'Notes/My Base.base'
const MY_BASE = 'filters:\n  and:\n    - file.inFolder("Games")\n'

let root: string

beforeEach(() => {
  forgetOpsState()
  resetWriteLimit()
  runRebuild.mockClear()
  root = makeRoot()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  v = makeVault(root, 'v')
  v.write(BASE, MY_BASE)
  v.write('.obsidian/types.json', '{"types":{"rating":"number"}}')
  for (let i = 1; i <= 4; i++) v.write(`Games/N${i}.md`, note(`status: todo\nrating: ${i}\n`))
  mockToken = 'ana'
})

afterEach(async () => {
  opHooks.beforeNote = () => {}
  await operationDone('v').catch(() => {})
  vi.restoreAllMocks()
  forgetOpsState()
  removeRoot(root)
})

type Handler = (req: NextRequest, ctx: { params: Promise<{ slug: string }> }) => Promise<Response>

async function call(
  handler: Handler, method: 'GET' | 'POST', body?: unknown,
  opts: { slug?: string; headers?: Record<string, string>; raw?: string } = {},
) {
  const slug = opts.slug ?? 'v'
  const req = new NextRequest(`http://localhost/api/vault/${slug}/property-ops`, {
    method,
    ...(method === 'GET' ? {} : {
      headers: opts.headers ?? { 'content-type': 'application/json' },
      body: opts.raw ?? JSON.stringify(body),
    }),
  })
  const res = await handler(req, { params: Promise.resolve({ slug }) })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, json: (await res.json()) as any, headers: res.headers }
}

const logs = () =>
  vi.mocked(console.log).mock.calls.map(c => c[0]).filter(m => typeof m === 'string' && m.startsWith('[properties]'))
const vaultFiles = () => tree(v.dir)
const CREATE = { kind: 'create', key: 'mood', format: 'text' }

describe('quem pode', () => {
  it.each([
    ['sem sessão', undefined, 'v', 401],
    ['token inválido', 'lixo', 'v', 401],
    ['usuário apagado com token ainda válido', 'apagado', 'v', 401],
    ['sem acesso ao vault', 'sem-acesso', 'v', 403],
    ['vault que não existe (admin)', 'admin', 'x', 404],
    ['leitora', 'bia', 'v', 403],
  ])('%s: recusa em toda rota, sem gravar nada', async (_, token, slug, status) => {
    mockToken = token
    const before = vaultFiles()
    expect((await call(getState, 'GET', undefined, { slug })).status).toBe(status)
    expect((await call(preview, 'POST', { base: BASE, op: CREATE }, { slug })).status).toBe(status)
    expect((await call(start, 'POST', { base: BASE, op: CREATE, confirmedLost: 0 }, { slug })).status).toBe(status)
    expect((await call(resume, 'POST', { action: 'abandon', id: null }, { slug })).status).toBe(status)
    expect(vaultFiles()).toEqual(before)
    expect(logs()).toEqual([])
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('a sessão vem antes do corpo: sem sessão e corpo ruim é 401', async () => {
    mockToken = undefined
    expect((await call(start, 'POST', undefined, { raw: '{' })).status).toBe(401)
  })

  it('manageProperties desligado: 403 em toda rota, leitura do estado inclusive', async () => {
    v.vault.manageProperties = undefined
    const before = vaultFiles()
    for (const r of [
      await call(getState, 'GET'),
      await call(preview, 'POST', { base: BASE, op: CREATE }),
      await call(start, 'POST', { base: BASE, op: CREATE, confirmedLost: 0 }),
      await call(resume, 'POST', { action: 'continue', confirmedLost: 0, id: null }),
    ]) {
      expect(r.status).toBe(403)
      expect(r.json.error).toBe('A gestão de propriedades está desligada neste vault')
    }
    expect(vaultFiles()).toEqual(before)
  })

  it('a flag vem antes do corpo: corpo ruim com a flag desligada é 403', async () => {
    v.vault.manageProperties = false
    expect((await call(start, 'POST', undefined, { raw: '{' })).status).toBe(403)
  })
})

describe('corpo', () => {
  it('415, 413 e 400 como a API de propriedade', async () => {
    expect((await call(start, 'POST', undefined, { headers: { 'content-type': 'text/plain' }, raw: '{}' })).status).toBe(415)
    expect((await call(start, 'POST', undefined, { raw: JSON.stringify({ x: 'a'.repeat(200_000) }) })).status).toBe(413)
    expect((await call(start, 'POST', undefined, { raw: '{' })).status).toBe(400)
    expect((await call(start, 'POST', undefined, { raw: '[]' })).status).toBe(400)
  })

  it.each([
    ['sem base', { op: CREATE, confirmedLost: 0 }],
    ['base vazia', { base: '', op: CREATE, confirmedLost: 0 }],
    ['base não texto', { base: 3, op: CREATE, confirmedLost: 0 }],
    ['sem op', { base: BASE, confirmedLost: 0 }],
    ['op não objeto', { base: BASE, op: 'create', confirmedLost: 0 }],
    ['kind desconhecido', { base: BASE, op: { kind: 'explode', key: 'x' }, confirmedLost: 0 }],
    ['rename-option sem to', { base: BASE, op: { kind: 'rename-option', key: 'status', option: 'todo' }, confirmedLost: 0 }],
    ['delete-option com to', { base: BASE, op: { kind: 'delete-option', key: 'status', option: 'todo', to: 'x' }, confirmedLost: 0 }],
    ['delete-option sem option', { base: BASE, op: { kind: 'delete-option', key: 'status' }, confirmedLost: 0 }],
    ['option não texto', { base: BASE, op: { kind: 'delete-option', key: 'status', option: 1 }, confirmedLost: 0 }],
    ['option só espaços', { base: BASE, op: { kind: 'delete-option', key: 'status', option: '   ' }, confirmedLost: 0 }],
    ['option com quebra de linha', { base: BASE, op: { kind: 'delete-option', key: 'status', option: 'a\nb' }, confirmedLost: 0 }],
    ['option longa demais', { base: BASE, op: { kind: 'delete-option', key: 'status', option: 'o'.repeat(10_001) }, confirmedLost: 0 }],
    ['nome novo da opção vazio', { base: BASE, op: { kind: 'rename-option', key: 'status', option: 'todo', to: '' }, confirmedLost: 0 }],
    ['nome novo da opção com quebra de linha', { base: BASE, op: { kind: 'rename-option', key: 'status', option: 'todo', to: 'a\rb' }, confirmedLost: 0 }],
    ['campo a mais', { base: BASE, op: { ...CREATE, extra: 1 }, confirmedLost: 0 }],
    ['to num delete', { base: BASE, op: { kind: 'delete', key: 'status', to: 'x' }, confirmedLost: 0 }],
    ['key não texto', { base: BASE, op: { kind: 'delete', key: 5 }, confirmedLost: 0 }],
    ['key vazia', { base: BASE, op: { kind: 'delete', key: '' }, confirmedLost: 0 }],
    ['key longa demais', { base: BASE, op: { kind: 'delete', key: 'k'.repeat(1001) }, confirmedLost: 0 }],
    ['to não texto', { base: BASE, op: { kind: 'rename', key: 'status', to: null }, confirmedLost: 0 }],
    ['formato desconhecido', { base: BASE, op: { kind: 'create', key: 'mood', format: 'rollup' }, confirmedLost: 0 }],
    ['relação sem relation', { base: BASE, op: { kind: 'retype', key: 'status', format: 'relation' }, confirmedLost: 0 }],
    ['relation noutro formato', { base: BASE, op: { ...CREATE, relation: { target: 'Games' } }, confirmedLost: 0 }],
    ['relation num delete', { base: BASE, op: { kind: 'delete', key: 'status', relation: { target: 'Games' } }, confirmedLost: 0 }],
    ['alvo inválido', { base: BASE, op: { kind: 'create', key: 'mood', format: 'relation', relation: { target: '../x' } }, confirmedLost: 0 }],
    ['limite diferente de 1', { base: BASE, op: { kind: 'create', key: 'mood', format: 'relation', relation: { target: 'Games', limit: 2 } }, confirmedLost: 0 }],
    ['campo a mais em relation', { base: BASE, op: { kind: 'create', key: 'mood', format: 'relation', relation: { target: 'Games', x: 1 } }, confirmedLost: 0 }],
    ['create sem formato', { base: BASE, op: { kind: 'create', key: 'mood' }, confirmedLost: 0 }],
    ['sem confirmedLost', { base: BASE, op: CREATE }],
    ['confirmedLost negativo', { base: BASE, op: CREATE, confirmedLost: -1 }],
    ['confirmedLost fracionário', { base: BASE, op: CREATE, confirmedLost: 1.5 }],
    ['confirmedLost texto', { base: BASE, op: CREATE, confirmedLost: '0' }],
    ['campo a mais no corpo', { base: BASE, op: CREATE, confirmedLost: 0, force: true }],
  ])('início com %s: 400 sem gravar', async (_, body) => {
    const before = vaultFiles()
    const r = await call(start, 'POST', body)
    expect(r.status).toBe(400)
    expect(typeof r.json.error).toBe('string')
    expect(vaultFiles()).toEqual(before)
    expect(fs.existsSync(path.join(root, 'data', 'v', 'pending-operation.json'))).toBe(false)
  })

  it('opções: renomear e excluir passam pela rota (prévia, início, log com a opção, recusa com o texto da opção)', async () => {
    v.write('.vaultwright/properties.json', JSON.stringify({ version: 1, properties: { status: { select: ['todo', 'done'] } } }))
    const op = { kind: 'rename-option', key: 'status', option: 'todo', to: ' pending ' }
    const p = await call(preview, 'POST', { base: BASE, op })
    expect(p.status).toBe(200)
    expect(p.json).toMatchObject({ total: 4, changed: 4, lost: 0, failing: 0 })
    expect((await call(start, 'POST', { base: BASE, op, confirmedLost: 0 })).status).toBe(202)
    expect(await operationDone('v')).toMatchObject({ state: 'done', written: 4 })
    expect(v.read('Games/N1.md')).toContain('status: "pending"')
    expect(logs().some(l => l.includes('rename-option "status" "todo" "pending" 4/4 falhas 0'))).toBe(true)
    const refused = await call(start, 'POST', { base: BASE, op: { ...op, option: 'pending', to: 'done' }, confirmedLost: 0 })
    expect(refused.status).toBe(422)
    expect(refused.json).toMatchObject({ code: 'exists', error: 'Já existe uma opção com esse nome nesta propriedade' })
    const del = await call(preview, 'POST', { base: BASE, op: { kind: 'delete-option', key: 'status', option: 'pending' } })
    expect(del.json).toMatchObject({ changed: 4, lost: 4 })
    const lost = await call(start, 'POST', { base: BASE, op: { kind: 'delete-option', key: 'status', option: 'pending' }, confirmedLost: 0 })
    expect(lost.status).toBe(409)
    expect(lost.json.code).toBe('lost')
  })

  it('prévia com op inválida ou campo a mais: 400', async () => {
    expect((await call(preview, 'POST', { base: BASE, op: { kind: 'explode' } })).status).toBe(400)
    expect((await call(preview, 'POST', { base: BASE, op: CREATE, confirmedLost: 0 })).status).toBe(400)
    expect((await call(preview, 'POST', { resume: true, base: BASE })).status).toBe(400)
    expect((await call(preview, 'POST', { resume: 'sim' })).status).toBe(400)
  })

  it('retomada só com action continue ou abandon', async () => {
    expect((await call(resume, 'POST', {})).status).toBe(400)
    expect((await call(resume, 'POST', { action: 'cancel' })).status).toBe(400)
    expect((await call(resume, 'POST', { action: 'continue', confirmedLost: 0, id: null, extra: 1 })).status).toBe(400)
  })

  it('retomada sem id, ou com id de outro tipo: 400', async () => {
    for (const body of [
      { action: 'abandon' },
      { action: 'abandon', id: 1 },
      { action: 'continue', confirmedLost: 0 },
      { action: 'continue', confirmedLost: 0, id: {} },
    ]) {
      expect((await call(resume, 'POST', body)).status).toBe(400)
    }
  })

  it('Continuar pede a perda confirmada, inteiro >= 0; Abandonar não a leva', async () => {
    for (const body of [
      { action: 'continue', id: null },
      { action: 'continue', confirmedLost: -1, id: null },
      { action: 'continue', confirmedLost: 1.5, id: null },
      { action: 'continue', confirmedLost: '0', id: null },
      { action: 'continue', confirmedLost: null, id: null },
      { action: 'abandon', confirmedLost: 0, id: null },
    ]) {
      expect((await call(resume, 'POST', body)).status).toBe(400)
    }
  })
})

describe('prévia e início', () => {
  it('estado sem operação: idle, sem cache', async () => {
    const r = await call(getState, 'GET')
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ state: 'idle', done: 0, written: 0, total: 0, failures: [] })
    expect(r.headers.get('cache-control')).toBe('no-store')
  })

  it('prévia: 200 com as contagens, sem gravar nem logar', async () => {
    const before = vaultFiles()
    const r = await call(preview, 'POST', { base: BASE, op: { kind: 'delete', key: 'rating' } })
    expect(r.status).toBe(200)
    expect(r.headers.get('cache-control')).toBe('no-store')
    expect(r.json).toMatchObject({ total: 4, changed: 4, lost: 4, outside: 0 })
    expect(r.json.refusal).toBeUndefined()
    expect(vaultFiles()).toEqual(before)
    expect(logs()).toEqual([])
  })

  it('prévia de operação recusada: 200 com a recusa dentro', async () => {
    const r = await call(preview, 'POST', { base: BASE, op: { kind: 'create', key: 'rating', format: 'text' } })
    expect(r.status).toBe(200)
    expect(r.json.refusal).toMatchObject({ code: 'exists' })
  })

  it('base que não existe: 404', async () => {
    expect((await call(preview, 'POST', { base: 'Notes/Nope.base', op: CREATE })).status).toBe(404)
    expect((await call(start, 'POST', { base: 'Notes/Nope.base', op: CREATE, confirmedLost: 0 })).status).toBe(404)
  })

  it('recusa do motor no início: 422 com code e detail, sem gravar', async () => {
    const before = vaultFiles()
    const r = await call(start, 'POST', { base: BASE, op: { kind: 'create', key: 'rating', format: 'text' }, confirmedLost: 0 })
    expect(r.status).toBe(422)
    expect(r.json.code).toBe('exists')
    expect(typeof r.json.error).toBe('string')
    expect(vaultFiles()).toEqual(before)
    expect(logs()).toEqual([])
  })

  it('perda maior que a confirmada: 409 com a prévia nova', async () => {
    const r = await call(start, 'POST', { base: BASE, op: { kind: 'delete', key: 'rating' }, confirmedLost: 1 })
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('lost')
    expect(r.json.preview).toMatchObject({ lost: 4 })
  })

  it('início: 202 com o estado; acaba gravando e logando uma linha com o nome escapado', async () => {
    mockToken = 'eve'
    const r = await call(start, 'POST', { base: BASE, op: CREATE, confirmedLost: 0 })
    expect(r.status).toBe(202)
    expect(r.headers.get('cache-control')).toBe('no-store')
    expect(r.json).toMatchObject({ state: 'running', base: BASE, op: CREATE, total: 4 })
    const end = await operationDone('v')
    expect(end.state).toBe('done')
    expect(v.read('Games/N1.md')).toContain('mood:')
    const lines = logs()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toBe(`[properties] op "eve\\"\\n[properties] falso" "v" "${BASE}" create "mood" "text" 4/4 falhas 0`)
    expect(runRebuild).toHaveBeenCalledTimes(1)
    const after = await call(getState, 'GET')
    expect(after.json).toMatchObject({ state: 'done', done: 4, total: 4 })
  })

  it('segundo início com a primeira rodando: 409, e a primeira segue', async () => {
    let release!: () => void
    const gate = new Promise<void>(res => { release = res })
    opHooks.beforeNote = () => gate
    const first = await call(start, 'POST', { base: BASE, op: CREATE, confirmedLost: 0 })
    expect(first.status).toBe(202)
    const second = await call(start, 'POST', { base: BASE, op: { kind: 'delete', key: 'status' }, confirmedLost: 4 })
    expect(second.status).toBe(409)
    expect(second.json.code).toBe('running')
    const during = await call(getState, 'GET')
    expect(during.json.state).toBe('running')
    release()
    expect((await operationDone('v')).state).toBe('done')
    expect(v.read('Games/N1.md')).toContain('status: todo')
  })
})

describe('retomada', () => {
  it('sem operação pendente: Continuar, Abandonar e a prévia do que falta são 404', async () => {
    const c = await call(resume, 'POST', { action: 'continue', confirmedLost: 0, id: null })
    const a = await call(resume, 'POST', { action: 'abandon', id: null })
    expect([c.status, a.status]).toEqual([404, 404])
    // O código distingue este 404 do vault que não existe: a faixa mostra o aviso de que a operação sumiu.
    expect([c.json.code, a.json.code]).toEqual(['no-pending', 'no-pending'])
    const pv = await call(preview, 'POST', { resume: true })
    expect([pv.status, pv.json.code]).toEqual([404, 'no-pending'])
    expect(logs()).toEqual([])
  })

  async function interrupted(op: Record<string, unknown> = CREATE, confirmedLost = 0) {
    let n = 0
    opHooks.beforeNote = () => {
      if (++n === 3) throw new Error('queda simulada')
    }
    await call(start, 'POST', { base: BASE, op, confirmedLost })
    await expect(operationDone('v')).rejects.toThrow('queda simulada')
    opHooks.beforeNote = () => {}
    forgetOpsState()
    const file = path.join(root, 'data', 'v', 'pending-operation.json')
    const p = JSON.parse(fs.readFileSync(file, 'utf8'))
    p.stamp -= 31_000
    fs.writeFileSync(file, JSON.stringify(p))
    vi.mocked(console.log).mockClear()
    runRebuild.mockClear()
  }

  it('pendência que o script deixou com falhas: o servidor a lê parada na hora, sem recusa, e Continua', async () => {
    v.write('Games/N3.md', note('status: todo\nrating: &r 3\n'))
    expect(await script(['delete', '--vault', 'v', '--base', BASE, '--key', 'rating', '--yes'], () => {})).toBe(1)
    // O servidor é outro processo.
    forgetOpsState()
    const st = (await call(getState, 'GET')).json
    expect(st).toMatchObject({ state: 'incomplete', failures: [{ path: 'Games/N3' }] })
    const pv = await call(preview, 'POST', { resume: true })
    expect(pv.status).toBe(200)
    expect(pv.json.refusal).toBeUndefined()
    v.write('Games/N3.md', note('status: todo\nrating: 3\n'))
    expect((await call(resume, 'POST', { action: 'continue', confirmedLost: 1, id: st.id ?? null })).status).toBe(202)
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('Games/N3.md')).toBe(note('status: todo\n'))
  })

  it('parada: estado incomplete, prévia do que falta, Continuar 202 e loga quem pediu', async () => {
    await interrupted()
    const st = (await call(getState, 'GET')).json
    expect(st.state).toBe('incomplete')
    const pv = await call(preview, 'POST', { resume: true })
    expect(pv.status).toBe(200)
    expect(pv.json.changed).toBeGreaterThan(0)
    mockToken = 'eve'
    const r = await call(resume, 'POST', { action: 'continue', confirmedLost: pv.json.lost, id: st.id })
    expect(r.status).toBe(202)
    expect(r.json.state).toBe('running')
    expect((await operationDone('v')).state).toBe('done')
    for (let i = 1; i <= 4; i++) expect(v.read(`Games/N${i}.md`)).toContain('mood:')
    expect(logs()).toEqual([expect.stringMatching(/^\[properties\] continue "eve\\"\\n\[properties\] falso" "v" /)])
  })

  it('parada: Continuar com perda maior que a confirmada é 409 lost com a prévia nova, sem gravar', async () => {
    await interrupted({ kind: 'delete', key: 'status' }, 4)
    const pending = fs.readFileSync(path.join(root, 'data', 'v', 'pending-operation.json'))
    const before = vaultFiles()
    const { id } = (await call(getState, 'GET')).json
    const r = await call(resume, 'POST', { action: 'continue', confirmedLost: 1, id })
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('lost')
    expect(r.json.preview).toMatchObject({ total: 2, changed: 2, lost: 2 })
    expect(vaultFiles()).toEqual(before)
    expect(fs.readFileSync(path.join(root, 'data', 'v', 'pending-operation.json'))).toEqual(pending)
    expect((await call(getState, 'GET')).json.state).toBe('incomplete')
    expect(logs()).toEqual([])
  })

  it('parada: Abandonar 200 com o resultado', async () => {
    await interrupted()
    const { id } = (await call(getState, 'GET')).json
    const r = await call(resume, 'POST', { action: 'abandon', id })
    expect(r.status).toBe(200)
    expect(r.json.state).toBe('done')
    expect(logs()).toEqual([expect.stringMatching(/^\[properties\] abandon "ana" "v" /)])
    expect(fs.existsSync(path.join(root, 'data', 'v', 'pending-operation.json'))).toBe(false)
  })

  it('o estado traz o id da operação parada', async () => {
    await interrupted()
    const { json } = await call(getState, 'GET')
    expect(typeof json.id).toBe('string')
    const pending = JSON.parse(fs.readFileSync(path.join(root, 'data', 'v', 'pending-operation.json'), 'utf8'))
    expect(json.id).toBe(pending.id)
  })

  it('Continuar e Abandonar com o id de outra operação: 409 other-operation, sem tocar em nada', async () => {
    await interrupted()
    const file = path.join(root, 'data', 'v', 'pending-operation.json')
    const pending = fs.readFileSync(file)
    const before = vaultFiles()
    const { id } = (await call(getState, 'GET')).json
    for (const body of [
      { action: 'continue', confirmedLost: 0, id: 'outra-operacao' },
      { action: 'abandon', id: 'outra-operacao' },
      { action: 'abandon', id: null },
    ]) {
      const r = await call(resume, 'POST', body)
      expect(r.status).toBe(409)
      expect(r.json.code).toBe('other-operation')
    }
    expect(fs.readFileSync(file)).toEqual(pending)
    expect(vaultFiles()).toEqual(before)
    expect(logs()).toEqual([])
    expect(runRebuild).not.toHaveBeenCalled()
    const after = (await call(getState, 'GET')).json
    expect(after.state).toBe('incomplete')
    expect(after.id).toBe(id)
  })

  it('pendência de antes do id: a faixa manda null e Continua; e Abandona', async () => {
    const file = path.join(root, 'data', 'v', 'pending-operation.json')
    const dropId = () => {
      const p = JSON.parse(fs.readFileSync(file, 'utf8'))
      delete p.id
      fs.writeFileSync(file, JSON.stringify(p))
      forgetOpsState()
    }
    await interrupted()
    dropId()
    expect((await call(getState, 'GET')).json.id).toBeUndefined()
    const c = await call(resume, 'POST', { action: 'continue', confirmedLost: 0, id: null })
    expect(c.status).toBe(202)
    expect((await operationDone('v')).state).toBe('done')
    await interrupted({ kind: 'delete', key: 'status' }, 4)
    dropId()
    const a = await call(resume, 'POST', { action: 'abandon', id: null })
    expect(a.status).toBe(200)
  })

  it('parada: novo início é 409 pending', async () => {
    await interrupted()
    const r = await call(start, 'POST', { base: BASE, op: { kind: 'delete', key: 'status' }, confirmedLost: 4 })
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('pending')
  })
})

describe('erros do desfazer', () => {
  it('operação que não se desfaz agora: 409; sem o histórico: 503, sem a causa no log', async () => {
    for (const code of ['not-undoable', 'not-latest'] as const) {
      const res = opsErrorResponse(new OperationRefused(code), 'v')
      expect([res.status, (await res.json()).code]).toEqual([409, code])
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const res = opsErrorResponse(new HistoryUnavailable(new Error('caminho secreto')), 'v')
    expect([res.status, (await res.json()).code]).toEqual([503, 'unavailable'])
    expect(warn.mock.calls.flat().join()).toMatch(/^\[history\]/)
    expect(warn.mock.calls.flat().join()).not.toContain('secreto')
    warn.mockRestore()
  })
})

describe('limite de escrita', () => {
  async function drain() {
    for (let i = 0; i < 30; i++) expect((await call(start, 'POST', {})).status).toBe(400)
  }
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now()) // sem reposição de fichas durante o teste
  })

  it('a 31ª requisição seguida é 429 com Retry-After, em toda rota de escrita, e nada vai ao disco', async () => {
    await drain()
    const before = vaultFiles()
    for (const [handler, body] of [
      [start, { base: BASE, op: CREATE, confirmedLost: 0 }],
      [preview, { base: BASE, op: CREATE }],
      [resume, { action: 'abandon', id: null }],
    ] as const) {
      const res = await call(handler, 'POST', body)
      expect(res.status).toBe(429)
      expect(res.headers.get('Retry-After')).toBe('1')
      expect(res.headers.get('Cache-Control')).toBe('no-store')
      expect(res.json.retryAfterMs).toBeGreaterThan(0)
    }
    expect(vaultFiles()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('a checagem vem antes do corpo: Content-Type errado com o balde vazio é 429, não 415', async () => {
    await drain()
    const res = await call(start, 'POST', undefined, { headers: { 'content-type': 'text/plain' }, raw: '{}' })
    expect(res.status).toBe(429)
  })

  it.each([['preview', preview], ['resume', resume]] as const)(
    '%s: a checagem vem antes do corpo, Content-Type errado com o balde vazio é 429, não 415',
    async (_, handler) => {
      await drain()
      const res = await call(handler, 'POST', undefined, { headers: { 'content-type': 'text/plain' }, raw: '{}' })
      expect(res.status).toBe(429)
    },
  )

  it('sem sessão é 401 e não consome ficha', async () => {
    mockToken = undefined
    for (let i = 0; i < 5; i++) expect((await call(start, 'POST', {})).status).toBe(401)
    mockToken = 'ana'
    await drain()
    expect((await call(start, 'POST', {})).status).toBe(429)
  })

  it('o GET do estado não passa pelo limite: com o balde vazio segue 200', async () => {
    await drain()
    expect((await call(getState, 'GET')).status).toBe(200)
  })
})
