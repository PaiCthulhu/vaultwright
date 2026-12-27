import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'
import type { VaultConfig } from '../../types'
import { buildVault } from '../../builder/pipeline'
import { getBases } from '../../lib/vault'

let TMP: string
let vault: VaultConfig

function write(rel: string, content: string) {
  const f = path.join(TMP, 'vault', rel)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, content)
}

function listFiles(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const abs = path.join(dir, e.name)
    return e.isDirectory() ? listFiles(abs, base) : [path.relative(base, abs).split(path.sep).join('/')]
  }).sort()
}

// A árvore inteira do data/<slug>, arquivo → conteúdo, com os instantes do index.json fixos.
function dumpTree(dir: string): Record<string, string> {
  return Object.fromEntries(listFiles(dir).map(rel => {
    let content = fs.readFileSync(path.join(dir, rel), 'utf-8')
    if (rel === 'index.json') {
      const index = JSON.parse(content)
      content = JSON.stringify({ ...index, builtAt: '<builtAt>', startedAt: '<startedAt>' }, null, 2)
    }
    return [rel, content]
  }))
}

async function build(opts: { first?: string[]; out?: string } = {}): Promise<string> {
  const out = opts.out ?? path.join(TMP, 'out')
  await buildVault(vault, { dataRoot: out, first: opts.first })
  return path.join(out, 'v')
}

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-bases-test-'))
  vault = { slug: 'v', name: 'V', path: path.join(TMP, 'vault') } as VaultConfig
  vi.spyOn(process, 'cwd').mockReturnValue(TMP)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(TMP, { recursive: true, force: true })
})

// Um vault sem `.base` e sem `.vaultwright`, com um pouco de cada coisa que o build grava.
function writeNoBaseVault() {
  write('.obsidian/types.json', JSON.stringify({ types: { rating: 'number' } }))
  write('.viewerignore', 'Private/\n')
  write(
    'Notes/Game.md',
    '---\nstatus: done\nrating: 4\ngenres: [RPG, Indie]\nplayed_on: 2024-01-12\n---\n# Game\n\nVeja [[Other]] e ![[c.png]].\n',
  )
  write('Notes/Other.md', '---\ngenres: [Ação, RPG]\ntags: [solo, co-op]\nrating: "cinco"\n---\noutro\n')
  write('Notes/Plain.md', 'sem frontmatter, cita [[Game]]\n')
  write('Notes/Game Tab.md', '---\nnote_type: tab\nparent: "[[Notes/Game]]"\ngenres: [Tabbed]\n---\naba\n')
  write(
    '_comments/Notes/Game/2026-11-16 120000 ana-aaaa.md',
    '---\nnote_type: comment\nparent: "[[Notes/Game]]"\nauthor: ana\ncreated_at: 2026-11-16T12:00:00Z\n---\noi [[Other]]\n',
  )
  write('Lists/Table.md', '# Tabela\n\n```dataview\nTABLE rating, genres FROM "Notes" SORT file.name ASC\n```\n')
  write('Private/Secret.md', '---\nstatus: secret\n---\nescondida\n')
  write('Board.canvas', JSON.stringify({ nodes: [{ id: 'a', type: 'text', text: 'Olá [[Game]]', x: 0, y: 0, width: 100, height: 50 }], edges: [] }))
  write('img/c.png', 'c')
}

describe('vault sem .base', () => {
  it('gera exatamente a árvore de data/ de antes', async () => {
    writeNoBaseVault()
    const out = await build()
    // O retrato tem de vir do repositório: sem ele, o toMatchFileSnapshot criaria um novo e o
    // teste passaria sem provar nada.
    const snapshot = new URL('./__snapshots__/pipeline-bases-no-base.json', import.meta.url)
    expect(fs.existsSync(snapshot)).toBe(true)
    await expect(JSON.stringify(dumpTree(out), null, 2) + '\n').toMatchFileSnapshot('./__snapshots__/pipeline-bases-no-base.json')
  })
})

