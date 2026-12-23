// Execução, concorrência e retomada do motor de operações (`lib/property-ops.ts`), num vault de
// 30 notas em pasta temporária. O build é mock (`runRebuild`), exceto no teste que confere que
// o build real não apaga a pendência.
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RebuildResult } from '@/lib/rebuild'

const runRebuild = vi.fn<(...a: unknown[]) => Promise<RebuildResult>>(() => Promise.resolve({ ok: true, output: '' }))
vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (...a: unknown[]) => runRebuild(...a),
}))

import { buildVault } from '@/builder/pipeline'
import { readFrontmatterData } from '@/lib/frontmatter-edit'
import { closeHistory } from '@/lib/history-store'
import {
  OperationLostChanged,
  OperationRefused,
  abandonOperation,
  continueOperation,
  getOperation,
  opHooks,
  operationDone,
  previewContinue,
  previewOperation,
  relinkBase,
  startOperation,
  type OpStatus,
  type PropertyOp,
} from '@/lib/property-ops'
import { editProperty } from '@/lib/property-store'
import { STAMP_EVERY_MS, isStale } from '@/lib/property-pending'
import { agePending, forgetOpsState, livePending, makeRoot, makeVault, note, removeRoot, tree, type TestVault } from './property-ops-fixture'

const BASE = 'Notes/My Base.base'
// Cada nota gravada passa pelo histórico: um teste daqui leva por volta de 1 s, e uma parada da
// máquina não pode reprová-lo.
vi.setConfig({ testTimeout: 15_000 })

/** Continuar que aceita qualquer perda (os testes que não tratam da perda). */
const ALL_LOST = { confirmedLost: 1_000_000 }
const BOM = String.fromCharCode(0xfeff)

const MY_BASE = [
  'filters:',
  '  and:',
  '    - file.inFolder("Games")',
  'views:',
  '  - type: table',
  '    name: Tabela',
  '    order:',
  '      - file.name',
  '      - note.rating',
  '      - genre',
  '    filters:',
  '      and:',
  '        - rating',
  '',
].join('\n')

const CONFIG = {
  version: 2,
  properties: {},
  bases: {
    [BASE]: {
      order: ['rating', 'genre'],
      properties: { genre: { format: 'multi-select', options: [{ name: 'rpg' }, { name: 'fps', color: 'red' }] } },
    },
  },
}

const pad = (i: number) => String(i).padStart(2, '0')

function seed(t: TestVault): void {
  t.write(BASE, MY_BASE)
  t.write('.obsidian/types.json', `${JSON.stringify({ types: { rating: 'number' } }, null, 2)}\n`)
  t.write('.vaultwright/properties.json', `${JSON.stringify(CONFIG, null, 2)}\n`)
  for (let i = 1; i <= 30; i++) {
    t.write(`Games/N${pad(i)}.md`, note(`status: todo\nrating: ${i}\ngenre:\n  - ${i % 3 === 0 ? 'fps' : 'rpg'}\n`))
  }
  t.write('Games/N03.md', note('status: todo\nRating: 3\ngenre:\n  - fps\n'))
  t.write('Games/N04.md', note('status: todo\ngenre:\n  - rpg\n'))
  t.write('Games/N05.md', 'Sem frontmatter.\n')
  t.write('Games/N06.md', '---\n---\nVazio.\n')
  t.write('Games/N07.md', `${BOM}---\r\nstatus: todo\r\nrating: 7\r\ngenre:\r\n  - rpg\r\n---\r\nCorpo.\r\n`)
  t.write('Games/N11.md', note('status: todo\nrating: 11\ngenre:\n  - rpg\n  - fps\n'))
  t.write('Other/O.md', note('status: todo\n'))
}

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
  seed(v)
})

afterEach(() => {
  opHooks.beforeNote = () => {}
  opHooks.afterNote = () => {}
  opHooks.beforeCommit = () => {}
  opHooks.beforePending = () => {}
  vi.restoreAllMocks()
  forgetOpsState()
  removeRoot(root)
})

async function run(t: TestVault, op: PropertyOp, confirmedLost = 1000): Promise<OpStatus> {
  const s = await startOperation(t.vault, BASE, op, { confirmedLost, username: 'ana' })
  expect(s.state).toBe('running')
  return operationDone(t.vault.slug)
}

const fm = (t: TestVault, rel: string): Record<string, unknown> => {
  const r = readFrontmatterData(t.read(rel))
  if (!r.ok) throw new Error(`frontmatter ilegível: ${rel}`)
  return r.data
}
const types = (t: TestVault) => JSON.parse(t.read('.obsidian/types.json')).types
const entry = (t: TestVault) => JSON.parse(t.read('.vaultwright/properties.json')).bases[BASE]
const pendingPath = (slug = 'v') => path.join(root, 'data', slug, 'pending-operation.json')

/** Pausa de verdade (o relógio falso dos testes só cobre o `setInterval`): dá tempo à E/S do disco. */
const realPause = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
/** Espera `cond` se cumprir, conferindo a cada 10 ms por até `ms`; um erro na conferência conta como não. */
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  for (;;) {
    let ok = false
    try {
      ok = cond()
    } catch {
      ok = false
    }
    if (ok) return
    if (Date.now() > end) throw new Error('a condição não se cumpriu a tempo')
    await realPause(10)
  }
}

describe('as cinco operações', () => {
  it('criar: todas as notas, o types.json e o .vaultwright; o .base não muda; um build', async () => {
    const baseBefore = v.read(BASE)
    const s = await run(v, { kind: 'create', key: ' prioridade ', format: 'select' })
    expect(s).toMatchObject({ state: 'done', done: 30, total: 30, failures: [] })
    // A nota gravada segue a `order` da base depois da operação (`rating`, `genre`, `prioridade`).
    expect(v.read('Games/N01.md')).toBe(note('rating: 1\ngenre:\n  - rpg\nprioridade:\nstatus: todo\n'))
    expect(v.read('Games/N05.md')).toBe('---\nprioridade:\n---\nSem frontmatter.\n')
    expect(v.read('Games/N06.md')).toBe('---\nprioridade:\n---\nVazio.\n')
    expect(v.read('Games/N07.md')).toBe(
      `${BOM}---\r\nrating: 7\r\ngenre:\r\n  - rpg\r\nprioridade:\r\nstatus: todo\r\n---\r\nCorpo.\r\n`,
    )
    expect(v.read('Other/O.md')).toBe(note('status: todo\n'))
    expect(v.read(BASE)).toBe(baseBefore)
    expect(types(v)).toEqual({ rating: 'number', prioridade: 'text' })
    expect(entry(v).order).toEqual(['rating', 'genre', 'prioridade'])
    expect(entry(v).properties.prioridade).toEqual({ format: 'select' })
    expect(fs.existsSync(pendingPath())).toBe(false)
    expect(runRebuild).toHaveBeenCalledTimes(1)
    expect(runRebuild.mock.calls[0][0]).toBe('v')
    expect((runRebuild.mock.calls[0][1] as { first: string[] }).first).toHaveLength(20)
    expect(getOperation('v')).toMatchObject({ state: 'done', done: 30 })
  })

  it('renomear: chave em outra caixa, .base fora dos filtros, types.json e .vaultwright', async () => {
    const s = await run(v, { kind: 'rename', key: 'rating', to: 'nota' })
    expect(s).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('Games/N01.md')).toBe(note('nota: 1\ngenre:\n  - rpg\nstatus: todo\n'))
    expect(v.read('Games/N03.md')).toBe(note('nota: 3\ngenre:\n  - fps\nstatus: todo\n'))
    // Sem a chave, a nota não se grava, e por isso não se reordena.
    expect(v.read('Games/N04.md')).toBe(note('status: todo\ngenre:\n  - rpg\n'))
    expect(v.read('Games/N07.md')).toBe(`${BOM}---\r\nnota: 7\r\ngenre:\r\n  - rpg\r\nstatus: todo\r\n---\r\nCorpo.\r\n`)
    expect(v.read(BASE)).toBe(MY_BASE.replace('note.rating', 'note.nota'))
    expect(types(v)).toEqual({ nota: 'number' })
    expect(entry(v).order).toEqual(['nota', 'genre'])
    expect(runRebuild).toHaveBeenCalledTimes(1)
  })

  it('trocar o tipo: lista vira seleção, perda confirmada, opções e tipo', async () => {
    const s = await run(v, { kind: 'retype', key: 'genre', format: 'select' }, 1)
    expect(s).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('Games/N01.md')).toBe(note('rating: 1\ngenre: "rpg"\nstatus: todo\n'))
    expect(fm(v, 'Games/N11.md').genre).toBe('rpg')
    expect(v.read('Games/N05.md')).toBe('Sem frontmatter.\n')
    expect(types(v)).toEqual({ rating: 'number', genre: 'text' })
    expect(entry(v).properties.genre.format).toBe('select')
    expect(entry(v).properties.genre.options).toEqual([{ name: 'rpg' }, { name: 'fps', color: 'red' }])
    expect(runRebuild).toHaveBeenCalledTimes(1)
  })

  // A conversão não pode passar a citar imagem: separado nas vírgulas, o texto `y.png, x` (que não
  // cita) daria o item `y.png`, que cita.
  it('trocar o tipo: a nota cujo valor convertido passaria a citar imagem do vault é falha, sem gravar', async () => {
    const text = note('status: "y.png, x"\nrating: 8\n')
    v.write('Games/N08.md', text)
    const s = await run(v, { kind: 'retype', key: 'status', format: 'multi-select' })
    expect(s).toMatchObject({ state: 'incomplete', failures: [{ path: 'Games/N08', reason: 'image-value' }] })
    expect(v.read('Games/N08.md')).toBe(text)
    expect(fm(v, 'Games/N01.md').status).toEqual(['todo'])
  })

  // O texto que já citava imagem veio do vault (a API não grava um assim): a conversão só o preserva.
  it('trocar o tipo: texto do vault que já cita imagem converte como antes', async () => {
    v.write('Games/N09.md', note('status: x ![[a.png]] y\nrating: 9\n'))
    const s = await run(v, { kind: 'retype', key: 'status', format: 'multi-select' })
    expect(s).toMatchObject({ state: 'done', failures: [] })
    expect(fm(v, 'Games/N09.md').status).toEqual(['x ![[a.png]] y'])
    expect(fm(v, 'Games/N01.md').status).toEqual(['todo'])
  })

  it('duplicar: cópia logo depois da original, configuração copiada', async () => {
    const s = await run(v, { kind: 'duplicate', key: 'genre' })
    expect(s).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('Games/N01.md')).toBe(note('rating: 1\ngenre:\n  - rpg\ngenre (cópia):\n  - rpg\nstatus: todo\n'))
    expect(fm(v, 'Games/N11.md')['genre (cópia)']).toEqual(['rpg', 'fps'])
    expect(v.read('Games/N05.md')).toBe('Sem frontmatter.\n')
    expect(entry(v).properties['genre (cópia)']).toEqual(entry(v).properties.genre)
    expect(types(v)).toEqual({ rating: 'number' })
    // A segunda cópia ganha outro nome.
    runRebuild.mockClear()
    await run(v, { kind: 'duplicate', key: 'genre' })
    expect(Object.keys(fm(v, 'Games/N01.md'))).toEqual(['rating', 'genre', 'genre (cópia 2)', 'genre (cópia)', 'status'])
  })

  it('excluir: notas, coluna do .base, types.json e .vaultwright', async () => {
    const s = await run(v, { kind: 'delete', key: 'rating' }, 27)
    expect(s).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('Games/N01.md')).toBe(note('genre:\n  - rpg\nstatus: todo\n'))
    expect(v.read('Games/N03.md')).toBe(note('genre:\n  - fps\nstatus: todo\n'))
    expect(v.read(BASE)).not.toContain('note.rating')
    expect(v.read(BASE)).toContain('        - rating')
    expect(types(v)).toEqual({})
    expect(entry(v).order).toEqual(['genre'])
    expect(runRebuild).toHaveBeenCalledTimes(1)
  })

  it('excluir mantém o tipo quando outra nota do vault ainda usa a chave', async () => {
    v.write('Other/O.md', note('status: todo\nrating: 9\n'))
    await run(v, { kind: 'delete', key: 'rating' }, 27)
    expect(types(v)).toEqual({ rating: 'number' })
    expect(v.read('Other/O.md')).toBe(note('status: todo\nrating: 9\n'))
  })

  it('duplicar com a chave em outra caixa: a cópia usa a grafia do disco e pula nome usado fora do grupo', async () => {
    v.write('Other/O.md', note('status: todo\ngenre (cópia): x\n'))
    await run(v, { kind: 'duplicate', key: 'GENRE' })
    expect(Object.keys(fm(v, 'Games/N01.md'))).toEqual(['rating', 'genre', 'genre (cópia 2)', 'status'])
    expect(v.read('Other/O.md')).toBe(note('status: todo\ngenre (cópia): x\n'))
  })

  it('renomear para um nome declarado no types.json e sem uso tira a declaração velha', async () => {
    v.write('.obsidian/types.json', `${JSON.stringify({ types: { rating: 'number', estado: 'number' } }, null, 2)}\n`)
    await run(v, { kind: 'rename', key: 'status', to: 'estado' })
    expect(types(v)).toEqual({ rating: 'number' })
    expect(fm(v, 'Games/N01.md').estado).toBe('todo')
  })
})

