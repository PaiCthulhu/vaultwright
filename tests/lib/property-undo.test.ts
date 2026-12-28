// A rodada que desfaz uma operação inteira (`lib/property-undo.ts`), sempre a partir de uma operação
// de verdade do motor: o vault volta byte a byte, o que alguém editou depois fica, e uma queda em
// qualquer ponto não perde nem repete nada.
import { spawnSync } from 'child_process'
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RebuildResult } from '@/lib/rebuild'

const builds = vi.hoisted(() => [] as { slug: string; first?: string[] }[])
vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (slug: string, opts: { first?: string[] }): Promise<RebuildResult> => {
    builds.push({ slug, first: opts.first })
    return Promise.resolve({ ok: true, output: '' })
  },
}))

// O banco de verdade, que falha com `code` quando `fails` diz. `point` roda depois de cada transação.
const db = vi.hoisted(() => ({ code: 'SQLITE_BUSY', fails: (): boolean => false, point: () => {} }))
vi.mock('@/lib/history-store', async importActual => {
  const actual = await importActual<typeof import('@/lib/history-store')>()
  const guard = () => {
    if (db.fails()) throw new actual.HistoryUnavailable({ code: db.code })
  }
  const withHistory: typeof actual.withHistory = (vaultPath, fn) => {
    guard()
    const result = actual.withHistory(vaultPath, fn)
    db.point()
    return result
  }
  const readHistory: typeof actual.readHistory = (vaultPath, fn) => {
    guard()
    return actual.readHistory(vaultPath, fn)
  }
  return { ...actual, withHistory, readHistory }
})

import Database from 'better-sqlite3'
import { closeHistory, historyFile, readHistory, withHistory, HistoryUnavailable } from '@/lib/history-store'
import { SETTLE_MS, sweepVault } from '@/lib/history-sweep'
import {
  abandonOperation, continueOperation, getOperation, opHooks, operationDone, parsePlan, previewContinue, startOperation,
  type OpStatus, type PropertyOp,
} from '@/lib/property-ops'
import { readPending } from '@/lib/property-pending'
import { UndoSettingsChanged, listOperations, previewUndo, startUndo, undoHooks, undoableOperation } from '@/lib/property-undo'
import { agePending, forgetOpsState, livePending, makeRoot, makeVault, note, removeRoot, tree, type TestVault } from './property-ops-fixture'

vi.setConfig({ testTimeout: 60_000 })

const BASE = 'Notes/My Base.base'
const OTHER = 'Notes/Other.base'
const TYPES = '.obsidian/types.json'
const CONFIG = '.vaultwright/properties.json'
const RENAME: PropertyOp = { kind: 'rename', key: 'rating', to: 'nota' }
const CREATE: PropertyOp = { kind: 'create', key: 'nova', format: 'select' }
const OPS: PropertyOp[] = [
  CREATE,
  RENAME,
  { kind: 'duplicate', key: 'genre' },
  { kind: 'retype', key: 'rating', format: 'multi-select' },
  { kind: 'delete', key: 'rating' },
  { kind: 'rename-option', key: 'genre', option: 'rpg', to: 'jrpg' },
  { kind: 'delete-option', key: 'genre', option: 'rpg' },
]
const baseText = (folder: string) =>
  `filters:\n  and:\n    - file.inFolder("${folder}")\nviews:\n  - type: table\n    name: T\n    order:\n      - note.rating\n      - genre\n`

const NOTES = ['Games/N1.md', 'Games/N2.md', 'Games/N3.md']
const sorted = (text: string) => text.split('\n').sort()
const MARK = '\nEscrito depois da queda.\n'

let root: string
let v: TestVault

beforeEach(() => {
  root = makeRoot()
  forget()
  vi.spyOn(process, 'cwd').mockImplementation(() => root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  builds.length = 0
  v = makeVault(root, 'v')
  v.write(BASE, baseText('Games'))
  v.write(TYPES, `{"types": {"rating":"number", "x":"text"},\r\n "solto": 1}`)
  const genre = { format: 'select', options: [{ name: 'rpg', color: 'red' }, { name: 'fps' }] }
  v.write(CONFIG, `${JSON.stringify({ version: 2, properties: {}, bases: { [BASE]: { order: ['rating', 'genre'], properties: { genre } } } }, null, 4)}\n`)
  v.write('Games/N1.md', '---\r\nrating:   1 # um\r\ngenre: "rpg"\r\n---\r\nCorpo.')
  v.write('Games/N2.md', note('genre: fps\nrating: 2\n'))
  v.write('Games/N3.md', note('rating: 3\ngenre: rpg\n'))
  v.write('Fora.md', note('outra: 1\n'))
})

afterEach(() => {
  db.fails = () => false
  db.code = 'SQLITE_BUSY'
  db.point = () => {}
  opHooks.beforeNote = opHooks.afterNote = opHooks.beforeCommit = opHooks.beforePending = () => {}
  undoHooks.beforeFile = () => {}
  vi.restoreAllMocks()
  forget()
  removeRoot(root)
})

/** Outro processo: esquece a reserva, a pausa e as intenções por fechar. */
function forget(): void {
  forgetOpsState()
  for (const k of ['vault-viewer.history-capture', 'vault-viewer.history-comments']) {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for(k)]
  }
}

const run = async (op: PropertyOp, base = BASE): Promise<string> => {
  await startOperation(v.vault, base, op, { confirmedLost: 1000, username: 'ana' })
  const s = await operationDone('v')
  expect(s).toMatchObject({ state: 'done', failures: [] })
  return s.id!
}
const undo = async (id: string, confirmedDrops = false): Promise<OpStatus> => {
  await startUndo(v.vault, id, { username: 'bia', confirmedDrops })
  return operationDone('v')
}
const resume = async (confirmedDrops = false): Promise<OpStatus> => {
  await continueOperation(v.vault, { confirmedLost: 0, confirmedDrops, username: 'caio' })
  return operationDone('v')
}
const stateOf = (id: string) => readHistory(v.dir, h => h.operation(id)?.state)
/** A chave que a operação criou ou mudou. */
const keyOf = (id: string): string => {
  const { copy, key } = readHistory(v.dir, h => h.operation(id))!.plan
  return (copy ?? key) as string
}
/** A entrada da chave, com os itens dela. */
const lineOf = (key: string) => new RegExp(`^${key.replace(/[()]/g, '\\$&')}:.*\\n(?:  .*\\n)*`, 'm')
const append = (rel: string, text: string) => v.write(rel, v.read(rel) + text)
const swap = (rel: string, from: string | RegExp, to: string) => {
  const text = v.read(rel)
  const next = text.replace(from, to)
  expect(next).not.toBe(text)
  v.write(rel, next)
}
const later = () => sweepVault(v.vault, () => Date.now() + 120_000)
const move = (from: string, to: string) => fs.renameSync(path.join(v.dir, from), path.join(v.dir, to))
const json = (rel: string) => JSON.parse(v.read(rel))
/** A queda no meio do desfazer, vista por outro processo. */
const crash = async (id: string, at: string, when: 'beforeNote' | 'afterNote' = 'afterNote') => {
  opHooks[when] = p => {
    if (p === at) throw new Error('queda simulada')
  }
  await startUndo(v.vault, id, { username: 'bia' })
  await expect(operationDone('v')).rejects.toThrow('queda simulada')
  opHooks[when] = () => {}
  forget()
  agePending(root, 'v')
}

describe('feita e desfeita', () => {
  it.each(OPS.map(op => ({ op })))('$op.kind: o vault inteiro volta byte a byte, com um build só', async ({ op }) => {
    const before = tree(v.dir)
    const id = await run(op)
    const after = tree(v.dir)
    const changed = Object.keys(after).filter(f => f.endsWith('.md') && after[f] !== before[f]).map(f => f.slice(0, -3))
    const db0 = fs.readFileSync(historyFile(v.dir))
    const p = await previewUndo(v.vault, id)
    expect(p).toMatchObject({ id, base: BASE, op, username: 'ana', whole: changed.length, keys: 0, kept: 0, deleted: 0, done: 0, failing: 0 })
    expect(p.refusal).toBeUndefined()
    expect(p.files.every(f => f.result === 'back' || f.result === 'same')).toBe(true)
    // A prévia não gravou nada, nem no histórico.
    expect(tree(v.dir)).toEqual(after)
    expect(fs.readFileSync(historyFile(v.dir)).equals(db0)).toBe(true)

    builds.length = 0
    const s = await undo(id)
    expect(s).toMatchObject({ state: 'done', undoOf: id, op, back: changed.length, kept: 0, deleted: 0, failures: [], files: p.files })
    expect(s.id).not.toBe(id)
    expect(tree(v.dir)).toEqual(before)
    expect(builds).toEqual([{ slug: 'v', first: expect.arrayContaining(changed) }])
    expect(stateOf(id)).toBe('undone')
    expect(await readPending('v')).toEqual({ kind: 'none' })
    for (const n of changed) {
      expect(readHistory(v.dir, h => h.last(n))).toMatchObject({ source: 'undo', username: 'bia', operationId: s.id })
    }
    expect(listOperations(v.vault)).toHaveLength(1)
    await expect(startUndo(v.vault, id, { username: 'bia' })).rejects.toMatchObject({ code: 'not-undoable' })
  })

  // As operações de opção pedem uma seleção declarada.
  it.each(OPS.slice(0, 5).map(op => ({ op })))('$op.kind: sem types.json nem .vaultwright antes, os dois somem de novo', async ({ op }) => {
    fs.rmSync(path.join(v.dir, TYPES))
    fs.rmSync(path.join(v.dir, CONFIG))
    const before = tree(v.dir)
    await undo(await run(op))
    expect(tree(v.dir)).toEqual(before)
  })

  it.each([CREATE, RENAME])('$kind: nota de fora que já usava o nome não segura a configuração intocada', async op => {
    v.write('Fora.md', note(`${op.kind === 'rename' ? 'nota: 9' : 'nova: a'}\n`))
    v.write(TYPES, '{"types":{}}')
    const before = tree(v.dir)
    await undo(await run(op))
    expect(tree(v.dir)).toEqual(before)
  })

  it('a base criada por outra com o mesmo nome antes também não segura', async () => {
    v.write(OTHER, baseText('Livros'))
    const c = json(CONFIG)
    c.bases[OTHER] = { order: ['nova'], properties: { nova: { format: 'select' } } }
    v.write(CONFIG, JSON.stringify(c))
    v.write(TYPES, '{"types":{}}')
    const before = tree(v.dir)
    await undo(await run(CREATE))
    expect(tree(v.dir)).toEqual(before)
  })
})

