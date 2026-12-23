// Desfazer a configuração (`lib/undo-config.ts`). O antes e o depois de cada arquivo saem do motor de
// verdade (`startOperation` num vault temporário), para o cálculo ser conferido contra o que a
// operação grava, e não contra uma cópia das regras dela.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { RebuildResult } from '@/lib/rebuild'

vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (): Promise<RebuildResult> => Promise.resolve({ ok: true, output: '' }),
}))

import { operationDone, startOperation, type PropertyOp } from '@/lib/property-ops'
import { undoBaseFile, undoTypes, undoVaultwright, type FileSides, type FileUndo } from '@/lib/undo-config'
import type { UndoPlan } from '@/lib/undo-note'
import { makeRoot, makeVault, note, removeRoot } from './property-ops-fixture'

const BASE = 'Notes/My Base.base'
const OTHER = 'Notes/Other.base'
const BASES = [BASE, OTHER]
const TYPES_FILE = '.obsidian/types.json'
const CONFIG_FILE = '.vaultwright/properties.json'
const BOM = '\uFEFF'

// O conteúdo de um JSON de teste: nada aqui tem formato fixo.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const baseText = (folder: string, ...order: string[]) =>
  ['filters:', '  and:', `    - file.inFolder("${folder}")`, 'views:', '  - type: table', '    name: Tabela', '    order:',
    ...order.map(o => `      - ${o}`), ''].join('\n')
const MY_BASE = baseText('Games', 'file.name', 'status', 'note.rating')

const TYPES = { types: { rating: 'number', status: 'text', plataforma: 'text' }, extra: 1 }
const CONFIG = {
  version: 2,
  note: 'de fora',
  properties: { plataforma: { select: ['pc', 'mesa'], colors: { pc: 'blue' } } },
  bases: {
    [BASE]: {
      order: ['rating', 'status', 'plataforma'],
      custom: true,
      properties: {
        rating: { format: 'number' },
        status: {
          format: 'select',
          options: [{ name: 'todo', color: 'red' }, { name: 'doing' }, { name: 'done', color: 'green', custom: { hex: '#1f8f5f', opacity: 40 } }],
          visibility: 'hide-empty',
          tool: { x: 1.0 },
        },
      },
    },
    [OTHER]: { order: ['status'], properties: { status: { format: 'select', options: [{ name: 'todo' }] } } },
  },
}

interface Files { base?: string; types?: string | null; config?: string | null; notes?: Record<string, string> }
interface Sides { base: FileSides; types: FileSides; config: FileSides; plan: UndoPlan }

const pretty = (x: unknown) => JSON.stringify(x, null, 2) + '\n'
const NOTES = {
  'Games/A.md': note('rating: 3\nstatus: todo\nplataforma: pc\n'),
  'Games/B.md': note('rating: 4\nstatus: doing\nplataforma: mesa\n'),
}

