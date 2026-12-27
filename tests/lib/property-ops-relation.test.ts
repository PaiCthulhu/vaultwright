// As operações de estrutura com o formato relação (`lib/property-ops.ts`): criar, trocar o tipo para e
// de relação, a prévia, as recusas do alvo, a retomada depois de uma queda e o desfazer.
import fs from 'fs'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RebuildResult } from '@/lib/rebuild'

vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (): Promise<RebuildResult> => Promise.resolve({ ok: true, output: '' }),
}))

import { readFrontmatterData } from '@/lib/frontmatter-edit'
import {
  continueOperation, opHooks, operationDone, parsePlan, previewContinue, previewOperation, startOperation,
  type OpStatus, type PropertyOp, type RelationSetting,
} from '@/lib/property-ops'
import { UndoSettingsChanged, listOperations, startUndo } from '@/lib/property-undo'
import { agePending, forgetOpsState, makeRoot, makeVault, note, removeRoot, tree, type TestVault } from './property-ops-fixture'

vi.setConfig({ testTimeout: 30_000 })

const BASE = 'Notes/My Base.base'
const PLACES = 'World/Places.base'
const TYPES = '.obsidian/types.json'
const CONFIG = '.vaultwright/properties.json'
const TO_FOLDER: RelationSetting = { target: 'World/Places' }
const retype = (relation: RelationSetting = TO_FOLDER, key = 'where'): PropertyOp => ({ kind: 'retype', key, format: 'relation', relation })

let root: string
let v: TestVault

beforeEach(() => {
  forgetOpsState()
  root = makeRoot()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  v = makeVault(root, 'v', { titleProperty: 'Name' })
  v.write(BASE, 'filters:\n  and:\n    - file.inFolder("Games")\n    - status\n')
  v.write(PLACES, 'filters:\n  and:\n    - file.inFolder("World/Places")\n    - Scale\n')
  v.write('World/Bad.base', 'views: []\n')
  v.write(CONFIG, JSON.stringify({ version: 2, properties: { locked: { readonly: true } }, bases: { [BASE]: { order: [], properties: { guarded: { protected: true } } } } }, null, 2))
  v.write('World/Places/A.md', note('Name: Alpha City\nScale: city\n'))
  v.write('World/Places/B.md', note('Scale: city\n'))
  v.write('World/Places/North/Twin.md', note('Scale: city\n'))
  v.write('World/Places/South/Twin.md', note('Scale: city\n'))
  v.write('World/Places/Draft.md', note('Name: Draft\n'))
  v.write('Elsewhere/C.md', note('x: 1\n'))
  v.write('Games/N1.md', note('status: ok\nwhere:\n  - "[[A]]"\n  - b\n  - twin\n  - Nowhere\n'))
})

afterEach(() => {
  opHooks.beforeNote = opHooks.afterNote = opHooks.beforeCommit = opHooks.beforePending = () => {}
  vi.restoreAllMocks()
  forgetOpsState()
  removeRoot(root)
})

async function run(op: PropertyOp, confirmedLost = 0): Promise<OpStatus> {
  await startOperation(v.vault, BASE, op, { confirmedLost, username: 'ana' })
  return operationDone('v')
}
const value = (rel: string, key = 'where'): unknown => {
  const r = readFrontmatterData(v.read(rel))
  if (!r.ok) throw new Error(`frontmatter ilegível: ${rel}`)
  return r.data[key]
}
const entry = (key = 'where') => JSON.parse(v.read(CONFIG)).bases[BASE].properties[key]
const types = () => JSON.parse(v.read(TYPES)).types
const pendingFile = () => path.join(root, 'data', 'v', 'pending-operation.json')
const refusal = async (op: PropertyOp) => (await previewOperation(v.vault, BASE, op)).refusal