describe('editado depois da operação', () => {
  it.each(OPS.map(op => ({ op })))('$op.kind: o corpo e outra propriedade ficam, a chave volta', async ({ op }) => {
    const orig = v.read('Games/N3.md')
    const id = await run(op)
    swap('Games/N3.md', '---\n', '---\nextra: minha\n')
    append('Games/N3.md', 'Escrito depois.\n')
    expect(await previewUndo(v.vault, id)).toMatchObject({ keys: 1, kept: 0 })
    expect(await undo(id)).toMatchObject({ state: 'done', kept: 0 })
    const now = v.read('Games/N3.md')
    expect(now).toContain('extra: minha\n')
    expect(now.endsWith('Escrito depois.\n')).toBe(true)
    // A ordem das chaves é a de agora; as linhas são as de antes.
    expect(sorted(now)).toEqual(sorted(orig.replace('---\n', '---\nextra: minha\n') + 'Escrito depois.\n'))
  })

  it.each(OPS.filter(op => op.kind !== 'rename' && op.kind !== 'rename-option').map(op => ({ op })))(
    '$op.kind: a própria chave editada: a nota não é tocada e é contada', async ({ op }) => {
      const id = await run(op)
      const key = keyOf(id)
      const text = v.read('Games/N3.md')
      const line = lineOf(key)
      v.write('Games/N3.md', line.test(text) ? text.replace(line, `${key}: valor meu\n`) : text.replace('---\n', `---\n${key}: valor meu\n`))
      const mine = v.read('Games/N3.md')
      const p = await previewUndo(v.vault, id)
      expect(p).toMatchObject({ kept: 1, keptNotes: [{ path: 'Games/N3', reason: 'key-edited' }] })
      const s = await undo(id)
      expect(s).toMatchObject({ state: 'done', kept: 1, keptNotes: p.keptNotes, failures: [], files: p.files })
      expect(v.read('Games/N3.md')).toBe(mine)
      expect(stateOf(id)).toBe('undone')
    })

  it('renomear: o nome volta e o valor de agora fica, na nota e na configuração', async () => {
    const id = await run(RENAME)
    swap('Games/N3.md', 'nota: 3', 'nota: 33')
    const t = json(TYPES)
    t.types.nota = 'text'
    v.write(TYPES, JSON.stringify(t))
    expect((await undo(id)).state).toBe('done')
    expect(v.read('Games/N3.md')).toContain('rating: 33\n')
    expect(json(TYPES).types).toEqual({ rating: 'text', x: 'text' })
  })

  it('renomear a opção: o nome volta no valor de agora', async () => {
    const id = await run(OPS[5])
    swap('Games/N3.md', /genre: .*/, 'genre: [jrpg, novo]')
    await undo(id)
    expect(v.read('Games/N3.md')).toMatch(/rpg/)
    expect(v.read('Games/N3.md')).not.toMatch(/jrpg/)
    expect(v.read('Games/N3.md')).toMatch(/novo/)
  })

  it.each([CREATE, OPS[2]])('$kind: com uma nota que fica, a configuração da chave fica', async op => {
    const id = await run(op)
    swap('Games/N3.md', lineOf(keyOf(id)), `${keyOf(id)}: meu\n`)
    const [t, c] = [v.read(TYPES), v.read(CONFIG)]
    const s = await undo(id)
    expect(s).toMatchObject({ state: 'done', kept: 1 })
    expect(s.files).toContainEqual({ file: 'config', result: 'kept', reason: 'notes' })
    expect([v.read(TYPES), v.read(CONFIG)]).toEqual([t, c])
  })

  it('criar: a chave posta depois numa nota nova da base também segura a configuração', async () => {
    const id = await run(CREATE)
    const c = v.read(CONFIG)
    v.write('Games/Nova.md', note('nova: meu\n'))
    const p = await previewUndo(v.vault, id)
    expect(p.files).toContainEqual({ file: 'config', result: 'kept', reason: 'notes' })
    expect(await undo(id)).toMatchObject({ state: 'done', files: p.files })
    expect(v.read(CONFIG)).toBe(c)
  })

  it('nome que uma nota de fora passou a usar: a declaração de tipo dele fica', async () => {
    const id = await run(RENAME)
    v.write('Fora.md', note('nota: 7\n'))
    await undo(id)
    expect(json(TYPES).types).toEqual({ rating: 'number', x: 'text', nota: 'number' })
  })

  it('configuração mudada depois: volta o que é da operação, e o resto fica', async () => {
    const id = await run(OPS[3])
    const c = json(CONFIG)
    c.bases[BASE].properties.genre.visibility = 'hide'
    v.write(CONFIG, JSON.stringify(c, null, 4))
    append(BASE, '    limit: 10\n')
    const s = await undo(id)
    expect(s).toMatchObject({ state: 'done' })
    expect(s.files).toContainEqual({ file: 'config', result: 'fields' })
    expect(json(CONFIG).bases[BASE].properties.genre.visibility).toBe('hide')
    expect(json(CONFIG).bases[BASE].properties.rating).toBeUndefined()
    expect(v.read(BASE)).toContain('limit: 10')
  })

  it.each(['renomeado', 'apagado'])('.base %s depois: ele fica, é contado, e o resto volta', async how => {
    const [t, n] = [v.read(TYPES), v.read('Games/N1.md')]
    const id = await run(RENAME)
    if (how === 'apagado') fs.rmSync(path.join(v.dir, BASE))
    else move(BASE, 'Notes/Novo.base')
    const p = await previewUndo(v.vault, id)
    const s = await undo(id)
    expect(s).toMatchObject({ state: 'done', files: p.files })
    expect(s.files).toContainEqual({ file: 'base', result: 'kept', reason: 'missing' })
    expect(v.exists(BASE)).toBe(false)
    expect([v.read(TYPES), v.read('Games/N1.md')]).toEqual([t, n])
  })
})

describe('nota apagada, renomeada ou fora de vista', () => {
  it('apagada: não volta e é contada', async () => {
    const id = await run(RENAME)
    fs.rmSync(path.join(v.dir, 'Games/N2.md'))
    expect(await previewUndo(v.vault, id)).toMatchObject({ whole: 2, deleted: 1, failing: 0 })
    expect(await undo(id)).toMatchObject({ state: 'done', back: 2, deleted: 1, total: 3 })
    expect(v.exists('Games/N2.md')).toBe(false)
  })

  it('renomeada agora mesmo, sem varredura nenhuma: é seguida', async () => {
    const orig = v.read('Games/N2.md')
    const id = await run(RENAME)
    move('Games/N2.md', 'Games/Outro.md')
    expect(await previewUndo(v.vault, id)).toMatchObject({ whole: 3, deleted: 0, failing: 0 })
    expect(await undo(id)).toMatchObject({ state: 'done', back: 3, deleted: 0 })
    expect(v.read('Games/Outro.md')).toBe(orig)
  })

  it('renomeada por fora entre duas operações: o histórico segue inteiro, e as duas se desfazem', async () => {
    await later()
    const orig = v.read('Games/N2.md')
    const first = await run(RENAME)
    move('Games/N2.md', 'Games/Outro.md')
    // A que mudou de lugar há pouco espera outra varredura.
    await new Promise(r => setTimeout(r, SETTLE_MS + 100))
    const second = await run(CREATE)
    const sources = (p: string) => readHistory(v.dir, h => h.versions(p, { limit: 99 }).versions.map(x => x.source))
    expect(sources('Games/Outro')).toEqual(['operation', 'external', 'operation', 'baseline'])
    expect(sources('Games/N2')).toEqual([])
    await undo(second)
    expect(await previewUndo(v.vault, first)).toMatchObject({ whole: 3, kept: 0, deleted: 0 })
    expect(await undo(first)).toMatchObject({ state: 'done', back: 3, kept: 0, deleted: 0 })
    expect(v.read('Games/Outro.md')).toBe(orig)
  })

  it('renomeada entre a queda e o Continuar: é seguida', async () => {
    const orig = v.read('Games/N3.md')
    const id = await run(RENAME)
    await crash(id, 'Games/N1')
    move('Games/N3.md', 'Outro.md')
    expect(await resume()).toMatchObject({ state: 'done', back: 3, total: 3 })
    expect(v.read('Outro.md')).toBe(orig)
  })

  it('sumida no meio da rodada: é falha, não apagada, e Continuar resolve', async () => {
    const id = await run(RENAME)
    opHooks.beforeNote = p => {
      if (p === 'Games/N2') fs.renameSync(path.join(v.dir, 'Games/N2.md'), path.join(root, 'N2.md'))
    }
    expect(await undo(id)).toMatchObject({ state: 'incomplete', back: 2, deleted: 0, failures: [{ path: 'Games/N2', reason: 'note-missing' }] })
    expect(stateOf(id)).toBe('done')
    opHooks.beforeNote = () => {}
    fs.renameSync(path.join(root, 'N2.md'), path.join(v.dir, 'Games/N2.md'))
    expect(await resume()).toMatchObject({ state: 'done', back: 3 })
    expect(v.read('Games/N2.md')).toContain('rating: 2')
    expect(v.read(TYPES)).toBe(`{"types": {"rating":"number", "x":"text"},\r\n "solto": 1}`)
  })

  it('escondida pelo .viewerignore, ou virada comentário: fica como está, sem travar o fim', async () => {
    const id = await run(RENAME)
    v.write('.viewerignore', 'Games/N1.md\n')
    swap('Games/N2.md', '---\n', '---\nnote_type: comment\nparent: "[[N3]]"\n')
    const mine = v.read('Games/N2.md')
    expect(await undo(id)).toMatchObject({
      state: 'done', back: 1, keptNotes: [{ path: 'Games/N1', reason: 'hidden' }, { path: 'Games/N2', reason: 'unsafe' }],
    })
    expect(v.read('Games/N2.md')).toBe(mine)
  })

  it('editada no instante da troca: a edição não é coberta', async () => {
    const id = await run(RENAME)
    let once = true
    opHooks.beforeCommit = p => {
      if (p === 'Games/N3' && once) {
        once = false
        append('Games/N3.md', 'No meio.\n')
      }
    }
    expect((await undo(id)).state).toBe('done')
    expect(v.read('Games/N3.md')).toBe(note('rating: 3\ngenre: rpg\n', 'Corpo.\nNo meio.\n'))
  })

  it('que não para de mudar: falha, e Continuar termina', async () => {
    const before = tree(v.dir)
    const id = await run(RENAME)
    let n = 0
    opHooks.beforeCommit = p => {
      if (p === 'Games/N3') v.write('Games/N3.md', note(`nota: 3\ngenre: rpg\n`, `${++n}`))
    }
    expect(await undo(id)).toMatchObject({ state: 'incomplete', failures: [{ path: 'Games/N3', reason: 'note-changed' }] })
    expect(n).toBe(4)
    // As notas que voltaram já têm a configuração delas; o nome novo ainda serve à que falta.
    expect(json(TYPES).types).toEqual({ rating: 'number', x: 'text', nota: 'number' })
    opHooks.beforeCommit = () => {}
    expect(await previewContinue(v.vault)).toMatchObject({ total: 1, changed: 1, left: 1, lost: 0 })
    v.write('Games/N3.md', note('nota: 3\ngenre: rpg\n'))
    expect(await resume()).toMatchObject({ state: 'done', back: 3 })
    expect(json(TYPES)).toEqual({ types: { rating: 'number', x: 'text' }, solto: 1 })
    expect(v.read(CONFIG)).toBe(Buffer.from(before[CONFIG], 'hex').toString())
  })
})

