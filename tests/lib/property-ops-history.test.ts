// O registro da operação em massa no histórico (`lib/operation-history.ts`): o que ela guarda para
// ser desfeita, e quando não sai completa.
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { randomBytes } from 'crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RebuildResult } from '@/lib/rebuild'

vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (): Promise<RebuildResult> => Promise.resolve({ ok: true, output: '' }),
}))

// O banco de verdade, que falha com `code` quando `fails` diz: `calls` conta as tentativas. `stuck`: todo
// cancelamento cai numa página corrompida. `committed` roda depois de cada transação.
const db = vi.hoisted(() => ({ calls: 0, stuck: false, committed: () => {}, code: 'SQLITE_BUSY', fails: (): boolean => false }))
vi.mock('@/lib/history-store', async importActual => {
  const actual = await importActual<typeof import('@/lib/history-store')>()
  const withHistory: typeof actual.withHistory = (vaultPath, fn) => {
    db.calls++
    if (db.fails()) throw new actual.HistoryUnavailable({ code: db.code })
    if (!db.stuck) {
      const result = actual.withHistory(vaultPath, fn)
      db.committed()
      return result
    }
    const cancelIntent = () => {
      throw new actual.HistoryUnavailable({ code: 'SQLITE_CORRUPT' })
    }
    return actual.withHistory(vaultPath, h => fn({ ...h, cancelIntent }))
  }
  return { ...actual, withHistory }
})

import { captured } from '@/lib/history-capture'
import { closeHistory, historyFile, readHistory, withHistory, type OperationFile, type StoredOperation } from '@/lib/history-store'
import { sweepVault } from '@/lib/history-sweep'
import { obsidianTypesHooks } from '@/lib/obsidian-types'
import { abandonOperation, continueOperation, getOperation, opHooks, operationDone, startOperation, type OpStatus, type PropertyOp } from '@/lib/property-ops'
import { readPending } from '@/lib/property-pending'
import { breakPages } from './history-corrupt'
import { agePending, forgetOpsState, makeRoot, makeVault, note, removeRoot, tree, type TestVault } from './property-ops-fixture'

// Cada operação faz dezenas de transações no histórico.
vi.setConfig({ testTimeout: 15_000 })

const BASE = 'Notes/My Base.base'
const TYPES = '.obsidian/types.json'
const CONFIG = '.vaultwright/properties.json'
const RENAME: PropertyOp = { kind: 'rename', key: 'rating', to: 'nota' }
const ALL_LOST = { confirmedLost: 1000 }

let root: string
let v: TestVault

beforeEach(() => {
  forgetOpsState()
  forgetCapture()
  root = makeRoot()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  v = makeVault(root, 'v')
  v.write(BASE, 'filters:\n  and:\n    - file.inFolder("Games")\nviews:\n  - type: table\n    name: T\n    order:\n      - note.rating\n')
  v.write(TYPES, `${JSON.stringify({ types: { rating: 'number' } }, null, 2)}\n`)
  const genre = { format: 'select', options: [{ name: 'rpg' }, { name: 'fps' }] }
  v.write(CONFIG, `${JSON.stringify({ version: 2, properties: {}, bases: { [BASE]: { order: ['rating', 'genre'], properties: { genre } } } }, null, 2)}\n`)
  for (const i of [1, 2, 3]) v.write(`Games/N${i}.md`, note(`rating: ${i}\ngenre: ${i === 1 ? 'fps' : 'rpg'}\n`))
})

afterEach(() => {
  db.calls = 0
  db.code = 'SQLITE_BUSY'
  db.fails = () => false
  db.stuck = false
  db.committed = () => {}
  opHooks.beforeNote = () => {}
  opHooks.afterNote = () => {}
  opHooks.beforeCommit = () => {}
  obsidianTypesHooks.beforeCommit = () => {}
  vi.restoreAllMocks()
  forgetOpsState()
  removeRoot(root)
})

/** Esquece a pausa e as intenções por fechar (outro processo). */
function forgetCapture(): void {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('vault-viewer.history-capture')]
}