let root: string
let count = 0
beforeAll(() => {
  root = makeRoot()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterAll(() => {
  vi.restoreAllMocks()
  removeRoot(root)
})

/** Roda a operação num vault novo e devolve os três arquivos de antes e de depois (`current` = depois). */
async function run(op: PropertyOp, files: Files = {}): Promise<Sides> {
  const v = makeVault(root, `v${count++}`)
  const put = (rel: string, text: string | null) => void (text !== null && v.write(rel, text))
  put(BASE, files.base ?? MY_BASE)
  put(OTHER, baseText('Books', 'file.name', 'status'))
  put(TYPES_FILE, files.types === undefined ? pretty(TYPES) : files.types)
  put(CONFIG_FILE, files.config === undefined ? pretty(CONFIG) : files.config)
  for (const [p, text] of Object.entries(files.notes ?? NOTES)) v.write(p, text)
  const read = (rel: string) => (v.exists(rel) ? Buffer.from(v.read(rel), 'utf8') : null)
  const all = () => [read(BASE), read(TYPES_FILE), read(CONFIG_FILE)]
  const before = all()
  await startOperation(v.vault, BASE, op, { username: 'ana', confirmedLost: 1000 })
  const status = await operationDone(v.vault.slug)
  expect(status).toMatchObject({ state: 'done', failures: [] })
  const after = all()
  const [base, types, config] = before.map((b, i) => ({ before: b, after: after[i], current: after[i], mixed: false }))
  const plan: UndoPlan = {
    kind: op.kind,
    key: op.key,
    ...('to' in op ? { to: op.to } : {}),
    ...(op.kind === 'duplicate' ? { copy: `${op.key} (cópia)` } : {}),
    ...('option' in op ? { option: op.option } : {}),
  }
  return { base, types, config, plan }
}

const parse = (b: Buffer | null): Json => JSON.parse(b!.toString('utf8'))
/** Uma edição feita depois da operação. */
function later(s: FileSides, edit: (j: Json) => void): FileSides {
  const j = parse(s.current)
  edit(j)
  return { ...s, current: Buffer.from(pretty(j)) }
}
const written = (r: FileUndo): Json => {
  expect(r.kind).toBe('write')
  return parse((r as { bytes: Buffer }).bytes)
}
const text = (r: FileUndo): string => {
  expect(r.kind).toBe('write')
  return (r as { bytes: Buffer }).bytes.toString('utf8')
}
const cfg = (s: Sides, sides: FileSides = s.config) => undoVaultwright(sides, s.plan, BASE, BASES)
const mine = (j: Json) => j.bases[BASE]

const OPS: Record<string, PropertyOp> = {
  create: { kind: 'create', key: 'nota', format: 'number' },
  rename: { kind: 'rename', key: 'status', to: 'estado' },
  duplicate: { kind: 'duplicate', key: 'status' },
  retype: { kind: 'retype', key: 'rating', format: 'select' },
  delete: { kind: 'delete', key: 'status' },
  'rename-option': { kind: 'rename-option', key: 'status', option: 'doing', to: 'fazendo' },
  'delete-option': { kind: 'delete-option', key: 'status', option: 'doing' },
}
// Sem a outra base a gerir `status`, a declaração do nome velho sai do types.json.
const ALONE = { ...CONFIG, bases: { [BASE]: CONFIG.bases[BASE] } }
const done = new Map<string, Sides>()
const of = (kind: string) => done.get(kind)!
beforeAll(async () => {
  for (const [kind, op] of Object.entries(OPS)) done.set(kind, await run(op))
}, 60_000)

// ─── Os sete tipos, nos casos comuns ──────────────────────────────────────────

describe.each(Object.keys(OPS))('%s', kind => {
  const each = (s: Sides): [FileSides, (x: FileSides) => FileUndo][] => [
    [s.base, x => undoBaseFile(x, s.plan)],
    [s.types, x => undoTypes(x, s.plan)],
    [s.config, x => cfg(s, x)],
  ]

  it('arquivo igual ao que a operação deixou: voltam os bytes de antes', () => {
    for (const [sides, undo] of each(of(kind))) {
      const r = undo(sides)
      if (sides.before!.equals(sides.after!)) expect(r).toEqual({ kind: 'same' })
      else expect(r).toEqual({ kind: 'write', bytes: sides.before })
    }
    expect(of(kind).config.before!.equals(of(kind).config.after!)).toBe(false)
  })

  it('já como antes: nada a fazer', () => {
    for (const [sides, undo] of each(of(kind))) {
      expect(undo({ ...sides, current: sides.before })).toEqual({ kind: 'same' })
      expect(undo({ ...sides, current: sides.before, mixed: true })).toEqual({ kind: 'same' })
    }
  })

  it('outro campo editado depois: a chave volta e a edição fica', () => {
    const s = of(kind)
    const edit = (j: Json) => {
      j.novo = [1, 2]
      j.bases[OTHER].order.push('x')
      j.bases[BASE].properties.outra = { visibility: 'hide' }
    }
    const want = parse(s.config.before)
    edit(want)
    const r = cfg(s, later(s.config, edit))
    expect(written(r)).toEqual(want)
    // Repetir sobre o resultado não muda nada.
    expect(cfg(s, { ...s.config, current: (r as { bytes: Buffer }).bytes })).toEqual({ kind: 'same' })

    if (s.types.before!.equals(s.types.after!)) return
    const types = later(s.types, j => void (j.types.outra = 'date'))
    expect(written(undoTypes(types, s.plan))).toEqual({ ...TYPES, types: { ...TYPES.types, outra: 'date' } })
  })

  it('mixed: volta por campos, com o que mudou entre as rodadas', () => {
    const s = of(kind)
    const mixed = { ...later(s.config, j => void (j.entre = 1)), mixed: true }
    mixed.after = mixed.current
    expect(written(cfg(s, mixed))).toEqual({ ...parse(s.config.before), entre: 1 })
  })

  it('ilegível: o arquivo fica', () => {
    for (const [sides, undo] of each(of(kind))) {
      if (sides.before!.equals(sides.after!)) continue
      expect(undo({ ...sides, current: Buffer.from([0x7b, 0xff, 0xfe]) })).toEqual({ kind: 'kept', reason: 'unreadable' })
    }
    const s = of(kind)
    for (const bad of ['{', '{"version":2,"version":2}', '{"version":3}', '[]']) {
      expect(cfg(s, { ...s.config, current: Buffer.from(bad) })).toEqual({ kind: 'kept', reason: 'unreadable' })
    }
  })

  it('arquivo apagado depois: não é recriado', () => {
    for (const [sides, undo] of each(of(kind))) {
      if (sides.before!.equals(sides.after!)) continue
      expect(undo({ ...sides, current: null })).toEqual({ kind: 'kept', reason: 'edited' })
    }
  })

  it('.vaultwright que não existia: sai inteiro, ou só os campos da operação', async () => {
    if (kind === 'delete') return // sem arquivo, excluir não grava nada nele
    const s = await run(OPS[kind], { config: null, types: kind.endsWith('option') ? pretty({ types: { status: 'text' } }) : null,
      ...(kind.endsWith('option') ? { config: pretty({ version: 1, properties: { status: { select: ['todo', 'doing'] } } }) } : {}) })
    if (s.config.before === null) {
      expect(cfg(s)).toEqual({ kind: 'remove' })
      const r = written(cfg(s, later(s.config, j => void (j.novo = 1))))
      expect(r).toEqual({ version: 2, properties: {}, bases: {}, novo: 1 })
      expect(written(cfg(s, { ...s.config, mixed: true }))).toEqual({ version: 2, properties: {}, bases: {} })
    } else {
      expect(cfg(s)).toEqual({ kind: 'write', bytes: s.config.before })
    }
    if (s.types.before === null && s.types.after !== null) {
      expect(undoTypes(s.types, s.plan)).toEqual({ kind: 'remove' })
      expect(written(undoTypes(later(s.types, j => void (j.types.outra = 'date')), s.plan))).toEqual({ types: { outra: 'date' } })
    }
  })
})

// ─── O mesmo campo editado depois ─────────────────────────────────────────────

describe('types.json: a própria chave editada depois', () => {
  it('retype: o tipo trocado depois fica', () => {
    const s = of('retype')
    expect(undoTypes(later(s.types, j => void (j.types.rating = 'date')), s.plan)).toEqual({ kind: 'kept', reason: 'edited' })
  })

  it.each([
    ['create', 'nota'], ['duplicate', 'status (cópia)'],
  ])('%s: a declaração da chave criada sai mesmo com o tipo ou a caixa trocados depois', (kind, key) => {
    const s = of(kind)
    expect(written(undoTypes(later(s.types, j => void (j.types[key] = 'date')), s.plan))).toEqual(TYPES)
    expect(written(undoTypes(later(s.types, j => {
      delete j.types[key]
      j.types[key.toUpperCase()] = 'date'
    }), s.plan))).toEqual(TYPES)
  })

  it('create: a declaração sobrada que já existia volta como era; a que a operação não mudou fica', async () => {
    const files = (type: string): Files => ({ types: pretty({ types: { Nota: type, rating: 'number' } }) })
    const s = await run(OPS.create, files('date'))
    expect(parse(s.types.after).types).toEqual({ Nota: 'number', rating: 'number' })
    const r = undoTypes(later(s.types, j => void (j.types.Nota = 'text')), s.plan)
    expect(written(r).types).toEqual({ Nota: 'date', rating: 'number' })
    const kept = await run(OPS.create, files('number'))
    expect(undoTypes(later(kept.types, j => void (j.types.Nota = 'text')), kept.plan)).toEqual({ kind: 'same' })
  })

  it('rename e delete: a chave declarada de novo depois fica, em qualquer grafia', async () => {
    const del = await run(OPS.delete, { config: pretty(ALONE) })
    for (const name of ['status', 'Status']) {
      expect(undoTypes(later(del.types, j => void (j.types[name] = 'date')), del.plan)).toEqual({ kind: 'kept', reason: 'edited' })
    }
    const ren = await run(OPS.rename, { config: pretty(ALONE) })
    const r = written(undoTypes(later(ren.types, j => void (j.types.status = 'date')), ren.plan))
    expect(r.types).toEqual({ rating: 'number', plataforma: 'text', status: 'date' })
  })

  it('a declaração volta para depois da vizinha anterior que ainda existe', async () => {
    const s = await run(OPS.delete, { config: pretty(ALONE) })
    const keys = (r: FileUndo) => Object.keys(written(r).types)
    expect(keys(undoTypes(later(s.types, j => void (j.types.z = 'date')), s.plan))).toEqual(['rating', 'status', 'plataforma', 'z'])
    expect(keys(undoTypes(later(s.types, j => void delete j.types.rating), s.plan))).toEqual(['status', 'plataforma'])
  })

  it('as opções não mexem no types.json', () => {
    const s = of('rename-option')
    expect(undoTypes(later(s.types, j => void (j.types.status = 'date')), s.plan)).toEqual({ kind: 'same' })
  })

  it('a declaração sobrada do nome novo, que o renomear tirou, volta', async () => {
    const s = await run({ kind: 'rename', key: 'solta', to: 'velha' }, {
      types: pretty({ types: { velha: 'date', rating: 'number' } }),
      notes: { 'Games/A.md': note('solta: x\n') },
    })
    expect(parse(s.types.after).types).toEqual({ rating: 'number' })
    const r = written(undoTypes(later(s.types, j => void (j.types.b = 'text')), s.plan))
    expect(r.types).toEqual({ velha: 'date', rating: 'number', b: 'text' })
  })
})

describe('.vaultwright: a própria chave editada depois', () => {
  it.each([
    ['create', 'nota'], ['duplicate', 'status (cópia)'],
  ])('%s: a chave criada sai inteira, com o que ganhou depois; as outras bases e a geral ficam', (kind, key) => {
    const s = of(kind)
    const others = (j: Json) => {
      j.properties[key] = { readonly: true }
      j.bases[OTHER].order.push(key)
      j.bases[OTHER].properties[key] = { visibility: 'hide' }
    }
    const want = parse(s.config.before)
    others(want)
    const r = cfg(s, later(s.config, j => {
      others(j)
      mine(j).properties[key] = { format: 'select', visibility: 'hide', options: [{ name: 'nova', color: 'pink' }] }
      mine(j).order = [key, ...mine(j).order.filter((k: string) => k !== key)]
    }))
    expect(written(r)).toEqual(want)
    expect(cfg(s, { ...s.config, current: (r as { bytes: Buffer }).bytes })).toEqual({ kind: 'same' })
  })

  it('create numa base sem order: o item posto na order depois também sai', async () => {
    const config = structuredClone(CONFIG) as Json
    mine(config).order = []
    const s = await run(OPS.create, { config: pretty(config) })
    const r = written(cfg(s, later(s.config, j => void (mine(j).order = ['nota', 'rating']))))
    expect(mine(r).order).toEqual(['rating'])
  })

  it('create: a configuração sobrada com o mesmo nome volta como era, no lugar dela', () => {
    // O motor recusa criar por cima de uma entrada válida; a sobra vem montada à mão.
    const s = of('create')
    const before = parse(s.config.before)
    mine(before).properties = { Nota: { visibility: 'hide' }, ...mine(before).properties }
    mine(before).order = ['Nota', ...mine(before).order]
    const after = structuredClone(before)
    mine(after).properties.Nota.format = 'number'
    const current = structuredClone(after)
    mine(current).properties.Nota = { format: 'date', options: [] }
    current.x = 1
    const [b, a, c] = [before, after, current].map(j => Buffer.from(pretty(j)))
    const r = written(cfg(s, { before: b, after: a, current: c, mixed: false }))
    expect(JSON.stringify(mine(r))).toBe(JSON.stringify(mine(before)))
    expect(r.x).toBe(1)
  })

  it('rename: o nome volta no lugar, com a cor, a opção e a visibilidade novas', () => {
    const s = of('rename')
    const r = written(cfg(s, later(s.config, j => {
      const p = mine(j).properties.estado
      p.visibility = 'hide'
      p.options[0].color = 'pink'
      p.options.push({ name: 'nova' })
      mine(j).order = ['estado', 'rating', 'plataforma']
    })))
    expect(Object.keys(mine(r).properties)).toEqual(['rating', 'status'])
    expect(mine(r).properties.status).toMatchObject({
      visibility: 'hide', tool: { x: 1 },
      options: [{ name: 'todo', color: 'pink' }, { name: 'doing' }, { name: 'done' }, { name: 'nova' }],
    })
    expect(mine(r).order).toEqual(['status', 'rating', 'plataforma'])
  })

  it('rename: o nome velho com configuração nova não é coberto', () => {
    const s = of('rename')
    const r = cfg(s, later(s.config, j => {
      mine(j).properties.status = { format: 'date' }
      mine(j).order.push('status')
    }))
    expect(r).toEqual({ kind: 'kept', reason: 'edited' })
  })

  it('retype: o formato volta, a cor nova segura a lista de opções', () => {
    const s = of('retype')
    const r = written(cfg(s, later(s.config, j => void (mine(j).properties.rating.options[0].color = 'pink'))))
    expect(mine(r).properties.rating).toEqual({ format: 'number', options: [{ name: '3', color: 'pink' }, { name: '4' }] })
  })

  it('retype: o formato trocado depois fica, e as opções da operação saem', () => {
    const s = of('retype')
    const r = written(cfg(s, later(s.config, j => void (mine(j).properties.rating.format = 'date'))))
    expect(mine(r).properties.rating).toEqual({ format: 'date' })
  })

  it('retype numa chave que já tinha opções: saem só as que a operação pôs e ninguém mudou', async () => {
    const config = structuredClone(CONFIG) as Json
    mine(config).properties.rating.options = [{ name: 'velha', color: 'red' }]
    const s = await run(OPS.retype, { config: pretty(config) })
    const r = written(cfg(s, later(s.config, j => {
      const o = mine(j).properties.rating.options
      o[1].color = 'blue'
      o.push({ name: 'nova' })
    })))
    expect(mine(r).properties.rating).toEqual({
      format: 'number', options: [{ name: 'velha', color: 'red' }, { name: '3', color: 'blue' }, { name: 'nova' }],
    })
  })

  it('delete: a chave criada de novo depois fica', () => {
    const s = of('delete')
    const r = cfg(s, later(s.config, j => {
      mine(j).properties.status = { format: 'date' }
      mine(j).order.push('Status')
    }))
    expect(r).toEqual({ kind: 'kept', reason: 'edited' })
  })

  it('delete: na order, volta depois da vizinha anterior que ainda existe', () => {
    const s = of('delete')
    const order = (next: string[]) => mine(written(cfg(s, later(s.config, j => void (mine(j).order = next))))).order
    expect(order(['plataforma', 'rating', 'x'])).toEqual(['plataforma', 'rating', 'status', 'x'])
    expect(order(['plataforma'])).toEqual(['status', 'plataforma'])
  })

  it('rename-option: o nome volta com a cor nova, no lugar de agora', () => {
    const s = of('rename-option')
    const r = written(cfg(s, later(s.config, j => {
      const p = mine(j).properties.status
      p.options = [p.options[1], p.options[0], p.options[2], { name: 'nova' }]
      p.options[0].color = 'pink'
    })))
    expect(mine(r).properties.status.options.map((o: Json) => [o.name, o.color])).toEqual([
      ['doing', 'pink'], ['todo', 'red'], ['done', 'green'], ['nova', undefined],
    ])
  })

  it('rename-option: a cor que a operação deu sai quando ninguém a trocou', () => {
    const s = of('rename-option')
    expect(mine(parse(s.config.after)).properties.status.options[1].color).toBeDefined()
    const r = written(cfg(s, later(s.config, j => void (mine(j).properties.status.visibility = 'hide'))))
    expect(mine(r).properties.status).toMatchObject({ visibility: 'hide', options: CONFIG.bases[BASE].properties.status.options })
  })

  it('rename-option: renomeada de novo, ou com o nome velho já de volta, fica', () => {
    const s = of('rename-option')
    const again = later(s.config, j => void (mine(j).properties.status.options[1].name = 'terceiro'))
    expect(cfg(s, again)).toEqual({ kind: 'kept', reason: 'edited' })
    const both = later(s.config, j => void mine(j).properties.status.options.push({ name: 'doing' }))
    expect(cfg(s, both)).toEqual({ kind: 'kept', reason: 'edited' })
  })

  it('delete-option: volta ao lugar; criada de novo depois, fica a nova', () => {
    const s = of('delete-option')
    const names = (r: FileUndo) => mine(written(r)).properties.status.options.map((o: Json) => o.name)
    const added = later(s.config, j => void mine(j).properties.status.options.push({ name: 'nova' }))
    expect(names(cfg(s, added))).toEqual(['todo', 'doing', 'done', 'nova'])
    const back = later(s.config, j => void mine(j).properties.status.options.push({ name: 'doing', color: 'pink' }))
    expect(cfg(s, back)).toEqual({ kind: 'kept', reason: 'edited' })
  })

  it.each(['rename-option', 'delete-option'])('%s com a lista vinda do select geral: a lista editada fica inteira', async kind => {
    const option = 'mesa'
    const s = await run(kind === 'rename-option'
      ? { kind, key: 'plataforma', option, to: 'tabuleiro' }
      : { kind: 'delete-option', key: 'plataforma', option })
    expect(mine(written(cfg(s, later(s.config, j => void (j.x = 1))))).properties).toEqual(mine(CONFIG).properties)
    const r = written(cfg(s, later(s.config, j => void mine(j).properties.plataforma.options.push({ name: 'nova' }))))
    expect(new Set(mine(r).properties.plataforma.options.map((o: Json) => o.name))).toEqual(new Set(['pc', 'mesa', 'nova']))
    expect(mine(r).properties.plataforma.options).toContainEqual({ name: 'mesa' })
    expect(mine(r).properties.plataforma.options).toContainEqual({ name: 'pc', color: 'blue' })
  })

  it('delete-option da primeira opção do select geral: volta ao começo', async () => {
    const s = await run({ kind: 'delete-option', key: 'plataforma', option: 'pc' })
    const r = written(cfg(s, later(s.config, j => void mine(j).properties.plataforma.options.push({ name: 'nova' }))))
    expect(mine(r).properties.plataforma.options).toEqual([{ name: 'pc', color: 'blue' }, { name: 'mesa' }, { name: 'nova' }])
  })

  it('delete-option numa lista semeada com os valores usados: a opção volta', async () => {
    const config = structuredClone(CONFIG) as Json
    config.properties = {}
    const s = await run({ kind: 'delete-option', key: 'plataforma', option: 'mesa' }, {
      config: pretty({ ...config, properties: { plataforma: { colors: { mesa: 'pink' } } } }),
      types: pretty({ types: { plataforma: 'multitext' } }),
      notes: { 'Games/A.md': note('plataforma: [pc]\n'), 'Games/B.md': note('plataforma: [mesa]\n') },
    })
    const r = written(cfg(s, later(s.config, j => void mine(j).properties.plataforma.options.push({ name: 'nova' }))))
    expect(mine(r).properties.plataforma.options).toContainEqual({ name: 'mesa', color: 'pink' })
    expect(mine(r).properties.plataforma.options).toHaveLength(3)
  })

  it('mixed: opção posta entre as rodadas não sai com a lista', () => {
    const s = of('delete-option')
    const mixed = { ...later(s.config, j => void mine(j).properties.status.options.push({ name: 'entre' })), mixed: true }
    mixed.after = mixed.current
    expect(mine(written(cfg(s, mixed))).properties.status.options.map((o: Json) => o.name)).toEqual(['todo', 'doing', 'done', 'entre'])
  })

  it('a cor nova da opção renomeada não faz valer um custom antigo sem cor', async () => {
    const config = structuredClone(CONFIG) as Json
    const custom = { hex: '#112233', opacity: 50 }
    mine(config).properties.status.options[1] = { name: 'doing', custom }
    const s = await run(OPS['rename-option'], { config: pretty(config) })
    const option = (edit: (o: Json) => void) =>
      mine(written(cfg(s, later(s.config, j => { edit(mine(j).properties.status.options[1]); j.x = 1 })))).properties.status.options[1]
    expect(option(() => {})).toEqual({ name: 'doing', custom })
    expect(option(o => void (o.color = 'pink'))).toEqual({ name: 'doing', color: 'pink' })
  })

  it('rename: o item solto do nome novo, que saiu da order, volta; repetir não muda nada', async () => {
    const config = structuredClone(CONFIG) as Json
    mine(config).order = ['status', 'estado', 'rating']
    const s = await run(OPS.rename, { config: pretty(config) })
    expect(mine(parse(s.config.after)).order).toEqual(['estado', 'rating'])
    const r = cfg(s, later(s.config, j => void (j.x = 1)))
    expect(mine(written(r)).order).toEqual(['status', 'estado', 'rating'])
    expect(cfg(s, { ...s.config, current: (r as { bytes: Buffer }).bytes })).toEqual({ kind: 'same' })
  })

  it('duplicate e rename de chave sem entrada: a que a operação criou sai, ou fica com o que ganhou', async () => {
    const config = structuredClone(CONFIG) as Json
    delete mine(config).properties.rating
    for (const [op, name] of [[{ kind: 'duplicate', key: 'rating' }, 'rating'], [{ kind: 'rename', key: 'rating', to: 'peso' }, 'peso']] as [PropertyOp, string][]) {
      const s = await run(op, { config: pretty(config) })
      expect(mine(written(cfg(s, later(s.config, j => void (j.x = 1)))))).toEqual(mine(config))
      const r = cfg(s, later(s.config, j => void (mine(j).properties[name].visibility = 'hide')))
      expect(mine(written(r)).properties.rating).toEqual({ visibility: 'hide' })
      expect(cfg(s, { ...s.config, current: (r as { bytes: Buffer }).bytes })).toEqual({ kind: 'same' })
    }
  })

  it('mixed: a visibilidade posta na chave nova entre as rodadas sai com ela', () => {
    const s = of('create')
    const mixed = { ...later(s.config, j => void (mine(j).properties.nota.visibility = 'hide')), mixed: true }
    mixed.after = mixed.current
    expect(mine(written(cfg(s, mixed)))).toEqual(mine(CONFIG))
  })

  it('a entrada da base apagada depois não é recriada', () => {
    const s = of('delete')
    expect(cfg(s, later(s.config, j => void delete j.bases[BASE]))).toEqual({ kind: 'kept', reason: 'edited' })
  })
})

// ─── Configuração geral e entrada da base ─────────────────────────────────────

describe('.vaultwright: fora da entrada da chave', () => {
  const general = { version: 1, properties: { jogos: { relation: 'Games', colors: { x: 'red' } } } }
  const files: Files = {
    config: pretty(general), types: pretty({ types: { jogos: 'multitext' } }), notes: { 'Games/A.md': note('jogos: [x]\n') },
  }

  it.each([
    [{ kind: 'rename', key: 'jogos', to: 'games' }, 'games'],
    [{ kind: 'duplicate', key: 'jogos' }, 'jogos (cópia)'],
  ] as [PropertyOp, string][])('$0.kind: a relation e as colors copiadas para o nome novo saem', async (op, name) => {
    const s = await run(op, files)
    expect(parse(s.config.after).properties[name]).toEqual(general.properties.jogos)
    expect(cfg(s)).toEqual({ kind: 'write', bytes: s.config.before })
    const r = written(cfg(s, later(s.config, j => void (j.x = 1))))
    expect(r).toEqual({ version: 2, properties: general.properties, bases: {}, x: 1 })
    const colored = written(cfg(s, later(s.config, j => void (j.properties[name].colors.y = 'blue'))))
    expect(colored.properties[name]).toEqual({ colors: { x: 'red', y: 'blue' } })
  })

  it('a entrada que casava pelo nome do arquivo fica no caminho de hoje', async () => {
    const config = structuredClone(CONFIG) as Json
    config.bases = { 'Antiga/My Base.base': config.bases[BASE], [OTHER]: config.bases[OTHER] }
    const s = await run(OPS.delete, { config: pretty(config) })
    const r = written(cfg(s, later(s.config, j => void (j.x = 1))))
    expect(Object.keys(r.bases)).toEqual([BASE, OTHER])
    expect(mine(r)).toEqual(mine(CONFIG))
  })

  it('a entrada que a operação criou fica quando ganhou outra coisa', async () => {
    const s = await run(OPS.create, { config: null })
    const r = written(cfg(s, later(s.config, j => void (mine(j).order = ['rating']))))
    expect(mine(r)).toEqual({ order: ['rating'], properties: {} })
  })
})

// ─── Chaves difíceis e o formato do arquivo ───────────────────────────────────

describe('chaves do vault e bytes', () => {
  it.each(['__proto__', 'constructor', 'ac\u0327a\u0303o', 'com "aspas"'])('%s: excluir e renomear voltam por campos', async key => {
    const q = JSON.stringify(key)
    const files: Files = {
      types: `{\n  "types": {\n    "a": "text",\n    ${q}: "text"\n  }\n}\n`,
      config: `{\n  "version": 2,\n  "properties": {},\n  "bases": {\n    "${BASE}": {\n      "order": [\n        "a",\n        ${q}\n      ],\n      "properties": {\n        ${q}: {\n          "format": "url"\n        }\n      }\n    }\n  }\n}\n`,
      notes: { 'Games/A.md': note(`${q}: x\n`) },
    }
    for (const op of [{ kind: 'delete', key }, { kind: 'rename', key, to: 'outra' }] as PropertyOp[]) {
      const s = await run(op, files)
      for (const [sides, undo] of [[s.types, (x: FileSides) => undoTypes(x, s.plan)], [s.config, (x: FileSides) => cfg(s, x)]] as const) {
        expect(sides.after!.equals(sides.before!)).toBe(false)
        expect(text(undo({ ...sides, mixed: true }))).toBe(sides.before!.toString('utf8'))
      }
    }
  })

  it('renomear só a caixa volta à grafia antiga', async () => {
    const s = await run({ kind: 'rename', key: 'status', to: 'Status' })
    expect(mine(parse(s.config.after)).order).toContain('Status')
    expect(text(cfg(s, { ...s.config, mixed: true }))).toBe(s.config.before!.toString('utf8'))
    expect(undoTypes({ ...s.types, mixed: true }, s.plan)).toEqual({ kind: 'same' })
    const base = { ...s.base, mixed: true }
    expect(text(undoBaseFile(base, s.plan))).toBe(MY_BASE)
    expect(undoBaseFile({ ...base, current: Buffer.from(MY_BASE + '# fim\n') }, s.plan)).toEqual({ kind: 'same' })
  })

  it('o texto cru da chave fica quando só o valor dela volta', async () => {
    const types = '{\n  "types": {\n    "a\\u00e7": "text"\n  }\n}\n'
    const s = await run({ kind: 'retype', key: 'a\u00e7', format: 'number' }, { types, notes: { 'Games/A.md': note('a\u00e7: 1\n') } })
    expect(text(undoTypes({ ...s.types, mixed: true }, s.plan))).toBe(types)
  })

  it('BOM, CRLF, recuo, escapes e ausência de quebra final ficam', async () => {
    const raw = (x: unknown) => BOM + JSON.stringify(x, null, '\t').replace(/\n/g, '\r\n').replace('de fora', 'de \\u0066ora\\/')
    const s = await run(OPS.delete, { types: raw(TYPES), config: raw(ALONE) })
    expect(text(undoTypes({ ...s.types, mixed: true }, s.plan))).toBe(raw(TYPES))
    expect(text(cfg(s, { ...s.config, mixed: true }))).toBe(raw(ALONE))
  })
})

// ─── .base ────────────────────────────────────────────────────────────────────

describe('.base', () => {
  const edited = (s: FileSides, from: string, to: string): FileSides =>
    ({ ...s, current: Buffer.from(s.current!.toString('utf8').replace(from, to)) })

  it('renomear se inverte no arquivo mudado; repetir não muda nada', () => {
    const s = of('rename')
    const cur = edited(s.base, 'name: Tabela', 'name: Outra')
    const r = undoBaseFile(cur, s.plan)
    expect(text(r)).toBe(MY_BASE.replace('name: Tabela', 'name: Outra'))
    expect(undoBaseFile({ ...cur, current: (r as { bytes: Buffer }).bytes }, s.plan)).toEqual({ kind: 'same' })
  })

  it('renomear com a coluna tirada depois: fica', () => {
    const s = of('rename')
    expect(undoBaseFile(edited(s.base, '      - estado\n', ''), s.plan)).toEqual({ kind: 'kept', reason: 'edited' })
  })

  it('excluir com o arquivo mudado (ou mixed): fica', () => {
    const s = of('delete')
    expect(undoBaseFile(edited(s.base, 'name: Tabela', 'name: Outra'), s.plan)).toEqual({ kind: 'kept', reason: 'edited' })
    expect(undoBaseFile({ ...s.base, mixed: true }, s.plan)).toEqual({ kind: 'kept', reason: 'edited' })
  })

  it('os tipos que não mexem no .base nunca o mudam', () => {
    const s = of('create')
    const mixed = { ...edited(s.base, 'name: Tabela', 'name: Outra'), mixed: true }
    expect(undoBaseFile({ ...mixed, after: mixed.current }, s.plan)).toEqual({ kind: 'same' })
  })

  it('YAML quebrado: ilegível', () => {
    const s = of('rename')
    expect(undoBaseFile({ ...s.base, current: Buffer.from('views: [\n') }, s.plan)).toEqual({ kind: 'kept', reason: 'unreadable' })
  })
})
