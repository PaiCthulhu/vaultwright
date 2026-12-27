// Desfazer a configuração (`lib/undo-config.ts`). O antes e o depois de cada arquivo saem do motor de
// verdade (`startOperation` num vault temporário), para o cálculo ser conferido contra o que a
// operação grava, e não contra uma cópia das regras dela.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { RebuildResult } from '@/lib/rebuild'

vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (): Promise<RebuildResult> => Promise.resolve({ ok: true, output: '' }),
}))

import { FORMAT_DISK_TYPE } from '@/builder/vaultwright'
import { operationDone, startOperation, type PropertyOp } from '@/lib/property-ops'
import { undoBaseFile, undoTypes, undoVaultwright, type FileSides, type FileUndo } from '@/lib/undo-config'
import type { UndoPlan } from '@/lib/undo-note'
import { makeRoot, makeVault, note, removeRoot } from './property-ops-fixture'

// Os testes que rodam nove operações de verdade levam por volta de 1 s, e uma parada da máquina não
// pode reprová-los.
vi.setConfig({ testTimeout: 15_000 })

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

/**
 * Roda a operação num vault novo e devolve os três arquivos de antes e de depois (`current` = depois
 * dela, ou de `next`, outra operação feita em seguida).
 */
async function run(op: PropertyOp, files: Files = {}, next?: PropertyOp): Promise<Sides> {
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
  const start = async (o: PropertyOp) => {
    await startOperation(v.vault, BASE, o, { username: 'ana', confirmedLost: 1000 })
    expect(await operationDone(v.vault.slug)).toMatchObject({ state: 'done', failures: [] })
  }
  await start(op)
  const after = all()
  if (next) await start(next)
  const current = all()
  const [base, types, config] = before.map((b, i) => ({ before: b, after: after[i], current: current[i] }))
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
/** O arquivo regravado por outro programa sem mudar nada de conteúdo: um espaço antes do `{`. */
const touched = (s: FileSides): FileSides => ({ ...s, current: Buffer.from(s.current!.toString('utf8').replace('{', ' {')) })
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
      expect(written(cfg(s, touched(s.config)))).toEqual({ version: 2, properties: {}, bases: {} })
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

  describe('renomear com o tipo do nome novo trocado depois', () => {
    const renamed = (b: Json, a: Json, c: Json): FileSides => {
      const [before, after, current] = [b, a, c].map(types => (types === null ? null : Buffer.from(pretty({ types }))))
      return { before, after, current }
    }
    const plan: UndoPlan = { kind: 'rename', key: 'status', to: 'estado' }
    const undo = (b: Json, a: Json, c: Json) => {
      const sides = renamed(b, a, c)
      const r = undoTypes(sides, plan)
      if (r.kind === 'write') expect(undoTypes({ ...sides, current: r.bytes }, plan)).toEqual({ kind: 'same' })
      return r
    }

    it('o tipo atual vai para o nome antigo, no lugar dele', () => {
      const r = undo({ a: 'date', status: 'text', z: 'date' }, { a: 'date', z: 'date', estado: 'text' }, { a: 'date', z: 'date', estado: 'number' })
      expect(Object.entries(written(r).types)).toEqual([['a', 'date'], ['status', 'number'], ['z', 'date']])
    })

    it('o nome antigo ainda declarado (outra base o usa): as duas declarações ficam', () => {
      const r = undo({ status: 'text' }, { status: 'text', estado: 'text' }, { status: 'text', estado: 'date' })
      expect(r).toEqual({ kind: 'kept', reason: 'edited' })
      // Já com o mesmo tipo nos dois nomes, só o novo sai.
      expect(written(undo({ status: 'text' }, { status: 'text', estado: 'text' }, { status: 'date', estado: 'date' })).types).toEqual({ status: 'date' })
    })

    it('sem tipo declarado na ida: o declarado depois também vai', () => {
      expect(written(undo({ a: 'text' }, { a: 'text' }, { a: 'text', estado: 'date' })).types).toEqual({ a: 'text', status: 'date' })
      expect(written(undo(null, null, { estado: 'date' })).types).toEqual({ status: 'date' })
      // A sobra do nome novo que o renomear tirou volta.
      expect(written(undo({ estado: 'number' }, {}, { estado: 'date' })).types).toEqual({ estado: 'number', status: 'date' })
      // A declaração do nome novo que a operação não mudou não é dela: fica.
      expect(written(undo({ estado: 'text' }, { estado: 'text' }, { estado: 'date' })).types).toEqual({ estado: 'date', status: 'date' })
    })

    it('nome novo em uso por outros: a declaração dele fica, e o nome antigo ganha uma', () => {
      const shared = (b: Json, a: Json, c: Json) => {
        const sides = renamed(b, a, c)
        const r = undoTypes(sides, plan, true)
        if (r.kind === 'write') expect(undoTypes({ ...sides, current: r.bytes }, plan, true)).toEqual({ kind: 'same' })
        return r
      }
      // Ninguém mudou o arquivo: mesmo assim ele não volta inteiro.
      expect(written(shared({ status: 'text' }, { estado: 'text' }, { estado: 'text' })).types).toEqual({ status: 'text', estado: 'text' })
      expect(written(shared({ status: 'text' }, { estado: 'text' }, { estado: 'date' })).types).toEqual({ status: 'date', estado: 'date' })
      expect(written(shared({}, {}, { estado: 'date' })).types).toEqual({ status: 'date', estado: 'date' })
      expect(shared({ status: 'text' }, { status: 'text', estado: 'text' }, { status: 'text', estado: 'text' })).toEqual({ kind: 'same' })
      expect(shared({ status: 'text' }, { status: 'text', estado: 'text' }, { status: 'text', estado: 'date' })).toEqual({ kind: 'kept', reason: 'edited' })
    })

    it('a declaração do nome novo tirada depois: a antiga não volta', () => {
      expect(undo({ status: 'text' }, { estado: 'text' }, {})).toEqual({ kind: 'kept', reason: 'edited' })
    })

    it.each(['declarado', 'sem declaração'])('types.json e .vaultwright concordam sobre a chave (tipo %s)', async kind => {
      const types = kind === 'declarado' ? TYPES : { types: { rating: 'number' } }
      const s = await run(OPS.rename, { types: pretty(types), config: pretty(ALONE) }, { kind: 'retype', key: 'estado', format: 'multi-select' })
      const t = written(undoTypes(s.types, s.plan)).types
      const p = mine(written(cfg(s))).properties
      expect(t).toMatchObject({ status: 'multitext' })
      expect(FORMAT_DISK_TYPE[p.status.format as 'multi-select']).toBe(t.status)
      expect([Object.hasOwn(t, 'estado'), Object.hasOwn(p, 'estado')]).toEqual([false, false])
    })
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

  it.each(['create', 'duplicate'])('%s com o nome em uso por outros: a declaração fica, a entrada da base sai', kind => {
    const s = of(kind)
    expect(undoTypes(s.types, s.plan, true)).toEqual({ kind: 'same' })
    expect(undoVaultwright(s.config, s.plan, BASE, BASES, true)).toEqual({ kind: 'write', bytes: s.config.before })
    expect(written(undoVaultwright(later(s.config, j => void (j.x = 1)), s.plan, BASE, BASES, true))).toEqual({ ...CONFIG, x: 1 })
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
    const r = written(cfg(s, { before: b, after: a, current: c }))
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
    expect(cfg(s, later(s.config, j => void (mine(j).properties.rating.options[0].color = 'pink')))).toHaveProperty('partial', true)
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
    const undone = cfg(s, later(s.config, j => void mine(j).properties.plataforma.options.push({ name: 'nova' })))
    expect(undone).toHaveProperty('partial', true)
    const r = written(undone)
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
  ] as [PropertyOp, string][])('%j: a relation e as colors copiadas para o nome novo saem', async (op, name) => {
    const s = await run(op, files)
    expect(parse(s.config.after).properties[name]).toEqual(general.properties.jogos)
    expect(cfg(s)).toEqual({ kind: 'write', bytes: s.config.before })
    const r = written(cfg(s, later(s.config, j => void (j.x = 1))))
    expect(r).toEqual({ version: 2, properties: general.properties, bases: {}, x: 1 })
    const colored = written(cfg(s, later(s.config, j => void (j.properties[name].colors.y = 'blue'))))
    expect(colored.properties[name]).toEqual({ colors: { x: 'red', y: 'blue' } })
  })

  describe('renomear com a geral do nome novo mudada depois', () => {
    const jogos = general.properties.jogos
    const undone = async (edit: (p: Json) => void, config: Json = general, shared = false) => {
      const s = await run({ kind: 'rename', key: 'jogos', to: 'games' }, { ...files, config: pretty(config) })
      const sides = later(s.config, j => edit(j.properties))
      const r = undoVaultwright(sides, s.plan, BASE, BASES, shared)
      const props = written(r).properties
      const again = undoVaultwright({ ...sides, current: (r as { bytes: Buffer }).bytes }, s.plan, BASE, BASES, shared)
      const partial = (r as { partial?: true }).partial
      expect(again).toEqual(partial ? { kind: 'kept', reason: 'edited' } : { kind: 'same' })
      return { props, partial }
    }

    it('o que ganhou vai para o nome antigo, campo desconhecido também', async () => {
      expect(await undone(p => Object.assign(p.games, { readonly: true, select: ['x'], tool: { a: 1 } }))).toEqual({
        props: { jogos: { ...jogos, readonly: true, select: ['x'], tool: { a: 1 } } }, partial: undefined,
      })
    })

    it.each([['relation', 'Outra'], ['colors', { x: 'blue' }], ['readonly', true]])('%s posta depois numa chave que não a tinha', async (field, value) => {
      const plain = { version: 2, properties: {}, bases: {} }
      expect(await undone(p => void (p.games = { [field]: value }), plain)).toEqual({ props: { jogos: { [field]: value } }, partial: undefined })
    })

    it('o nome antigo com outro valor: ficam os dois, e o resultado diz que algo ficou', async () => {
      expect(await undone(p => {
        p.games.relation = 'Outra'
        p.games.readonly = true
      })).toEqual({ props: { jogos: { ...jogos, readonly: true }, games: { relation: 'Outra' } }, partial: true })
    })

    it('o nome antigo sem a geral dele: tudo do nome novo volta', async () => {
      expect(await undone(p => {
        p.games.relation = 'Outra'
        delete p.jogos
      })).toEqual({ props: { jogos: { ...jogos, relation: 'Outra' } }, partial: undefined })
    })

    it('o que o nome novo já tinha antes fica nele', async () => {
      const config = { version: 1, properties: { ...general.properties, games: { readonly: true, tool: 1 } } }
      expect(await undone(p => void (p.games.tool = 2), config)).toEqual({
        props: { jogos: { ...jogos, tool: 2 }, games: { readonly: true, tool: 1 } }, partial: undefined,
      })
    })

    it('nome novo em uso por outros: a geral dele fica, e o nome antigo ganha cópia do que não tem', async () => {
      expect(await undone(p => void (p.games.readonly = true), general, true)).toEqual({
        props: { jogos: { ...jogos, readonly: true }, games: { ...jogos, readonly: true } }, partial: undefined,
      })
    })
  })

  it.each([
    [{ kind: 'rename', key: 'jogos', to: 'games' }, 'games'],
    [{ kind: 'duplicate', key: 'jogos' }, 'jogos (cópia)'],
  ] as [PropertyOp, string][])('%j com o nome em uso por outros: a geral dele fica mesmo no arquivo que ninguém mudou', async (op, name) => {
    const s = await run(op, files)
    expect(written(undoVaultwright(s.config, s.plan, BASE, BASES, true))).toEqual({
      version: 2, properties: { ...general.properties, [name]: general.properties.jogos }, bases: {},
    })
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
        expect(text(undo(touched(sides)))).toBe(sides.before!.toString('utf8'))
      }
    }
  })

  it('renomear só a caixa volta à grafia antiga', async () => {
    const s = await run({ kind: 'rename', key: 'status', to: 'Status' })
    expect(mine(parse(s.config.after)).order).toContain('Status')
    expect(text(cfg(s, touched(s.config)))).toBe(s.config.before!.toString('utf8'))
    expect(undoTypes(touched(s.types), s.plan)).toEqual({ kind: 'same' })
    const base = (t: string) => ({ ...s.base, current: Buffer.from(t + '# fim\n') })
    expect(text(undoBaseFile(base(s.base.after!.toString('utf8')), s.plan))).toBe(MY_BASE + '# fim\n')
    expect(undoBaseFile(base(MY_BASE), s.plan)).toEqual({ kind: 'same' })
  })

  it('o texto cru da chave fica quando só o valor dela volta', async () => {
    const types = '{\n  "types": {\n    "a\\u00e7": "text"\n  }\n}\n'
    const s = await run({ kind: 'retype', key: 'a\u00e7', format: 'number' }, { types, notes: { 'Games/A.md': note('a\u00e7: 1\n') } })
    expect(text(undoTypes(touched(s.types), s.plan))).toBe(types)
  })

  it('BOM, CRLF, recuo, escapes e ausência de quebra final ficam', async () => {
    const raw = (x: unknown) => BOM + JSON.stringify(x, null, '\t').replace(/\n/g, '\r\n').replace('de fora', 'de \\u0066ora\\/')
    const s = await run(OPS.delete, { types: raw(TYPES), config: raw(ALONE) })
    expect(text(undoTypes(touched(s.types), s.plan))).toBe(raw(TYPES))
    expect(text(cfg(s, touched(s.config)))).toBe(raw(ALONE))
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

  it('excluir com o arquivo mudado: fica', () => {
    const s = of('delete')
    expect(undoBaseFile(edited(s.base, 'name: Tabela', 'name: Outra'), s.plan)).toEqual({ kind: 'kept', reason: 'edited' })
  })

  it('os tipos que não mexem no .base nunca o mudam', () => {
    const s = of('create')
    const outside = edited(s.base, 'name: Tabela', 'name: Outra')
    expect(undoBaseFile({ ...outside, after: outside.current }, s.plan)).toEqual({ kind: 'same' })
  })

  it('excluir uma chave que o arquivo nunca citou: nada saiu dele, então nada a avisar', async () => {
    const s = await run(OPS.delete, { base: baseText('Games', 'file.name', 'rating') })
    const outside = edited(s.base, 'name: Tabela', 'name: Outra')
    for (const sides of [outside, { ...outside, after: outside.current }, { ...outside, current: null, after: outside.current }]) {
      expect(undoBaseFile(sides, s.plan)).toEqual({ kind: 'same' })
    }
  })

  it('YAML quebrado: ilegível', () => {
    const s = of('rename')
    expect(undoBaseFile({ ...s.base, current: Buffer.from('views: [\n') }, s.plan)).toEqual({ kind: 'kept', reason: 'unreadable' })
  })
})

// ─── Combinações geradas ──────────────────────────────────────────────────────

// Cada operação, em algumas formas do `.vaultwright`, com uma edição alheia depois: o desfazer tem de
// dar o arquivo de antes com a mesma edição, e repetir não muda nada.
describe('operação + edição alheia + desfazer = antes + edição', () => {
  const options = CONFIG.bases[BASE].properties.status.options
  const GENERAL: Record<string, Json> = {
    none: {},
    select: { status: { select: ['todo', 'doing'], colors: { todo: 'blue', solta: 'pink' } } },
    colors: { status: { colors: { doing: 'pink' }, relation: 'Games' } },
  }
  const ENTRY: Record<string, Json> = {
    full: { order: ['rating', 'status', 'x'], properties: { rating: { format: 'number' }, status: { format: 'select', options, visibility: 'hide-empty' } } },
    bare: { order: ['rating', 'status'], properties: { status: { format: 'select' } } },
    undeclared: { order: ['rating'], properties: { rating: {} } },
    noProps: { order: ['status', 'rating'] },
  }
  const SHAPES = [['none', 'full'], ['select', 'bare'], ['colors', 'undeclared'], ['select', 'noProps'], ['colors', 'absent']]
  const RUNS: PropertyOp[] = [
    { kind: 'create', key: 'nota', format: 'select' },
    { kind: 'rename', key: 'status', to: 'estado' },
    { kind: 'rename', key: 'status', to: 'Status' },
    { kind: 'duplicate', key: 'status' },
    { kind: 'retype', key: 'status', format: 'multi-select' },
    { kind: 'retype', key: 'rating', format: 'select' },
    { kind: 'delete', key: 'status' },
    { kind: 'rename-option', key: 'status', option: 'doing', to: 'fazendo' },
    { kind: 'delete-option', key: 'status', option: 'doing' },
  ]
  // Devolve false quando a edição não cabe no arquivo.
  const setting = (j: Json, key: string) => j.bases?.[BASE]?.properties?.[key]
  const option = (j: Json, key: string, name: string) => setting(j, key)?.options?.find((o: Json) => o.name === name)
  const EDITS: Record<string, (j: Json, key: string) => boolean> = {
    topo: j => ((j.novo = [1]), true),
    'outra base': j => {
      j.bases ??= {}
      j.bases[OTHER] = { order: [], properties: { status: { visibility: 'hide' } } }
      return true
    },
    'outra chave': j => !!mineOf(j)?.properties && ((mineOf(j).properties.zed = { visibility: 'hide' }), true),
    order: j => !!mineOf(j)?.order?.length && (mineOf(j).order.push('zed'), true),
    visibilidade: (j, k) => !!setting(j, k) && ((setting(j, k).visibility = 'hide'), true),
    'opção nova': (j, k) => !!setting(j, k)?.options && (setting(j, k).options.push({ name: 'nova', color: 'pink' }), true),
    'cor de opção': (j, k) => !!option(j, k, 'todo') && ((option(j, k, 'todo').color = 'orange'), true),
  }
  const mineOf = (j: Json) => j.bases?.[BASE]
  // Sem o que o app lê igual: a versão, os objetos vazios e a ordem dos campos (do `toEqual`).
  const normal = (j: Json): Json => {
    const bases = Object.entries((j.bases ?? {}) as Record<string, Json>)
      .map(([k, e]) => [k, { ...e, order: e.order ?? [], properties: e.properties ?? {} }] as const)
      .filter(([, e]) => e.order.length > 0 || Object.keys(e.properties).length > 0)
    return { ...j, version: 2, properties: j.properties ?? {}, bases: Object.fromEntries(bases) }
  }

  it.each(SHAPES)('geral %s, entrada %s', async (general, entry) => {
    const config = { version: entry === 'absent' ? 1 : 2, properties: GENERAL[general], ...(entry === 'absent' ? {} : { bases: { [BASE]: ENTRY[entry] } }) }
    let checked = 0
    for (const op of RUNS) {
      // Sem opções na base nem `select` geral, a chave não é de seleção: a operação se recusa.
      if ('option' in op && entry !== 'full' && general !== 'select') continue
      const s = await run(op, { config: pretty(config) })
      for (const [name, edit] of Object.entries(EDITS)) {
        const want = parse(s.config.before)
        const now = parse(s.config.after)
        if (!edit(want, op.key) || !edit(now, op.kind === 'rename' ? op.to : op.key)) continue
        const r = cfg(s, { ...s.config, current: Buffer.from(pretty(now)) })
        const label = `${op.kind} ${op.key}, ${name}`
        // `same`: a operação não tinha o que mudar nesta forma do arquivo.
        const bytes = r.kind === 'write' ? r.bytes : Buffer.from(pretty(now))
        expect(['write', 'same'], label).toContain(r.kind)
        expect(normal(parse(bytes)), label).toEqual(normal(want))
        expect(cfg(s, { ...s.config, current: bytes }), label).toMatchObject({ kind: 'same' })
        checked++
      }
    }
    expect(checked).toBeGreaterThan(10)
  })
})

describe('retype para relação: relation e limit voltam com o format', () => {
  const OP: PropertyOp = { kind: 'retype', key: 'plataforma', format: 'relation', relation: { target: 'Books', limit: 1 } }
  const files: Files = { notes: { ...NOTES, 'Books/X.md': note('status: todo\n') } }

  it('ninguém mudou: os três saem', async () => {
    const s = await run(OP, files)
    expect(mine(parse(s.config.after)).properties.plataforma).toMatchObject({ format: 'relation', relation: 'Books', limit: 1 })
    const r = written(cfg(s, later(s.config, j => void (j.x = 1))))
    expect(r).toEqual({ ...CONFIG, x: 1 })
  })

  it('alvo ou limite trocados depois: com o format de volta, os dois saem com ele, e a prévia avisa', async () => {
    const s = await run(OP, files)
    // Tirar o limite não se perde: antes da operação também não havia um.
    for (const [change, drops] of [[{ relation: 'Games' }, true], [{ limit: undefined }, undefined]] as const) {
      const r = cfg(s, later(s.config, j => void Object.assign(mine(j).properties.plataforma, change)))
      expect('dropsSettings' in r ? r.dropsSettings : undefined).toBe(drops)
      expect(r).not.toHaveProperty('partial')
      expect(written(r)).toEqual(CONFIG)
    }
  })

  it('de relação para outro tipo: um alvo posto depois dá lugar ao de antes', async () => {
    const config = structuredClone(CONFIG)
    mine(config).properties.plataforma = { format: 'relation', relation: 'Books', limit: 1 }
    const s = await run({ kind: 'retype', key: 'plataforma', format: 'multi-select' }, { ...files, config: JSON.stringify(config) })
    const r = cfg(s, later(s.config, j => void (mine(j).properties.plataforma.relation = 'Games')))
    expect(r).toHaveProperty('dropsSettings', true)
    expect(mine(written(r)).properties.plataforma).toEqual({ format: 'relation', relation: 'Books', limit: 1 })
  })

  it('o format trocado depois fica, e relation e limit ficam com ele', async () => {
    const s = await run(OP, files)
    const change = (j: Json) => void (mine(j).properties.plataforma.format = 'multi-select')
    const r = cfg(s, later(s.config, change))
    expect(r).toHaveProperty('partial', true)
    expect(mine(written(r)).properties.plataforma).toEqual({ format: 'multi-select', relation: 'Books', limit: 1 })
  })
})