describe('falhas e recusas na execução', () => {
  it('nota recusada vira falha, não é tocada, e as outras seguem', async () => {
    const anchored = note('status: todo\nrating: 8\ngenre: &g\n  - rpg\n')
    const twice = note('status: todo\nrating: 9\ngenre:\n  - rpg\nGenre:\n  - fps\n')
    v.write('Games/N08.md', anchored)
    v.write('Games/N09.md', twice)
    const s = await run(v, { kind: 'delete', key: 'genre' }, 30)
    expect(s.state).toBe('incomplete')
    expect(s.failures.map(f => f.path)).toEqual(['Games/N08', 'Games/N09'])
    expect(s.failures[1].reason).toBe('two-spellings')
    expect(v.read('Games/N08.md')).toBe(anchored)
    expect(v.read('Games/N09.md')).toBe(twice)
    expect(v.read('Games/N10.md')).toBe(note('rating: 10\nstatus: todo\n'))
    // A configuração foi gravada mesmo assim; a pendência guarda as que faltam.
    expect(entry(v).properties.genre).toBeUndefined()
    const p = JSON.parse(fs.readFileSync(pendingPath(), 'utf8'))
    expect(p.remaining).toEqual(['Games/N08', 'Games/N09'])
    expect(p.configDone).toBe(true)
    expect(runRebuild).toHaveBeenCalledTimes(1)
    expect(getOperation('v').state).toBe('incomplete')
  })

  it('perda maior que a confirmada recusa com a prévia nova e não grava', async () => {
    const before = tree(root)
    const e = await startOperation(v.vault, BASE, { kind: 'delete', key: 'rating' }, { confirmedLost: 3, username: 'ana' }).catch(
      (x: unknown) => x,
    )
    expect(e).toBeInstanceOf(OperationLostChanged)
    expect((e as OperationLostChanged).preview.lost).toBe(27)
    expect(tree(root)).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('segunda operação enquanto a primeira roda é "running"', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => (release = r))
    opHooks.beforeNote = p => (p === 'Games/N02' ? gate : undefined)
    await startOperation(v.vault, BASE, { kind: 'create', key: 'a', format: 'text' }, { confirmedLost: 0, username: 'ana' })
    const e = await startOperation(v.vault, BASE, { kind: 'create', key: 'b', format: 'text' }, { confirmedLost: 0, username: 'ana' }).catch(
      (x: unknown) => x,
    )
    expect((e as OperationRefused).code).toBe('running')
    expect(getOperation('v')).toMatchObject({ state: 'running', total: 30, base: BASE })
    release()
    expect((await operationDone('v')).state).toBe('done')
    expect(fm(v, 'Games/N30.md')).not.toHaveProperty('b')
  })

  it('manageProperties desligado: nada grava', async () => {
    const off = makeVault(root, 'off', { manageProperties: false })
    seed(off)
    const before = tree(off.dir)
    await expect(
      startOperation(off.vault, BASE, { kind: 'create', key: 'x', format: 'text' }, { confirmedLost: 0, username: 'ana' }),
    ).rejects.toMatchObject({ code: 'disabled' })
    await expect(continueOperation(off.vault, ALL_LOST)).rejects.toMatchObject({ code: 'disabled' })
    await expect(abandonOperation(off.vault)).rejects.toMatchObject({ code: 'disabled' })
    expect(tree(off.dir)).toEqual(before)
  })
})