describe('sem o banco', () => {
  const noDatabase = () => {
    closeHistory()
    fs.rmSync(historyFile(v.dir))
  }

  it('prévia e início de um id qualquer: 404, e nenhum banco é criado', async () => {
    const before = fs.readdirSync(v.dir)
    for (const removed of [false, true]) {
      if (removed) {
        await run(RENAME)
        noDatabase()
      }
      const id = '00000000-0000-4000-8000-000000000000'
      await expect(previewUndo(v.vault, id)).rejects.toMatchObject({ status: 404, extra: { code: 'no-operation' } })
      await expect(startUndo(v.vault, id, { username: 'bia' })).rejects.toMatchObject({ status: 404, extra: { code: 'no-operation' } })
      expect(fs.existsSync(historyFile(v.dir))).toBe(false)
    }
    expect(fs.readdirSync(v.dir)).toEqual(before)
    expect(await readPending('v')).toEqual({ kind: 'none' })
  })

  it('o banco que some enquanto o desfazer começa: indisponível, e nada é criado nem fica pendente', async () => {
    const id = await run(RENAME)
    const after = tree(v.dir)
    opHooks.beforePending = noDatabase
    await expect(startUndo(v.vault, id, { username: 'bia' })).rejects.toBeInstanceOf(HistoryUnavailable)
    expect(fs.existsSync(historyFile(v.dir))).toBe(false)
    expect(await readPending('v')).toEqual({ kind: 'none' })
    expect(tree(v.dir)).toEqual(after)
  })

  it('Continuar um desfazer parado: indisponível sem criar nada; Abandonar solta o vault', async () => {
    const id = await run(RENAME)
    opHooks.afterNote = () => {
      throw new Error('queda')
    }
    await startUndo(v.vault, id, { username: 'bia' })
    await operationDone('v').catch(() => {})
    opHooks.afterNote = () => {}
    forget()
    agePending(root, 'v')
    noDatabase()
    const files = tree(root)
    await expect(continueOperation(v.vault, { confirmedLost: 0 })).rejects.toBeInstanceOf(HistoryUnavailable)
    expect(tree(root)).toEqual(files)
    expect(fs.existsSync(historyFile(v.dir))).toBe(false)
    expect(await abandonOperation(v.vault)).toMatchObject({ state: 'done', undoOf: id })
    expect(fs.existsSync(historyFile(v.dir))).toBe(false)
    expect(await readPending('v')).toEqual({ kind: 'none' })
  })
})

describe('qual operação se desfaz', () => {
  it('duas na mesma base, desfeitas em ordem', async () => {
    const start = tree(v.dir)
    const a = await run(RENAME)
    const middle = tree(v.dir)
    const b = await run({ kind: 'delete', key: 'nota' })
    expect(undoableOperation(v.vault, BASE)?.id).toBe(b)
    expect(listOperations(v.vault, BASE).map(o => [o.id, o.undoable])).toEqual([[b, true], [a, false]])
    await expect(startUndo(v.vault, a, { username: 'bia' })).rejects.toMatchObject({ code: 'not-latest' })
    expect((await previewUndo(v.vault, a)).refusal).toMatchObject({ code: 'not-latest', blockedBy: { id: b, base: BASE } })
    expect(await readPending('v')).toEqual({ kind: 'none' })
    await undo(b)
    expect(tree(v.dir)).toEqual(middle)
    expect(undoableOperation(v.vault, BASE)?.id).toBe(a)
    await undo(a)
    expect(tree(v.dir)).toEqual(start)
    expect(undoableOperation(v.vault, BASE)).toBeNull()
  })

  it('a recusa diz por onde começar: a mais nova que trava e que já se pode desfazer', async () => {
    // a (Games) ← b (a outra base, com N1 em comum) ← c (a outra base): a c não tem nota em comum com a a.
    v.write(OTHER, baseText('Extra'))
    v.write('Extra/E1.md', note('rating: 9\n'))
    const a = await run(RENAME)
    fs.renameSync(path.join(v.dir, 'Games', 'N1.md'), path.join(v.dir, 'Extra', 'N1.md'))
    await sweepVault(v.vault, () => Date.now() + 60_000)
    const b = await run({ kind: 'create', key: 'mood', format: 'text' }, OTHER)
    fs.renameSync(path.join(v.dir, 'Extra', 'N1.md'), path.join(v.dir, 'Games', 'N1.md'))
    await sweepVault(v.vault, () => Date.now() + 60_000)
    const c = await run({ kind: 'create', key: 'extra', format: 'text' }, OTHER)
    const blocker = async () => (await previewUndo(v.vault, a)).refusal?.blockedBy?.id
    expect(undoableOperation(v.vault, OTHER)?.id).toBe(c)
    expect(await blocker()).toBe(c)
    await expect(startUndo(v.vault, a, { username: 'bia' })).rejects.toMatchObject({ code: 'not-latest', blockedBy: { id: c } })
    await undo(c)
    expect(await blocker()).toBe(b)
    await undo(b)
    expect((await previewUndo(v.vault, a)).refusal).toBeUndefined()
  })

  it('uma não desfazível não trava a anterior', async () => {
    const a = await run(RENAME)
    const b = await run(CREATE)
    withHistory(v.dir, h => h.finishOperation(b, 'done', { written: [], lost: true }))
    expect(undoableOperation(v.vault, BASE)?.id).toBe(a)
    await expect(startUndo(v.vault, b, { username: 'bia' })).rejects.toMatchObject({ code: 'not-undoable' })
    expect(await previewUndo(v.vault, b)).toMatchObject({ refusal: { code: 'not-undoable' }, whole: 0, files: [] })
    expect((await undo(a)).state).toBe('done')
    expect(v.read('Games/N2.md')).toMatch(/rating: 2/)
    expect(v.read('Games/N2.md')).toMatch(/nova:/)
  })

  it('duas bases, cada uma com a sua', async () => {
    v.write(OTHER, baseText('Livros'))
    v.write('Livros/L.md', note('rating: 5\n'))
    const c = json(CONFIG)
    c.bases[OTHER] = { order: [], properties: {} }
    v.write(CONFIG, JSON.stringify(c))
    const a = await run(RENAME)
    const b = await run({ kind: 'delete', key: 'rating' }, OTHER)
    expect(listOperations(v.vault).map(o => o.undoable)).toEqual([true, true])
    expect((await undo(a)).state).toBe('done')
    expect(v.read('Livros/L.md')).not.toContain('rating')
    expect((await undo(b)).state).toBe('done')
    expect(v.read('Livros/L.md')).toBe(note('rating: 5\n'))
    expect(json(CONFIG)).toEqual(c)
  })

  it('feita, desfeita e feita de novo', async () => {
    const before = tree(v.dir)
    const a = await run(RENAME)
    const after = tree(v.dir)
    await undo(a)
    const b = await run(RENAME)
    expect(tree(v.dir)).toEqual(after)
    await undo(b)
    expect(tree(v.dir)).toEqual(before)
  })

  it('com a pendência da própria operação ainda no disco, em andamento ou com o plano ilegível: não', async () => {
    const id = await run(RENAME)
    const file = path.join(root, 'data', 'v', 'pending-operation.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const pending = {
      version: 1, id, base: BASE, op: RENAME, plan: {}, username: 'ana', notes: [], remaining: [], failures: [], written: [],
      configDone: true, owner: 'x', stamp: 0, startedAt: 0,
    }
    fs.writeFileSync(file, JSON.stringify(pending))
    expect(undoableOperation(v.vault, BASE)).toBeNull()
    await expect(startUndo(v.vault, id, { username: 'bia' })).rejects.toMatchObject({ code: 'pending' })
    fs.rmSync(file)
    expect(undoableOperation(v.vault, BASE)?.id).toBe(id)

    closeHistory()
    const raw = new Database(historyFile(v.dir))
    const plan = raw.prepare('SELECT plan FROM operations').pluck().get()
    for (const [column, value] of [['state', 'running'], ['plan', '{"kind":"rename","key":"rating"}'], ['plan', 'null'], ['plan', '{x']]) {
      raw.prepare(`UPDATE operations SET ${column} = ?`).run(value)
      expect(listOperations(v.vault).map(o => o.undoable)).toEqual([false])
      await expect(startUndo(v.vault, id, { username: 'bia' })).rejects.toMatchObject({ code: 'not-undoable' })
      expect((await previewUndo(v.vault, id)).refusal).toEqual({ code: 'not-undoable' })
      raw.prepare('UPDATE operations SET state = ?, plan = ?').run('done', plan)
    }
    raw.close()
  })

  it('id desconhecido, vault sem histórico e gestão desligada', async () => {
    await expect(previewUndo(v.vault, 'nada')).rejects.toMatchObject({ status: 404 })
    expect(listOperations(v.vault)).toEqual([])
    expect(undoableOperation(v.vault, BASE)).toBeNull()
    const id = await run(RENAME)
    await expect(startUndo(v.vault, 'nada', { username: 'bia' })).rejects.toMatchObject({ status: 404 })
    await expect(startUndo({ ...v.vault, manageProperties: false }, id, { username: 'bia' })).rejects.toMatchObject({ code: 'disabled' })
  })

  it('operação abandonada: volta o que ela gravou', async () => {
    v.write('Games/N2.md', note('rating: 2\nRating: 2\n'))
    const before = tree(v.dir)
    await startOperation(v.vault, BASE, RENAME, { confirmedLost: 0, username: 'ana' })
    const { id } = await operationDone('v')
    await abandonOperation(v.vault)
    expect(await undo(id!)).toMatchObject({ state: 'done', back: 2 })
    expect(tree(v.dir)).toEqual(before)
  })
})