const start = async (op: PropertyOp = RENAME): Promise<OpStatus> => {
  await startOperation(v.vault, BASE, op, { ...ALL_LOST, username: 'ana' })
  return operationDone('v')
}
const resume = async (): Promise<OpStatus> => {
  await continueOperation(v.vault, { ...ALL_LOST, username: 'bia' })
  return operationDone('v')
}

/** A operação cai na nota `at`; `inDb` = a intenção dela fica aberta no banco. */
async function crash(at: string, when: 'beforeNote' | 'afterNote' = 'afterNote', inDb = false): Promise<void> {
  opHooks[when] = p => {
    if (p !== at) return
    if (inDb) db.fails = () => true
    throw new Error('queda simulada')
  }
  await startOperation(v.vault, BASE, RENAME, { ...ALL_LOST, username: 'ana' })
  await expect(operationDone('v')).rejects.toThrow('queda simulada')
  opHooks[when] = () => {}
  db.fails = () => false
  forgetOpsState()
  forgetCapture()
  agePending(root, 'v')
}

const operations = (): StoredOperation[] => readHistory(v.dir, h => h.operations()) ?? []
const only = (): StoredOperation => {
  const all = operations()
  expect(all).toHaveLength(1)
  return all[0]
}
/** Os pares guardados: caminho → [antes, depois]. */
const pairs = () =>
  readHistory(v.dir, h =>
    Object.fromEntries(h.operationNotes(only().id).map(n => [n.path, [h.content(n.before).toString('hex'), h.content(n.after).toString('hex')]])),
  )
/** Os arquivos de configuração guardados de um lado, em hex (null = não existia). */
const files = (side: 'before' | 'after') =>
  readHistory(v.dir, h =>
    (['base', 'types', 'config'] as OperationFile[]).map(f => {
      const hash = h.operationFile(only().id, f)?.[side]
      return hash == null ? null : h.content(hash).toString('hex')
    }),
  )
const configOf = (t: Record<string, string>) => [BASE, TYPES, CONFIG].map(f => t[f] ?? null)
const pendingFile = () => path.join(root, 'data', 'v', 'pending-operation.json')
const editPending = (change: (p: Record<string, unknown>) => void) => {
  const p = JSON.parse(fs.readFileSync(pendingFile(), 'utf8'))
  change(p)
  fs.writeFileSync(pendingFile(), JSON.stringify(p))
}
const later = () => sweepVault(v.vault, () => Date.now() + 120_000)