describe('concorrência e retomada', () => {
  it('nota que muda no meio: a mudança de outro escritor fica e a operação também', async () => {
    let committed = false
    opHooks.beforeNote = p => {
      if (p === 'Games/N12') v.write('Games/N12.md', note('status: done\nrating: 12\ngenre:\n  - rpg\n'))
    }
    opHooks.beforeCommit = p => {
      if (p === 'Games/N13' && !committed) {
        committed = true
        v.write('Games/N13.md', note('status: done\nrating: 13\ngenre:\n  - rpg\n'))
      }
    }
    const s = await run(v, { kind: 'rename', key: 'rating', to: 'nota' })
    expect(s).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('Games/N12.md')).toBe(note('nota: 12\ngenre:\n  - rpg\nstatus: done\n'))
    expect(v.read('Games/N13.md')).toBe(note('nota: 13\ngenre:\n  - rpg\nstatus: done\n'))
  })

  it('nota que nunca para de mudar vira falha', async () => {
    let n = 0
    opHooks.beforeCommit = p => {
      if (p === 'Games/N14') v.write('Games/N14.md', note(`status: v${++n}\nrating: 14\n`))
    }
    const s = await run(v, { kind: 'rename', key: 'rating', to: 'nota' })
    expect(s.failures).toStrictEqual([{ path: 'Games/N14', reason: 'note-changed' }])
    expect(fs.readFileSync(pendingPath(), 'utf8')).not.toContain('"detail"')
  })

  it('erro do sistema ao gravar a nota: a falha leva o código no detail, na pendência também', async () => {
    opHooks.beforeCommit = p => {
      if (p === 'Games/N14') throw Object.assign(new Error('EIO'), { code: 'EIO' })
    }
    const s = await run(v, { kind: 'rename', key: 'rating', to: 'nota' })
    expect(s.failures).toStrictEqual([{ path: 'Games/N14', reason: 'write-error', detail: 'EIO' }])
    expect(fs.readFileSync(pendingPath(), 'utf8')).toContain('"detail": "EIO"')
  })

  it('erro com code que não é texto (como o de DOMException): a falha sai sem a chave detail', async () => {
    opHooks.beforeCommit = p => {
      if (p === 'Games/N14') throw Object.assign(new Error('numérico'), { code: 20 })
    }
    const s = await run(v, { kind: 'rename', key: 'rating', to: 'nota' })
    expect(s.failures).toStrictEqual([{ path: 'Games/N14', reason: 'write-error' }])
    expect(fs.readFileSync(pendingPath(), 'utf8')).not.toContain('"detail"')
  })

  it('interrupção e Continuar em outra instância: resultado igual ao da operação sem interrupção', async () => {
    const w = makeVault(root, 'w')
    seed(w)
    const op: PropertyOp = { kind: 'rename', key: 'rating', to: 'nota' }
    await run(w, op)

    opHooks.afterNote = p => {
      if (p === 'Games/N10') throw new Error('queda simulada')
    }
    await startOperation(v.vault, BASE, op, { confirmedLost: 0, username: 'ana' })
    await expect(operationDone('v')).rejects.toThrow('queda simulada')
    opHooks.afterNote = () => {}

    // Outro processo: estado novo. Com o carimbo recente, a operação ainda conta como viva.
    forgetOpsState()
    expect(getOperation('v').state).toBe('running')
    await expect(continueOperation(v.vault, ALL_LOST)).rejects.toMatchObject({ code: 'running' })
    agePending(root, 'v')
    expect(getOperation('v')).toMatchObject({ state: 'incomplete', done: 9, total: 30 })

    const touched: string[] = []
    opHooks.beforeCommit = p => {
      touched.push(p)
    }
    runRebuild.mockClear()
    await continueOperation(v.vault, ALL_LOST)
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    // A N10 já tinha o nome novo: não foi gravada de novo.
    expect(touched).not.toContain('Games/N10')
    expect(touched).toContain('Games/N11')
    expect(fs.existsSync(pendingPath())).toBe(false)
    expect(runRebuild).toHaveBeenCalledTimes(1)
    expect(tree(v.dir)).toEqual(tree(w.dir))
  })

  it('Abandonar conclui a configuração e lista as notas que ficaram', async () => {
    opHooks.afterNote = p => {
      if (p === 'Games/N28') throw new Error('queda simulada')
    }
    await startOperation(v.vault, BASE, { kind: 'rename', key: 'rating', to: 'nota' }, { confirmedLost: 0, username: 'ana' })
    await expect(operationDone('v')).rejects.toThrow()
    opHooks.afterNote = () => {}
    forgetOpsState()
    agePending(root, 'v')
    expect(types(v)).toEqual({ rating: 'number' })

    const s = await abandonOperation(v.vault)
    expect(s.state).toBe('done')
    // A N28 foi gravada antes da queda: já tem a operação e não entra na lista.
    expect(s.failures.map(f => f.path)).toEqual(['Games/N29', 'Games/N30'])
    expect(fs.existsSync(pendingPath())).toBe(false)
    expect(v.read(BASE)).toContain('note.nota')
    expect(types(v)).toEqual({ rating: 'number', nota: 'number' })
    expect(entry(v).order).toEqual(['nota', 'genre'])
    expect(v.read('Games/N29.md')).toContain('rating: 29')
    await expect(abandonOperation(v.vault)).rejects.toMatchObject({ status: 404 })
  })

  it('nota que falhou antes de uma queda fica para o Continuar', async () => {
    v.write('Games/N08.md', note('status: todo\nrating: 8\ngenre: &g\n  - rpg\n'))
    opHooks.afterNote = p => {
      if (p === 'Games/N10') throw new Error('queda simulada')
    }
    await startOperation(v.vault, BASE, { kind: 'delete', key: 'genre' }, { confirmedLost: 1000, username: 'ana' })
    await expect(operationDone('v')).rejects.toThrow('queda simulada')
    opHooks.afterNote = () => {}
    forgetOpsState()
    agePending(root, 'v')
    expect(JSON.parse(fs.readFileSync(pendingPath(), 'utf8')).remaining).toContain('Games/N08')

    v.write('Games/N08.md', note('status: todo\nrating: 8\ngenre:\n  - rpg\n'))
    await continueOperation(v.vault, ALL_LOST)
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('Games/N08.md')).toBe(note('rating: 8\nstatus: todo\n'))
  })

  it('Continuar com perda maior que a confirmada recusa com a prévia nova, sem gravar nem mexer na pendência', async () => {
    v.write('Games/N08.md', note('status: todo\nrating: 8\ngenre: &g\n  - rpg\n'))
    const s = await run(v, { kind: 'delete', key: 'genre' })
    expect(s.state).toBe('incomplete')
    // A N08 se conserta e passa a perder valor ao Continuar.
    v.write('Games/N08.md', note('status: todo\nrating: 8\ngenre:\n  - rpg\n'))
    const pending = fs.readFileSync(pendingPath())
    const before = tree(v.dir)
    expect((await previewContinue(v.vault))?.lost).toBe(1)

    const e = await continueOperation(v.vault, { confirmedLost: 0 }).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(OperationLostChanged)
    expect((e as OperationLostChanged).preview).toMatchObject({ total: 1, changed: 1, lost: 1 })
    expect(fs.readFileSync(pendingPath())).toEqual(pending)
    expect(tree(v.dir)).toEqual(before)
    expect(getOperation('v').state).toBe('incomplete')

    await continueOperation(v.vault, { confirmedLost: 1 })
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('Games/N08.md')).toBe(note('rating: 8\nstatus: todo\n'))
  })

  it('trocar o tipo retomado depois do types.json gravado parte do tipo do início', async () => {
    v.write('Games/N08.md', note('status: todo\nrating: &r 8\ngenre:\n  - rpg\n'))
    const s = await run(v, { kind: 'retype', key: 'rating', format: 'checkbox' })
    expect(s.state).toBe('incomplete')
    expect(types(v).rating).toBe('checkbox')
    expect(JSON.parse(fs.readFileSync(pendingPath(), 'utf8')).plan.fromType).toBe('number')
    expect(fm(v, 'Games/N01.md').rating).toBe(true)

    v.write('Games/N08.md', note('status: todo\nrating: 1\ngenre:\n  - rpg\n'))
    await continueOperation(v.vault, ALL_LOST)
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('Games/N08.md')).toBe(note('rating: true\ngenre:\n  - rpg\nstatus: todo\n'))
  })

  it('outro processo que assume a pendência para a rodada antiga sem gravar por cima', async () => {
    let stolen = false
    opHooks.afterNote = p => {
      if (p !== 'Games/N10' || stolen) return
      stolen = true
      const file = pendingPath()
      const pending = JSON.parse(fs.readFileSync(file, 'utf8'))
      pending.owner = 'outro-processo'
      fs.writeFileSync(file, JSON.stringify(pending))
    }
    await startOperation(v.vault, BASE, { kind: 'rename', key: 'rating', to: 'nota' }, { confirmedLost: 0, username: 'ana' })
    await expect(operationDone('v')).rejects.toMatchObject({ status: 409 })
    const pending = JSON.parse(fs.readFileSync(pendingPath(), 'utf8'))
    expect(pending.owner).toBe('outro-processo')
    // A rodada parou na nota seguinte e não aplicou a configuração.
    expect(v.read('Games/N12.md')).toContain('rating: 12')
    expect(types(v)).toEqual({ rating: 'number' })
  })

  it('Abandonar apaga uma pendência que não se lê', async () => {
    fs.mkdirSync(path.dirname(pendingPath()), { recursive: true })
    fs.writeFileSync(pendingPath(), '{')
    expect(getOperation('v').state).toBe('incomplete')
    expect((await abandonOperation(v.vault)).state).toBe('done')
    expect(fs.existsSync(pendingPath())).toBe(false)
  })

  it('com a pendência parada, o build não a apaga e a edição de valor funciona', async () => {
    v.write('Games/N08.md', note('status: todo\nrating: 8\ngenre: &g\n  - rpg\n'))
    await run(v, { kind: 'delete', key: 'genre' }, 30)
    const pending = fs.readFileSync(pendingPath())
    await buildVault(v.vault)
    expect(fs.readFileSync(pendingPath())).toEqual(pending)

    const r = await editProperty(v.vault, { path: 'Games/N20', key: 'status', value: 'done', expected: 'todo', confirm: false })
    expect(r.wrote).toBe(true)
    expect(v.read('Games/N20.md')).toBe(note('rating: 20\nstatus: "done"\n'))
    expect(getOperation('v').state).toBe('incomplete')
  })
})

describe('nomes estranhos', () => {
  const NFD = `Ac${String.fromCharCode(0x327)}a${String.fromCharCode(0x303)}o`
  const names = ['Nota: final', '# x', '- a', 'true', '123', '[x]', '__proto__', '🎲 dado', NFD]

  it('criar, renomear e excluir com nomes que pedem aspas no YAML', { timeout: 30_000 }, async () => {
    for (const name of names) {
      const s = await run(v, { kind: 'create', key: name, format: 'text' })
      expect(s.failures).toEqual([])
    }
    const data = fm(v, 'Games/N01.md')
    for (const name of names) expect(Object.hasOwn(data, name.normalize('NFC'))).toBe(true)
    expect(Object.hasOwn(types(v), '__proto__')).toBe(true)
    expect(entry(v).order).toEqual(['rating', 'genre', ...names.map(n => n.normalize('NFC'))])

    await run(v, { kind: 'rename', key: '__proto__', to: '[y]' })
    await run(v, { kind: 'delete', key: 'Nota: final' })
    const after = fm(v, 'Games/N07.md')
    expect(Object.hasOwn(after, '__proto__')).toBe(false)
    expect(Object.hasOwn(after, '[y]')).toBe(true)
    expect(Object.hasOwn(after, 'Nota: final')).toBe(false)
    expect(v.read('Games/N07.md').startsWith(`${BOM}---\r\n`)).toBe(true)
    expect(v.read('Games/N07.md')).not.toMatch(/[^\r]\n/)
  })
})

