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