describe('operação comum', () => {
  it.each([
    { kind: 'create', key: 'nova', format: 'number' },
    { kind: 'rename', key: 'rating', to: 'nota' },
    { kind: 'duplicate', key: 'rating' },
    { kind: 'retype', key: 'rating', format: 'multi-select' },
    { kind: 'delete', key: 'rating' },
    { kind: 'rename-option', key: 'genre', option: 'rpg', to: 'jrpg' },
    { kind: 'delete-option', key: 'genre', option: 'rpg' },
  ].map(op => ({ op: op as PropertyOp })))('$op.kind: guarda a operação, os pares e os arquivos com os bytes certos', async ({ op }) => {
    const before = tree(v.dir)
    const s = await start(op)
    expect(s.state).toBe('done')
    const after = tree(v.dir)
    const o = only()
    expect(o).toMatchObject({ id: s.id, base: BASE, op, username: 'ana', state: 'done', complete: true })
    expect(o.plan).toMatchObject({ kind: op.kind })
    const changed = Object.keys(after).filter(f => f.endsWith('.md') && before[f] !== after[f])
    expect(changed.length).toBe(s.written)
    expect(changed.length).toBeGreaterThan(0)
    expect(pairs()).toEqual(Object.fromEntries(changed.map(f => [f.slice(0, -3), [before[f], after[f]]])))
    expect(files('before')).toEqual(configOf(before))
    expect(files('after')).toEqual(configOf(after))
  })

  it('sem nenhuma nota a mudar e sem types.json: completa, com o arquivo ausente guardado', async () => {
    for (const i of [1, 2, 3]) fs.rmSync(path.join(v.dir, `Games/N${i}.md`))
    fs.rmSync(path.join(v.dir, TYPES))
    expect(await start({ kind: 'create', key: 'nova', format: 'number' })).toMatchObject({ state: 'done', written: 0 })
    expect(only()).toMatchObject({ state: 'done', complete: true })
    expect(files('before')![1]).toBeNull()
    expect(files('after')).toEqual(configOf(tree(v.dir)))
  })

  it('a operação termina no histórico antes de a pendência sair', async () => {
    const unlink = fsp.unlink
    const seen: string[] = []
    vi.spyOn(fsp, 'unlink').mockImplementation(async p => {
      if (String(p) === pendingFile()) seen.push(only().state)
      return unlink(p)
    })
    await start()
    expect(seen).toEqual(['done'])
  })

  it('recusada no início: nada se registra', async () => {
    await expect(start({ kind: 'rename', key: 'rating', to: 'genre' })).rejects.toThrow()
    expect(operations()).toEqual([])
  })

  it('a varredura do começo que falha não impede a operação nem muda o que ela conta', async () => {
    await later()
    db.code = 'SQLITE_FULL'
    db.fails = () => db.calls === 1
    db.calls = 0
    const s = await start()
    expect(s).toMatchObject({ state: 'done', written: 3, failures: [] })
    expect(v.read('Games/N1.md')).toContain('nota: 1')
    expect(only().complete).toBe(true)
    expect(vi.mocked(console.warn).mock.calls).toEqual([[expect.stringMatching(/^\[history\] "v": .*SQLITE_FULL$/)]])
  })

  it('a varredura do começo que acha o banco preso põe o histórico em pausa: a operação não espera de novo', async () => {
    await later()
    db.fails = () => true
    db.calls = 0
    const s = await start()
    expect(s).toMatchObject({ state: 'done', written: 3, failures: [] })
    expect(db.calls).toBe(1)
    expect(vi.mocked(console.warn).mock.calls).toEqual([[expect.stringMatching(/^\[history\] .*SQLITE_BUSY.*; nova tentativa só daqui a 30 s$/)]])
    db.fails = () => false
    expect(operations()).toEqual([])
  })

  it('sem histórico no vault, ou com ele em pausa, não há varredura antes', async () => {
    const swept = () => readHistory(v.dir, h => h.live().map(n => n.path))
    v.write('Fora.md', 'nota fora da base\n')
    await start()
    expect(swept()).not.toContain('Fora')
    db.fails = () => true
    await captured(v.dir, 'Games/N1', Buffer.from('a'), Buffer.from('b'), { source: 'app' }, async () => false)
    db.fails = () => false
    await start({ kind: 'create', key: 'nova', format: 'number' })
    expect(swept()).not.toContain('Fora')
  })

  it('nota que mudou de caixa no disco depois do início: completa', async ctx => {
    if (!fs.existsSync(path.join(v.dir, 'games/n2.MD'))) ctx.skip()
    opHooks.beforeNote = p => {
      if (p === 'Games/N2') fs.renameSync(path.join(v.dir, 'Games/N2.md'), path.join(v.dir, 'Games/n2.md'))
    }
    expect((await start()).state).toBe('done')
    expect(only().complete).toBe(true)
    expect(Object.keys(pairs()!).sort()).toEqual(['Games/N1', 'Games/N3', 'Games/n2'])
  })
})