describe('rodada de correção: estado, pendência e configuração', () => {
  const crashAt = async (op: PropertyOp, at = 'Games/N10') => {
    opHooks.afterNote = p => {
      if (p === at) throw new Error('queda simulada')
    }
    await startOperation(v.vault, BASE, op, { confirmedLost: 1000, username: 'ana' })
    await expect(operationDone('v')).rejects.toThrow('queda simulada')
    opHooks.afterNote = () => {}
    forgetOpsState()
    agePending(root, 'v')
  }
  const vaultwrightText = () => v.read('.vaultwright/properties.json')

  it('recusa devolve o estado de antes: idle, ou o resultado da operação anterior', async () => {
    const refused: PropertyOp = { kind: 'create', key: 'rating', format: 'text' }
    await expect(startOperation(v.vault, BASE, refused, { confirmedLost: 0, username: 'ana' })).rejects.toMatchObject({ code: 'exists' })
    expect(getOperation('v').state).toBe('idle')
    expect((await run(v, { kind: 'create', key: 'nova', format: 'text' })).state).toBe('done')
    await expect(startOperation(v.vault, BASE, refused, { confirmedLost: 0, username: 'ana' })).rejects.toMatchObject({ code: 'exists' })
    expect(getOperation('v')).toMatchObject({ state: 'done', op: { kind: 'create', key: 'nova' } })
  })

  it('pendência apagada por outro processo no meio: a rodada para, sem gravar nota, configuração nem pendência', async () => {
    const config = vaultwrightText()
    const n13 = v.read('Games/N13.md')
    opHooks.beforeNote = p => {
      if (p === 'Games/N12') fs.rmSync(pendingPath())
    }
    await startOperation(v.vault, BASE, { kind: 'rename', key: 'rating', to: 'nota' }, { confirmedLost: 0, username: 'ana' })
    await expect(operationDone('v')).rejects.toThrow(/Outro processo/)
    expect(v.read('Games/N13.md')).toBe(n13)
    expect(vaultwrightText()).toBe(config)
    expect(fs.existsSync(pendingPath())).toBe(false)
    expect(getOperation('v').state).toBe('incomplete')
  })

  it('análise refeita com a pendência criada: recusa nessa hora apaga a própria pendência', async () => {
    // A nota com o nome novo aparece entre a primeira análise e a criação da pendência.
    opHooks.beforePending = () => v.write('Games/N12.md', note('status: todo\nnota: 1\nrating: 12\n'))
    const op: PropertyOp = { kind: 'rename', key: 'rating', to: 'nota' }
    await expect(startOperation(v.vault, BASE, op, { confirmedLost: 0, username: 'ana' })).rejects.toMatchObject({ code: 'exists' })
    expect(fs.existsSync(pendingPath())).toBe(false)
    // Perda que cresce nessa hora também: recusa com a prévia nova e sem pendência.
    opHooks.beforePending = () => v.write('Games/N13.md', note('status: todo\nrating: texto\n'))
    await expect(
      startOperation(v.vault, BASE, { kind: 'retype', key: 'rating', format: 'number' }, { confirmedLost: 0, username: 'ana' }),
    ).rejects.toBeInstanceOf(OperationLostChanged)
    expect(fs.existsSync(pendingPath())).toBe(false)
    expect(getOperation('v').state).toBe('idle')
  })

  it('Abandonar com o .base que não dá para reescrever: termina, com a falha listada', async () => {
    await crashAt({ kind: 'rename', key: 'rating', to: 'nota' })
    v.write(BASE, `${MY_BASE}views: [
`)
    const s = await abandonOperation(v.vault)
    expect(s.state).toBe('done')
    expect(s.failures.some(f => f.path === BASE)).toBe(true)
    expect(fs.existsSync(pendingPath())).toBe(false)
    expect(getOperation('v').state).toBe('done')
    // O resto da configuração foi gravado.
    expect(types(v)).toMatchObject({ nota: 'number' })
    expect(entry(v).order).toEqual(['nota', 'genre'])
  })

  it('Continuar com a configuração já gravada não a aplica de novo', async () => {
    opHooks.beforeCommit = p => {
      if (p === 'Games/N14') v.write('Games/N14.md', note(`status: v${Math.random()}\nrating: 14\n`))
    }
    const first = await run(v, { kind: 'rename', key: 'rating', to: 'nota' })
    expect(first.state).toBe('incomplete')
    opHooks.beforeCommit = () => {}
    // Alguém mexe na configuração depois: o Continuar não a reescreve.
    v.write('.vaultwright/properties.json', `${JSON.stringify(CONFIG, null, 2)}\n`)
    const config = vaultwrightText()
    forgetOpsState()
    agePending(root, 'v')
    await continueOperation(v.vault, ALL_LOST)
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(vaultwrightText()).toBe(config)
    expect(fm(v, 'Games/N14.md').nota).toBe(14)
    // Só a declaração velha do types.json sai, agora que nenhuma nota a usa.
    expect(types(v)).toEqual({ nota: 'number' })
  })

  it('plano ilegível: Abandonar não converte nem grava configuração, apaga a pendência e diz isso', async () => {
    await crashAt({ kind: 'retype', key: 'rating', format: 'text' })
    const p = JSON.parse(fs.readFileSync(pendingPath(), 'utf8'))
    p.plan = { kind: 'rename-option', key: 'rating' }
    fs.writeFileSync(pendingPath(), JSON.stringify(p))
    agePending(root, 'v')
    const config = vaultwrightText()
    const typesText = v.read('.obsidian/types.json')
    const n12 = v.read('Games/N12.md')
    const s = await abandonOperation(v.vault)
    expect(s.state).toBe('done')
    expect(s.failures[0]).toEqual({ path: BASE, reason: 'plan-unreadable' })
    expect(s.failures.some(f => f.path === 'Games/N12' && f.reason === 'unchecked')).toBe(true)
    expect(fs.existsSync(pendingPath())).toBe(false)
    expect(v.read('Games/N12.md')).toBe(n12)
    expect(vaultwrightText()).toBe(config)
    expect(v.read('.obsidian/types.json')).toBe(typesText)
  })

  it('excluir: nota de frontmatter ilegível que cita a chave, ou chave gerida por outra base, mantêm a declaração', async () => {
    v.write('Other/Quebrada.md', '---\nrating: 5\nrating: 6\n---\nCorpo.\n')
    expect((await run(v, { kind: 'delete', key: 'rating' })).state).toBe('done')
    expect(types(v)).toMatchObject({ rating: 'number' })

    const w = makeVault(root, 'w2', { manageProperties: true })
    seed(w)
    w.write('Notes/Other.base', 'filters:\n  and:\n    - file.inFolder("Other")\n')
    const config = { ...CONFIG, bases: { ...CONFIG.bases, 'Notes/Other.base': { order: [], properties: { rating: {} } } } }
    w.write('.vaultwright/properties.json', `${JSON.stringify(config, null, 2)}\n`)
    expect((await run(w, { kind: 'delete', key: 'rating' })).state).toBe('done')
    expect(types(w)).toMatchObject({ rating: 'number' })
  })
})