// Um vault com bases: uma suportada por pasta, outra por lista (as duas pegam Alpha), uma não
// suportada, uma que só pegaria o que está em `_comments/`, e duas que não podem contar (no
// `.viewerignore` e dentro de `_comments/`).
function writeBaseVault() {
  write('.viewerignore', 'Private/\n')
  write('Games/Alpha.md', '---\nstatus: done\ngenres: [RPG]\n---\nalfa\n')
  write('Games/Beta.md', '---\nStatus: todo\nSituac\u0327a\u0303o: ok\n---\nbeta\n')
  write('Games/Alpha Tab.md', '---\nnote_type: tab\nparent: "[[Games/Alpha]]"\ngenres: [RPG]\nstatus: tab\n---\naba\n')
  write(
    '_comments/Games/Alpha/2026-11-16 120000 ana-aaaa.md',
    '---\nnote_type: comment\nparent: "[[Games/Alpha]]"\nauthor: ana\ngenres: [RPG]\n---\noi\n',
  )
  write('_comments/solta.md', '---\ngenres: [RPG]\n---\nsolta\n')
  write('Other/Gamma.md', '---\ngenres: [RPG, Indie]\n---\ngama\n')
  write('Private/Hidden.md', '---\ngenres: [RPG]\n---\nescondida\n')
  write('Notes/My Base.base', 'filters:\n  and:\n    - file.inFolder("Games")\nformulas:\n  nota: note["Nota"] + 1\n')
  write('Notes/RPG.base', 'filters: genres.contains("RPG")\nviews:\n  - type: table\n    name: Tudo\n    filters: rating > 3\n')
  write('Notes/Broken.base', 'filters: file.hasTag("x")\n')
  write('Notes/Comments.base', 'filters: file.inFolder("_comments")\n')
  write('Private/Ignored.base', 'filters: file.inFolder("Other")\n')
  write('_comments/Games.base', 'filters: file.inFolder("Games")\n')
}

const EXPECTED_BASES = [
  {
    path: 'Notes/Broken.base',
    supported: false,
    reason: 'método não entendido: file.hasTag',
    noteCount: 0,
    keys: [],
    filterKeys: [],
    viewFilterKeys: [],
    formulaKeys: [],
  },
  {
    path: 'Notes/Comments.base',
    supported: true,
    noteCount: 0,
    keys: [],
    filterKeys: [],
    viewFilterKeys: [],
    formulaKeys: [],
  },
  {
    path: 'Notes/My Base.base',
    supported: true,
    noteCount: 2,
    keys: ['genres', 'Situac\u0327a\u0303o', 'status'],
    filterKeys: [],
    viewFilterKeys: [],
    formulaKeys: ['Nota'],
  },
  {
    path: 'Notes/RPG.base',
    supported: true,
    noteCount: 2,
    keys: ['genres', 'status'],
    filterKeys: ['genres'],
    viewFilterKeys: ['rating'],
    formulaKeys: [],
  },
]

function readPage(out: string, p: string) {
  return JSON.parse(fs.readFileSync(path.join(out, 'pages', `${p}.json`), 'utf-8'))
}