describe('o que não se sabe não conta como voltado', () => {
  /** As opções que alguém pôs na propriedade criada. */
  const addOptions = (key = 'nova') => {
    const c = json(CONFIG)
    Object.assign(c.bases[BASE].properties[key], { options: [{ name: 'minha', color: 'red' }], visibility: 'hide' })
    v.write(CONFIG, JSON.stringify(c, null, 2))
  }
  const eio = (code = 'EIO') => Object.assign(new Error('x'), { code })

  it('nota que falha ao ser lida agora: é falha, e Continuar a devolve', async () => {
    const before = tree(v.dir)
    const id = await run(RENAME)
    const real = fs.statSync
    let on = false
    vi.spyOn(fs, 'statSync').mockImplementation(((...a: Parameters<typeof fs.statSync>) => {
      if (on && String(a[0]).endsWith('N2.md')) throw eio()
      return real(...a)
    }) as typeof fs.statSync)
    opHooks.beforeNote = p => void (on = p === 'Games/N2')
    opHooks.afterNote = () => void (on = false)
    expect(await undo(id)).toMatchObject({ state: 'incomplete', kept: 0, failures: [{ path: 'Games/N2', reason: 'note-unreadable' }] })
    opHooks.beforeNote = () => {}
    expect((await resume()).state).toBe('done')
    // O `types.json` volta em duas vezes, e por isso com outra formatação.
    expect({ ...tree(v.dir), [TYPES]: '' }).toEqual({ ...before, [TYPES]: '' })
    expect(json(TYPES)).toEqual({ types: { rating: 'number', x: 'text' }, solto: 1 })
  })

  it('nota apagada e recriada entre as duas checagens: é falha, não escondida', async () => {
    const id = await run(RENAME)
    const file = path.join(v.dir, 'Games/N2.md')
    const real = fs.statSync
    let on = false
    vi.spyOn(fs, 'statSync').mockImplementation(((...a: Parameters<typeof fs.statSync>) => {
      if (on && String(a[0]) === file) {
        on = false
        throw eio('ENOENT')
      }
      return real(...a)
    }) as typeof fs.statSync)
    opHooks.beforeNote = p => void (on = p === 'Games/N2')
    expect(await undo(id)).toMatchObject({ state: 'incomplete', kept: 0, failures: [{ path: 'Games/N2' }] })
  })

  it.each<[string, () => void]>([
    ['com o YAML quebrado', () => v.write('Games/Novo.md', '---\nnova: minha\nruim: [a\n---\n')],
    ['escondida', () => v.write('.viewerignore', 'Games/Novo.md\n')],
    ['fora da base', () => move('Games/Novo.md', 'Novo.md')],
    ['em conflito com outra base', () => v.write('Notes/Terceira.base', v.read(BASE))],
    ['com a base escondida', () => v.write('.viewerignore', 'Notes/\n')],
    ['com o .base noutra pasta', () => move(BASE, 'Mudou.base')],
  ])('criar: nota nova que usa a chave segura a configuração, %s', async (_name, change) => {
    const id = await run(CREATE)
    addOptions()
    v.write('Games/Novo.md', note('nova: minha\n'))
    change()
    const [t, c] = [v.read(TYPES), v.read(CONFIG)]
    const p = await previewUndo(v.vault, id)
    const s = await undo(id)
    expect(s).toMatchObject({ state: 'done', back: 3, files: p.files })
    expect(s.files).toContainEqual({ file: 'config', result: 'kept', reason: 'notes' })
    expect([v.read(TYPES), v.read(CONFIG)]).toEqual([t, c])
  })

  it('criar: nota nova presa na hora: a configuração falha, e Continuar decide', async () => {
    const id = await run(CREATE)
    v.write('Games/Novo.md', note('outra: 1\n'))
    await later()
    const before = v.read(CONFIG)
    const real = fsp.readFile as (...a: unknown[]) => Promise<unknown>
    let on = false
    const spy = vi.spyOn(fsp, 'readFile').mockImplementation((async (...a: unknown[]) => {
      if (on && String(a[0]).endsWith('Novo.md')) throw eio('EBUSY')
      return real(...a)
    }) as typeof fsp.readFile)
    undoHooks.beforeFile = () => void (on = true)
    const s = await undo(id)
    expect(s).toMatchObject({
      state: 'incomplete', back: 3,
      failures: [
        { path: TYPES, reason: 'note-unreadable', detail: 'Games/Novo: EBUSY' },
        { path: CONFIG, reason: 'note-unreadable', detail: 'Games/Novo: EBUSY' },
      ],
    })
    expect(v.read(CONFIG)).toBe(before)
    spy.mockRestore()
    expect((await resume()).state).toBe('done')
    expect(v.read(CONFIG)).not.toContain('"nova"')
  })

  it.each(['EISDIR', 'EIO', 'EACCES'])('criar: nota de fora que nunca se lê (%s) segura a configuração, e o desfazer acaba', async code => {
    const older = await run(OPS[5])
    const id = await run(CREATE)
    const real = fsp.readFile as (...a: unknown[]) => Promise<unknown>
    vi.spyOn(fsp, 'readFile').mockImplementation((async (...a: unknown[]) => {
      if (String(a[0]).endsWith('Fora.md')) throw eio(code)
      return real(...a)
    }) as typeof fsp.readFile)
    const p = await previewUndo(v.vault, id)
    const s = await undo(id)
    expect(s).toMatchObject({ state: 'done', back: 3, files: p.files })
    expect(s.files).toContainEqual({ file: 'config', result: 'kept', reason: 'notes' })
    expect(undoableOperation(v.vault, BASE)?.id).toBe(older)
  })

  it('.base que some e volta: não conta como apagado', async () => {
    const before = v.read(BASE)
    const id = await run(RENAME)
    const after = v.read(BASE)
    opHooks.afterNote = p => {
      if (p !== 'Games/N3') return
      fs.rmSync(path.join(v.dir, BASE))
      setTimeout(() => v.write(BASE, after), 100)
    }
    expect((await undo(id)).state).toBe('done')
    expect(v.read(BASE)).toBe(before)
  })

  it('base movida: a operação mais nova no caminho novo vem antes', async () => {
    const start = tree(v.dir)
    const a = await run(RENAME)
    move(BASE, 'My Base.base')
    const b = await run({ kind: 'rename', key: 'nota', to: 'score' }, 'My Base.base')
    expect(listOperations(v.vault).map(o => [o.id, o.undoable])).toEqual([[b, true], [a, false]])
    expect(undoableOperation(v.vault, BASE)).toBeNull()
    await expect(startUndo(v.vault, a, { username: 'bia' })).rejects.toMatchObject({ code: 'not-latest' })
    await undo(b)
    expect(undoableOperation(v.vault, BASE)?.id).toBe(a)
    await undo(a)
    for (const n of NOTES) expect(tree(v.dir)[n]).toBe(start[n])
  })

  // Notas de um modelo: o mesmo corpo, e só os valores mudam.
  const template = (values: string[]) => values.forEach((x, i) => v.write(`Games/N${i + 1}.md`, note(`rating: ${i + 1}\ngenre: ${x}\nfase: f${i + 1}\n`)))
  const DELETE = OPS[4]
  const twin = (id: string, n: number) => v.write(`Games/N${n}.md`, v.read(`Games/N${id}.md`))
  /** O que cada nota tinha antes, pela `fase`, que a operação não toca. */
  const byPhase = () => new Map(NOTES.filter(n => v.exists(n)).map(n => [/fase: (.*)/.exec(v.read(n))![1], v.read(n)]))

  it.each(OPS.map(op => ({ op })))('$op.kind: troca de nomes de verdade, a dois e em ciclo: volta certa ou fica como está', async ({ op }) => {
    for (const cycle of [['N2', 'N3'], ['N1', 'N2', 'N3']]) {
      forget()
      template(['rpg', op.kind === 'rename-option' ? '[rpg, fps]' : '[fps, rpg]', '[rpg, x]'])
      const start = byPhase()
      const id = await run(op)
      await later()
      cycle.forEach((n, i) => move(`Games/${n}.md`, `Games/T${i}.md`))
      cycle.forEach((_, i) => move(`Games/T${i}.md`, `Games/${cycle[(i + 1) % cycle.length]}.md`))
      const now = byPhase()
      const p = await previewUndo(v.vault, id)
      const s = await undo(id)
      expect(s).toMatchObject({ state: 'done', failures: [], keptNotes: p.keptNotes })
      expect(p.whole + p.keys).toBe(s.back)
      const end = byPhase()
      for (const [phase, text] of end) expect([start.get(phase), now.get(phase)], `${op.kind} ${phase}`).toContain(text)
      expect([...end].filter(([phase, text]) => text !== start.get(phase))).toHaveLength(s.kept!)
      if (op.kind === 'delete') expect(s.keptNotes).toEqual(cycle.map(n => ({ path: `Games/${n}`, reason: 'unsafe' })))
      if (['create', 'rename', 'duplicate', 'retype'].includes(op.kind)) expect(s.kept).toBe(0)
    }
  })

  it.each(OPS.map(op => ({ op })))('$op.kind: editada até ficar igual a outra que também mudou: nunca recebe o valor dela', async ({ op }) => {
    const others: [string, () => void][] = [
      ['editada até a terceira', () => twin('3', 2)],
      ['corpo editado', () => append('Games/N2.md', 'mais\n')],
      ['apagada', () => fs.rmSync(path.join(v.dir, 'Games/N2.md'))],
    ]
    for (const [name, change] of others) {
      forget()
      template(['[rpg, a]', '[rpg, b]', '[rpg, c]'])
      const second = v.read('Games/N2.md')
      const id = await run(op)
      await later()
      const now = v.read('Games/N2.md')
      twin('2', 1)
      change()
      const p = await previewUndo(v.vault, id)
      const s = await undo(id)
      expect(s, name).toMatchObject({ state: 'done', failures: [], keptNotes: p.keptNotes })
      const got = v.read('Games/N1.md')
      // Renomear a opção: os dois cálculos escrevem a lista de jeitos diferentes, e isso já é dúvida.
      if (['delete', 'delete-option', 'rename-option'].includes(op.kind)) {
        expect(got, name).toBe(now)
        expect(s.keptNotes, name).toContainEqual({ path: 'Games/N1', reason: 'unsafe' })
      } else {
        // O valor que a nota mostra é o que ela tem: volta só a forma.
        expect(got, name).toBe(second)
      }
      v.write('Games/N2.md', '')
    }
  })

  it('excluir: notas de modelo, editada até ficar igual a outra que saiu do lugar: fica como está', async () => {
    const others: (() => void)[] = [
      () => swap('Games/N2.md', 'doing', 'done'),
      () => append('Games/N2.md', 'mais\n'),
      () => fs.rmSync(path.join(v.dir, 'Games/N2.md')),
    ]
    for (const change of others) {
      forget()
      ;['todo', 'doing', 'done'].forEach((g, i) => v.write(`Games/N${i + 1}.md`, note(`rating: ${i + 1}\ngenre: ${g}\n`)))
      const id = await run(DELETE)
      await later()
      swap('Games/N1.md', 'todo', 'doing')
      change()
      expect(await undo(id)).toMatchObject({ state: 'done', keptNotes: [{ path: 'Games/N1', reason: 'unsafe' }] })
      expect(v.read('Games/N1.md')).toBe(note('genre: doing\n'))
      if (v.exists('Games/N2.md')) expect(v.read('Games/N2.md')).toContain('rating: 2\n')
      expect(v.read('Games/N3.md')).toContain('rating: 3\n')
    }
  })

  it.each(OPS.map(op => ({ op })))('$op.kind: nomes deslocados em cadeia, para trás e para a frente: nenhuma recebe o valor de outra', async ({ op }) => {
    const chains: [string, string][][] = [
      [['N2', 'N1'], ['N3', 'N2']],
      [['N3', 'N4'], ['N2', 'N3'], ['N1', 'N2']],
    ]
    for (const chain of chains) {
      forget()
      fs.rmSync(path.join(v.dir, 'Games/N4.md'), { force: true })
      template(['[rpg, a]', '[rpg, b]', '[rpg, c]'])
      const start = byPhase()
      const id = await run(op)
      await later()
      if (chain.length === 2) fs.rmSync(path.join(v.dir, 'Games/N1.md'))
      for (const [from, to] of chain) move(`Games/${from}.md`, `Games/${to}.md`)
      const all = () => new Map(['N1', 'N2', 'N3', 'N4'].map(n => `Games/${n}.md`).filter(n => v.exists(n)).map(n => [/fase: (.*)/.exec(v.read(n))![1], v.read(n)]))
      const now = all()
      expect(await undo(id)).toMatchObject({ state: 'done', failures: [], deleted: 1 })
      for (const [phase, text] of all()) expect([start.get(phase), now.get(phase)], `${op.kind} ${phase}`).toContain(text)
      // O último nome é novo para o histórico: o que está nele não volta.
      if (chain.length === 3) expect(all().get('f3')).toBe(now.get('f3'))
    }
  })

  it('excluir: com o mesmo valor nas duas, não há dúvida, e ele volta', async () => {
    v.write('Games/N1.md', note('rating: 5\ngenre: a\n'))
    v.write('Games/N2.md', note('rating: 5\ngenre: b\n'))
    const id = await run(DELETE)
    await later()
    twin('2', 1)
    append('Games/N2.md', 'mais\n')
    expect(await undo(id)).toMatchObject({ state: 'done', back: 3, kept: 0 })
    expect(v.read('Games/N1.md')).toBe(note('rating: 5\ngenre: b\n'))
  })

  it.each(['2026-01-02T10:30:45', '2026-01-02T10:30:45-03:00', '0.12345678901234567890'])(
    'trocar o formato: a parte de %s que a tela não mostra não vai para outra nota',
    async value => {
      v.write('Games/N1.md', note('rating: zz\ngenre: a\n'))
      v.write('Games/N2.md', note(`rating: ${value}\ngenre: b\n`))
      const id = await run(OPS[3])
      await later()
      twin('2', 1)
      append('Games/N2.md', 'mais\n')
      const now = v.read('Games/N1.md')
      expect(await undo(id)).toMatchObject({ state: 'done', keptNotes: [{ path: 'Games/N1', reason: 'unsafe' }] })
      expect(v.read('Games/N1.md')).toBe(now)
      expect(v.read('Games/N2.md')).toContain(`rating: ${value}\n`)
    },
  )

  it('trocar o formato com perda: o valor que só a outra nota tinha não aparece nesta', async () => {
    v.write('Games/N1.md', note('rating: "7"\ngenre: a\n'))
    v.write('Games/N2.md', note('rating: xyz\ngenre: b\n'))
    const id = await run({ kind: 'retype', key: 'rating', format: 'number' })
    await later()
    expect(v.read('Games/N2.md')).not.toContain('xyz')
    twin('2', 1)
    append('Games/N2.md', 'mais\n')
    const now = v.read('Games/N1.md')
    expect(await undo(id)).toMatchObject({ state: 'done', keptNotes: [{ path: 'Games/N1', reason: 'unsafe' }] })
    expect(v.read('Games/N1.md')).toBe(now)
    expect(v.read('Games/N2.md')).toContain('rating: xyz\n')
  })

  it('editada até ficar igual a outra nota, que não saiu do lugar: recebe o próprio valor', async () => {
    v.write('Games/N1.md', note('rating: 1\ngenre: fps\n'))
    v.write('Games/N2.md', note('rating: 2\ngenre: rpg\n'))
    const id = await run({ kind: 'delete', key: 'rating' })
    await later()
    swap('Games/N1.md', 'fps', 'rpg')
    expect(v.read('Games/N1.md')).toBe(v.read('Games/N3.md'))
    expect(await previewUndo(v.vault, id)).toMatchObject({ whole: 2, keys: 1, kept: 0 })
    expect(await undo(id)).toMatchObject({ state: 'done', back: 3, kept: 0 })
    expect(sorted(v.read('Games/N1.md'))).toEqual(sorted(note('rating: 1\ngenre: rpg\n')))
    expect(v.read('Games/N3.md')).toBe(note('rating: 3\ngenre: rpg\n'))
  })

  it('editada até ficar igual a uma nota renomeada: recebe o próprio valor', async () => {
    v.write('Games/N1.md', note('rating: 1\ngenre: fps\n'))
    const id = await run({ kind: 'delete', key: 'rating' })
    move('Games/N3.md', 'Games/Outra.md')
    swap('Games/N1.md', 'fps', 'rpg')
    expect(await previewUndo(v.vault, id)).toMatchObject({ whole: 2, keys: 1, kept: 0, deleted: 0 })
    expect(await undo(id)).toMatchObject({ state: 'done', back: 3 })
    expect(v.read('Games/N1.md')).toContain('rating: 1\n')
    expect(v.read('Games/Outra.md')).toContain('rating: 3\n')
  })

  it('trocada por um conteúdo que serve a duas notas fora do lugar: fica como está', async () => {
    v.write('Games/N1.md', note('genre: rpg\nrating: 1\n'))
    v.write('Games/N3.md', note('genre: rpg\nrating: 3\n'))
    const id = await run({ kind: 'delete', key: 'rating' })
    await later()
    v.write('Games/N2.md', v.read('Games/N1.md'))
    fs.rmSync(path.join(v.dir, 'Games/N1.md'))
    fs.rmSync(path.join(v.dir, 'Games/N3.md'))
    const now = v.read('Games/N2.md')
    expect(await previewUndo(v.vault, id)).toMatchObject({ whole: 0, deleted: 2, keptNotes: [{ path: 'Games/N2', reason: 'unsafe' }] })
    expect(await undo(id)).toMatchObject({ state: 'done', keptNotes: [{ path: 'Games/N2', reason: 'unsafe' }] })
    expect(v.read('Games/N2.md')).toBe(now)
  })

  /** Queda logo depois da troca de `rel`, antes de qualquer registro dela. */
  const crashAfterWriting = async (id: string, rel: string) => {
    const main = root
    const copy = makeRoot()
    const real = fsp.rename
    let once = true
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      await real(from, to)
      if (!once || !path.resolve(String(to)).endsWith(path.normalize(rel))) return
      once = false
      fs.cpSync(main, copy, { recursive: true })
    })
    await undo(id)
    spy.mockRestore()
    expect(once).toBe(false)
    closeHistory()
    removeRoot(main)
    root = copy
    v = makeVault(copy, 'v')
    forget()
    agePending(copy, 'v')
  }

  it('nota gravada antes da queda, e a chave apagada de novo à mão: não volta outra vez', async () => {
    const id = await run({ kind: 'delete', key: 'rating' })
    await later()
    await crashAfterWriting(id, 'Games/N2.md')
    swap('Games/N2.md', 'rating: 2\n', '')
    append('Games/N2.md', 'Meu.\n')
    const mine = v.read('Games/N2.md')
    expect(await previewContinue(v.vault)).toMatchObject({ kept: 1 })
    expect(await resume()).toMatchObject({ state: 'done', keptNotes: [{ path: 'Games/N2', reason: 'unsafe' }] })
    expect(v.read('Games/N2.md')).toBe(mine)
  })

  it('configuração gravada antes da queda, e a chave recriada à mão: não sai outra vez', async () => {
    const id = await run(CREATE)
    await later()
    await crashAfterWriting(id, CONFIG)
    const c = json(CONFIG)
    expect(c.bases[BASE].properties.nova).toBeUndefined()
    c.bases[BASE].properties.nova = { format: 'url' }
    v.write(CONFIG, JSON.stringify(c))
    const s = await resume()
    expect(s.state).toBe('done')
    expect(json(CONFIG)).toEqual(c)
  })

  it('configuração gravada antes da queda e intocada: conta como voltada', async () => {
    const before = tree(v.dir)
    const id = await run(CREATE)
    await crashAfterWriting(id, CONFIG)
    const s = await resume()
    expect(s.files).toContainEqual({ file: 'config', result: 'back' })
    expect(tree(v.dir)).toEqual(before)
  })

  it.each([CREATE, OPS[2]])('$kind: avisa que a configuração mudada depois sai com a propriedade', async op => {
    const id = await run(op)
    expect((await previewUndo(v.vault, id)).files.some(f => f.dropsSettings)).toBe(false)
    addOptions(keyOf(id))
    const p = await previewUndo(v.vault, id)
    expect(p.files.find(f => f.file === 'config')).toMatchObject({ dropsSettings: true })
    expect(await undo(id, true)).toMatchObject({ state: 'done', files: p.files })
    expect(v.read(CONFIG)).not.toContain('minha')
  })

  it.each([CREATE, OPS[2]])('$kind: ajuste que a prévia não mostrou recusa o início com a prévia nova, sem gravar nada', async op => {
    const id = await run(op)
    addOptions(keyOf(id))
    const before = tree(v.dir)
    const e = await startUndo(v.vault, id, { username: 'bia' }).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(UndoSettingsChanged)
    const { preview } = e as UndoSettingsChanged
    expect(preview).toEqual(await previewUndo(v.vault, id))
    expect(preview).toMatchObject({ id, files: expect.arrayContaining([expect.objectContaining({ file: 'config', dropsSettings: true })]) })
    expect(preview).not.toHaveProperty('refusal')
    expect(tree(v.dir)).toEqual(before)
    expect(await readPending('v')).toEqual({ kind: 'none' })
    expect(stateOf(id)).toBe('done')
  })

  it('ajuste feito com o desfazer parado: Continuar recusa e deixa a pendência como estava', async () => {
    const id = await run(CREATE)
    await crash(id, 'Games/N1')
    expect(await previewContinue(v.vault)).not.toHaveProperty('dropsSettings')
    addOptions(keyOf(id))
    const p = await previewContinue(v.vault)
    expect(p).toMatchObject({ dropsSettings: true })
    const before = tree(v.dir)
    const pending = await readPending('v')
    await expect(resume()).rejects.toMatchObject({ preview: p })
    expect(tree(v.dir)).toEqual(before)
    expect(await readPending('v')).toEqual(pending)
    const s = await resume(true)
    expect(s).toMatchObject({ state: 'done' })
    expect(s.files).toContainEqual(expect.objectContaining({ file: 'config', dropsSettings: true }))
    expect(v.read(CONFIG)).not.toContain('minha')
  })

  it('configuração já tratada numa rodada anterior: Continuar não pergunta de novo', async () => {
    const id = await run(CREATE)
    await crashAfterWriting(id, CONFIG)
    const c = json(CONFIG)
    c.bases[BASE].properties.nova = { format: 'select', options: [{ name: 'minha' }] }
    v.write(CONFIG, JSON.stringify(c))
    expect(await previewContinue(v.vault)).not.toHaveProperty('dropsSettings')
    expect((await resume()).state).toBe('done')
    expect(json(CONFIG)).toEqual(c)
  })

  it('sem o anúncio da troca no disco, a nota não é gravada', async () => {
    const id = await run(RENAME)
    const after = tree(v.dir)
    const real = fsp.rename
    let on = false
    opHooks.beforeNote = () => void (on = true)
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (on && String(to).endsWith('pending-operation.json')) throw eio('ENOSPC')
      return real(from, to)
    })
    await startUndo(v.vault, id, { username: 'bia' })
    await operationDone('v').catch(() => undefined)
    vi.mocked(fsp.rename).mockRestore()
    expect(tree(v.dir)).toEqual(after)
  })
})

