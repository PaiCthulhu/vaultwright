// Nota que não se lê na análise das operações de estrutura (`lib/property-ops.ts`): só a que sumiu
// (`ENOENT`) sai sem aviso; qualquer outro erro conta como nota não lida.
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: () => Promise.resolve({ ok: true, output: '' }),
}))

import {
  OperationRefused,
  abandonOperation,
  continueOperation,
  getOperation,
  operationDone,
  previewContinue,
  previewOperation,
  startOperation,
  type OpStatus,
  type PropertyOp,
} from '@/lib/property-ops'
import { forgetOpsState, makeRoot, makeVault, note, removeRoot, type TestVault } from './property-ops-fixture'

const BASE = 'Notes/My Base.base'
/** Continuar que aceita qualquer perda (os testes que não tratam da perda). */
const ALL_LOST = { confirmedLost: 1_000_000 }
const FOLDER_BASE = 'filters:\n  and:\n    - file.inFolder("Games")\n'
const RENAME: PropertyOp = { kind: 'rename', key: 'status', to: 'estado' }
// Com nota do grupo não lida, criar e renomear recusam (`exists`); duplicar e excluir começam.
const DUP: PropertyOp = { kind: 'duplicate', key: 'status' }
const DELETE: PropertyOp = { kind: 'delete', key: 'status' }

let root: string
let v: TestVault
let blocked: Map<string, string>

const abs = (rel: string) => path.resolve(v.dir, ...rel.split('/'))
/** Daqui em diante, ler `rel` falha com `code`. */
const block = (rel: string, code = 'EIO') => blocked.set(abs(rel), code)
const release = () => blocked.clear()

beforeEach(() => {
  forgetOpsState()
  root = makeRoot()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  blocked = new Map()
  const readFile = fsp.readFile as (...x: unknown[]) => Promise<unknown>
  vi.spyOn(fsp, 'readFile').mockImplementation((async (f: unknown, ...r: unknown[]) => {
    const code = typeof f === 'string' ? blocked.get(path.resolve(f)) : undefined
    if (code !== undefined) throw Object.assign(new Error(code), { code })
    return readFile(f, ...r)
  }) as typeof fsp.readFile)
  v = makeVault(root, 'v')
  v.write(BASE, FOLDER_BASE)
  v.write('.obsidian/types.json', JSON.stringify({ types: { status: 'text' } }))
  for (const n of ['A', 'B', 'C']) v.write(`Games/${n}.md`, note('status: todo\n'))
})

afterEach(() => {
  vi.restoreAllMocks()
  forgetOpsState()
  removeRoot(root)
})

const types = () => JSON.parse(v.read('.obsidian/types.json')).types
const pending = () => JSON.parse(fs.readFileSync(path.join(root, 'data', 'v', 'pending-operation.json'), 'utf8'))
const hasPending = () => fs.existsSync(path.join(root, 'data', 'v', 'pending-operation.json'))

async function run(op: PropertyOp): Promise<OpStatus> {
  await startOperation(v.vault, BASE, op, { confirmedLost: 1000, username: 'ana' })
  return operationDone('v')
}

async function resume(): Promise<OpStatus> {
  await continueOperation(v.vault, ALL_LOST)
  return operationDone('v')
}

async function refusal(op: PropertyOp): Promise<OperationRefused> {
  const e = await startOperation(v.vault, BASE, op, { confirmedLost: 0, username: 'ana' }).then(
    () => undefined,
    (x: unknown) => x,
  )
  expect(e).toBeInstanceOf(OperationRefused)
  return e as OperationRefused
}