describe('mais de uma rodada', () => {
  // `nota` já existe em N2: a nota falha.
  const blockN2 = () => v.write('Games/N2.md', note('rating: 2\nRating: 2\n'))

  it('Continuar com a configuração pronta soma ao mesmo registro', async () => {
    blockN2()
    const before = tree(v.dir)
    const s = await start()
    expect(s.state).toBe('incomplete')
    expect(only()).toMatchObject({ state: 'running', complete: false, finishedAt: null })
    const read = await readPending('v')
    expect(read).toMatchObject({ kind: 'ok', pending: { configDone: true, history: { written: ['Games/N1', 'Games/N3'] } } })

    v.write('Games/N2.md', note('rating: 2\n'))
    const fixed = tree(v.dir)['Games/N2.md']
    expect((await resume()).state).toBe('done')
    const after = tree(v.dir)
    expect(only()).toMatchObject({ id: s.id, username: 'ana', state: 'done', complete: true })
    expect(pairs()).toEqual({
      'Games/N1': [before['Games/N1.md'], after['Games/N1.md']],
      'Games/N2': [fixed, after['Games/N2.md']],
      'Games/N3': [before['Games/N3.md'], after['Games/N3.md']],
    })
    // A declaração velha só saiu do types.json na segunda rodada.
    expect(files('before')).toEqual(configOf(before))
    expect(files('after')).toEqual(configOf(after))
  })

  it('Abandonar encerra o registro, completo quanto ao que foi gravado', async () => {
    blockN2()
    await start()
    expect((await abandonOperation(v.vault)).state).toBe('done')
    expect(only()).toMatchObject({ state: 'abandoned', complete: true })
    expect(Object.keys(pairs()!)).toEqual(['Games/N1', 'Games/N3'])
  })

  it('Abandonar que mantém a pendência deixa a operação em andamento', async () => {
    await crash('Games/N2', 'beforeNote')
    obsidianTypesHooks.beforeCommit = () => {
      throw Object.assign(new Error('cheio'), { code: 'ENOSPC' })
    }
    expect((await abandonOperation(v.vault)).state).toBe('incomplete')
    expect(only().state).toBe('running')
    obsidianTypesHooks.beforeCommit = () => {}
    expect((await abandonOperation(v.vault)).state).toBe('done')
    expect(only()).toMatchObject({ state: 'abandoned', complete: true })
    expect(files('after')).toEqual(configOf(tree(v.dir)))
  })

  it('Abandonar com o plano ilegível: encerrada, nunca completa', async () => {
    await crash('Games/N2')
    editPending(p => (p.plan = { kind: 'futuro' }))
    await abandonOperation(v.vault)
    expect(only()).toMatchObject({ state: 'abandoned', complete: false })
  })

  it.each([
    ['Continuar', resume, 'done'],
    ['Abandonar', () => abandonOperation(v.vault), 'abandoned'],
  ])('queda depois de gravar a nota e antes da pendência, com %s: o par entra', async (_name, finish, state) => {
    const before = tree(v.dir)
    await crash('Games/N2', 'afterNote', true)
    expect(Object.keys(pairs()!)).not.toContain('Games/N2')
    expect((await finish()).state).toBe('done')
    await later()
    expect(only()).toMatchObject({ state, complete: true })
    expect(pairs()!['Games/N2']).toEqual([before['Games/N2.md'], tree(v.dir)['Games/N2.md']])
  })

  it('nota que a operação não chegou a tocar e já está pronta: completa', async () => {
    v.write('Games/N3.md', note('genre: rpg\n'))
    await crash('Games/N1')
    v.write('Games/N2.md', note('nota: 2\ngenre: rpg\n'))
    await resume()
    expect(only()).toMatchObject({ state: 'done', complete: true })
    expect(Object.keys(pairs()!)).toEqual(['Games/N1'])
  })

  it('nota que falhou e foi arrumada à mão antes de Continuar: completa', async () => {
    blockN2()
    await start()
    v.write('Games/N2.md', note('nota: 2\n'))
    expect((await resume()).state).toBe('done')
    expect(only()).toMatchObject({ state: 'done', complete: true })
  })

  it.each([false, true])('nota gravada antes da queda e editada depois (grafia nova: %s): nunca completa', async renamed => {
    await crash('Games/N2', 'afterNote', true)
    v.write('Games/N2.md', `${v.read('Games/N2.md')}Mais texto.\n`)
    if (renamed) fs.renameSync(path.join(v.dir, 'Games/N2.md'), path.join(v.dir, 'Games/n2.md'))
    expect((await resume()).state).toBe('done')
    await later()
    expect(only()).toMatchObject({ state: 'done', complete: false })
  })

  it('nota que já estava pronta no começo da primeira rodada não registra nada', async () => {
    v.write('Games/N2.md', note('genre: rpg\n'))
    await start()
    expect(only().complete).toBe(true)
    expect(readHistory(v.dir, h => h.last('Games/N2'))).toBeNull()
  })
})