describe('trocar o tipo para relação', () => {
  it('lista: o link fica, o texto de um candidato vira link, o ambíguo e o sem nota ficam soltos', async () => {
    const p = await previewOperation(v.vault, BASE, retype())
    expect(p).toMatchObject({ total: 1, changed: 1, lost: 0, failing: 0, relation: { links: 1, linked: 1, loose: 2 } })
    expect(p.refusal).toBeUndefined()

    const s = await run(retype())
    expect(s).toMatchObject({ state: 'done', written: p.changed, failures: [] })
    expect(value('Games/N1.md')).toEqual(['[[A]]', '[[B]]', 'twin', 'Nowhere'])
    expect(types()).toEqual({ where: 'multitext' })
    expect(entry()).toEqual({ format: 'relation', relation: 'World/Places' })
  })

  it('o título também leva à nota; um nome de duas fica solto; o mesmo link não se repete', async () => {
    v.write('World/Places/South/D.md', note('Name: B\n'))
    v.write('Games/N1.md', note('status: ok\nwhere:\n  - ALPHA CITY\n  - a\n  - B\n'))
    expect((await previewOperation(v.vault, BASE, retype())).relation).toEqual({ links: 0, linked: 2, loose: 1 })
    await run(retype())
    expect(value('Games/N1.md')).toEqual(['[[A]]', 'B'])
  })

  it('nome de arquivo que também existe fora do alvo: o link leva o caminho', async () => {
    v.write('A.md', note('x: 1\n'))
    v.write('Games/N1.md', note('status: ok\nwhere: a\n'))
    await run(retype())
    expect(value('Games/N1.md')).toEqual(['[[World/Places/A]]'])
  })

  it('texto se separa por vírgula; de seleção é um item só', async () => {
    v.write('Games/N1.md', note('status: ok\nwhere: "A, B"\n'))
    v.write('Games/N2.md', note('status: ok\nwhere: A\n'))
    v.write('Games/N3.md', note('status: ok\nwhere:\n'))
    const p = await previewOperation(v.vault, BASE, retype())
    expect(p.relation).toEqual({ links: 0, linked: 3, loose: 0 })
    expect((await run(retype())).written).toBe(p.changed)
    expect(value('Games/N1.md')).toEqual(['[[A]]', '[[B]]'])
    expect(value('Games/N2.md')).toEqual(['[[A]]'])

    v.write('Games/N1.md', note('status: ok\nkind: "A, B"\n'))
    v.write('Games/N2.md', note('status: ok\nkind: A\n'))
    v.write(CONFIG, JSON.stringify({ version: 2, properties: {}, bases: { [BASE]: { order: [], properties: { kind: { format: 'select' } } } } }))
    expect((await previewOperation(v.vault, BASE, retype(TO_FOLDER, 'kind'))).relation).toEqual({ links: 0, linked: 1, loose: 1 })
    await run(retype(TO_FOLDER, 'kind'))
    expect(value('Games/N1.md', 'kind')).toEqual(['A, B'])
    expect(value('Games/N2.md', 'kind')).toEqual(['[[A]]'])
  })

  it('alvo .base: só o grupo dela conta, a nota em duas bases inclusive; o caminho fica o do disco', async () => {
    v.write('World/More.base', 'filters:\n  and:\n    - file.inFolder("World/Places")\n')
    v.write('Games/N1.md', note('status: ok\nwhere:\n  - B\n  - Draft\n'))
    await run(retype({ target: 'world/places.BASE', limit: 1 }))
    expect(value('Games/N1.md')).toEqual(['[[B]]', 'Draft'])
    expect(entry()).toEqual({ format: 'relation', relation: PLACES, limit: 1 })
  })

  it('de relação para seleção múltipla: relation e limit saem', async () => {
    await run(retype({ target: PLACES, limit: 1 }))
    await run({ kind: 'retype', key: 'where', format: 'multi-select' })
    expect(entry()).toMatchObject({ format: 'multi-select' })
    expect(entry()).not.toHaveProperty('relation')
    expect(entry()).not.toHaveProperty('limit')
  })

  it('renomear e duplicar levam relation e limit', async () => {
    await run(retype({ target: PLACES, limit: 1 }))
    await run({ kind: 'rename', key: 'where', to: 'place' })
    await run({ kind: 'duplicate', key: 'place' })
    const want = { format: 'relation', relation: PLACES, limit: 1 }
    expect(entry('place')).toEqual(want)
    expect(entry('place (cópia)')).toEqual(want)
  })
})