describe('nota do grupo que não se lê', () => {
  it.each(['EIO', 'EACCES', 'ELOOP'])('%s: aparece na prévia, entre as deixadas de fora, com o motivo', async code => {
    block('Games/B.md', code)
    const p = await previewOperation(v.vault, BASE, DUP)
    expect(p).toMatchObject({ total: 2, changed: 2, skipped: [{ reason: 'unreadable', count: 1 }] })
    expect(p.refusal).toBeUndefined()
  })

  it.each<[string, PropertyOp]>([
    ['criar', { kind: 'create', key: 'mood', format: 'text' }],
    ['renomear', RENAME],
  ])('%s: ela pode ter o nome novo, então conta em exists, com o detalhe, e nada é gravado', async (_, op) => {
    block('Games/B.md')
    const before = ['Games/A.md', 'Games/C.md', '.obsidian/types.json'].map(f => v.read(f))
    const detail = 'pode existir em 1 nota que não pôde ser lida'
    expect((await previewOperation(v.vault, BASE, op)).refusal).toEqual({ code: 'exists', detail })
    const e = await refusal(op)
    expect([e.code, e.detail]).toEqual(['exists', detail])
    expect(['Games/A.md', 'Games/C.md', '.obsidian/types.json'].map(f => v.read(f))).toEqual(before)
    expect(hasPending()).toBe(false)
  })

  it('duas não lidas: o detalhe diz quantas; renomear só a caixa não é nome novo', async () => {
    block('Games/B.md')
    block('Games/C.md')
    expect((await previewOperation(v.vault, BASE, { kind: 'create', key: 'mood', format: 'text' })).refusal)
      .toEqual({ code: 'exists', detail: 'pode existir em 2 notas que não puderam ser lidas' })
    expect((await previewOperation(v.vault, BASE, { kind: 'rename', key: 'status', to: 'Status' })).refusal).toBeUndefined()
  })

  it('a que sumiu depois da varredura (ENOENT) sai sem aviso', async () => {
    block('Games/B.md', 'ENOENT')
    expect(await previewOperation(v.vault, BASE, RENAME)).toMatchObject({ total: 2, changed: 2, skipped: [] })
    expect((await run(RENAME)).state).toBe('done')
  })

  it('na execução vira falha e fica para o Continuar, e o types.json mantém a declaração velha', async () => {
    block('Games/B.md')
    const s = await run(DELETE)
    expect(s).toMatchObject({ state: 'incomplete', total: 3, done: 2 })
    expect(s.failures).toEqual([{ path: 'Games/B', reason: 'note-unreadable', detail: 'EIO' }])
    expect(pending()).toMatchObject({ notes: ['Games/A', 'Games/B', 'Games/C'], remaining: ['Games/B'] })
    expect(types()).toEqual({ status: 'text' })
    release()
    expect(v.read('Games/B.md')).toContain('status: todo')
    expect(await previewContinue(v.vault)).toMatchObject({ total: 1, changed: 1, lost: 1, skipped: [] })
    expect(await resume()).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('Games/B.md')).not.toContain('status')
    expect(types()).toEqual({})
    expect(hasPending()).toBe(false)
  })

  it('ainda presa no Continuar: continua falha, e a prévia do Continuar diz', async () => {
    block('Games/B.md')
    await run(DUP)
    expect(await previewContinue(v.vault)).toMatchObject({ total: 1, changed: 0, skipped: [{ reason: 'unreadable', count: 1 }] })
    const s = await resume()
    expect(s).toMatchObject({ state: 'incomplete', failures: [{ path: 'Games/B', reason: 'note-unreadable', detail: 'EIO' }] })
    release()
    expect((await resume()).state).toBe('done')
    expect(v.read('Games/B.md')).toContain('status (cópia): todo')
  })

  it('solta entre a análise e a vez dela: a primeira rodada não a toca, o Continuar confere antes', async () => {
    v.write('Games/B.md', note('note_type: tab\nparent: "[[Games/A]]"\nstatus: aba\n'))
    const before = v.read('Games/B.md')
    block('Games/B.md')
    await startOperation(v.vault, BASE, DUP, { confirmedLost: 0, username: 'ana' })
    release()
    expect((await operationDone('v')).failures).toHaveLength(1)
    expect(v.read('Games/B.md')).toBe(before)
    // É uma aba: não é do grupo, e sai da operação sem falha.
    expect(await resume()).toMatchObject({ state: 'done', total: 2, failures: [] })
    expect(v.read('Games/B.md')).toBe(before)
  })

  it('a que sumiu antes do Continuar sai sem falha', async () => {
    block('Games/B.md')
    await run(DUP)
    release()
    fs.rmSync(abs('Games/B.md'))
    expect(await resume()).toMatchObject({ state: 'done', failures: [] })
  })

  it('num Continuar com a base que deixou de ser suportada: falha com o motivo, sem tocar na nota', async () => {
    block('Games/B.md')
    await run(DUP)
    release()
    v.write(BASE, 'filters:\n  and:\n    - file.hasTag("x")\n')
    const s = await resume()
    expect(s.state).toBe('incomplete')
    expect(s.failures[0].path).toBe('Games/B')
    expect(v.read('Games/B.md')).toContain('status: todo')
  })

  it('Abandonar a lista entre as que ficaram sem a operação; a que se revela de fora, não', async () => {
    v.write('Games/D.md', note('note_type: tab\nparent: "[[Games/A]]"\nstatus: aba\n'))
    block('Games/B.md')
    block('Games/D.md')
    await run(DUP)
    blocked.delete(abs('Games/D.md'))
    const s = await abandonOperation(v.vault)
    expect(s.state).toBe('done')
    expect(s.failures.map(f => f.path)).toEqual(['Games/B'])
    expect(hasPending()).toBe(false)
    expect(getOperation('v').state).toBe('done')
  })

  it('Abandonar lista a nota não lida com o código e o detail', async () => {
    block('Games/B.md')
    await run(DELETE)
    const s = await abandonOperation(v.vault)
    expect(s.failures).toContainEqual({ path: 'Games/B', reason: 'note-unreadable', detail: 'EIO' })
  })

  it('a aba de uma mãe que não se lê continua fora do grupo', async () => {
    v.write('Games/T.md', note('note_type: tab\nparent: "[[Games/B]]"\nstatus: aba\n'))
    const before = v.read('Games/T.md')
    block('Games/B.md')
    expect(await previewOperation(v.vault, BASE, DUP)).toMatchObject({ total: 2 })
    await run(DUP)
    expect(v.read('Games/T.md')).toBe(before)
  })

  it('base com filtro por propriedade: a nota que pode ser do grupo conta, a que com certeza não é, não', async () => {
    v.write(BASE, 'filters:\n  and:\n    - file.inFolder("Games")\n    - status == "todo"\n')
    v.write('Games/F.md', note('status: done\n'))
    v.write('Other/O.md', note('x: 1\n'))
    block('Games/F.md')
    block('Other/O.md')
    const op: PropertyOp = { kind: 'duplicate', key: 'status' }
    expect(await previewOperation(v.vault, BASE, op)).toMatchObject({ total: 3, skipped: [{ reason: 'unreadable', count: 1 }] })
    expect((await run(op)).failures.map(f => f.path)).toEqual(['Games/F'])
    release()
    expect((await resume()).state).toBe('done')
    expect(v.read('Games/F.md')).toBe(note('status: done\n'))
  })

  it('a que com certeza é de outra base também é conflito, e não entra', async () => {
    v.write('Notes/Other.base', 'filters:\n  and:\n    - file.name == "B"\n')
    block('Games/B.md')
    expect(await previewOperation(v.vault, BASE, { kind: 'duplicate', key: 'status' })).toMatchObject({
      total: 2,
      skipped: [{ reason: 'conflict', count: 1 }],
    })
  })

  it('a base não vira não suportada por causa dela', async () => {
    v.write(BASE, 'filters:\n  and:\n    - status == "todo"\n')
    block('Games/B.md')
    expect((await previewOperation(v.vault, BASE, { kind: 'duplicate', key: 'status' })).refusal).toBeUndefined()
  })
})