describe('segunda rodada de correção', () => {
  const abs = (rel: string, t = v) => path.join(t.dir, ...rel.split('/'))
  const errno = (code: string) => Object.assign(new Error(code), { code })
  const pending = () => JSON.parse(fs.readFileSync(pendingPath(), 'utf8'))
  const vaultwrightText = (t = v) => t.read('.vaultwright/properties.json')

  // Toda leitura de `file` (síncrona ou não) passa por `fault`: lança, devolve outro texto, ou
  // `undefined` = lê de verdade.
  function onRead(file: string, fault: () => string | undefined | void) {
    const same = (f: unknown) => typeof f === 'string' && path.resolve(f) === path.resolve(file)
    const readFile = fsp.readFile as (...x: unknown[]) => Promise<unknown>
    const readFileSync = fs.readFileSync as (...x: unknown[]) => unknown
    const out = (x: string, enc: unknown) => (enc === undefined ? Buffer.from(x, 'utf8') : x)
    const a = vi.spyOn(fsp, 'readFile').mockImplementation((async (f: unknown, ...r: unknown[]) => {
      const x = same(f) ? fault() : undefined
      return x === undefined ? readFile(f, ...r) : out(x as string, r[0])
    }) as typeof fsp.readFile)
    const b = vi.spyOn(fs, 'readFileSync').mockImplementation(((f: unknown, ...r: unknown[]) => {
      const x = same(f) ? fault() : undefined
      return x === undefined ? readFileSync(f, ...r) : out(x as string, r[0])
    }) as typeof fs.readFileSync)
    return () => {
      a.mockRestore()
      b.mockRestore()
    }
  }

  const crashAt = async (op: PropertyOp, at = 'Games/N10', t = v) => {
    opHooks.afterNote = p => {
      if (p === at) throw new Error('queda simulada')
    }
    await startOperation(t.vault, BASE, op, { confirmedLost: 1000, username: 'ana' })
    await expect(operationDone(t.vault.slug)).rejects.toThrow('queda simulada')
    opHooks.afterNote = () => {}
    forgetOpsState()
    agePending(root, t.vault.slug)
  }

  /** Um vault só com as notas dadas em `Games/`. */
  function small(slug: string, notes: Record<string, string>, declared: Record<string, string> = {}): TestVault {
    const t = makeVault(root, slug)
    t.write(BASE, 'filters:\n  and:\n    - file.inFolder("Games")\n')
    if (Object.keys(declared).length > 0) t.write('.obsidian/types.json', JSON.stringify({ types: declared }))
    for (const [name, frontmatter] of Object.entries(notes)) t.write(`Games/${name}.md`, note(frontmatter))
    return t
  }

  describe('item 1: três grafias do mesmo valor', () => {
    const sources: [string, string, Record<string, string>, string][] = [
      ['data declarada', '2024-01-05', { due: 'date' }, '05/01/2024'],
      ['data inferida', '2024-01-05', {}, '05/01/2024'],
      ['data e hora declarada', '2024-01-05T10:30', { due: 'datetime' }, '05/01/2024 10:30'],
      ['data e hora inferida', '2024-01-05T10:30', {}, '05/01/2024 10:30'],
    ]
    for (const [name, raw, declared, expected] of sources) {
      it.each(['text', 'select', 'url', 'email', 'phone'] as const)(`${name} → %s: as três iguais, e a prévia igual à execução`, async format => {
        const t = small('grafias', { A: `due: ${raw}\n`, B: `due: "${raw}"\n`, C: `due: '${raw}'\n`, D: 'due:\n' }, declared)
        const op: PropertyOp = { kind: 'retype', key: 'due', format }
        const preview = await previewOperation(t.vault, BASE, op)
        expect(preview).toMatchObject({ total: 4, changed: 3, lost: 0 })
        const before = tree(t.dir)
        const s = await run(t, op, 0)
        expect(s).toMatchObject({ state: 'done', failures: [] })
        for (const n of ['A', 'B', 'C']) expect([n, fm(t, `Games/${n}.md`).due]).toEqual([n, expected])
        const after = tree(t.dir)
        const written = Object.keys(after).filter(f => f.startsWith('Games/') && after[f] !== before[f])
        expect(written).toHaveLength(preview.changed)
        if (format === 'select') expect(entry(t).properties.due.options).toEqual([{ name: expected }])
      })
    }

    it('queda logo depois da nota gravada, e ela regravada com outras aspas: Continuar não converte de novo', async () => {
      const list = '\n  - "2024-01-05"\n'
      const t = small('queda', { A: `due:${list}`, B: `due:${list}`, C: `due:${list}` })
      await crashAt({ kind: 'retype', key: 'due', format: 'text' }, 'Games/B', t)
      expect(t.read('Games/B.md')).toBe(note('due: "2024-01-05"\n'))
      const p = JSON.parse(fs.readFileSync(pendingPath('queda'), 'utf8'))
      expect(p.remaining).toContain('Games/B')
      expect(p.writing).toEqual([{ path: 'Games/B', value: '2024-01-05' }])
      t.write('Games/B.md', note("due: '2024-01-05'\n"))
      expect((await previewContinue(t.vault))!.changed).toBe(1)
      await continueOperation(t.vault, ALL_LOST)
      expect(await operationDone('queda')).toMatchObject({ state: 'done', failures: [] })
      expect(t.read('Games/B.md')).toBe(note("due: '2024-01-05'\n"))
      expect(t.read('Games/C.md')).toBe(note('due: "2024-01-05"\n'))
    })

    it('idem ao Abandonar: a nota já gravada não é listada', async () => {
      const list = '\n  - "2024-01-05"\n'
      const t = small('queda2', { A: `due:${list}`, B: `due:${list}`, C: `due:${list}` })
      await crashAt({ kind: 'retype', key: 'due', format: 'text' }, 'Games/B', t)
      t.write('Games/B.md', note('due: 2024-01-05\n'))
      const s = await abandonOperation(t.vault)
      expect(s.state).toBe('done')
      expect(s.failures.map(f => f.path)).toEqual(['Games/C'])
    })

    it('a nota em curso só vai para a pendência ao trocar o formato, e sai quando termina', async () => {
      const seen: unknown[] = []
      opHooks.afterNote = () => {
        seen.push(pending().writing)
      }
      await run(v, { kind: 'retype', key: 'genre', format: 'select' })
      expect(seen).toContainEqual([{ path: 'Games/N01', value: 'rpg' }])
      expect(seen.every(w => w === undefined || (w as unknown[]).length <= 1)).toBe(true)
      seen.length = 0
      await run(v, { kind: 'rename', key: 'rating', to: 'nota' })
      expect(seen.every(w => w === undefined)).toBe(true)
    })
  })

  describe('item 2: trava momentânea na pendência', () => {
    const half = () => fs.readFileSync(pendingPath(), 'utf8').slice(0, 40)
    for (const fault of ['EBUSY', 'EPERM', 'EACCES', 'JSON pela metade']) {
      it.each([['no meio das notas', 'Games/N05'], ['antes da configuração', 'Games/N30']])(`${fault} %s: a operação termina`, async (_when, at) => {
        let armed = false
        opHooks.afterNote = p => {
          if (p === at) armed = true
        }
        const off = onRead(pendingPath(), () => {
          if (!armed) return undefined
          armed = false
          if (fault.startsWith('E')) throw errno(fault)
          return half()
        })
        const s = await run(v, { kind: 'rename', key: 'rating', to: 'nota' })
        off()
        expect(s).toMatchObject({ state: 'done', failures: [] })
        expect(fm(v, 'Games/N30.md').nota).toBe(30)
        expect(entry(v).order).toEqual(['nota', 'genre'])
        expect(fs.existsSync(pendingPath())).toBe(false)
      })
    }

    it('trava que passa das tentativas: não é perda da operação', async () => {
      let locked = false
      opHooks.beforeNote = p => {
        locked = p === 'Games/N05'
      }
      const off = onRead(pendingPath(), () => {
        if (locked) throw errno('EBUSY')
      })
      const s = await run(v, { kind: 'rename', key: 'rating', to: 'nota' })
      off()
      expect(s).toMatchObject({ state: 'done', failures: [] })
    })

    it('pendência que não se lê continua desta rodada: é regravada por cima', async () => {
      opHooks.beforeNote = p => {
        if (p === 'Games/N05') fs.writeFileSync(pendingPath(), '{')
      }
      const s = await run(v, { kind: 'rename', key: 'rating', to: 'nota' })
      expect(s).toMatchObject({ state: 'done', failures: [] })
      expect(fs.existsSync(pendingPath())).toBe(false)
    })

    it('uma trava na leitura da pendência não vira recusa "pending"', async () => {
      for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
        let armed = true
        const off = onRead(pendingPath(), () => {
          if (!armed) return undefined
          armed = false
          throw errno(code)
        })
        const r = await previewOperation(v.vault, BASE, { kind: 'create', key: 'nova', format: 'text' })
        off()
        expect([code, r.refusal]).toEqual([code, undefined])
      }
    })
  })

  describe('item 3: Abandonar não prende o vault', () => {
    const rename: PropertyOp = { kind: 'rename', key: 'rating', to: 'nota' }
    const cases: [string, () => void, string][] = [
      ['.base apagado', () => fs.rmSync(abs(BASE)), BASE],
      ['.base renomeado', () => fs.renameSync(abs(BASE), abs('Notes/Outra.base')), BASE],
      ['.base com YAML quebrado', () => v.write(BASE, 'a: [\n'), BASE],
      ['types.json malformado', () => v.write('.obsidian/types.json', '{'), '.obsidian/types.json'],
      ['.vaultwright malformado', () => v.write('.vaultwright/properties.json', '{'), '.vaultwright/properties.json'],
    ]
    it.each(cases)('%s: done com a falha, e a pendência sai', async (_name, damage, file) => {
      await crashAt(rename)
      damage()
      const s = await abandonOperation(v.vault)
      expect(s.state).toBe('done')
      expect(s.failures.filter(f => f.path === file)).toHaveLength(1)
      expect(s.failures.some(f => f.path === 'Games/N20')).toBe(true)
      expect(fs.existsSync(pendingPath())).toBe(false)
      expect(getOperation('v').state).toBe('done')
      await expect(abandonOperation(v.vault)).rejects.toThrow()
    })

    it('reescrita sempre recusada (falha depois da rodada inteira): Continuar não passa, Abandonar termina', async () => {
      // Citação num escalar em bloco: o remendo recusa.
      v.write(BASE, MY_BASE.replace('views:\n', 'views:\n  - type: cards\n    name: Cards\n    image: |-\n      rating\n'))
      expect((await run(v, rename)).state).toBe('incomplete')
      await continueOperation(v.vault, ALL_LOST)
      expect((await operationDone('v')).state).toBe('incomplete')
      const s = await abandonOperation(v.vault)
      expect(s).toMatchObject({ state: 'done', failures: [{ path: BASE, reason: 'base-unsafe' }] })
      expect((await previewOperation(v.vault, BASE, { kind: 'create', key: 'zz', format: 'text' })).refusal).toBeUndefined()
    })

    it('.base que saiu do disco, sem entrada no .vaultwright: nenhuma entrada órfã nasce, e outra base segue livre', async () => {
      const t = small('sementrada', { A: 'status: a\n', B: 'status: a\n' })
      t.write('Notes/O.base', 'filters:\n  and:\n    - file.inFolder("Z")\n')
      await crashAt({ kind: 'rename', key: 'status', to: 'estado' }, 'Games/A', t)
      fs.renameSync(abs(BASE, t), abs('Notes/Renomeada.base', t))
      const s = await abandonOperation(t.vault)
      expect(s.state).toBe('done')
      expect(t.exists('.vaultwright/properties.json')).toBe(false)
      const op: PropertyOp = { kind: 'create', key: 'zz', format: 'text' }
      expect((await previewOperation(t.vault, 'Notes/O.base', op)).refusal).toBeUndefined()
    })

    it('.base somente leitura: a gravação não passa sozinha, e o Abandonar termina', async () => {
      await crashAt(rename)
      fs.chmodSync(abs(BASE), 0o444)
      let s: OpStatus
      try {
        s = await abandonOperation(v.vault)
        expect(getOperation('v').state).toBe('done')
      } finally {
        fs.chmodSync(abs(BASE), 0o666)
      }
      expect(s.state).toBe('done')
      // No Windows o rename por cima dá EPERM; no POSIX a permissão do arquivo não o impede.
      if (process.platform === 'win32') expect(s.failures.some(f => f.path === BASE)).toBe(true)
      expect(fs.existsSync(pendingPath())).toBe(false)
    })

    const files: [string, string][] = [
      ['.base', BASE],
      ['types.json', '.obsidian/types.json'],
      ['.vaultwright', '.vaultwright/properties.json'],
    ]
    it.each(files)('arquivo preso (%s): a pendência fica incompleta, e depois conclui', async (_name, file) => {
      await crashAt(rename)
      const off = onRead(abs(file), () => {
        throw errno('EBUSY')
      })
      const s = await abandonOperation(v.vault)
      off()
      expect(s.state).toBe('incomplete')
      expect(s.failures.some(f => f.path === file)).toBe(true)
      expect(fs.existsSync(pendingPath())).toBe(true)
      expect(getOperation('v').state).toBe('incomplete')
      const again = await abandonOperation(v.vault)
      expect(again.state).toBe('done')
      expect(again.failures.some(f => f.path === file)).toBe(false)
      expect(entry(v).order).toEqual(['nota', 'genre'])
      expect(types(v)).toMatchObject({ nota: 'number' })
      expect(v.read(BASE)).toContain('note.nota')
    })

    it('arquivo preso: a pendência que o Abandonar mantém é lida parada na hora por outro processo, que abandona de novo', async () => {
      await crashAt(rename)
      const off = onRead(abs('.obsidian/types.json'), () => {
        throw errno('EBUSY')
      })
      const s = await abandonOperation(v.vault)
      off()
      expect(s.state).toBe('incomplete')
      forgetOpsState()
      expect(getOperation('v').state).toBe('incomplete')
      expect(await abandonOperation(v.vault)).toMatchObject({ state: 'done' })
      expect(fs.existsSync(pendingPath())).toBe(false)
    })

    it('arquivo preso: um Abandonar que perdeu a pendência para outro processo não grava a sua por cima', async () => {
      await crashAt(rename)
      // Enquanto este Abandonar lê a configuração, outro processo assume a pendência e roda.
      const off = onRead(abs('.obsidian/types.json'), () => {
        livePending(root, 'v')
        throw errno('EBUSY')
      })
      await expect(abandonOperation(v.vault)).rejects.toMatchObject({ status: 409 })
      off()
      const p = JSON.parse(fs.readFileSync(pendingPath(), 'utf8'))
      expect(p.owner).toBe('outro-processo')
      expect(p.stamp).not.toBe(0)
      forgetOpsState()
      expect(getOperation('v').state).toBe('running')
    })

    describe('o Abandonar demorado não divide a operação com outro processo', () => {
      // Dá a pendência a um dono vivo de outro processo na primeira leitura de `file`, e guarda o
      // texto que ele deixou nela.
      function takenOnRead(file: string): { theirs: () => string | undefined; off: () => void } {
        let theirs: string | undefined
        const off = onRead(abs(file), () => {
          if (theirs !== undefined) return
          livePending(root, 'v')
          theirs = fs.readFileSync(pendingPath(), 'utf8')
        })
        return { theirs: () => theirs, off }
      }

      it('perdeu a pendência enquanto lia as notas: 409, sem gravar a configuração nem apagar a do outro', async () => {
        await crashAt(rename)
        const before = tree(v.dir)
        // Preso numa nota, este Abandonar parece parado; outro processo assume a pendência e roda.
        const taken = takenOnRead('Games/N20.md')
        await expect(abandonOperation(v.vault)).rejects.toMatchObject({ status: 409 })
        taken.off()
        expect(taken.theirs()).toBeDefined()
        expect(tree(v.dir)).toEqual(before)
        expect(fs.readFileSync(pendingPath(), 'utf8')).toBe(taken.theirs())
        forgetOpsState()
        expect(getOperation('v').state).toBe('running')
      })

      it('perdeu a pendência ao ler a configuração: 409, sem gravá-la, e a pendência do outro fica', async () => {
        await crashAt(rename)
        const before = tree(v.dir)
        // A leitura da configuração é o último passo antes de gravá-la: congelado ali por mais de 30 s,
        // este Abandonar perde a pendência, e a configuração fica para o dono novo.
        const taken = takenOnRead('.obsidian/types.json')
        await expect(abandonOperation(v.vault)).rejects.toMatchObject({ status: 409 })
        taken.off()
        expect(taken.theirs()).toBeDefined()
        expect(tree(v.dir)).toEqual(before)
        expect(fs.readFileSync(pendingPath(), 'utf8')).toBe(taken.theirs())
        forgetOpsState()
        expect(getOperation('v').state).toBe('running')
      })

      it('enquanto lê as notas, o Abandonar renova o carimbo: os outros processos o veem vivo', async () => {
        await crashAt(rename)
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
        let release = () => {}
        let abandoning: Promise<OpStatus> | undefined
        try {
          let reached = () => {}
          const atNote = new Promise<void>(r => (reached = r))
          const gate = new Promise<void>(r => (release = r))
          const held = path.resolve(abs('Games/N20.md'))
          const readFile = fsp.readFile as (...x: unknown[]) => Promise<unknown>
          vi.spyOn(fsp, 'readFile').mockImplementation((async (f: unknown, ...r: unknown[]) => {
            if (typeof f === 'string' && path.resolve(f) === held) {
              reached()
              await gate
            }
            return readFile(f, ...r)
          }) as typeof fsp.readFile)
          abandoning = abandonOperation(v.vault)
          await atNote
          const mine = pending().owner
          // Preso na nota por mais de 30 s: o carimbo que o `takeOver` gravou já envelheceu.
          agePending(root, 'v')
          expect(isStale(pending())).toBe(true)
          await vi.advanceTimersByTimeAsync(STAMP_EVERY_MS)
          await until(() => !isStale(pending()))
          expect(pending().owner).toBe(mine)
          release()
          expect(await abandoning).toMatchObject({ state: 'done' })
          expect(fs.existsSync(pendingPath())).toBe(false)
        } finally {
          // Solto sempre: um Abandonar preso seguraria a fila de gravação do vault nos testes seguintes.
          release()
          await abandoning?.catch(() => undefined)
          vi.useRealTimers()
        }
      })
    })

    // Falhas do sistema que passam sozinhas (disco cheio, descritores esgotados, rede): a pendência
    // fica, porque sem ela a configuração não tem mais quem a grave.
    describe.each(['ENOSPC', 'EMFILE', 'ENFILE', 'EIO', 'EAGAIN', 'ETIMEDOUT', 'UNKNOWN'])('%s', code => {
      it.each(files)('ao ler (%s): a pendência fica incompleta, e depois conclui', async (_name, file) => {
        await crashAt(rename)
        const off = onRead(abs(file), () => {
          throw errno(code)
        })
        const s = await abandonOperation(v.vault)
        off()
        expect(s.state).toBe('incomplete')
        expect(s.failures.some(f => f.path === file)).toBe(true)
        expect(fs.existsSync(pendingPath())).toBe(true)
        const again = await abandonOperation(v.vault)
        expect(again.state).toBe('done')
        expect(entry(v).order).toEqual(['nota', 'genre'])
        expect(types(v)).toMatchObject({ nota: 'number' })
        expect(v.read(BASE)).toContain('note.nota')
      })

      it('ao gravar o temporário: a pendência fica incompleta', async () => {
        await crashAt(rename)
        const writeFile = fsp.writeFile as (...x: unknown[]) => Promise<void>
        const spy = vi.spyOn(fsp, 'writeFile').mockImplementation((async (f: unknown, ...r: unknown[]) => {
          if (typeof f === 'string' && path.resolve(f).startsWith(path.resolve(v.dir))) throw errno(code)
          return writeFile(f, ...r)
        }) as typeof fsp.writeFile)
        const s = await abandonOperation(v.vault)
        spy.mockRestore()
        expect(s.state).toBe('incomplete')
        expect(fs.existsSync(pendingPath())).toBe(true)
        expect((await abandonOperation(v.vault)).state).toBe('done')
      })
    })

    const denied = (syscall: string) => Object.assign(errno('EPERM'), { syscall })
    it.each(files)('arquivo sem permissão de leitura (%s): não passa sozinho, e o Abandonar termina', async (_name, file) => {
      await crashAt(rename)
      const off = onRead(abs(file), () => {
        throw denied('open')
      })
      const s = await abandonOperation(v.vault)
      off()
      expect(s.state).toBe('done')
      expect(s.failures.some(f => f.path === file)).toBe(true)
      expect(fs.existsSync(pendingPath())).toBe(false)
    })

    it.each(files)('pasta sem permissão de criar arquivo (%s): não passa sozinha, e o Abandonar termina', async (_name, file) => {
      await crashAt(rename)
      const writeFile = fsp.writeFile as (...x: unknown[]) => Promise<void>
      const spy = vi.spyOn(fsp, 'writeFile').mockImplementation((async (f: unknown, ...r: unknown[]) => {
        if (typeof f === 'string' && path.dirname(path.resolve(f)) === path.dirname(path.resolve(abs(file)))) throw denied('open')
        return writeFile(f, ...r)
      }) as typeof fsp.writeFile)
      const s = await abandonOperation(v.vault)
      spy.mockRestore()
      expect(s.state).toBe('done')
      expect(s.failures.some(f => f.path === file)).toBe(true)
      expect(fs.existsSync(pendingPath())).toBe(false)
    })

    // No Windows, gravar por cima de um arquivo que outro programa tem aberto dá EPERM no `rename`.
    it.runIf(process.platform === 'win32').each(files)('rename preso por outro programa (%s): a pendência fica incompleta', async (_name, file) => {
      await crashAt(rename)
      const realRename = fsp.rename as (...x: unknown[]) => Promise<void>
      const spy = vi.spyOn(fsp, 'rename').mockImplementation((async (from: unknown, to: unknown) => {
        if (typeof to === 'string' && path.resolve(to) === path.resolve(abs(file))) throw denied('rename')
        return realRename(from, to)
      }) as typeof fsp.rename)
      const s = await abandonOperation(v.vault)
      spy.mockRestore()
      expect(s.state).toBe('incomplete')
      expect(s.failures.some(f => f.path === file)).toBe(true)
      expect((await abandonOperation(v.vault)).state).toBe('done')
    })

    // `n` é o número de leituras que veem o arquivo pela metade (a primeira e a releitura).
    const halfRead = (file: string, n: number) => {
      let reads = 0
      return onRead(abs(file), () => (reads++ < n ? '' : undefined))
    }

    it('types.json pela metade por um instante ao excluir: a declaração velha sai assim mesmo', async () => {
      await crashAt({ kind: 'delete', key: 'rating' })
      for (let i = 1; i <= 30; i++) v.write(`Games/N${pad(i)}.md`, note('status: todo\n'))
      const off = halfRead('.obsidian/types.json', 2)
      const s = await abandonOperation(v.vault)
      off()
      expect(s).toMatchObject({ state: 'done', failures: [] })
      expect(types(v)).toEqual({})
    })

    it('.vaultwright malformado: a declaração velha que não se pôde decidir é listada', async () => {
      await crashAt(rename)
      for (let i = 1; i <= 30; i++) v.write(`Games/N${pad(i)}.md`, note('status: todo\n'))
      v.write('.vaultwright/properties.json', '{')
      const s = await abandonOperation(v.vault)
      expect(s.state).toBe('done')
      expect(s.failures.map(f => f.path).sort()).toEqual(['.obsidian/types.json', '.vaultwright/properties.json'])
      expect(s.failures.map(f => f.reason)).toEqual(['config-unreadable', 'config-unreadable'])
      // O resto do passo do `types.json` foi feito.
      expect(types(v)).toEqual({ rating: 'number', nota: 'number' })
    })

    it('.vaultwright malformado sem declaração velha no types.json: só ele é listado', async () => {
      v.write('.obsidian/types.json', '{ "types": {} }')
      await crashAt(rename)
      for (let i = 1; i <= 30; i++) v.write(`Games/N${pad(i)}.md`, note('status: todo\n'))
      v.write('.vaultwright/properties.json', '{')
      const s = await abandonOperation(v.vault)
      expect(s.failures.map(f => f.path)).toEqual(['.vaultwright/properties.json'])
    })

    describe('com a configuração já gravada (uma nota falhou)', () => {
      const twice = note('status: todo\nrating: 8\nRating: 9\n')
      beforeEach(async () => {
        v.write('Games/N08.md', twice)
        expect((await run(v, rename)).state).toBe('incomplete')
        expect(pending().configDone).toBe(true)
        v.write('Games/N08.md', note('status: todo\n'))
      })

      it('a declaração velha sai quando nada mais usa a chave', async () => {
        const config = vaultwrightText()
        expect(await abandonOperation(v.vault)).toMatchObject({ state: 'done', failures: [] })
        expect(types(v)).toEqual({ nota: 'number' })
        expect(vaultwrightText()).toBe(config)
      })

      it('a declaração velha fica enquanto a nota que falhou a usa', async () => {
        v.write('Games/N08.md', twice)
        const s = await abandonOperation(v.vault)
        expect(s).toMatchObject({ state: 'done', failures: [{ path: 'Games/N08' }] })
        expect(types(v)).toEqual({ rating: 'number', nota: 'number' })
      })

      it('a declaração que não pôde sair é listada, e a pendência sai', async () => {
        v.write('.obsidian/types.json', '{')
        const s = await abandonOperation(v.vault)
        expect(s).toMatchObject({ state: 'done', failures: [{ path: '.obsidian/types.json', reason: 'config-unreadable' }] })
        expect(fs.existsSync(pendingPath())).toBe(false)
      })

      it('a pasta do vault ausente: lista o que não se conferiu, e a pendência sai', async () => {
        // O Windows não renomeia uma pasta com o banco do histórico aberto.
        closeHistory()
        fs.renameSync(v.dir, `${v.dir}-off`)
        const s = await abandonOperation(v.vault)
        fs.renameSync(`${v.dir}-off`, v.dir)
        expect(s).toMatchObject({ state: 'done', failures: [{ path: 'Games/N08' }, { path: '.obsidian/types.json' }] })
        expect(fs.existsSync(pendingPath())).toBe(false)
      })

      it('types.json preso: a pendência fica, com a configuração ainda marcada como gravada', async () => {
        const off = onRead(abs('.obsidian/types.json'), () => {
          throw errno('EBUSY')
        })
        const s = await abandonOperation(v.vault)
        off()
        expect(s).toMatchObject({ state: 'incomplete', failures: [{ path: '.obsidian/types.json' }] })
        expect(pending().configDone).toBe(true)
        expect(await abandonOperation(v.vault)).toMatchObject({ state: 'done', failures: [] })
        expect(types(v)).toEqual({ nota: 'number' })
      })
    })

    it('409 de concorrência: o .base muda a cada leitura; a pendência fica incompleta', async () => {
      await crashAt(rename)
      let n = 0
      const off = onRead(abs(BASE), () => `${MY_BASE}# ${++n}\n`)
      const s = await abandonOperation(v.vault)
      off()
      expect(s.state).toBe('incomplete')
      expect(s.failures).toContainEqual({ path: BASE, reason: 'base-changed' })
      expect((await abandonOperation(v.vault)).state).toBe('done')
    })
  })

  describe('item 6: declaração velha do types.json ao Continuar com a configuração já gravada', () => {
    const ops: [string, PropertyOp, Record<string, string>][] = [
      ['renomear', { kind: 'rename', key: 'rating', to: 'nota' }, { nota: 'number' }],
      ['excluir', { kind: 'delete', key: 'rating' }, {}],
    ]
    const twice = note('status: todo\nrating: 8\nRating: 9\n')
    it.each(ops)('%s: a declaração sai quando a última nota muda', async (_name, op, expected) => {
      v.write('Games/N08.md', twice)
      expect((await run(v, op)).state).toBe('incomplete')
      expect(pending().configDone).toBe(true)
      expect(types(v)).toEqual({ ...expected, rating: 'number' })
      v.write('Games/N08.md', note('status: todo\nrating: 8\n'))
      const config = vaultwrightText()
      const base = v.read(BASE)
      await continueOperation(v.vault, ALL_LOST)
      expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
      expect(types(v)).toEqual(expected)
      expect(vaultwrightText()).toBe(config)
      expect(v.read(BASE)).toBe(base)
    })

    it.each(ops)('%s: a declaração fica enquanto outra nota usa a chave, e o resto do types.json não muda', async (_name, op, expected) => {
      v.write('Games/N08.md', twice)
      expect((await run(v, op)).state).toBe('incomplete')
      v.write('Games/N08.md', note('status: todo\nrating: 8\n'))
      v.write('Other/O.md', note('rating: 3\n'))
      // Alguém redeclarou o nome novo: Continuar não o desfaz.
      const changed = { ...expected, ...('nota' in expected ? { nota: 'text' } : {}), rating: 'number' }
      v.write('.obsidian/types.json', JSON.stringify({ types: changed }))
      await continueOperation(v.vault, ALL_LOST)
      expect((await operationDone('v')).state).toBe('done')
      expect(types(v)).toEqual(changed)
    })
  })

  it('item 2: relink que entra na fila depois de uma operação recusa a pendência que ela deixou', async () => {
    v.write('Notes/O.base', 'filters:\n  and:\n    - file.inFolder("Z")\n')
    v.write(
      '.vaultwright/properties.json',
      JSON.stringify({ ...CONFIG, bases: { ...CONFIG.bases, 'Old/X.base': { order: [], properties: {} } } }),
    )
    v.write('Games/N08.md', note('status: todo\nrating: 8\nRating: 9\n'))
    const relink = relinkBase(v.vault, 'Notes/O.base', 'Old/X.base')
    const started = startOperation(v.vault, BASE, { kind: 'rename', key: 'rating', to: 'nota' }, { confirmedLost: 0, username: 'ana' })
    await expect(relink).rejects.toMatchObject({ code: 'pending' })
    await started
    expect((await operationDone('v')).state).toBe('incomplete')
    const config = JSON.parse(vaultwrightText())
    expect(Object.keys(config.bases)).toEqual([BASE, 'Old/X.base'])
    await abandonOperation(v.vault)
    expect(await relinkBase(v.vault, 'Notes/O.base', 'Old/X.base')).toBe(true)
    expect(Object.keys(JSON.parse(vaultwrightText()).bases)).toEqual([BASE, 'Notes/O.base'])
  })

  describe('item 8: o preparo com a pendência criada', () => {
    const rename: PropertyOp = { kind: 'rename', key: 'rating', to: 'nota' }

    it('a análise que vale roda com a pendência criada, que conta como em andamento', async () => {
      const seen: unknown[] = []
      const off = onRead(abs('Games/N01.md'), () => {
        if (seen.length > 0) return undefined
        seen.push(pending().preparing, getOperation('v').state)
        return undefined
      })
      await startOperation(v.vault, BASE, rename, { confirmedLost: 0, username: 'ana' })
      off()
      expect(seen).toEqual([true, 'running'])
      expect(pending().preparing).toBeUndefined()
      expect((await operationDone('v')).state).toBe('done')
    })

    it('base inexistente: 404 sem tocar em data/', async () => {
      await expect(startOperation(v.vault, 'Notes/Nada.base', rename, { confirmedLost: 0, username: 'ana' })).rejects.toMatchObject({ status: 404 })
      expect(fs.existsSync(path.join(root, 'data'))).toBe(false)
      expect(getOperation('v').state).toBe('idle')
    })

    it('pendência apagada no preparo: o início para, sem gravar nada', async () => {
      const before = tree(v.dir)
      let once = false
      const off = onRead(abs('Games/N01.md'), () => {
        if (!once) fs.rmSync(pendingPath())
        once = true
        return undefined
      })
      await expect(startOperation(v.vault, BASE, rename, { confirmedLost: 0, username: 'ana' })).rejects.toThrow(/Outro processo/)
      off()
      expect(tree(v.dir)).toEqual(before)
      expect(fs.existsSync(pendingPath())).toBe(false)
      expect(runRebuild).not.toHaveBeenCalled()
    })

    it('queda no preparo: Abandonar só apaga a pendência; Continuar recusa e apaga', async () => {
      const leave = () => {
        const p = {
          version: 1, base: BASE, op: rename, plan: {}, username: 'ana', notes: [], remaining: [], failures: [], written: [],
          configDone: false, preparing: true, owner: 'outro', stamp: Date.now() - 60_000, startedAt: Date.now() - 60_000,
        }
        fs.mkdirSync(path.dirname(pendingPath()), { recursive: true })
        fs.writeFileSync(pendingPath(), JSON.stringify(p))
      }
      const before = tree(v.dir)
      leave()
      expect(getOperation('v').state).toBe('incomplete')
      expect(await previewContinue(v.vault)).toMatchObject({ total: 0, changed: 0, lost: 0 })
      expect(await abandonOperation(v.vault)).toMatchObject({ state: 'done', failures: [] })
      expect(fs.existsSync(pendingPath())).toBe(false)
      leave()
      forgetOpsState()
      await expect(continueOperation(v.vault, ALL_LOST)).rejects.toMatchObject({ status: 409 })
      expect(fs.existsSync(pendingPath())).toBe(false)
      expect(tree(v.dir)).toEqual(before)
      expect(runRebuild).not.toHaveBeenCalled()
      expect((await run(v, rename)).state).toBe('done')
    })
  })
})