describe('vault com .base', () => {
  it('PageMeta.base, baseConflict e bases.json', async () => {
    writeBaseVault()
    const out = await build()
    expect(readPage(out, 'Games/Beta').base).toBe('Notes/My Base.base')
    expect(readPage(out, 'Games/Beta').baseConflict).toBeUndefined()
    expect(readPage(out, 'Other/Gamma').base).toBe('Notes/RPG.base')
    const alpha = readPage(out, 'Games/Alpha')
    expect(alpha.base).toBeUndefined()
    expect(alpha.baseConflict).toEqual(['Notes/My Base.base', 'Notes/RPG.base'])
    const tab = readPage(out, 'Games/Alpha Tab')
    expect('base' in tab || 'baseConflict' in tab).toBe(false)
    expect(JSON.parse(fs.readFileSync(path.join(out, 'bases.json'), 'utf-8'))).toEqual(EXPECTED_BASES)
  })

  it('.base no .viewerignore ou em _comments/ não conta', async () => {
    writeBaseVault()
    const out = await build()
    const paths = JSON.parse(fs.readFileSync(path.join(out, 'bases.json'), 'utf-8')).map((b: { path: string }) => b.path)
    expect(paths).not.toContain('Private/Ignored.base')
    expect(paths).not.toContain('_comments/Games.base')
  })

  it('bases.json é gravado antes do index.json', async () => {
    writeBaseVault()
    const out = await build()
    const t = (f: string) => fs.statSync(path.join(out, f)).mtimeMs
    expect(t('bases.json')).toBeLessThanOrEqual(t('index.json'))
  })

  it('vault que deixa de ter .base: bases.json e PageMeta.base somem', async () => {
    writeBaseVault()
    const out = await build()
    expect(fs.existsSync(path.join(out, 'bases.json'))).toBe(true)
    for (const f of ['Notes/My Base.base', 'Notes/RPG.base', 'Notes/Broken.base', 'Notes/Comments.base']) {
      fs.rmSync(path.join(TMP, 'vault', f))
    }
    await build()
    expect(fs.existsSync(path.join(out, 'bases.json'))).toBe(false)
    expect('base' in readPage(out, 'Games/Beta')).toBe(false)
    expect('baseConflict' in readPage(out, 'Games/Alpha')).toBe(false)
  })

  it('com --first, a mesma saída', async () => {
    writeBaseVault()
    const plain = await build({ out: path.join(TMP, 'out-plain') })
    const first = await build({ out: path.join(TMP, 'out-first'), first: ['Games/Beta', 'Games/Alpha'] })
    expect(dumpTree(first)).toEqual(dumpTree(plain))
  })
})