describe('histórico com defeito', () => {
  it.each(['SQLITE_BUSY', 'SQLITE_CORRUPT'])('%s do começo ao fim: a operação termina igual, sem registro', async code => {
    db.code = code
    db.fails = () => true
    expect(await start()).toMatchObject({ state: 'done', written: 3, failures: [] })
    expect(v.read('Games/N3.md')).toContain('nota: 3')
    db.fails = () => false
    expect(operations()).toEqual([])
    // O banco preso custa uma espera só.
    if (code === 'SQLITE_BUSY') expect(db.calls).toBe(1)
  })

  // As transações: começo, uma por nota, o fecho da última, arquivos antes, arquivos depois, fim.
  it.each([
    ['começo', [1], 8],
    ['primeira nota', [2], 8],
    // Com a nota anterior por fechar: ela se fecha à parte (a 5), e a abertura se tenta de novo.
    ['última nota', [4, 6], 9],
    ['arquivos antes', [6], 8],
    ['arquivos depois', [7], 8],
  ])('só o registro de %s falha, sem pausa: nunca completa', async (_name, at, total) => {
    let n = 0
    db.code = 'SQLITE_CORRUPT'
    db.fails = () => at.includes(++n)
    expect((await start()).state).toBe('done')
    expect(n).toBe(total)
    await later()
    expect(only()).toMatchObject({ state: 'done', complete: false })
  })

  it('versão que não se fecha: as outras notas têm par, e nunca completa', async () => {
    db.stuck = true
    opHooks.beforeCommit = p => {
      if (p !== 'Games/N2') return
      opHooks.beforeCommit = () => {}
      v.write('Games/N2.md', note('rating: 20\n'))
    }
    expect(await start()).toMatchObject({ state: 'done', written: 3, failures: [] })
    await later()
    expect(only()).toMatchObject({ state: 'done', complete: false })
    expect(Object.keys(pairs()!)).toEqual(expect.arrayContaining(['Games/N1', 'Games/N3']))
  })

  it('o conteúdo de uma tentativa cancelada se corrompe: a operação sai completa', async () => {
    const body = randomBytes(40_000).toString('base64')
    v.write('Games/N2.md', note('rating: 2\n', body))
    opHooks.beforeCommit = p => {
      if (p !== 'Games/N2') return
      opHooks.beforeCommit = () => {}
      // Outro programa muda a nota: a primeira tentativa se cancela, com o conteúdo dela estragado.
      v.write('Games/N2.md', note('rating: 20\n'))
      breakPages(v.dir, Buffer.from(note('nota: 2\n', body)))
    }
    expect(await start()).toMatchObject({ state: 'done', written: 3, failures: [] })
    expect(v.read('Games/N2.md')).toContain('nota: 20')
    expect(only()).toMatchObject({ state: 'done', complete: true })
    expect(Object.keys(pairs()!).sort()).toEqual(['Games/N1', 'Games/N2', 'Games/N3'])
    expect(files('after')).toEqual(configOf(tree(v.dir)))
  })

  it('escrita sem o histórico, e a queda logo depois: a perda sobrevive à varredura e ao Continuar', async () => {
    opHooks.beforeNote = p => {
      if (p === 'Games/N2') db.fails = () => true
    }
    await crash('Games/N2')
    opHooks.beforeNote = () => {}
    await later()
    expect((await resume()).state).toBe('done')
    await later()
    expect(only()).toMatchObject({ state: 'done', complete: false })
  })

  it('a perda da primeira rodada vale depois de Continuar', async () => {
    v.write('Games/N2.md', note('rating: 2\nRating: 2\n'))
    let n = 0
    db.code = 'SQLITE_CORRUPT'
    db.fails = () => ++n === 2
    expect((await start()).state).toBe('incomplete')
    expect(await readPending('v')).toMatchObject({ pending: { history: { lost: true } } })
    v.write('Games/N2.md', note('rating: 2\n'))
    expect((await resume()).state).toBe('done')
    await later()
    expect(only().complete).toBe(false)
  })
})