describe('quem pede Continuar ou Abandonar', () => {
  const stop = async () => {
    opHooks.afterNote = p => {
      if (p === 'Games/N10') throw new Error('queda simulada')
    }
    await startOperation(v.vault, BASE, { kind: 'rename', key: 'rating', to: 'nota' }, { confirmedLost: 0, username: 'ana' })
    await expect(operationDone('v')).rejects.toThrow()
    opHooks.afterNote = () => {}
    forgetOpsState()
    agePending(root, 'v')
  }
  const lines = () => vi.mocked(console.log).mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[properties]'))

  it('a linha de log leva quem pediu, escapado; sem nome, a de quem começou', async () => {
    await stop()
    vi.mocked(console.log).mockClear()
    await continueOperation(v.vault, { ...ALL_LOST, username: 'bia\n[properties] falso' })
    await operationDone('v')
    expect(lines()).toEqual([expect.stringMatching(/^\[properties\] continue "bia\\n\[properties\] falso" "v" /)])

    const w = makeVault(root, 'w')
    seed(w)
    opHooks.afterNote = p => {
      if (p === 'Games/N10') throw new Error('queda simulada')
    }
    await startOperation(w.vault, BASE, { kind: 'rename', key: 'rating', to: 'nota' }, { confirmedLost: 0, username: 'ana' })
    await expect(operationDone('w')).rejects.toThrow()
    opHooks.afterNote = () => {}
    forgetOpsState()
    agePending(root, 'w')
    vi.mocked(console.log).mockClear()
    await abandonOperation(w.vault)
    expect(lines()).toEqual([expect.stringMatching(/^\[properties\] abandon "ana" "w" /)])
  })

  it('Abandonar com nome: a linha leva quem pediu', async () => {
    await stop()
    vi.mocked(console.log).mockClear()
    await abandonOperation(v.vault, { username: 'carla' })
    expect(lines()).toEqual([expect.stringMatching(/^\[properties\] abandon "carla" "v" /)])
  })
})

