// Prévia e recusas do motor de operações (`lib/property-ops.ts`). A execução está em
// `property-ops-run.test.ts`.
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

import {
  OperationRefused,
  describeBases,
  getOperation,
  opHooks,
  operationDone,
  previewOperation,
  startOperation,
  type PropertyOp,
  type RefusalCode,
} from '@/lib/property-ops'
import { forgetOpsState, makeRoot, makeVault, note, tree, type TestVault } from './property-ops-fixture'

const BASE = 'Notes/My Base.base'

const MY_BASE = [
  'filters:',
  '  and:',
  '    - file.inFolder("Games")',
  '    - status',
  'views:',
  '  - type: table',
  '    name: Tabela',
  '    filters:',
  '      and:',
  '        - rating',
  'formulas:',
  '  double: rating * 2',
  '',
].join('\n')

const CONFIG = {
  version: 2,
  properties: { locked: { readonly: true } },
  bases: {
    'Notes/My Base.base': { order: [], properties: { guarded: { protected: true } } },
    'Notes/Other.base': { order: [], properties: { genre: { protected: true } } },
  },
}

let root: string
let v: TestVault

function seed(t: TestVault): void {
  t.write(BASE, MY_BASE)
  t.write('Notes/Other.base', 'filters:\n  and:\n    - file.inFolder("Games/Sub")\n')
  t.write('Notes/Bad.base', 'views: []\n')
  t.write('.viewerignore', 'Games/Hidden/\n')
  t.write('.vaultwright/properties.json', JSON.stringify(CONFIG, null, 2))
  t.write(
    'Games/A.md',
    note('status: todo\nrating: 3\ngenre:\n  - rpg\ntitle: Alpha\nlocked: x\nguarded: y\nmeta:\n  a: 1\n'),
  )
  t.write('Games/B.md', note('status: done\nrating:\ngenre: []\n'))
  t.write('Games/C.md', note('status: todo\n'))
  t.write('Games/Sub/D.md', note('status: todo\nrating: 4\n'))
  t.write('Games/Hidden/H.md', note('status: todo\nrating: 1\n'))
  t.write('Other/O.md', note('rating: 5\npages: 100\nlabel:\n  - a\n'))
}

beforeEach(() => {
  forgetOpsState()
  root = makeRoot()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  v = makeVault(root, 'v', { titleProperty: 'title' })
  seed(v)
})

afterEach(() => {
  vi.restoreAllMocks()
  forgetOpsState()
  fs.rmSync(root, { recursive: true, force: true })
})

const refusal = async (op: PropertyOp, base = BASE, t = v) => (await previewOperation(t.vault, base, op)).refusal

function writePending(slug: string, owner: string, stamp: number): void {
  const dir = path.join(root, 'data', slug)
  fs.mkdirSync(dir, { recursive: true })
  const p = {
    version: 1,
    base: BASE,
    op: { kind: 'delete', key: 'rating' },
    plan: { kind: 'delete', key: 'rating' },
    username: 'ana',
    notes: ['Games/A'],
    remaining: ['Games/A'],
    failures: [],
    written: [],
    configDone: false,
    owner,
    stamp,
    startedAt: stamp,
  }
  fs.writeFileSync(path.join(dir, 'pending-operation.json'), JSON.stringify(p))
}