describe('histórico com defeito', () => {
  it('desde o começo: HistoryUnavailable, e nada muda', async () => {
    const id = await run(RENAME)
    const after = tree(v.dir)
    db.fails = () => true
    await expect(startUndo(v.vault, id, { username: 'bia' })).rejects.toBeInstanceOf(HistoryUnavailable)
    await expect(previewUndo(v.vault, id)).rejects.toBeInstanceOf(HistoryUnavailable)
    db.fails = () => false
    expect(tree(v.dir)).toEqual(after)
    expect(await readPending('v')).toEqual({ kind: 'none' })
    // A falha de antes não deixa o histórico em pausa para quem começa agora.
    expect((await undo(id)).state).toBe('done')
  })

  it('na varredura do início: a pendência sai e nada muda', async () => {
    const id = await run(RENAME)
    const after = tree(v.dir)
    opHooks.beforePending = () => {
      db.fails = () => true
    }
    await expect(startUndo(v.vault, id, { username: 'bia' })).rejects.toBeInstanceOf(HistoryUnavailable)
    db.fails = () => false
    expect(await readPending('v')).toEqual({ kind: 'none' })
    expect(tree(v.dir)).toEqual(after)
  })

  it('no meio: a nota falha sem ser gravada, a rodada para sem tocar na configuração, e Continuar termina', async () => {
    const before = tree(v.dir)
    const id = await run(RENAME)
    const after = tree(v.dir)
    opHooks.beforeNote = p => {
      if (p === 'Games/N2') db.fails = () => true
    }
    const s = await undo(id)
    expect(s).toMatchObject({ state: 'incomplete', back: 1, failures: [{ path: 'Games/N2', reason: 'history-unavailable' }] })
    for (const f of ['Games/N2.md', 'Games/N3.md', BASE, TYPES, CONFIG]) expect(tree(v.dir)[f]).toBe(after[f])
    // Sem o banco, Continuar recusa e a pendência fica como estava.
    await expect(continueOperation(v.vault, { confirmedLost: 0 })).rejects.toBeInstanceOf(HistoryUnavailable)
    expect(getOperation('v')).toMatchObject({ state: 'incomplete', back: 1 })
    db.fails = () => false
    opHooks.beforeNote = () => {}
    expect(await resume()).toMatchObject({ state: 'done', back: 3 })
    expect(tree(v.dir)).toEqual(before)
  })

  it('a gravação que não pode guardar o estado de agora não acontece', async () => {
    const id = await run(RENAME)
    const after = tree(v.dir)
    // Lê, mas não grava: só a transação da nota falha.
    let writes = false
    opHooks.beforeNote = () => {
      writes = true
    }
    const real = db.fails
    db.fails = () => writes && new Error().stack!.includes('withHistory')
    const s = await undo(id)
    db.fails = real
    expect(s).toMatchObject({ state: 'incomplete', back: 0, failures: [{ path: 'Games/N1', reason: 'history-unavailable' }] })
    expect(tree(v.dir)).toEqual(after)
  })

  it('só no fim: tudo voltou, mas não se diz pronto; Continuar fecha sem tocar em nada', async () => {
    const before = tree(v.dir)
    const id = await run(RENAME)
    undoHooks.beforeFile = f => {
      if (f === 'config') queueMicrotask(() => (db.fails = () => true))
    }
    const s = await undo(id)
    db.fails = () => false
    undoHooks.beforeFile = () => {}
    expect(s).toMatchObject({ state: 'incomplete', back: 3, failures: [{ path: '.vaultwright/history.db', reason: 'history-unavailable' }] })
    expect(stateOf(id)).toBe('done')
    // Alguém refaz a mudança à mão antes de Continuar: já não é da rodada.
    const t = json(TYPES)
    t.types.nota = 'number'
    v.write(TYPES, JSON.stringify(t))
    expect((await resume()).state).toBe('done')
    expect(json(TYPES)).toEqual(t)
    expect({ ...tree(v.dir), [TYPES]: '' }).toEqual({ ...before, [TYPES]: '' })
    expect(stateOf(id)).toBe('undone')
  })

  const damage = (hash: string) => {
    closeHistory()
    const raw = new Database(historyFile(v.dir))
    raw.prepare('UPDATE blobs SET data = ? WHERE hash = ?').run(Buffer.from('lixo'), hash)
    raw.close()
  }

  it('conteúdo de antes danificado: aquela nota fica como está, contada, e o desfazer acaba', async () => {
    const id = await run(RENAME)
    damage(readHistory(v.dir, h => h.operationNotes(id).find(n => n.path === 'Games/N2')!.before)!)
    const keptNotes = [{ path: 'Games/N2', reason: 'unreadable' }]
    expect(await previewUndo(v.vault, id)).toMatchObject({ whole: 2, failing: 0, keptNotes })
    expect(await undo(id)).toMatchObject({ state: 'done', back: 2, keptNotes, failures: [] })
    expect(v.read('Games/N2.md')).toContain('nota: 2')
    expect(stateOf(id)).toBe('undone')
  })

  it('conteúdo de depois danificado, com a nota intocada: ela mesma o tem, e volta', async () => {
    const before = tree(v.dir)
    const id = await run(RENAME)
    damage(readHistory(v.dir, h => h.operationNotes(id).find(n => n.path === 'Games/N2')!.after)!)
    expect(await undo(id)).toMatchObject({ state: 'done', back: 3, kept: 0 })
    expect(tree(v.dir)).toEqual(before)
  })

  it('configuração guardada danificada: o arquivo fica como está, contado, e o desfazer acaba', async () => {
    const id = await run(RENAME)
    const after = v.read(CONFIG)
    damage(readHistory(v.dir, h => h.operationFile(id, 'config')!.before)!)
    const p = await previewUndo(v.vault, id)
    const s = await undo(id)
    expect(s).toMatchObject({ state: 'done', back: 3, files: p.files, failures: [] })
    expect(s.files).toContainEqual({ file: 'config', result: 'kept', reason: 'unreadable' })
    expect(v.read(CONFIG)).toBe(after)
    expect(v.read(BASE)).toContain('note.rating')
  })
})