describe('ordem da base nas notas que a operação grava', () => {
  it('renomear: só a nota gravada fica na order da base (as escondidas no lugar); uma recusa da reordenação não impede a gravação', async () => {
    v.write('Games/N08.md', note('status: todo\n# comentário\nrating: 8\ngenre:\n  - rpg\n'))
    v.write('Games/N09.md', note('genre:\n  - rpg\nrating: 9\n'))
    v.write('Games/N10.md', note('status: todo\ncover: c.png\ngenre:\n  - rpg\nrating: 10\n'))
    const s = await run(v, { kind: 'rename', key: 'status', to: 'estado' })
    expect(s).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('Games/N01.md')).toBe(note('rating: 1\ngenre:\n  - rpg\nestado: todo\n'))
    expect(v.read('Games/N07.md')).toBe(`${BOM}---\r\nrating: 7\r\ngenre:\r\n  - rpg\r\nestado: todo\r\n---\r\nCorpo.\r\n`)
    expect(v.read('Games/N10.md')).toBe(note('rating: 10\ncover: c.png\ngenre:\n  - rpg\nestado: todo\n'))
    // Comentário de coluna 0: grava o nome novo e não reordena.
    expect(v.read('Games/N08.md')).toBe(note('estado: todo\n# comentário\nrating: 8\ngenre:\n  - rpg\n'))
    // Sem a chave, a nota não é gravada, e fica fora da ordem como estava.
    expect(v.read('Games/N09.md')).toBe(note('genre:\n  - rpg\nrating: 9\n'))
    expect(v.read('Other/O.md')).toBe(note('status: todo\n'))
  })

  it('criar: a chave nova entra no fim da order, e a nota segue a order de depois da operação', async () => {
    const s = await run(v, { kind: 'create', key: 'prioridade', format: 'text' })
    expect(s).toMatchObject({ state: 'done', failures: [] })
    expect(entry(v).order).toEqual(['rating', 'genre', 'prioridade'])
    expect(v.read('Games/N01.md')).toBe(note('rating: 1\ngenre:\n  - rpg\nprioridade:\nstatus: todo\n'))
  })

  it('renomear a chave que está na order: o nome novo toma o lugar dela', async () => {
    v.write('Games/N02.md', note('genre:\n  - rpg\nstatus: todo\nrating: 2\n'))
    await run(v, { kind: 'rename', key: 'rating', to: 'nota' })
    expect(entry(v).order).toEqual(['nota', 'genre'])
    expect(v.read('Games/N02.md')).toBe(note('nota: 2\ngenre:\n  - rpg\nstatus: todo\n'))
  })

  it('pendência de antes da ordem no plano (sem order): Continuar grava sem reordenar', async () => {
    opHooks.afterNote = p => {
      if (p === 'Games/N10') throw new Error('queda simulada')
    }
    await startOperation(v.vault, BASE, { kind: 'rename', key: 'status', to: 'estado' }, { confirmedLost: 0, username: 'ana' })
    await expect(operationDone('v')).rejects.toThrow()
    opHooks.afterNote = () => {}
    forgetOpsState()
    agePending(root, 'v')
    const p = JSON.parse(fs.readFileSync(pendingPath(), 'utf8'))
    expect(p.plan.order).toEqual(['rating', 'genre'])
    delete p.plan.order
    fs.writeFileSync(pendingPath(), JSON.stringify(p, null, 2))
    await continueOperation(v.vault, ALL_LOST)
    await operationDone('v')
    expect(v.read('Games/N01.md')).toBe(note('rating: 1\ngenre:\n  - rpg\nestado: todo\n'))
    expect(v.read('Games/N30.md')).toBe(note('estado: todo\nrating: 30\ngenre:\n  - fps\n'))
  })

  it('base sem order: renomear não reordena; criar grava a chave no fim do frontmatter (spec), sem reordenar', async () => {
    const noOrder = { ...CONFIG, bases: { [BASE]: { properties: CONFIG.bases[BASE].properties } } }
    v.write('.vaultwright/properties.json', `${JSON.stringify(noOrder, null, 2)}\n`)
    await run(v, { kind: 'rename', key: 'status', to: 'estado' })
    expect(v.read('Games/N01.md')).toBe(note('estado: todo\nrating: 1\ngenre:\n  - rpg\n'))
    expect(entry(v).order).toBeUndefined()
    runRebuild.mockClear()
    await run(v, { kind: 'create', key: 'prioridade', format: 'text' })
    expect(entry(v).order).toBeUndefined()
    expect(v.read('Games/N01.md')).toBe(note('estado: todo\nrating: 1\ngenre:\n  - rpg\nprioridade:\n'))
  })

  it.each([
    ['sem order', undefined],
    ['com order: []', []],
  ] as const)('base %s: criar e duplicar não põem item na order; a chave fica onde a nota a põe, e a edição de valor seguinte não a move', async (_, order) => {
    const props = CONFIG.bases[BASE].properties
    const cfg = { ...CONFIG, bases: { [BASE]: order === undefined ? { properties: props } : { order, properties: props } } }
    v.write('.vaultwright/properties.json', `${JSON.stringify(cfg, null, 2)}\n`)
    // O plano (o mesmo da prévia) não leva `order`: o passo do `.vaultwright` a deixa como estava.
    const plans: unknown[] = []
    opHooks.afterNote = p => {
      if (p === 'Games/N01') plans.push(JSON.parse(fs.readFileSync(pendingPath(), 'utf8')).plan.order)
    }
    await run(v, { kind: 'create', key: 'prioridade', format: 'text' })
    expect(entry(v).order).toEqual(order)
    expect(v.read('Games/N01.md')).toBe(note('status: todo\nrating: 1\ngenre:\n  - rpg\nprioridade:\n'))

    await run(v, { kind: 'duplicate', key: 'status' })
    expect(plans).toEqual([undefined, undefined])
    expect(entry(v).order).toEqual(order)
    expect(v.read('Games/N01.md')).toBe(note('status: todo\nstatus (cópia): todo\nrating: 1\ngenre:\n  - rpg\nprioridade:\n'))

    // Com a flag ligada, a edição de valor seguinte não leva as chaves novas para o topo.
    await buildVault(v.vault)
    const r = await editProperty(v.vault, { path: 'Games/N01', key: 'prioridade', value: 'alta', expected: null, confirm: false })
    expect(r.wrote).toBe(true)
    expect(v.read('Games/N01.md')).toBe(note('status: todo\nstatus (cópia): todo\nrating: 1\ngenre:\n  - rpg\nprioridade: "alta"\n'))
  })

  it('base com order que não é lista: criar não reordena as notas (a order lida é vazia)', async () => {
    const bad = { ...CONFIG, bases: { [BASE]: { order: 'rating', properties: CONFIG.bases[BASE].properties } } }
    v.write('.vaultwright/properties.json', `${JSON.stringify(bad, null, 2)}\n`)
    v.write('Games/N01.md', note('status: todo\nrating: 1\ngenre:\n  - rpg\n'))
    const s = await run(v, { kind: 'create', key: 'prioridade', format: 'text' })
    expect(s.state).toBe('done')
    expect(v.read('Games/N01.md')).toBe(note('status: todo\nrating: 1\ngenre:\n  - rpg\nprioridade:\n'))
  })

  it('pendência com order que não é lista de textos: o plano não se lê', async () => {
    opHooks.afterNote = p => {
      if (p === 'Games/N10') throw new Error('queda simulada')
    }
    await startOperation(v.vault, BASE, { kind: 'rename', key: 'status', to: 'estado' }, { confirmedLost: 0, username: 'ana' })
    await expect(operationDone('v')).rejects.toThrow()
    opHooks.afterNote = () => {}
    forgetOpsState()
    agePending(root, 'v')
    const p = JSON.parse(fs.readFileSync(pendingPath(), 'utf8'))
    p.plan.order = ['rating', 7]
    fs.writeFileSync(pendingPath(), JSON.stringify(p, null, 2))
    const s = await abandonOperation(v.vault)
    expect(s.failures[0]).toEqual({ path: BASE, reason: 'plan-unreadable' })
  })
})