describe('nota com frontmatter pesado demais para o parser', () => {
  const HEAVY = `status: todo\na: &a x\nl:\n${'  - *a\n'.repeat(21)}`
  const failure = { path: 'Games/B', reason: 'too-heavy' }

  it('é falha com o motivo, as outras seguem, e o Continuar a refaz quando ela muda', async () => {
    v.write('Games/B.md', note(HEAVY))
    const p = await previewOperation(v.vault, BASE, RENAME)
    expect(p).toMatchObject({ total: 2, changed: 2, skipped: [{ reason: 'unreadable', count: 1 }] })
    expect(p.refusal).toBeUndefined()
    expect(await run(RENAME)).toMatchObject({ state: 'incomplete', total: 3, done: 2, failures: [failure] })
    expect(v.read('Games/B.md')).toBe(note(HEAVY))
    expect(v.read('Games/A.md')).toBe(note('estado: todo\n'))
    // Ela ainda cita a chave: a declaração velha fica.
    expect(types()).toEqual({ status: 'text', estado: 'text' })
    expect((await resume()).failures).toEqual([failure])
    v.write('Games/B.md', note('status: todo\n'))
    expect((await resume()).state).toBe('done')
    expect(v.read('Games/B.md')).toBe(note('estado: todo\n'))
    expect(types()).toEqual({ estado: 'text' })
  })

  it('fica pesada com a operação parada: o Continuar não a lê', async () => {
    block('Games/B.md')
    await run(DUP)
    release()
    v.write('Games/B.md', note(HEAVY))
    expect((await resume()).failures).toEqual([failure])
    expect((await abandonOperation(v.vault)).failures).toContainEqual(failure)
  })

  it('base com filtro por propriedade: a que pode ser do grupo não some da conta', async () => {
    v.write(BASE, 'filters:\n  and:\n    - file.inFolder("Games")\n    - status == "todo"\n')
    v.write('Games/B.md', note(HEAVY))
    expect((await run(DUP)).failures).toEqual([failure])
  })

  it('fora do grupo não impede criar nem renomear', async () => {
    v.write('Other/O.md', note(HEAVY))
    v.write('.viewerignore', 'Hidden/\n')
    v.write('Hidden/H.md', note(HEAVY))
    expect((await previewOperation(v.vault, BASE, { kind: 'create', key: 'mood', format: 'text' })).refusal).toBeUndefined()
    expect(await run(RENAME)).toMatchObject({ state: 'done', total: 3, failures: [] })
  })
})