describe('nome de nota com vírgula', () => {
  beforeEach(() => {
    v.write('World/Places/Silva, Ana.md', note('Scale: city\n'))
    v.write('Games/N1.md', note('status: ok\nwhere: "Silva, Ana"\n'))
  })

  it.each([false, true])('o texto inteiro é um item só (com Silva.md: %s)', async other => {
    if (other) v.write('World/Places/Silva.md', note('Scale: city\n'))
    expect((await previewOperation(v.vault, BASE, retype())).relation).toEqual({ links: 0, linked: 1, loose: 0 })
    await run(retype())
    expect(value('Games/N1.md')).toEqual(['[[Silva, Ana]]'])
  })

  it('de duas notas: não se parte e fica solto', async () => {
    v.write('World/Places/Silva.md', note('Scale: city\n'))
    v.write('World/Places/North/Silva, Ana.md', note('Scale: city\n'))
    expect((await previewOperation(v.vault, BASE, retype())).relation).toEqual({ links: 0, linked: 0, loose: 1 })
    await run(retype())
    expect(value('Games/N1.md')).toEqual(['Silva, Ana'])
  })

  it('no Continuar, o único e o ambíguo saem como no início', async () => {
    v.write('World/Places/Silva.md', note('Scale: city\n'))
    v.write('World/Places/North/Lima, Bia.md', note('Scale: city\n'))
    v.write('World/Places/South/Lima, Bia.md', note('Scale: city\n'))
    v.write('Games/N2.md', note('status: ok\nwhere: "Silva, Ana"\n'))
    v.write('Games/N3.md', note('status: ok\nwhere: "Lima, Bia"\n'))
    opHooks.beforeNote = p => {
      if (p === 'Games/N2') throw new Error('queda simulada')
    }
    await startOperation(v.vault, BASE, retype(), { confirmedLost: 0, username: 'ana' })
    await expect(operationDone('v')).rejects.toThrow('queda simulada')
    opHooks.beforeNote = () => {}
    const { plan } = JSON.parse(fs.readFileSync(pendingFile(), 'utf8'))
    expect(plan.whole).toEqual(['lima, bia'])
    for (const whole of [{}, [1], ['Lima, Bia'], ['lima'], ['silva, ana']]) expect(() => parsePlan({ ...plan, whole })).toThrow()
    expect(() => parsePlan({ kind: 'delete', key: 'where', whole: ['lima, bia'] })).toThrow()
    forgetOpsState()
    agePending(root, 'v')
    fs.rmSync(path.join(v.dir, 'World/Places/South/Lima, Bia.md'))
    await continueOperation(v.vault, { confirmedLost: 0 })
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(value('Games/N2.md')).toEqual(['[[Silva, Ana]]'])
    expect(value('Games/N3.md')).toEqual(['Lima, Bia'])
  })
})

describe('notas que não se leem', () => {
  it.each(['World/Places', PLACES])('candidata de %s que não se leu ainda torna o nome ambíguo', async target => {
    fs.rmSync(path.join(v.dir, 'World/Places/South/Twin.md'))
    v.write('World/Places/South/Twin.md', `---\nx: ${'a'.repeat(3_000_000)}\n---\n`)
    v.write('Games/N1.md', note('status: ok\nwhere: twin\n'))
    expect((await previewOperation(v.vault, BASE, retype({ target }))).relation).toEqual({ links: 0, linked: 0, loose: 1 })
    await run(retype({ target }))
    expect(value('Games/N1.md')).toEqual(['twin'])
  })

  it('nota do grupo que não é UTF-8 converte igual depois de consertada', async () => {
    v.write('World/Places/Praça.md', note('Scale: city\n'))
    fs.writeFileSync(path.join(v.dir, 'Games/N2.md'), Buffer.from('---\nstatus: ok\nwhere: Praça\n---\n', 'latin1'))
    expect((await run(retype())).state).toBe('incomplete')
    v.write('Games/N2.md', note('status: ok\nwhere: Praça\n'))
    await continueOperation(v.vault, { confirmedLost: 0 })
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(value('Games/N2.md')).toEqual(['[[Praça]]'])
  })
})

describe('criar uma relação', () => {
  it('a chave entra vazia nas notas do grupo, com o tipo e a entrada', async () => {
    const op: PropertyOp = { kind: 'create', key: 'home', format: 'relation', relation: { target: PLACES, limit: 1 } }
    const p = await previewOperation(v.vault, BASE, op)
    expect(p).toMatchObject({ changed: 1, lost: 0 })
    expect(p.relation).toBeUndefined()
    await run(op)
    expect(value('Games/N1.md', 'home')).toEqual([])
    expect(types()).toEqual({ home: 'multitext' })
    expect(entry('home')).toEqual({ format: 'relation', relation: PLACES, limit: 1 })
  })
})