describe('fim da rodada: a pendência que fica é lida parada na hora por qualquer processo', () => {
  const anchored = note('status: todo\nrating: 8\ngenre: &g\n  - rpg\n')
  const fixed = note('status: todo\nrating: 8\ngenre:\n  - rpg\n')
  const DELETE: PropertyOp = { kind: 'delete', key: 'genre' }

  it('início e Continuar com falhas: outro processo lê incomplete na hora, sem recusa, e Continua', async () => {
    v.write('Games/N08.md', anchored)
    expect((await run(v, DELETE, 30)).state).toBe('incomplete')
    forgetOpsState()
    expect(getOperation('v')).toMatchObject({ state: 'incomplete', failures: [{ path: 'Games/N08' }] })
    expect((await previewContinue(v.vault))?.refusal).toBeUndefined()

    // O Continuar deste processo também termina com falhas: o próximo processo não espera.
    await continueOperation(v.vault, ALL_LOST)
    expect((await operationDone('v')).state).toBe('incomplete')
    forgetOpsState()
    expect(getOperation('v').state).toBe('incomplete')

    v.write('Games/N08.md', fixed)
    await continueOperation(v.vault, ALL_LOST)
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(fs.existsSync(pendingPath())).toBe(false)
  })

  it('o temporizador do carimbo não grava depois do fim da rodada', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      v.write('Games/N08.md', anchored)
      expect((await run(v, DELETE, 30)).state).toBe('incomplete')
      const ended = fs.readFileSync(pendingPath(), 'utf8')
      await vi.advanceTimersByTimeAsync(STAMP_EVERY_MS * 3)
      // O avanço dispara o temporizador, mas não espera a leitura e a gravação reais da pendência:
      // sem a pausa, um temporizador que seguisse gravando passaria despercebido.
      await realPause(500)
      expect(fs.readFileSync(pendingPath(), 'utf8')).toBe(ended)
      forgetOpsState()
      expect(getOperation('v').state).toBe('incomplete')
    } finally {
      vi.useRealTimers()
    }
  })

  it('Continuar recusado pela configuração ilegível (503) deixa a pendência como estava', async () => {
    v.write('Games/N08.md', anchored)
    expect((await run(v, DELETE, 30)).state).toBe('incomplete')
    forgetOpsState()
    v.write('.obsidian/types.json', '{')
    const before = fs.readFileSync(pendingPath(), 'utf8')
    await expect(continueOperation(v.vault, ALL_LOST)).rejects.toMatchObject({ status: 503 })
    expect(fs.readFileSync(pendingPath(), 'utf8')).toBe(before)
    forgetOpsState()
    expect(getOperation('v').state).toBe('incomplete')
  })

  it('a pendência de um dono vivo de outro processo segue running, e Continuar a recusa sem tocá-la', async () => {
    v.write('Games/N08.md', anchored)
    expect((await run(v, DELETE, 30)).state).toBe('incomplete')
    livePending(root, 'v')
    forgetOpsState()
    const live = fs.readFileSync(pendingPath(), 'utf8')
    expect(getOperation('v').state).toBe('running')
    await expect(continueOperation(v.vault, ALL_LOST)).rejects.toMatchObject({ code: 'running' })
    await expect(abandonOperation(v.vault)).rejects.toMatchObject({ code: 'running' })
    expect(fs.readFileSync(pendingPath(), 'utf8')).toBe(live)
  })
})