describe('previewOperation: contagens', () => {
  it('excluir conta notas gravadas, perda, fora da base, conflito, escondidas e avisos', async () => {
    expect(await previewOperation(v.vault, BASE, { kind: 'delete', key: 'rating' })).toEqual({
      total: 3,
      changed: 2,
      lost: 1,
      outside: 2, // Other/O e a escondida Games/Hidden/H (o types.json é do vault inteiro)
      skipped: [
        { reason: 'conflict', count: 1 },
        { reason: 'hidden', count: 1 },
      ],
      warnings: ['formula', 'view-filter'],
    })
  })

  it('criar grava todas as notas do grupo e não perde nada', async () => {
    const p = await previewOperation(v.vault, BASE, { kind: 'create', key: '  prioridade ', format: 'select' })
    expect(p).toMatchObject({ total: 3, changed: 3, lost: 0, outside: 0, warnings: [] })
    expect(p.refusal).toBeUndefined()
  })

  it('trocar o tipo só grava o que muda e conta a perda da conversão', async () => {
    // `rating: 3` já se lê como texto quando o types.json declarar `text`: a nota não muda,
    // como no Obsidian, que troca o tipo sem reescrever valores que já servem.
    expect(await previewOperation(v.vault, BASE, { kind: 'retype', key: 'rating', format: 'text' })).toMatchObject({
      changed: 0,
      lost: 0,
    })
    expect(await previewOperation(v.vault, BASE, { kind: 'retype', key: 'rating', format: 'checkbox' })).toMatchObject({
      changed: 2,
      lost: 1,
    })
  })

  it('.base que a edição não reescreveria com segurança: aviso base-file', async () => {
    // Citação num escalar em bloco: o remendo recusa, e a prévia avisa antes.
    v.write(BASE, MY_BASE.replace('views:\n', 'views:\n  - type: cards\n    name: Cards\n    image: |-\n      genre\n'))
    expect((await previewOperation(v.vault, BASE, { kind: 'rename', key: 'genre', to: 'gênero' })).warnings).toEqual(['base-file'])
    expect((await previewOperation(v.vault, BASE, { kind: 'rename', key: 'status', to: 'x' })).warnings).not.toContain('base-file')
    expect((await previewOperation(v.vault, BASE, { kind: 'create', key: 'nova', format: 'text' })).warnings).toEqual([])
  })

  it('duplicar e renomear contam as notas que têm a chave', async () => {
    expect(await previewOperation(v.vault, BASE, { kind: 'duplicate', key: 'genre' })).toMatchObject({ changed: 2, lost: 0 })
    expect(await previewOperation(v.vault, BASE, { kind: 'rename', key: 'rating', to: 'nota' })).toMatchObject({
      changed: 2,
      lost: 0,
      outside: 2,
    })
  })

  it('a chave é alcançada em outra caixa', async () => {
    v.write('Games/C.md', note('status: todo\nRATING: 7\n'))
    expect(await previewOperation(v.vault, BASE, { kind: 'delete', key: 'rating' })).toMatchObject({ changed: 3, lost: 2 })
  })

  it('a prévia não muda nenhum byte, nem no vault nem em data/', async () => {
    const before = tree(root)
    const ops: PropertyOp[] = [
      { kind: 'create', key: 'nova', format: 'multi-select' },
      { kind: 'rename', key: 'rating', to: 'nota' },
      { kind: 'duplicate', key: 'genre' },
      { kind: 'retype', key: 'rating', format: 'select' },
      { kind: 'delete', key: 'rating' },
      { kind: 'delete', key: 'status' },
    ]
    for (const op of ops) await previewOperation(v.vault, BASE, op)
    await describeBases(v.vault)
    expect(tree(root)).toEqual(before)
  })

  it('funciona com manageProperties desligado (só lê)', async () => {
    const off = makeVault(root, 'off', { manageProperties: false })
    seed(off)
    const p = await previewOperation(off.vault, BASE, { kind: 'delete', key: 'rating' })
    expect(p.refusal).toBeUndefined()
    expect(p.changed).toBe(2)
  })

  it('base inexistente é 404', async () => {
    await expect(previewOperation(v.vault, 'Notes/Nope.base', { kind: 'delete', key: 'rating' })).rejects.toMatchObject({
      status: 404,
    })
  })

  it('caminho da base em outra caixa é aceito', async () => {
    expect((await previewOperation(v.vault, 'notes/my base.base', { kind: 'delete', key: 'rating' })).changed).toBe(2)
  })
})