describe('recusas', () => {
  it.each(['World/Nope.base', 'World/Bad.base', 'World/Nope', 'Notes'])('alvo %s: target, sem gravar', async target => {
    const before = tree(root)
    expect((await refusal(retype({ target })))?.code).toBe('target')
    expect((await refusal({ kind: 'create', key: 'home', format: 'relation', relation: { target } }))?.code).toBe('target')
    await expect(run(retype({ target }))).rejects.toMatchObject({ code: 'target' })
    expect(tree(v.dir)).toEqual(Object.fromEntries(Object.entries(before).flatMap(([k, x]) => k.startsWith('vault-v/') ? [[k.slice(8), x]] : [])))
  })

  it('pasta escondida pelo .viewerignore não serve de alvo', async () => {
    v.write('.viewerignore', 'Elsewhere/\n')
    expect((await refusal(retype({ target: 'Elsewhere' })))?.code).toBe('target')
  })

  it('tags, protegida, somente leitura e chave do filtro seguem recusadas', async () => {
    v.write('Games/N1.md', note('status: ok\ntags:\n  - a\nguarded: a\nlocked: a\n'))
    expect((await refusal(retype(TO_FOLDER, 'tags')))?.code).toBe('reserved')
    expect((await refusal(retype(TO_FOLDER, 'guarded')))?.code).toBe('protected')
    expect((await refusal(retype(TO_FOLDER, 'locked')))?.code).toBe('readonly')
    expect((await refusal(retype(TO_FOLDER, 'status')))?.code).toBe('filter')
  })
})

describe('retomada', () => {
  const seedMany = () => {
    for (const i of [1, 2, 3]) v.write(`Games/N${i}.md`, note(`status: ok\nwhere: "A, b, twin, x${i}"\n`))
  }

  it('queda no meio: Continuar converte igual, mesmo que o alvo mude enquanto isso', async () => {
    seedMany()
    opHooks.afterNote = p => {
      if (p === 'Games/N2') throw new Error('queda simulada')
    }
    await startOperation(v.vault, BASE, retype(), { confirmedLost: 0, username: 'ana' })
    await expect(operationDone('v')).rejects.toThrow('queda simulada')
    opHooks.afterNote = () => {}
    forgetOpsState()
    agePending(root, 'v')
    // Um homônimo que tornaria `b` ambíguo se os links fossem decididos de novo.
    v.write('World/Places/South/B.md', note('Scale: city\n'))
    expect(await previewContinue(v.vault)).toMatchObject({ changed: 1, lost: 0 })
    await continueOperation(v.vault, { confirmedLost: 0 })
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [], written: 2 })
    for (const i of [1, 2, 3]) expect(value(`Games/N${i}.md`)).toEqual(['[[A]]', '[[B]]', 'twin', `x${i}`])
    expect(entry()).toEqual({ format: 'relation', relation: 'World/Places' })
  })

  it('nota que não se lia no início converte igual depois de consertada', async () => {
    v.write('Games/N2.md', '---\nstatus: ok\nwhere: [b\n---\n')
    // Sem propriedade no filtro, a nota de frontmatter quebrado é do grupo.
    v.write(BASE, 'filters:\n  and:\n    - file.inFolder("Games")\n')
    v.write('Games/N1.md', note('status: ok\nwhere: A\n'))
    expect((await run(retype())).state).toBe('incomplete')
    v.write('Games/N2.md', note('status: ok\nwhere: b\n'))
    await continueOperation(v.vault, { confirmedLost: 0 })
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(value('Games/N2.md')).toEqual(['[[B]]'])
  })

  it('parsePlan confere o alvo e os links da pendência', async () => {
    seedMany()
    opHooks.beforeNote = () => {
      throw new Error('queda simulada')
    }
    await startOperation(v.vault, BASE, retype({ target: PLACES, limit: 1 }), { confirmedLost: 0, username: 'ana' })
    await operationDone('v').catch(() => {})
    const { plan } = JSON.parse(fs.readFileSync(pendingFile(), 'utf8'))
    expect(plan).toMatchObject({ relation: { target: PLACES, limit: 1 }, links: [['a', '[[A]]'], ['b', '[[B]]']] })
    expect(parsePlan(plan)).toEqual(plan)
    const bad: Record<string, unknown>[] = [
      { relation: undefined }, { relation: 'World' }, { relation: { target: '../x' } }, { relation: { target: 'World', limit: 2 } },
      { relation: { target: 'World', extra: 1 } }, { relation: { target: ' World/ ' } },
      { links: undefined }, { links: {} }, { links: [['a']] }, { links: [['a', 'A']] }, { links: [['A', '[[A]]']] }, { links: [[1, '[[A]]']] },
      { format: 'multi-select' }, { toType: 'text' }, { kind: 'create' },
    ]
    for (const change of bad) expect(() => parsePlan({ ...plan, ...change }), JSON.stringify(change)).toThrow()
  })
})