describe('configuração', () => {
  it('editada no instante da troca: a edição não é coberta', async () => {
    const id = await run(RENAME)
    let once = true
    undoHooks.beforeFile = f => {
      if (f !== 'types' || !once) return
      once = false
      const t = json(TYPES)
      t.types.meu = 'date'
      v.write(TYPES, JSON.stringify(t))
    }
    expect((await undo(id)).state).toBe('done')
    expect(json(TYPES).types).toEqual({ rating: 'number', x: 'text', meu: 'date' })
  })

  it('erro ao gravar: falha com o arquivo, e Continuar grava', async () => {
    const before = tree(v.dir)
    const id = await run(RENAME)
    undoHooks.beforeFile = f => {
      if (f === 'types') throw Object.assign(new Error('cheio'), { code: 'ENOSPC' })
    }
    expect(await undo(id)).toMatchObject({ state: 'incomplete', back: 3, failures: [{ path: TYPES, reason: 'write-error', detail: 'ENOSPC' }] })
    undoHooks.beforeFile = () => {}
    expect((await resume()).state).toBe('done')
    expect(tree(v.dir)).toEqual(before)
  })

  it('pasta de configuração trocada por um link: nada se grava fora do vault', async ctx => {
    const id = await run(RENAME)
    const out = path.join(root, 'fora')
    fs.cpSync(path.join(v.dir, '.obsidian'), out, { recursive: true })
    fs.rmSync(path.join(v.dir, '.obsidian'), { recursive: true })
    try {
      fs.symlinkSync(out, path.join(v.dir, '.obsidian'), 'junction')
    } catch {
      ctx.skip()
    }
    const outside = tree(out)
    expect(await undo(id)).toMatchObject({ state: 'incomplete', failures: [{ path: TYPES, reason: 'config-unreadable' }] })
    expect(tree(out)).toEqual(outside)
    fs.unlinkSync(path.join(v.dir, '.obsidian'))
  })
})