describe('previewOperation: um teste por recusa', () => {
  const cases: [RefusalCode, PropertyOp, string?][] = [
    ['name', { kind: 'create', key: '   ', format: 'text' }],
    ['name', { kind: 'create', key: `a${String.fromCharCode(1)}b`, format: 'text' }],
    ['name', { kind: 'create', key: 'x'.repeat(101), format: 'text' }],
    ['name', { kind: 'delete', key: 'nope' }],
    ['name', { kind: 'rename', key: 'rating', to: '' }],
    ['reserved', { kind: 'create', key: 'cover', format: 'text' }],
    ['reserved', { kind: 'create', key: 'Tags', format: 'multi-select' }],
    ['reserved', { kind: 'create', key: 'banner_x', format: 'text' }],
    ['reserved', { kind: 'create', key: 'note_type', format: 'text' }],
    ['reserved', { kind: 'create', key: 'Title', format: 'text' }],
    ['reserved', { kind: 'rename', key: 'rating', to: 'cssclasses' }],
    ['reserved', { kind: 'delete', key: 'tags' }],
    ['exists', { kind: 'create', key: 'Rating', format: 'number' }],
    ['exists', { kind: 'rename', key: 'rating', to: 'genre' }],
    ['filter', { kind: 'delete', key: 'status' }],
    ['filter', { kind: 'rename', key: 'Status', to: 'estado' }],
    ['protected', { kind: 'delete', key: 'guarded' }],
    ['readonly', { kind: 'retype', key: 'locked', format: 'number' }],
    ['title-property', { kind: 'delete', key: 'title' }],
    ['nested', { kind: 'retype', key: 'meta', format: 'text' }],
    ['other-base', { kind: 'retype', key: 'genre', format: 'text' }],
    ['other-type', { kind: 'create', key: 'pages', format: 'text' }],
    ['other-type', { kind: 'rename', key: 'rating', to: 'label' }],
  ]
  it.each(cases)('%s: %j', async (code, op) => {
    const r = await refusal(op)
    expect(r?.code).toBe(code)
  })

  it('other-base e other-type trazem o detalhe', async () => {
    expect(await refusal({ kind: 'retype', key: 'genre', format: 'text' })).toEqual({ code: 'other-base', detail: 'Notes/Other.base' })
    expect(await refusal({ kind: 'create', key: 'pages', format: 'text' })).toEqual({ code: 'other-type', detail: 'number em 1 nota fora do grupo' })
  })

  it('other-type conta a nota em conflito como de fora', async () => {
    // Games/Sub/D está nas duas bases: fica fora do grupo, mas o nome novo nela tem outro tipo.
    v.write('Games/Sub/D.md', note('status: todo\nrating: 4\nnota: texto\n'))
    expect(await refusal({ kind: 'rename', key: 'rating', to: 'nota' })).toEqual({ code: 'other-type', detail: 'text em 1 nota fora do grupo' })
  })

  it('other-type olha toda .md do vault (aba e escondida inclusive, nunca _comments/) e a chave gerida por outra base', async () => {
    v.write('Other/T.md', note('note_type: tab\nparent: "[[Other/O]]"\naba: 5\n'))
    expect(await refusal({ kind: 'create', key: 'aba', format: 'text' })).toEqual({ code: 'other-type', detail: 'number em 1 nota fora do grupo' })
    v.write('Games/Hidden/H2.md', note('oculta: 5\n'))
    v.write('Games/Hidden/H3.md', note('oculta: 6\n'))
    // a mensagem traz o tipo e a contagem, sem o nome da nota escondida
    expect(await refusal({ kind: 'create', key: 'oculta', format: 'text' })).toEqual({ code: 'other-type', detail: 'number em 2 notas fora do grupo' })
    v.write('_comments/Other/O/c.md', note('note_type: comment\nparent: "[[Other/O]]"\ncomentada: 5\n'))
    expect(await refusal({ kind: 'create', key: 'comentada', format: 'text' })).toBeUndefined()
    const config = {
      ...CONFIG,
      bases: { ...CONFIG.bases, 'Notes/Other.base': { order: [], properties: { genre: { protected: true }, gerida: { format: 'number' } } } },
    }
    v.write('.vaultwright/properties.json', JSON.stringify(config))
    expect(await refusal({ kind: 'create', key: 'gerida', format: 'text' })).toEqual({ code: 'other-type', detail: 'number na base Notes/Other.base' })
    expect(await refusal({ kind: 'create', key: 'gerida', format: 'number' })).toBeUndefined()
  })

  it('other-type: chave gerida por outra base sem format conta com o tipo declarado no types.json', async () => {
    v.write('.obsidian/types.json', JSON.stringify({ types: { prazo: 'date' } }))
    for (const entry of [{ protected: true }, {}, { visibility: 'hide' }]) {
      v.write('.vaultwright/properties.json', JSON.stringify({ ...CONFIG, bases: { ...CONFIG.bases, 'Notes/Other.base': { order: [], properties: { prazo: entry } } } }))
      const expected = { code: 'other-type', detail: 'date na base Notes/Other.base' }
      expect(await refusal({ kind: 'create', key: 'prazo', format: 'text' })).toEqual(expected)
      expect(await refusal({ kind: 'rename', key: 'rating', to: 'Prazo' })).toEqual(expected)
      expect(await refusal({ kind: 'create', key: 'prazo', format: 'date' })).toBeUndefined()
    }
  })

  it('other-type: sem format e sem declaração, a chave gerida por outra base conta com o tipo mais usado nas notas dela', async () => {
    const t = makeVault(root, 'geridas')
    t.write(BASE, 'filters:\n  and:\n    - file.inFolder("Games")\n')
    t.write('Notes/Other.base', 'filters:\n  and:\n    - file.inFolder("Livros")\n')
    t.write('Games/A.md', note('status: todo\n'))
    t.write('.vaultwright/properties.json', JSON.stringify({ version: 2, properties: {}, bases: { [BASE]: { order: [], properties: {} }, 'Notes/Other.base': { order: [], properties: { lido: { protected: true } } } } }))
    t.write('Livros/A.md', note('lido:\n'))
    // Sem valor em nota nenhuma, ela não tem tipo: não recusa.
    expect(await refusal({ kind: 'create', key: 'lido', format: 'date' }, BASE, t)).toBeUndefined()
    // Um checkbox desmarcado já tem tipo, como no build.
    t.write('Livros/B.md', note('lido: false\n'))
    t.write('Livros/C.md', note('lido: false\n'))
    expect(await refusal({ kind: 'create', key: 'lido', format: 'date' }, BASE, t)).toEqual({ code: 'other-type', detail: 'checkbox na base Notes/Other.base' })
    expect(await refusal({ kind: 'create', key: 'lido', format: 'checkbox' }, BASE, t)).toBeUndefined()
    // O mais usado vence, e a chave casa em qualquer caixa.
    t.write('Livros/D.md', note('Lido: []\n'))
    expect(await refusal({ kind: 'create', key: 'lido', format: 'checkbox' }, BASE, t)).toBeUndefined()
  })

  it('nome novo que o filtro global lê: filter (criar, renomear e a cópia do duplicar)', async () => {
    const t = makeVault(root, 'filtro-vault')
    t.write('Notes/F.base', 'filters:\n  and:\n    - file.inFolder("Games")\n    - \'arquivada != true\'\n    - \'note["pages (cópia)"] != true\'\n')
    t.write('Games/A.md', note('pages: 1\nrating: 2\n'))
    t.write('Games/B.md', note('pages: 3\n'))
    const base = 'Notes/F.base'
    expect(await refusal({ kind: 'create', key: 'Arquivada', format: 'checkbox' }, base, t)).toEqual({ code: 'filter' })
    expect(await refusal({ kind: 'rename', key: 'rating', to: 'arquivada' }, base, t)).toEqual({ code: 'filter' })
    expect(await refusal({ kind: 'duplicate', key: 'pages' }, base, t)).toEqual({ code: 'filter' })
    expect(await refusal({ kind: 'create', key: 'outra', format: 'text' }, base, t)).toBeUndefined()
  })

  it('o nome da cópia longo demais recusa "name"', async () => {
    v.write('Games/C.md', note(`status: todo\n${'k'.repeat(95)}: 1\n`))
    expect((await refusal({ kind: 'duplicate', key: 'k'.repeat(95) }))?.code).toBe('name')
  })

  it('o mesmo tipo fora da base não recusa', async () => {
    expect(await refusal({ kind: 'create', key: 'pages', format: 'number' })).toBeUndefined()
  })

  it('renomear só a caixa não é "exists"', async () => {
    expect(await refusal({ kind: 'rename', key: 'rating', to: 'Rating' })).toBeUndefined()
  })

  it('unsupported-base', async () => {
    expect((await refusal({ kind: 'create', key: 'x', format: 'text' }, 'Notes/Bad.base'))?.code).toBe('unsupported-base')
  })

  it('orphan: a base não tem entrada e há entrada órfã', async () => {
    v.write(
      '.vaultwright/properties.json',
      JSON.stringify({ version: 2, properties: {}, bases: { 'Old/Gone.base': { order: [], properties: {} } } }),
    )
    expect(await refusal({ kind: 'create', key: 'x', format: 'text' })).toEqual({ code: 'orphan' })
  })

  it('orphan: a entrada de uma base que o .viewerignore esconde não aparece na recusa', async () => {
    v.write('.viewerignore', 'Secret/\n')
    v.write('Secret/Hidden.base', 'filters:\n  and:\n    - file.inFolder("Games")\n')
    v.write(
      '.vaultwright/properties.json',
      JSON.stringify({ version: 2, properties: {}, bases: { 'Secret/Hidden.base': { order: [], properties: {} } } }),
    )
    const p = await previewOperation(v.vault, BASE, { kind: 'create', key: 'x', format: 'text' })
    expect(p.refusal).toEqual({ code: 'orphan' })
    expect(JSON.stringify(p)).not.toContain('Secret')
  })

  it('pending: pendência parada de outro dono', async () => {
    writePending('v', 'outro', Date.now() - 60_000)
    expect((await refusal({ kind: 'create', key: 'x', format: 'text' }))?.code).toBe('pending')
  })

  it('running: pendência de outro dono com carimbo recente', async () => {
    writePending('v', 'outro', Date.now())
    expect((await refusal({ kind: 'create', key: 'x', format: 'text' }))?.code).toBe('running')
  })

  it('pending: pendência que não se lê', async () => {
    fs.mkdirSync(path.join(root, 'data', 'v'), { recursive: true })
    fs.writeFileSync(path.join(root, 'data', 'v', 'pending-operation.json'), '{')
    expect((await refusal({ kind: 'create', key: 'x', format: 'text' }))?.code).toBe('pending')
  })

  it('disabled: começar com manageProperties desligado recusa sem gravar', async () => {
    const off = makeVault(root, 'off', { manageProperties: false })
    seed(off)
    const before = tree(root)
    const e = await startOperation(off.vault, BASE, { kind: 'delete', key: 'rating' }, { confirmedLost: 9, username: 'ana' }).catch(
      (x: unknown) => x,
    )
    expect(e).toBeInstanceOf(OperationRefused)
    expect((e as OperationRefused).code).toBe('disabled')
    expect(tree(root)).toEqual(before)
  })

  it('uma recusa no início leva a prévia e não grava nada', async () => {
    const before = tree(root)
    const e = await startOperation(v.vault, BASE, { kind: 'delete', key: 'status' }, { confirmedLost: 9, username: 'ana' }).catch(
      (x: unknown) => x,
    )
    expect((e as OperationRefused).code).toBe('filter')
    expect((e as OperationRefused).preview?.total).toBe(3)
    expect(tree(root)).toEqual(before)
  })

  it('rename-option e delete-option ainda não existem', async () => {
    await expect(previewOperation(v.vault, BASE, { kind: 'delete-option', key: 'genre', option: 'rpg' })).rejects.toThrow()
  })
})

