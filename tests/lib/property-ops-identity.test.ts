// A identidade da operação pendente: a pendência guarda um `id`, o estado o traz, e Continuar e
// Abandonar que nomeiam outra operação são recusados (`other-operation`) sem mudar nada.
import fs from 'fs'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RebuildResult } from '@/lib/rebuild'

const runRebuild = vi.fn<(...a: unknown[]) => Promise<RebuildResult>>(() => Promise.resolve({ ok: true, output: '' }))
vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (...a: unknown[]) => runRebuild(...a),
}))

import {
  OperationRefused,
  abandonOperation,
  continueOperation,
  getOperation,
  opHooks,
  operationDone,
  startOperation,
  type PropertyOp,
} from '@/lib/property-ops'
import { agePending, forgetOpsState, makeRoot, makeVault, note, tree, type TestVault } from './property-ops-fixture'

const BASE = 'Notes/My Base.base'
const ALL_LOST = { confirmedLost: 1_000_000 }
const CREATE: PropertyOp = { kind: 'create', key: 'prioridade', format: 'text' }

let root: string
let v: TestVault

beforeEach(() => {
  forgetOpsState()
  runRebuild.mockClear()
  root = makeRoot()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  v = makeVault(root, 'v')
  v.write(BASE, 'filters:\n  and:\n    - file.inFolder("Games")\nviews:\n  - type: table\n    name: Tabela\n')
  v.write('.obsidian/types.json', `${JSON.stringify({ types: { rating: 'number' } }, null, 2)}\n`)
  for (let i = 1; i <= 4; i++) v.write(`Games/N${i}.md`, note(`status: todo\nrating: ${i}\n`))
})

afterEach(() => {
  opHooks.beforeNote = () => {}
  vi.restoreAllMocks()
  forgetOpsState()
  fs.rmSync(root, { recursive: true, force: true })
})

const pendingPath = () => path.join(root, 'data', 'v', 'pending-operation.json')
const readJson = (): Record<string, unknown> => JSON.parse(fs.readFileSync(pendingPath(), 'utf8'))

/** Começa uma operação e a deixa parada na 3ª nota, como depois de uma queda; devolve o `id` dela. */
async function interrupted(op: PropertyOp = CREATE): Promise<string> {
  let n = 0
  opHooks.beforeNote = () => {
    if (++n === 3) throw new Error('queda simulada')
  }
  await startOperation(v.vault, BASE, op, { confirmedLost: 0, username: 'ana' })
  await expect(operationDone('v')).rejects.toThrow('queda simulada')
  opHooks.beforeNote = () => {}
  forgetOpsState()
  agePending(root, 'v')
  runRebuild.mockClear()
  vi.mocked(console.log).mockClear()
  return readJson().id as string
}

async function refusedAndUntouched(act: () => Promise<unknown>, id: string): Promise<void> {
  const bytes = fs.readFileSync(pendingPath(), 'utf8')
  const before = tree(v.dir)
  await expect(act()).rejects.toSatisfy(e => e instanceof OperationRefused && e.code === 'other-operation')
  expect(fs.readFileSync(pendingPath(), 'utf8')).toBe(bytes)
  expect(tree(v.dir)).toEqual(before)
  expect(fs.existsSync(path.join(root, 'data', 'v', 'pending-operation.claim'))).toBe(false)
  expect(runRebuild).not.toHaveBeenCalled()
  expect(vi.mocked(console.log).mock.calls.some(c => String(c[0]).includes('[properties]'))).toBe(false)
  expect(getOperation('v')).toMatchObject({ state: 'incomplete', id })
}

describe('identidade da operação pendente', () => {
  it('o início grava um id na pendência, e o estado o traz em todo estado', async () => {
    const id = await interrupted()
    expect(typeof id).toBe('string')
    expect(id.length).toBeGreaterThan(0)
    expect(getOperation('v').id).toBe(id)
    await continueOperation(v.vault, ALL_LOST)
    const done = await operationDone('v')
    expect(done.state).toBe('done')
    expect(done.id).toBe(id)

    await startOperation(v.vault, BASE, { kind: 'create', key: 'outra', format: 'text' }, { confirmedLost: 0, username: 'ana' })
    const second = await operationDone('v')
    expect(second.id).toEqual(expect.any(String))
    expect(second.id).not.toBe(id)
  })

  it('Continuar com o id de outra operação: other-operation, e nada muda', async () => {
    const id = await interrupted()
    await refusedAndUntouched(() => continueOperation(v.vault, { ...ALL_LOST, id: 'outro' }), id)
  })

  it('Abandonar com o id de outra operação: other-operation, e nada muda', async () => {
    const id = await interrupted()
    await refusedAndUntouched(() => abandonOperation(v.vault, { id: 'outro' }), id)
  })

  it('com o id certo, Continuar e Abandonar seguem', async () => {
    const id = await interrupted()
    await continueOperation(v.vault, { ...ALL_LOST, id })
    expect((await operationDone('v')).state).toBe('done')
    expect(fs.existsSync(pendingPath())).toBe(false)

    const id2 = await interrupted({ kind: 'create', key: 'outra', format: 'text' })
    await abandonOperation(v.vault, { id: id2 })
    expect(fs.existsSync(pendingPath())).toBe(false)
  })

  it('pendência antiga, sem id: id null continua e abandona; um id em texto é recusado', async () => {
    await interrupted()
    const old = readJson()
    delete old.id
    fs.writeFileSync(pendingPath(), JSON.stringify(old, null, 2))
    await expect(continueOperation(v.vault, { ...ALL_LOST, id: 'x' })).rejects.toMatchObject({ code: 'other-operation' })
    await continueOperation(v.vault, { ...ALL_LOST, id: null })
    expect((await operationDone('v')).state).toBe('done')

    await interrupted({ kind: 'create', key: 'outra', format: 'text' })
    const old2 = readJson()
    delete old2.id
    fs.writeFileSync(pendingPath(), JSON.stringify(old2, null, 2))
    await abandonOperation(v.vault, { id: null })
    expect(fs.existsSync(pendingPath())).toBe(false)
  })

  it('pendência com id e pedido com null: recusado', async () => {
    await interrupted()
    await expect(abandonOperation(v.vault, { id: null })).rejects.toMatchObject({ code: 'other-operation' })
    expect(fs.existsSync(pendingPath())).toBe(true)
  })

  it('pendência ilegível: com um id em texto é recusada e fica; com null, Abandonar a apaga', async () => {
    await interrupted()
    fs.writeFileSync(pendingPath(), '{')
    await expect(abandonOperation(v.vault, { id: 'x' })).rejects.toMatchObject({ code: 'other-operation' })
    expect(fs.readFileSync(pendingPath(), 'utf8')).toBe('{')
    await abandonOperation(v.vault, { id: null })
    expect(fs.existsSync(pendingPath())).toBe(false)
  })

  it('sem id (o script): não confere', async () => {
    await interrupted()
    await abandonOperation(v.vault, {})
    expect(fs.existsSync(pendingPath())).toBe(false)
  })

  it('dois Duplicar seguidos da mesma chave terminam com estados diferentes (o id)', async () => {
    const dup: PropertyOp = { kind: 'duplicate', key: 'rating' }
    await startOperation(v.vault, BASE, dup, { confirmedLost: 0, username: 'ana' })
    const s1 = await operationDone('v')
    await startOperation(v.vault, BASE, dup, { confirmedLost: 0, username: 'ana' })
    const s2 = await operationDone('v')
    expect(JSON.stringify(s1)).not.toBe(JSON.stringify(s2))
    expect(s1.id).not.toBe(s2.id)
  })
})