describe('Continuar e Abandonar', () => {
  it.each([
    ['outra conta', { username: 'caio', userUid: 'uid-caio' }, ['caio', 'uid-caio']],
    ['o script', { username: 'script' }, ['script', null]],
    ['sem dizer quem', {}, ['bia', 'uid-bia']],
  ])('Continuar um desfazer (%s): cada versão leva o id da conta do nome dela', async (_, by, want) => {
    const id = await run(RENAME)
    opHooks.afterNote = p => {
      if (p === 'Games/N1') throw new Error('queda simulada')
    }
    await startUndo(v.vault, id, { username: 'bia', userUid: 'uid-bia' })
    await expect(operationDone('v')).rejects.toThrow('queda simulada')
    opHooks.afterNote = () => {}
    forget()
    agePending(root, 'v')
    await continueOperation(v.vault, { confirmedLost: 0, ...by })
    expect((await operationDone('v')).state).toBe('done')
    const last = ['Games/N1', 'Games/N2', 'Games/N3'].map(n => readHistory(v.dir, h => h.last(n))!)
    expect(last.map(x => [x.source, x.username, x.userUid])).toEqual([['undo', 'bia', 'uid-bia'], ['undo', ...want], ['undo', ...want]])
  })

  it('Abandonar não toca na configuração, diz quantas voltaram, e dá para desfazer de novo', async () => {
    const before = tree(v.dir)
    const id = await run(RENAME)
    const after = tree(v.dir)
    await crash(id, 'Games/N2')
    // N2 foi gravada, mas a pendência não sabe.
    const s = await abandonOperation(v.vault, { username: 'caio' })
    expect(s).toMatchObject({ state: 'done', undoOf: id, back: 2, written: 2, total: 3, failures: [{ path: 'Games/N3', reason: 'untreated' }] })
    for (const f of [BASE, TYPES, CONFIG]) expect(tree(v.dir)[f]).toBe(after[f])
    expect(stateOf(id)).toBe('done')
    expect(await previewUndo(v.vault, id)).toMatchObject({ whole: 1, done: 2 })
    expect(await undo(id)).toMatchObject({ state: 'done', back: 3 })
    expect(tree(v.dir)).toEqual(before)
  })

  describe('abandoned no resultado', () => {
    it('parado só porque o histórico travou no último arquivo: abandonado, sem nota por voltar', async () => {
      const id = await run(RENAME)
      undoHooks.beforeFile = f => {
        if (f === 'config') db.fails = () => true
      }
      expect((await undo(id)).state).toBe('incomplete')
      db.fails = () => false
      undoHooks.beforeFile = () => {}
      expect(await abandonOperation(v.vault)).toMatchObject({ state: 'done', abandoned: true, back: 3 })
      expect(stateOf(id)).toBe('done')
    })

    it('a nota que faltava voltou à mão: abandonado, mesmo sem falhas e com os três arquivos tratados', async () => {
      const id = await run(RENAME)
      opHooks.beforeCommit = p => {
        if (p === 'Games/N3') throw Object.assign(new Error('x'), { code: 'EBUSY' })
      }
      expect((await undo(id)).state).toBe('incomplete')
      opHooks.beforeCommit = () => {}
      swap('Games/N3.md', 'nota: 3', 'rating: 3')
      const s = await abandonOperation(v.vault)
      expect(s).toMatchObject({ state: 'done', abandoned: true, failures: [] })
      expect(s.files).toHaveLength(3)
      expect(stateOf(id)).toBe('done')
    })

    it('operação já desfeita, só com a pendência por sair: nem Continuar nem Abandonar dizem abandonado', async () => {
      const file = path.join(root, 'data', 'v', 'pending-operation.json')
      for (const end of [resume, () => abandonOperation(v.vault)]) {
        const id = await run(RENAME)
        let old = ''
        undoHooks.beforeFile = f => {
          if (f === 'base') old = fs.readFileSync(file, 'utf8')
        }
        await undo(id)
        fs.writeFileSync(file, old)
        forget()
        agePending(root, 'v')
        const s = await end()
        expect(s.state).toBe('done')
        expect(s).not.toHaveProperty('abandoned')
        expect(stateOf(id)).toBe('undone')
      }
    })

    it('parado antes de começar: o estado diz, e Abandonar também', async () => {
      const id = await run(RENAME)
      await crash(id, 'Games/N1', 'beforeNote')
      const file = path.join(root, 'data', 'v', 'pending-operation.json')
      const p = JSON.parse(fs.readFileSync(file, 'utf8'))
      fs.writeFileSync(file, JSON.stringify({ ...p, preparing: true, notes: [], remaining: [], written: [], undo: { ...p.undo, notes: [] } }))
      expect(getOperation('v')).toMatchObject({ state: 'incomplete', undoOf: id, preparing: true })
      const s = await abandonOperation(v.vault)
      expect(s).toMatchObject({ state: 'done', undoOf: id, abandoned: true })
      expect(s).not.toHaveProperty('preparing')
    })

    it('uma operação comum abandonada não leva o campo', async () => {
      v.write('Games/N3.md', note('rating: 3\nRating: 4\n'))
      await startOperation(v.vault, BASE, RENAME, { confirmedLost: 0, username: 'ana' })
      expect((await operationDone('v')).state).toBe('incomplete')
      expect(await abandonOperation(v.vault)).not.toHaveProperty('abandoned')
    })
  })

  it('Abandonar sem o banco também solta a pendência', async () => {
    const id = await run(RENAME)
    await crash(id, 'Games/N2')
    db.fails = () => true
    expect(await abandonOperation(v.vault)).toMatchObject({ state: 'done', back: 1 })
    db.fails = () => false
    expect(await readPending('v')).toEqual({ kind: 'none' })
    expect(stateOf(id)).toBe('done')
  })

  it('a nota que voltou antes da queda e foi mudada de novo não se desfaz outra vez', async () => {
    const id = await run(CREATE)
    const after = v.read('Games/N2.md')
    await crash(id, 'Games/N2')
    await later()
    v.write('Games/N2.md', after)
    expect((await resume()).state).toBe('done')
    expect(v.read('Games/N2.md')).toBe(after)
  })

  it('morta no meio noutro processo: Continuar termina aqui', async () => {
    const before = tree(v.dir)
    const id = await run(RENAME)
    closeHistory()
    const script = path.join('tests', 'lib', 'property-undo-killed.ts')
    // O diretório do processo de testes, que aqui está trocado pelo da raiz falsa.
    const repo = path.resolve(import.meta.dirname, '..', '..')
    const child = spawnSync(process.execPath, ['--import', 'tsx', script, root, 'v', id, 'Games/N2'], { cwd: repo, encoding: 'utf8' })
    expect(child.stderr).not.toMatch(/Error/)
    const read = await readPending('v')
    expect(read).toMatchObject({ kind: 'ok', pending: { undoOf: id } })
    expect(v.read('Games/N2.md')).toContain('rating: 2')
    expect(v.read('Games/N3.md')).toContain('nota: 3')
    agePending(root, 'v')
    expect(await resume()).toMatchObject({ state: 'done', back: 3 })
    expect(tree(v.dir)).toEqual(before)
    expect(stateOf(id)).toBe('undone')
  })

  it('operação já desfeita com a pendência atrasada no disco: Continuar só a tira', async () => {
    const id = await run(RENAME)
    const file = path.join(root, 'data', 'v', 'pending-operation.json')
    let old = ''
    undoHooks.beforeFile = f => {
      if (f === 'base') old = fs.readFileSync(file, 'utf8')
    }
    await undo(id)
    fs.writeFileSync(file, old)
    forget()
    agePending(root, 'v')
    // Mudado à mão depois de tudo pronto: não é da rodada.
    const t = json(TYPES)
    t.types.nota = 'number'
    v.write(TYPES, JSON.stringify(t))
    const now = tree(v.dir)
    expect((await resume()).state).toBe('done')
    expect(tree(v.dir)).toEqual(now)
    expect(await readPending('v')).toEqual({ kind: 'none' })
  })

  it('a identidade é a da pendência do desfazer, e uma viva não se assume', async () => {
    const id = await run(RENAME)
    await crash(id, 'Games/N1')
    const s = getOperation('v')
    expect(s).toMatchObject({ state: 'incomplete', undoOf: id })
    await expect(continueOperation(v.vault, { confirmedLost: 0, id })).rejects.toMatchObject({ code: 'other-operation' })
    livePending(root, 'v')
    await expect(continueOperation(v.vault, { confirmedLost: 0, id: s.id })).rejects.toMatchObject({ code: 'running' })
    await expect(abandonOperation(v.vault, { id: s.id })).rejects.toMatchObject({ code: 'running' })
    await expect(startUndo(v.vault, id, { username: 'bia' })).rejects.toMatchObject({ code: 'running' })
  })

  it('a pendência de um desfazer nunca se lê como operação comum', async () => {
    const id = await run(RENAME)
    await crash(id, 'Games/N1')
    const read = await readPending('v')
    expect(read).toMatchObject({ kind: 'ok', pending: { undoOf: id, plan: { kind: 'undo' } } })
    if (read.kind !== 'ok') return
    // O que uma versão sem `undoOf` faria: ler o plano, e recusar.
    expect(() => parsePlan(read.pending.plan)).toThrow()
    const file = path.join(root, 'data', 'v', 'pending-operation.json')
    fs.writeFileSync(file, JSON.stringify({ ...read.pending, undoOf: undefined, undo: undefined }))
    const files = tree(v.dir)
    await expect(continueOperation(v.vault, { confirmedLost: 1000 })).rejects.toMatchObject({ status: 422 })
    await abandonOperation(v.vault)
    expect(tree(v.dir)).toEqual(files)
    expect(undoableOperation(v.vault, BASE)?.id).toBe(id)
  })

  it.each(process.env.UNDO_ALL ? OPS : [RENAME, CREATE])('$kind: queda em cada gravação, com Continuar, com Abandonar e com edições antes de Continuar', async op => {
    const before = tree(v.dir)
    const id = await run(op)
    await later()
    const main = root
    const snaps: { dir: string; label: string }[] = []
    const point = (label: string) => {
      const dir = makeRoot()
      fs.cpSync(main, dir, { recursive: true })
      snaps.push({ dir, label })
    }
    // O disco antes de cada troca, criação ou remoção de arquivo, e depois de cada transação.
    const spies = (['rename', 'link', 'unlink'] as const).map(m => {
      const real = fsp[m] as (...a: unknown[]) => Promise<void>
      return vi.spyOn(fsp, m).mockImplementation(async (...a: unknown[]) => {
        point(`${m} ${path.basename(String(a[a.length - 1]))}`)
        return real(...a)
      })
    })
    db.point = () => point('banco')
    expect((await undo(id)).state).toBe('done')
    db.point = () => {}
    spies.forEach(s => s.mockRestore())
    expect(snaps.length).toBeGreaterThan(20)

    let resumed = 0
    try {
      for (const { dir, label } of snaps) {
        for (const how of ['continuar', 'abandonar', 'editar']) {
          const copy = makeRoot()
          fs.cpSync(dir, copy, { recursive: true })
          root = copy
          v = makeVault(copy, 'v')
          forget()
          fs.rmSync(path.join(copy, 'data/v/pending-operation.claim'), { force: true })
          const read = await readPending('v')
          if (read.kind === 'ok') {
            agePending(copy, 'v')
            if (read.pending.preparing) await expect(resume(), label).rejects.toMatchObject({ status: 409 })
            else if (how === 'editar') {
              for (const f of NOTES) append(f, MARK)
              const t = json(TYPES)
              t.types.minha = 'date'
              v.write(TYPES, JSON.stringify(t))
              const edited = tree(v.dir)
              const s = await resume()
              expect(s.state, label).toBe('done')
              // Entre o anúncio e o registro da troca não se sabe se a edição veio antes ou depois: a
              // nota e o arquivo ficam como estão, e são contados. É um só por queda.
              const unsure = s.keptNotes!.map(k => `${k.path}.md`)
              const files = new Map(s.files!.map(f => [f.file, f]))
              const typesKept = files.get('types')!.result === 'kept' && files.get('types')!.reason === 'edited'
              expect(unsure.length + Number(typesKept), label).toBeLessThanOrEqual(1)
              // Menos a ordem das chaves, que só volta na nota inteira.
              for (const f of NOTES) {
                if (unsure.includes(f)) expect(tree(v.dir)[f], `${label} ${f}`).toBe(edited[f])
                else expect(sorted(v.read(f)), `${label} ${f}`).toEqual(sorted(`${Buffer.from(before[f], 'hex')}${MARK}`))
              }
              if (typesKept) expect(tree(v.dir)[TYPES], label).toBe(edited[TYPES])
              // Com uma nota que fica, a declaração do nome criado ou novo fica também.
              else if (unsure.length === 0) expect(json(TYPES), label).toEqual({ types: { rating: 'number', x: 'text', minha: 'date' }, solto: 1 })
              if (unsure.length === 0) expect([v.read(BASE), v.read(CONFIG)], label).toEqual([BASE, CONFIG].map(f => `${Buffer.from(before[f], 'hex')}`))
              removeRoot(copy)
              continue
            } else if (how === 'continuar') {
              const s = await resume()
              expect(s, label).toMatchObject({ state: 'done', written: s.total, back: s.total })
              resumed++
            } else {
              const config = [BASE, TYPES, CONFIG].map(f => tree(v.dir)[f])
              const s = await abandonOperation(v.vault)
              expect(s.written, label).toBe(s.back)
              expect(s.back! + s.failures.length, label).toBe(s.total)
              expect([BASE, TYPES, CONFIG].map(f => tree(v.dir)[f]), label).toEqual(config)
            }
          }
          // De onde quer que tenha parado, desfazer (o que ainda não acabou) chega ao começo.
          if (stateOf(id) !== 'undone') expect((await undo(id)).state, label).toBe('done')
          const now = Object.fromEntries(Object.entries(tree(v.dir)).filter(([f]) => !f.endsWith('.tmp')))
          expect(now, `${label}, ${how}`).toEqual(before)
          removeRoot(copy)
        }
      }
    } finally {
      root = main
      v = makeVault(main, 'v')
      for (const { dir } of snaps) removeRoot(dir)
    }
    expect(resumed).toBeGreaterThan(10)
  }, 300_000)
})