describe('arquivos de configuração', () => {
  it('outro programa muda o types.json durante os passos: nunca completa, e a operação termina', async () => {
    let once = true
    obsidianTypesHooks.beforeCommit = file => {
      if (once) fs.writeFileSync(file, JSON.stringify({ types: { rating: 'number', outra: 'date' } }))
      once = false
    }
    expect((await start()).state).toBe('done')
    expect(JSON.parse(v.read(TYPES)).types).toEqual({ outra: 'date', nota: 'number' })
    expect(only()).toMatchObject({ state: 'done', complete: false })
  })

  it('arquivo que não se lê é perda, e não ausência', async () => {
    const read = fsp.readFile
    // Depois da última nota: no começo, a própria operação recusa.
    opHooks.afterNote = p => {
      if (p !== 'Games/N3') return
      vi.spyOn(fsp, 'readFile').mockImplementation(((file: string, ...rest: unknown[]) =>
        String(file).endsWith('types.json')
          ? Promise.reject(Object.assign(new Error('x'), { code: 'EIO' }))
          : read(file, ...(rest as []))) as typeof fsp.readFile)
    }
    expect((await start({ kind: 'delete-option', key: 'genre', option: 'rpg' })).state).toBe('done')
    expect(only()).toMatchObject({ state: 'done', complete: false })
  })
})

describe('a troca da nota chega ao disco e mesmo assim dá erro', () => {
  const failAfterRename = (code: string, then = () => {}) => {
    const rename = fsp.rename
    let once = true
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to)
      if (!once || !String(to).endsWith('N2.md')) return
      once = false
      then()
      throw Object.assign(new Error('rede'), { code })
    })
  }

  // Com EBUSY a troca se tenta de novo, vê a nota mudada, e a operação a acha pronta.
  it.each([['EIO', 'incomplete'], ['ENOENT', 'incomplete'], ['EBUSY', 'done']])('%s: a nota tem par', async (code, first) => {
    const before = tree(v.dir)
    failAfterRename(code)
    expect((await start()).state).toBe(first)
    if (first === 'incomplete') expect((await resume()).state).toBe('done')
    expect(only()).toMatchObject({ state: 'done', complete: true })
    expect(pairs()!['Games/N2']).toEqual([before['Games/N2.md'], tree(v.dir)['Games/N2.md']])
  })

  it.each([
    ['Continuar', resume],
    ['Abandonar', () => abandonOperation(v.vault)],
  ])('e a nota não se lê: %s, com ela de volta, põe o par', async (_name, finish) => {
    const before = tree(v.dir)
    const read = fsp.readFile
    let blocked = false
    vi.spyOn(fsp, 'readFile').mockImplementation(((file: string, ...rest: unknown[]) =>
      blocked && String(file).endsWith('N2.md')
        ? Promise.reject(Object.assign(new Error('rede'), { code: 'EIO' }))
        : read(file, ...(rest as []))) as typeof fsp.readFile)
    failAfterRename('EIO', () => (blocked = true))
    expect((await start()).state).toBe('incomplete')
    expect(readHistory(v.dir, h => h.openIntents(only().id))).toEqual(['Games/N2'])
    blocked = false
    expect((await finish()).state).toBe('done')
    expect(only().complete).toBe(true)
    expect(pairs()!['Games/N2']).toEqual([before['Games/N2.md'], tree(v.dir)['Games/N2.md']])
  })
})

