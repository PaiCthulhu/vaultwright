import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  STALE_AFTER_MS,
  UNDO_PLAN,
  claimPending,
  createPending,
  isStale,
  pendingFile,
  readPending,
  readPendingSync,
  removePending,
  writePending,
  type PendingOperation,
} from '@/lib/property-pending'

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-'))
  vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

const sample = (over: Partial<PendingOperation> = {}): PendingOperation => ({
  version: 1,
  base: 'Notes/My Base.base',
  op: { kind: 'delete', key: 'x' },
  plan: { kind: 'delete', key: 'x' },
  username: 'ana',
  notes: ['A', 'B'],
  remaining: ['B'],
  failures: [{ path: 'A', reason: 'r' }],
  written: [],
  configDone: false,
  owner: 'eu',
  stamp: Date.now(),
  startedAt: Date.now(),
  ...over,
})

describe('pendência', () => {
  it('a falha aceita a forma antiga (texto) e a nova (código com detail); detail que não é texto é malformada', async () => {
    const failures = [{ path: 'A', reason: 'Texto antigo' }, { path: 'B', reason: 'note-unreadable', detail: 'EIO' }]
    await createPending('v', sample({ failures }))
    const r = await readPending('v')
    expect(r.kind === 'ok' && r.pending.failures).toEqual(failures)
    const file = pendingFile('v')
    const bad = JSON.parse(fs.readFileSync(file, 'utf8'))
    bad.failures = [{ path: 'B', reason: 'x', detail: 3 }]
    fs.writeFileSync(file, JSON.stringify(bad))
    expect(await readPending('v')).toEqual({ kind: 'malformed' })
  })

  it('fica em data/<slug>/ e nasce com criação exclusiva', async () => {
    expect(pendingFile('test-vault')).toBe(path.join(root, 'data', 'test-vault', 'pending-operation.json'))
    expect(await createPending('test-vault', sample())).toBe(true)
    expect(await createPending('test-vault', sample({ owner: 'outro' }))).toBe(false)
    const r = await readPending('test-vault')
    expect(r.kind === 'ok' && r.pending.owner).toBe('eu')
  })

  it('a nota em curso e o preparo: opcionais, e conferidos', async () => {
    const file = pendingFile('v')
    const writing = [{ path: 'B', value: ['x'] }, { path: 'C', value: null }]
    await createPending('v', sample({ writing, preparing: true, id: 'abc' }))
    const r = await readPending('v')
    expect(r.kind === 'ok' && r.pending).toMatchObject({ writing, preparing: true, id: 'abc' })
    for (const bad of [{ writing: 'B' }, { writing: [{ path: 1, value: 'x' }] }, { writing: [{ path: 'B' }] }, { preparing: 'sim' }, { preparing: false }, { id: 1 }, { id: null }]) {
      fs.writeFileSync(file, JSON.stringify({ ...sample(), ...bad }))
      expect([bad, readPendingSync('v').kind]).toEqual([bad, 'malformed'])
    }
  })

  it('o id da conta: opcional, e só texto', async () => {
    await createPending('v', sample({ userUid: 'uid-ana' }))
    const r = await readPending('v')
    expect(r.kind === 'ok' && r.pending.userUid).toBe('uid-ana')
    fs.writeFileSync(pendingFile('v'), JSON.stringify(sample()))
    expect((await readPending('v')).kind).toBe('ok')
    for (const userUid of [1, null, ['x'], {}]) {
      fs.writeFileSync(pendingFile('v'), JSON.stringify({ ...sample(), userUid }))
      expect([userUid, readPendingSync('v').kind]).toEqual([userUid, 'malformed'])
    }
  })

  it('regrava, lê de forma síncrona e apaga (ausente não é erro)', async () => {
    await createPending('v', sample())
    await writePending('v', sample({ remaining: [] }))
    const r = readPendingSync('v')
    expect(r.kind === 'ok' && r.pending.remaining).toEqual([])
    await removePending('v')
    await removePending('v')
    expect(await readPending('v')).toEqual({ kind: 'none' })
    expect(readPendingSync('v')).toEqual({ kind: 'none' })
  })

  it('uma pendência fora da forma é malformada', async () => {
    fs.mkdirSync(path.join(root, 'data', 'v'), { recursive: true })
    for (const text of ['{', '[]', JSON.stringify({ ...sample(), version: 2 }), JSON.stringify({ ...sample(), notes: [1] })]) {
      fs.writeFileSync(pendingFile('v'), text)
      expect(await readPending('v')).toEqual({ kind: 'malformed' })
      expect(readPendingSync('v')).toEqual({ kind: 'malformed' })
    }
  })

  it('o andamento de um desfazer: `undoOf` e `undo` vêm juntos, e são conferidos', async () => {
    const undo = {
      notes: [{ id: 1, path: 'A' }],
      kept: [{ path: 'A', reason: 'key-edited' as const }],
      deleted: ['B'],
      files: [{ file: 'types' as const, result: 'fields' as const, partial: true as const, left: null, final: true as const, dropsSettings: true as const }],
      writing: {
        notes: [{ id: 1, from: 'a', to: 'b' }],
        files: [{ from: 'a', to: null, done: { file: 'config' as const, result: 'back' as const } }],
      },
    }
    const good = sample({ plan: { ...UNDO_PLAN }, undoOf: 'op-1', undo })
    await createPending('v', good)
    expect(await readPending('v')).toEqual({ kind: 'ok', pending: good })
    for (const bad of [
      { undo: undefined },
      { undoOf: undefined },
      { undoOf: 1 },
      { undo: { ...undo, notes: [{ id: 'x', path: 'A' }] } },
      { undo: { ...undo, kept: [{ path: 'A', reason: 'outro' }] } },
      { undo: { ...undo, deleted: [1] } },
      { undo: { ...undo, writing: undefined } },
      { undo: { ...undo, writing: { notes: [{ id: 1, from: 1, to: 'b' }], files: [] } } },
      { undo: { ...undo, writing: { notes: [], files: [{ from: 'a', to: 'b' }] } } },
      { undo: { ...undo, files: [{ file: 'outro', result: 'back' }] } },
      { undo: { ...undo, files: [{ file: 'base', result: 'back', left: 1 }] } },
    ]) {
      fs.writeFileSync(pendingFile('v'), JSON.stringify({ ...good, ...bad }))
      expect(await readPending('v'), JSON.stringify(bad)).toEqual({ kind: 'malformed' })
    }
  })

  it('`configStarted` é opcional, e só vale como `true`', async () => {
    const good = sample({ configStarted: true })
    await createPending('v', good)
    expect(await readPending('v')).toEqual({ kind: 'ok', pending: good })
    fs.writeFileSync(pendingFile('v'), JSON.stringify({ ...good, configStarted: 1 }))
    expect(await readPending('v')).toEqual({ kind: 'malformed' })
  })

  it('na leitura síncrona, só o arquivo ausente é "none"; outro erro é malformada', () => {
    // Uma pasta no lugar do arquivo dá EISDIR (no Windows, EISDIR ou EPERM).
    fs.mkdirSync(pendingFile('v'), { recursive: true })
    expect(readPendingSync('v')).toEqual({ kind: 'malformed' })
  })

  it('slug inválido lança', () => {
    expect(() => pendingFile('../x')).toThrow()
  })

  it('carimbo velho é de operação parada', () => {
    const now = Date.now()
    expect(isStale(sample({ stamp: now - STALE_AFTER_MS - 1 }), now)).toBe(true)
    expect(isStale(sample({ stamp: now - 1000 }), now)).toBe(false)
  })

  it('carimbo no futuro além da tolerância também é de operação parada', () => {
    const now = Date.now()
    expect(isStale(sample({ stamp: now + STALE_AFTER_MS + 1 }), now)).toBe(true)
    expect(isStale(sample({ stamp: now + 365 * 864e5 }), now)).toBe(true)
    expect(isStale(sample({ stamp: now + 1000 }), now)).toBe(false)
  })

  it('reivindicação com data no futuro é tomada', async () => {
    const file = path.join(root, 'data', 'v', 'pending-operation.claim')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ owner: 'b', at: Date.now() + 365 * 864e5 }))
    const taken = await claimPending('v', 'c')
    expect(taken).not.toBeNull()
    await taken!()
  })

  it('reivindicação é exclusiva; uma velha é tomada', async () => {
    const release = await claimPending('v', 'a')
    expect(release).not.toBeNull()
    expect(await claimPending('v', 'b')).toBeNull()
    await release!()
    const again = await claimPending('v', 'b')
    expect(again).not.toBeNull()
    // Velha: o processo que a fez morreu no meio.
    const file = path.join(root, 'data', 'v', 'pending-operation.claim')
    fs.writeFileSync(file, JSON.stringify({ owner: 'b', at: Date.now() - STALE_AFTER_MS - 1 }))
    const taken = await claimPending('v', 'c')
    expect(taken).not.toBeNull()
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).owner).toBe('c')
    await taken!()
    expect(fs.existsSync(file)).toBe(false)
  })
})