describe('desfazer', () => {
  const undo = async () => {
    await startUndo(v.vault, listOperations(v.vault)[0].id, { username: 'ana' })
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
  }

  it('devolve o valor, o tipo e a entrada', async () => {
    const before = tree(v.dir)
    await run(retype({ target: PLACES, limit: 1 }))
    await undo()
    expect(tree(v.dir)).toEqual(before)
  })

  it('de relação para outro tipo: relation e limit voltam', async () => {
    await run(retype({ target: PLACES, limit: 1 }))
    const before = tree(v.dir)
    await run({ kind: 'retype', key: 'where', format: 'text' })
    expect(tree(v.dir)).not.toEqual(before)
    await undo()
    expect(tree(v.dir)).toEqual(before)
  })

  describe('ajuste feito depois', () => {
    const lastId = () => listOperations(v.vault)[0].id
    const setEntry = (change: Record<string, unknown>) => {
      const c = JSON.parse(v.read(CONFIG))
      Object.assign(c.bases[BASE].properties.where, change)
      v.write(CONFIG, JSON.stringify(c))
    }
    const vaultTree = () => Object.fromEntries(Object.entries(tree(v.dir)).filter(([k]) => !k.includes('history')))

    it.each([{ relation: 'Elsewhere' }, { limit: 1 }])('%j se perderia: sem confirmação recusa e nada muda; com ela, desfaz', async change => {
      await run(retype())
      setEntry(change)
      const before = vaultTree()
      const e = await startUndo(v.vault, lastId(), { username: 'ana' }).catch((x: unknown) => x)
      expect(e).toBeInstanceOf(UndoSettingsChanged)
      expect((e as UndoSettingsChanged).preview).toMatchObject({
        files: expect.arrayContaining([expect.objectContaining({ file: 'config', dropsSettings: true })]),
      })
      expect(vaultTree()).toEqual(before)
      expect(fs.existsSync(pendingFile())).toBe(false)

      await startUndo(v.vault, lastId(), { username: 'ana', confirmedDrops: true })
      expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
      expect(entry()).toBeUndefined()
      expect(value('Games/N1.md')).toEqual(['[[A]]', 'b', 'twin', 'Nowhere'])
    })

    it('com o desfazer parado: Continuar avisa e recusa sem confirmação', async () => {
      await run(retype())
      opHooks.beforeNote = () => {
        throw new Error('queda simulada')
      }
      await startUndo(v.vault, lastId(), { username: 'ana' })
      await expect(operationDone('v')).rejects.toThrow('queda simulada')
      opHooks.beforeNote = () => {}
      forgetOpsState()
      agePending(root, 'v')
      expect(await previewContinue(v.vault)).not.toHaveProperty('dropsSettings')
      setEntry({ relation: 'Elsewhere' })
      expect(await previewContinue(v.vault)).toMatchObject({ dropsSettings: true })
      const before = vaultTree()
      await expect(continueOperation(v.vault, { confirmedLost: 0 })).rejects.toBeInstanceOf(UndoSettingsChanged)
      expect(vaultTree()).toEqual(before)
      await continueOperation(v.vault, { confirmedLost: 0, confirmedDrops: true })
      expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
      expect(entry()).toBeUndefined()
    })

    it.each([
      ['relação', retype()],
      ['seleção múltipla', { kind: 'retype', key: 'where', format: 'multi-select' }],
      ['texto', { kind: 'retype', key: 'where', format: 'text' }],
    ] as [string, PropertyOp][])('para %s, sem nada a perder: não pede confirmação', async (_, op) => {
      await run(op)
      setEntry({ visibility: 'hide' })
      await undo()
      expect(entry()).toEqual({ visibility: 'hide' })
    })
  })
})