describe('getBases', () => {
  it('lê o bases.json do build', async () => {
    writeBaseVault()
    await build({ out: path.join(TMP, 'data') })
    expect(getBases('v')).toEqual(EXPECTED_BASES)
  })

  it('sem bases.json, slug inválido ou arquivo ilegível: []', () => {
    expect(getBases('v')).toEqual([])
    expect(getBases('../v')).toEqual([])
    const file = path.join(TMP, 'data', 'v', 'bases.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{ quebrado')
    expect(getBases('v')).toEqual([])
    fs.writeFileSync(file, '{"a": 1}')
    expect(getBases('v')).toEqual([])
  })

  it('descarta entrada de forma errada e item que não é texto', () => {
    const file = path.join(TMP, 'data', 'v', 'bases.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const good = { ...EXPECTED_BASES[2], keys: ['a', 5, 'b'] }
    fs.writeFileSync(file, JSON.stringify([good, { path: 'X.base' }, null, 'x', { ...EXPECTED_BASES[0], reason: 5 }]))
    expect(getBases('v')).toEqual([{ ...EXPECTED_BASES[2], keys: ['a', 'b'] }])
  })
})

describe('configuração v2 por base', () => {
  const V2 = {
    version: 2,
    properties: { status: { colors: { done: 'blue' } } },
    bases: {
      'Notes/My Base.base': {
        order: ['Status'],
        properties: {
          status: { options: [{ name: 'todo', color: 'red' }, { name: 'novo', color: 'green', custom: { hex: '#1f8f5f', opacity: 40 } }] },
          prazo: { options: [{ name: 'hoje' }] },
        },
      },
      'Old/Gone.base': { properties: {} },
    },
  }

  it('a página da base usa a visão dela; a nota sem base, a geral', async () => {
    writeBaseVault()
    write('.vaultwright/properties.json', JSON.stringify(V2))
    write('Loose/Delta.md', '---\nstatus: done\n---\ndelta\n')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const out = await build()
    const beta = readPage(out, 'Games/Beta').properties.find((r: { key: string }) => r.key === 'Status')
    expect(beta).toMatchObject({ value: 'todo', select: true, colors: { todo: 'red', novo: 'green' } })
    expect(beta.custom).toEqual({ novo: { hex: '#1f8f5f', opacity: 40 } })
    const delta = readPage(out, 'Loose/Delta').properties[0]
    expect(delta.select).toBeUndefined()
    expect(delta.custom).toBeUndefined()
    // Alpha está em duas bases: configuração geral.
    const alpha = readPage(out, 'Games/Alpha').properties.find((r: { key: string }) => r.key === 'status')
    expect(alpha.select).toBeUndefined()
    expect(warn.mock.calls.flat().join('\n')).toContain('Old/Gone.base')
  })

  it('base-values.json: por base suportada, opções da base e depois os valores usados', async () => {
    writeBaseVault()
    write('.vaultwright/properties.json', JSON.stringify(V2))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const out = await build()
    const values = JSON.parse(fs.readFileSync(path.join(out, 'base-values.json'), 'utf-8'))
    expect(Object.keys(values)).toEqual(['Notes/Comments.base', 'Notes/My Base.base', 'Notes/RPG.base'])
    expect(values['Notes/Comments.base']).toEqual({})
    expect(values['Notes/My Base.base']).toEqual({ genres: ['RPG'], prazo: ['hoje'], Status: ['todo', 'novo'] })
    expect(values['Notes/RPG.base']).toEqual({ genres: ['Indie', 'RPG'] })
    const t = (f: string) => fs.statSync(path.join(out, f)).mtimeMs
    expect(t('base-values.json')).toBeLessThanOrEqual(t('index.json'))
  })

  it('base-values.json some junto com o bases.json', async () => {
    writeBaseVault()
    const out = await build()
    expect(fs.existsSync(path.join(out, 'base-values.json'))).toBe(true)
    for (const f of ['Notes/My Base.base', 'Notes/RPG.base', 'Notes/Broken.base', 'Notes/Comments.base']) {
      fs.rmSync(path.join(TMP, 'vault', f))
    }
    await build()
    expect(fs.existsSync(path.join(out, 'base-values.json'))).toBe(false)
  })

  it('com --first, a mesma saída com v2', async () => {
    writeBaseVault()
    write('.vaultwright/properties.json', JSON.stringify(V2))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const plain = await build({ out: path.join(TMP, 'out-plain') })
    const first = await build({ out: path.join(TMP, 'out-first'), first: ['Games/Beta'] })
    expect(dumpTree(first)).toEqual(dumpTree(plain))
  })
})

describe('chaves dos índices em NFC', () => {
  it('property-values.json e property-relations.json juntam as grafias NFC e NFD; a caixa fica', async () => {
    const nfd = 'Ge\u0302neros'
    write('Games/Alpha.md', '---\ntitle: Alpha\n---\n')
    write('A.md', `---\nGêneros: [a]\n---\n`)
    write('B.md', `---\n${nfd}: [b]\n---\n`)
    write('C.md', '---\ngêneros: [c]\n---\n')
    write('D.md', `---\nJogos: ["[[Alpha]]"]\n---\n`)
    write('E.md', `---\n${'Jogos'.normalize('NFD')}: ["[[Games/Alpha]]"]\n---\n`)
    write('.vaultwright/properties.json', JSON.stringify({ version: 1, properties: { Jogos: { relation: 'Games' } } }))
    const out = await build()
    const values = JSON.parse(fs.readFileSync(path.join(out, 'property-values.json'), 'utf-8'))
    expect(values['Gêneros']).toEqual(['a', 'b'])
    expect(values[nfd]).toBeUndefined()
    expect(values['gêneros']).toEqual(['c'])
    const relations = JSON.parse(fs.readFileSync(path.join(out, 'property-relations.json'), 'utf-8'))
    expect(Object.keys(relations)).toEqual(['Jogos'])
    expect(relations.Jogos.resolved).toEqual({ '[[Alpha]]': 'Games/Alpha', '[[Games/Alpha]]': 'Games/Alpha' })
  })

  it('uma grafia só fica como está, mesmo em NFD', async () => {
    const nfd = 'Ge\u0302neros'
    write('B.md', `---\n${nfd}: [b]\n---\n`)
    const out = await build()
    const values = JSON.parse(fs.readFileSync(path.join(out, 'property-values.json'), 'utf-8'))
    expect(Object.keys(values)).toEqual([nfd])
  })
})

describe('visibilidade, ordem e chave ausente', () => {
  const V2 = {
    version: 2,
    properties: {},
    bases: {
      'Notes/Jogos.base': {
        order: ['status', 'nota', 'prazo'],
        properties: {
          status: { format: 'select', options: [{ name: 'todo' }, { name: 'done' }], visibility: 'always' },
          nota: { visibility: 'hide-empty', protected: true },
          prazo: { visibility: 'hide' },
          plataformas: { format: 'multi-select' },
          tags: {},
          cover: {},
        },
      },
    },
  }

  function writeVault() {
    write('.obsidian/types.json', JSON.stringify({ types: { prazo: 'date' } }))
    write('Notes/Jogos.base', 'filters: file.inFolder("Jogos")\n')
    write('Jogos/A.md', '---\nnota: 5\nstatus: done\nextra: x\n---\na\n')
    write('Jogos/B.md', 'sem frontmatter\n')
    write('Jogos/C.md', '---\nrating: 3\nStatus: todo\n---\nc\n')
    write('Loose/D.md', '---\nstatus: done\nnota: 2\n---\nd\n')
  }

  const keys = (rows: { key: string }[]) => rows.map(r => r.key)

  it('linhas na ordem da order, as de fora depois na ordem do arquivo, as ausentes no fim', async () => {
    writeVault()
    write('.vaultwright/properties.json', JSON.stringify(V2))
    const out = await build()
    expect(keys(readPage(out, 'Jogos/A').properties)).toEqual(['status', 'nota', 'prazo', 'extra', 'plataformas', 'tags'])
    expect(keys(readPage(out, 'Jogos/C').properties)).toEqual(['Status', 'nota', 'prazo', 'rating', 'plataformas', 'tags'])
  })

  it('chave gerida ausente entra com missing e o valor vazio do tipo', async () => {
    writeVault()
    write('.vaultwright/properties.json', JSON.stringify(V2))
    const out = await build()
    const rows = readPage(out, 'Jogos/A').properties
    const row = (k: string) => rows.find((r: { key: string }) => r.key === k)
    expect(row('prazo')).toEqual({ key: 'prazo', type: 'date', value: null, html: '', visibility: 'hide', missing: true })
    expect(row('plataformas')).toEqual({ key: 'plataformas', type: 'multitext', value: [], html: '', format: 'multi-select', missing: true })
    expect(row('tags')).toEqual({ key: 'tags', type: 'tags', value: [], html: '', missing: true })
    // o tipo sai das notas do grupo que têm a chave: `nota: 5` em A
    const nota = readPage(out, 'Jogos/C').properties.find((r: { key: string }) => r.key === 'nota')
    expect(nota).toEqual({ key: 'nota', type: 'number', value: null, html: '', visibility: 'hide-empty', protected: true, missing: true })
    // seleção da base: a linha ausente já é seleção
    const status = readPage(out, 'Jogos/B').properties.find((r: { key: string }) => r.key === 'status')
    expect(status).toMatchObject({ type: 'text', value: null, html: '', select: true, missing: true })
    // chave escondida nunca vira linha, nem ausente
    expect(rows.some((r: { key: string }) => r.key === 'cover')).toBe(false)
  })

  it('linhas presentes levam visibility e protected; as escondidas continuam no JSON', async () => {
    writeVault()
    write('.vaultwright/properties.json', JSON.stringify(V2))
    const out = await build()
    const rows = readPage(out, 'Jogos/A').properties
    expect(rows.find((r: { key: string }) => r.key === 'nota')).toMatchObject({ value: 5, visibility: 'hide-empty', protected: true })
    expect(rows.find((r: { key: string }) => r.key === 'status').visibility).toBeUndefined()
    expect(rows.find((r: { key: string }) => r.key === 'prazo').visibility).toBe('hide')
  })

  it('nota do grupo sem frontmatter ganha properties, marcador e commentable', async () => {
    writeVault()
    write('.vaultwright/properties.json', JSON.stringify(V2))
    const out = await build()
    const b = readPage(out, 'Jogos/B')
    expect(keys(b.properties)).toEqual(['status', 'nota', 'prazo', 'plataformas', 'tags'])
    expect(b.html).toContain('<div class="vault-properties-slot"></div>')
    expect(b.html).toContain('<div class="vault-comments-slot"></div>')
    expect(b.commentable).toBe(true)
    const summary = JSON.parse(fs.readFileSync(path.join(out, 'bases.json'), 'utf-8'))[0]
    expect(summary.keys).toEqual(['extra', 'nota', 'plataformas', 'prazo', 'rating', 'status', 'tags'])
  })

  it('nota sem base e vault sem v2 não mudam', async () => {
    writeVault()
    const before = await build({ out: path.join(TMP, 'out-before') })
    write('.vaultwright/properties.json', JSON.stringify(V2))
    const after = await build({ out: path.join(TMP, 'out-after') })
    expect(readPage(after, 'Loose/D')).toEqual(readPage(before, 'Loose/D'))
    // sem a configuração v2, a nota de base sem frontmatter segue sem bloco
    expect(readPage(before, 'Jogos/B').properties).toBeUndefined()
    expect(readPage(before, 'Jogos/B').commentable).toBeUndefined()
  })

  it('com --first, a mesma saída', async () => {
    writeVault()
    write('.vaultwright/properties.json', JSON.stringify(V2))
    const plain = await build({ out: path.join(TMP, 'out-plain') })
    const first = await build({ out: path.join(TMP, 'out-first'), first: ['Jogos/B'] })
    expect(dumpTree(first)).toEqual(dumpTree(plain))
  })
})

describe('relation-targets.json', () => {
  const CONFIG = {
    version: 2,
    properties: { related: { relation: 'games' } },
    bases: { 'Notes/Log.base': { properties: { games: { format: 'relation', relation: 'Notes/RPG.base', limit: 1 } } } },
  }
  const file = (out: string) => path.join(out, 'relation-targets.json')
  const read = (out: string, name = 'relation-targets.json') => JSON.parse(fs.readFileSync(path.join(out, name), 'utf-8'))

  function writeVault(config: object = CONFIG) {
    writeBaseVault()
    write('Notes/Log.base', 'filters: file.inFolder("Log")\n')
    write('Log/Day.md', '---\ngames: ["[[Gamma]]", "[[Beta]]"]\n---\ndia\n')
    write('Log/Empty.md', 'vazia\n')
    write('Loose.md', '---\nrelated: ["[[Beta]]"]\n---\nsolta\n')
    write('.vaultwright/properties.json', JSON.stringify(config))
  }

  it('grava candidatos por alvo, o geral e as bases, antes do index.json', async () => {
    writeVault()
    const out = await build()
    const index = read(out)
    expect(index.general).toEqual({ related: 'Games' })
    expect(index.bases).toEqual({
      'Notes/Log.base': { games: { target: 'Notes/RPG.base', resolved: { '[[Gamma]]': 'Other/Gamma' }, limit: 1 } },
    })
    expect(Object.keys(index.targets)).toEqual(['Games', 'Notes/RPG.base'])
    // Alpha está em conflito, e é candidata mesmo assim.
    expect(index.targets['Notes/RPG.base'].candidates.map((c: { path: string }) => c.path)).toEqual(['Games/Alpha', 'Other/Gamma'])
    expect(index.targets['Notes/RPG.base'].places).toEqual([{ folder: 'Notes', fill: [{ key: 'genres', value: ['RPG'] }], ask: [] }])
    expect(index.targets.Games.places).toEqual([{ folder: 'Games', fill: [], ask: [] }])
    expect(readPage(out, 'Log/Day').properties[0]).toMatchObject({ relation: true, limit: 1 })
    const t = (f: string) => fs.statSync(path.join(out, f)).mtimeMs
    expect(t('relation-targets.json')).toBeLessThanOrEqual(t('index.json'))
  })

  it('alvo .base no geral: property-relations.json traz o grupo', async () => {
    writeVault({ version: 2, properties: { related: { relation: 'Notes/My Base.base' } } })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const out = await build()
    expect(read(out, 'property-relations.json')).toEqual({
      related: {
        candidates: [
          { link: '[[Alpha]]', label: 'Alpha', path: 'Games/Alpha' },
          { link: '[[Beta]]', label: 'Beta', path: 'Games/Beta' },
        ],
        resolved: { '[[Beta]]': 'Games/Beta' },
      },
    })
    expect(warn).not.toHaveBeenCalled()
  })

  it('_comments e pasta escondida não são lugar; pasta que não existe é alvo inexistente', async () => {
    write('Notes/A.md', 'a\n')
    write('.viewerignore', 'Private/\nSecret/*.md\n')
    for (const f of ['_comments/x.md', 'Private/x.md', 'Secret/x.md']) write(f, 'x\n')
    fs.mkdirSync(path.join(TMP, 'vault', 'Empty'))
    const relation = { a: '_comments', b: 'Private', c: 'Secret', d: 'Empty', e: 'Gone' }
    write('.vaultwright/properties.json', JSON.stringify({
      version: 1, properties: Object.fromEntries(Object.entries(relation).map(([k, v]) => [k, { relation: v }])),
    }))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { targets } = read(await build())
    for (const t of ['_comments', 'Private', 'Secret']) expect(targets[t]).toMatchObject({ places: [], problem: 'no-place' })
    expect(targets.Empty).toEqual({ candidates: [], outside: [], places: [{ folder: 'Empty', fill: [], ask: [] }] })
    expect(targets.Gone).toMatchObject({ places: [], problem: 'missing-target' })
  })

  it('lugar de base atrás de uma junção sai; o que falta no disco fica', async () => {
    write('Real/A.md', 'a\n')
    fs.symlinkSync(path.join(TMP, 'vault', 'Real'), path.join(TMP, 'vault', 'Link'), 'junction')
    write('L.base', `filters: { or: ['file.inFolder("Link/Sub")', 'file.inFolder("real/New")'] }\n`)
    write('.vaultwright/properties.json', JSON.stringify({ version: 1, properties: { a: { relation: 'L.base' } } }))
    const { targets } = read(await build())
    expect(targets['L.base'].places.map((p: { folder: string }) => p.folder)).toEqual(['Real/New'])
  })

  it('sem relação não existe, e um antigo some; um build de zero páginas não o apaga', async () => {
    writeVault()
    const out = await build()
    expect(fs.existsSync(file(out))).toBe(true)
    const vaultDir = path.join(TMP, 'vault')
    fs.renameSync(vaultDir, `${vaultDir}-fora`)
    fs.mkdirSync(vaultDir)
    await build()
    expect(fs.existsSync(file(out))).toBe(true)
    fs.rmSync(vaultDir, { recursive: true })
    fs.renameSync(`${vaultDir}-fora`, vaultDir)
    fs.rmSync(path.join(vaultDir, '.vaultwright'), { recursive: true })
    await build()
    expect(fs.existsSync(file(out))).toBe(false)
  })

  it('com --first, a mesma saída', async () => {
    writeVault()
    const plain = await build({ out: path.join(TMP, 'out-plain') })
    const first = await build({ out: path.join(TMP, 'out-first'), first: ['Log/Day'] })
    expect(dumpTree(first)).toEqual(dumpTree(plain))
  })
})