describe('nota de fora do grupo que não se lê', () => {
  beforeEach(() => {
    v.write('Other/O.md', note('Nota: 5\n'))
    block('Other/O.md')
  })

  it('conta como uso da chave em other-type (criar e renomear)', async () => {
    const op: PropertyOp = { kind: 'create', key: 'Nota', format: 'text' }
    const p = await previewOperation(v.vault, BASE, op)
    expect(p.refusal).toEqual({ code: 'other-type', detail: 'tipo desconhecido em 1 nota que não pôde ser lida' })
    expect((await refusal(op)).code).toBe('other-type')
    expect((await refusal({ kind: 'rename', key: 'status', to: 'Nota' })).code).toBe('other-type')
    expect(hasPending()).toBe(false)
  })

  it('escondida pelo .viewerignore também conta; em _comments/ não', async () => {
    release()
    v.write('.viewerignore', 'Secret/\n')
    v.write('Secret/S.md', note('x: 1\n'))
    block('Secret/S.md')
    expect((await previewOperation(v.vault, BASE, { kind: 'create', key: 'zz', format: 'text' })).refusal?.code).toBe('other-type')
    release()
    v.write('_comments/c.md', note('x: 1\n'))
    block('_comments/c.md')
    expect((await previewOperation(v.vault, BASE, { kind: 'create', key: 'zz', format: 'text' })).refusal).toBeUndefined()
  })

  it('com o tipo declarado no types.json, vale o declarado', async () => {
    v.write('.obsidian/types.json', JSON.stringify({ types: { status: 'text', Nota: 'number' } }))
    expect((await previewOperation(v.vault, BASE, { kind: 'create', key: 'Nota', format: 'number' })).refusal).toBeUndefined()
    expect((await previewOperation(v.vault, BASE, { kind: 'create', key: 'Nota', format: 'text' })).refusal).toEqual({
      code: 'other-type',
      detail: 'number em 1 nota fora do grupo',
    })
  })

  it('conta como uso na decisão de tirar a declaração do types.json (excluir)', async () => {
    const s = await run({ kind: 'delete', key: 'status' })
    expect(s).toMatchObject({ state: 'done', failures: [] })
    expect(types()).toEqual({ status: 'text' })
  })

  it('em _comments/ também conta na decisão do types.json', async () => {
    release()
    v.write('_comments/c.md', note('status: 1\n'))
    block('_comments/c.md')
    await run({ kind: 'delete', key: 'status' })
    expect(types()).toEqual({ status: 'text' })
  })

  it('renomear não tira a declaração do nome novo, que ela pode usar', async () => {
    v.write('.obsidian/types.json', JSON.stringify({ types: { estado: 'text' } }))
    const s = await run({ kind: 'rename', key: 'status', to: 'estado' })
    expect(s.state).toBe('done')
    expect(types()).toEqual({ estado: 'text' })
  })

  it('duplicar termina, sem tomar um nome que o types.json já declara', async () => {
    v.write('.obsidian/types.json', JSON.stringify({ types: { 'status (cópia)': 'number' } }))
    const s = await run({ kind: 'duplicate', key: 'status' })
    expect(s).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('Games/A.md')).toContain('status (cópia 2): todo')
    expect(types()).toEqual({ 'status (cópia)': 'number' })
  })
})