// Uma cópia do disco logo depois de cada transação do histórico é uma queda ali: `check` roda com cada
// uma já retomada por outro processo.
describe('queda logo depois de cada transação', () => {
  async function eachCrash(run: () => Promise<unknown>, check: (state: string) => void): Promise<void> {
    const copies: string[] = []
    db.committed = () => {
      const copy = makeRoot()
      copies.push(copy)
      fs.cpSync(root, copy, { recursive: true })
    }
    await run()
    db.committed = () => {}
    expect(copies.length).toBeGreaterThan(2)
    const [mainRoot, main] = [root, v]
    try {
      for (const copy of copies) {
        if (!fs.existsSync(path.join(copy, 'data', 'v', 'pending-operation.json'))) continue
        closeHistory()
        forgetOpsState()
        forgetCapture()
        root = copy
        v = makeVault(copy, 'v')
        vi.mocked(process.cwd).mockReturnValue(copy)
        agePending(copy, 'v')
        const { state } = await resume()
        await later()
        check(state)
      }
    } finally {
      ;[root, v] = [mainRoot, main]
      copies.forEach(removeRoot)
    }
  }

  it('outro programa mudou o types.json durante os passos: nenhuma sai completa com a mudança', async () => {
    let edited = false
    obsidianTypesHooks.beforeCommit = file => {
      if (edited) return
      edited = true
      fs.writeFileSync(file, JSON.stringify({ types: { rating: 'number', outra: 'date' } }))
    }
    await eachCrash(start, state => {
      expect(state).toBe('done')
      // Antes da mudança, a retomada é uma operação comum.
      const changed = Object.hasOwn(JSON.parse(v.read(TYPES)).types, 'outra')
      expect(only()).toMatchObject({ state: 'done', complete: !changed })
    })
  })

  it('banco apagado entre as rodadas: nenhuma sai completa', async () => {
    v.write('Games/N1.md', note('genre: fps\n'))
    v.write('Games/N2.md', note('rating: 2\nRating: 2\n'))
    v.write('Games/N3.md', note('genre: rpg\n'))
    await start()
    closeHistory()
    fs.rmSync(historyFile(v.dir))
    v.write('Games/N2.md', note('rating: 2\n'))
    await eachCrash(resume, () => expect(only()).toMatchObject({ state: 'done', complete: false }))
  })
})

describe('pendência', () => {
  it('antiga, sem id: a retomada não registra nada e termina', async () => {
    await crash('Games/N1', 'beforeNote')
    closeHistory()
    fs.rmSync(historyFile(v.dir))
    editPending(p => {
      delete p.id
      delete p.history
    })
    expect((await resume()).state).toBe('done')
    expect(operations()).toEqual([])
  })

  it('com id e sem o campo: legível, e a operação nunca sai completa', async () => {
    await crash('Games/N2')
    editPending(p => delete p.history)
    expect((await resume()).state).toBe('done')
    await later()
    expect(only()).toMatchObject({ state: 'done', complete: false })
  })

  it('mais notas gravadas do que as registradas: nunca completa', async () => {
    await crash('Games/N3', 'beforeNote')
    editPending(p => (p.history as { written: string[] }).written.pop())
    expect((await resume()).state).toBe('done')
    await later()
    expect(only()).toMatchObject({ state: 'done', complete: false })
  })

  it('banco apagado entre as rodadas: nunca completa', async () => {
    await crash('Games/N1', 'beforeNote')
    closeHistory()
    fs.rmSync(historyFile(v.dir))
    expect((await resume()).state).toBe('done')
    expect(only()).toMatchObject({ state: 'done', complete: false })
  })

  it('campo malformado: a pendência não se lê', async () => {
    await crash('Games/N2')
    editPending(p => (p.history = { written: [1] }))
    expect(getOperation('v').state).toBe('incomplete')
    expect((await readPending('v')).kind).toBe('malformed')
  })
})

it('captured avisa antes da escrita que passa sem o histórico, e só dela', async () => {
  const steps: string[] = []
  const write = async () => steps.push('write') > 0
  const missed = async () => void steps.push('missed')
  const comment = Buffer.from('---\nnote_type: comment\nparent: M\n---\n')
  await captured(v.dir, 'Games/N1', Buffer.from('a'), Buffer.from('b'), { source: 'app' }, write, 'now', missed)
  expect(steps).toEqual(['write'])
  await captured(v.dir, 'Games/N1', Buffer.from('b'), comment, { source: 'app' }, write, 'now', missed)
  expect(steps).toEqual(['write', 'missed', 'write'])
  withHistory(v.dir, h => expect(h.versions('Games/N1', { limit: 9 }).versions).toHaveLength(2))
})