describe('cada nota é lida uma vez por análise, sem leitura síncrona', () => {
  /** Conta as leituras de `.md` do vault, por arquivo, enquanto `fn` roda. */
  async function reads(fn: () => Promise<unknown>): Promise<{ async: Map<string, number>; sync: string[] }> {
    const asyncReads = new Map<string, number>()
    const sync: string[] = []
    const rel = (f: unknown) => path.relative(v.dir, String(f)).split(path.sep).join('/')
    const isNote = (f: unknown) => typeof f === 'string' && f.endsWith('.md') && !rel(f).startsWith('..')
    const readFile = fsp.readFile
    const readFileSync = fs.readFileSync
    const a = vi.spyOn(fsp, 'readFile').mockImplementation(((f: unknown, ...r: unknown[]) => {
      if (isNote(f)) asyncReads.set(rel(f), (asyncReads.get(rel(f)) ?? 0) + 1)
      return (readFile as (...x: unknown[]) => unknown)(f, ...r)
    }) as typeof fsp.readFile)
    const b = vi.spyOn(fs, 'readFileSync').mockImplementation(((f: unknown, ...r: unknown[]) => {
      if (isNote(f)) sync.push(rel(f))
      return (readFileSync as (...x: unknown[]) => unknown)(f, ...r)
    }) as typeof fs.readFileSync)
    try {
      await fn()
    } finally {
      a.mockRestore()
      b.mockRestore()
    }
    return { async: asyncReads, sync }
  }
  const ALL = ['Games/A.md', 'Games/B.md', 'Games/C.md', 'Games/Hidden/H.md', 'Games/Sub/D.md', 'Other/O.md']
  const once = (r: { async: Map<string, number>; sync: string[] }) => {
    expect(r.sync).toEqual([])
    expect([...r.async.values()].every(n => n === 1)).toBe(true)
    expect([...r.async.keys()].sort()).toEqual(ALL)
  }

  const ops: PropertyOp[] = [
    { kind: 'create', key: 'nova', format: 'text' },
    { kind: 'rename', key: 'rating', to: 'nota' },
    { kind: 'duplicate', key: 'genre' },
    { kind: 'retype', key: 'rating', format: 'text' },
    { kind: 'delete', key: 'rating' },
  ]
  it.each(ops)('prévia: %j', async op => {
    once(await reads(() => previewOperation(v.vault, BASE, op)))
  })

  it('início: uma análise só, até a primeira nota', async () => {
    let first!: () => void
    const reached = new Promise<void>(r => (first = r))
    let release!: () => void
    const gate = new Promise<void>(r => (release = r))
    opHooks.beforeNote = () => {
      first()
      return gate
    }
    try {
      once(
        await reads(async () => {
          await startOperation(v.vault, BASE, { kind: 'rename', key: 'rating', to: 'nota' }, { confirmedLost: 0, username: 'ana' })
          await reached
        }),
      )
    } finally {
      opHooks.beforeNote = () => {}
      release()
      await operationDone('v')
    }
    expect(getOperation('v').state).toBe('done')
  })

  it('início recusado também lê cada nota uma vez, e não deixa pendência', async () => {
    once(
      await reads(() =>
        startOperation(v.vault, BASE, { kind: 'delete', key: 'status' }, { confirmedLost: 9, username: 'ana' }).catch(() => undefined),
      ),
    )
    expect(fs.existsSync(path.join(root, 'data', 'v', 'pending-operation.json'))).toBe(false)
  })
})

describe('describeBases', () => {
  it('lista as bases com grupo, conflito, motivo e entrada', async () => {
    const r = await describeBases(v.vault)
    expect(r.orphans).toEqual([])
    const byPath = new Map(r.bases.map(b => [b.path, b]))
    expect(byPath.get(BASE)).toMatchObject({ supported: true, notes: 3, conflicts: 1, entry: BASE })
    expect(byPath.get('Notes/Other.base')).toMatchObject({ supported: true, notes: 0, conflicts: 1 })
    expect(byPath.get('Notes/Bad.base')?.supported).toBe(false)
    expect(byPath.get('Notes/Bad.base')?.reason).toBeTruthy()
  })
})
