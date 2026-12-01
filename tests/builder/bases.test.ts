import { describe, it, expect } from 'vitest'
import { resolveBases, summarizeBases } from '../../builder/bases'
import type { BaseNote } from '../../builder/base-filter'

function note(p: string, frontmatter: Record<string, unknown> = {}): BaseNote {
  const slash = p.lastIndexOf('/')
  return {
    path: p,
    name: slash === -1 ? p : p.slice(slash + 1),
    folder: slash === -1 ? '/' : p.slice(0, slash),
    ext: 'md',
    frontmatter,
  }
}

const GAMES = 'filters:\n  and:\n    - file.inFolder("Games")\n'

const NOTES = [
  note('Games/Alpha', { status: 'done', genres: ['RPG'] }),
  note('Games/Beta', { status: 'todo' }),
  note('Other/Gamma', { genres: ['RPG'] }),
]

describe('resolveBases', () => {
  it('base suportada: o grupo são as notas que o filtro global aceita', () => {
    const set = resolveBases([{ path: 'Notes/My Base.base', text: GAMES }], NOTES)
    expect(set.groups).toEqual([
      {
        path: 'Notes/My Base.base',
        supported: true,
        notes: ['Games/Alpha', 'Games/Beta'],
        filterKeys: [],
        viewFilterKeys: [],
        formulaKeys: [],
      },
    ])
    expect([...set.baseOf]).toEqual([
      ['Games/Alpha', 'Notes/My Base.base'],
      ['Games/Beta', 'Notes/My Base.base'],
    ])
    expect(set.conflicts.size).toBe(0)
  })

  it('base sem filtro global não é suportada', () => {
    const set = resolveBases([{ path: 'A.base', text: 'views:\n  - type: table\n    name: Todas\n' }], NOTES)
    expect(set.groups[0]).toMatchObject({ supported: false, reason: 'sem filtro global', notes: [] })
    expect(set.baseOf.size).toBe(0)
  })

  it('arquivo vazio também é "sem filtro global"', () => {
    expect(resolveBases([{ path: 'A.base', text: '' }], NOTES).groups[0].reason).toBe('sem filtro global')
  })

  it('YAML quebrado não é suportada e não derruba as outras', () => {
    const set = resolveBases(
      [
        { path: 'A.base', text: 'filters: [a\n  b: "\n' },
        { path: 'B.base', text: GAMES },
      ],
      NOTES,
    )
    expect(set.groups[0]).toMatchObject({ path: 'A.base', supported: false, notes: [] })
    expect(set.groups[0].reason).toMatch(/^YAML ilegível/)
    expect(set.groups[1]).toMatchObject({ path: 'B.base', supported: true })
  })

  it('arquivo que não deu para ler (text null) não é suportada', () => {
    const set = resolveBases([{ path: 'A.base', text: null }], NOTES)
    expect(set.groups[0]).toMatchObject({ supported: false, reason: 'não consegui ler o arquivo', notes: [] })
  })

  it('topo que não é mapa não é suportada', () => {
    const set = resolveBases([{ path: 'A.base', text: '- a\n- b\n' }], NOTES)
    expect(set.groups[0]).toMatchObject({ supported: false, notes: [] })
    expect(set.groups[0].reason).toBeTruthy()
  })

  it('aceita BOM no começo', () => {
    expect(resolveBases([{ path: 'A.base', text: '﻿' + GAMES }], NOTES).groups[0].supported).toBe(true)
  })

  it('alias em excesso e aninhamento fundo não derrubam', () => {
    const bomb = 'a: &a [x, x, x, x, x, x, x, x, x, x]\nb: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]\n' +
      'c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]\nd: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]\n' +
      'filters: file.inFolder("Games")\n'
    const deep = 'filters: ' + '['.repeat(20_000) + ']'.repeat(20_000) + '\n'
    const set = resolveBases([{ path: 'A.base', text: bomb }, { path: 'B.base', text: deep }], NOTES)
    expect(set.groups.map(g => g.supported)).toEqual([false, false])
  })

  it('alias recursivo não trava: base não suportada, com motivo', () => {
    const texts = [
      'filters: &a\n  and:\n    - *a\n',
      'filters: file.inFolder("Games")\nviews: &v\n  - filters: *v\n',
      'x: &x [*x]\nfilters: file.inFolder("Games")\nformulas:\n  f: *x\n',
      'filters: file.inFolder("Games")\nformulas: &f\n  g: *f\n',
      // Com ramificação, a caminhada sem visitados dobrava a cada nível.
      'x: &x [*x, *x, *x]\nfilters: file.inFolder("Games")\nformulas:\n  f: *x\n',
      'filters: &a\n  and:\n    - *a\n    - *a\n',
    ]
    const set = resolveBases(texts.map((text, i) => ({ path: `R${i}.base`, text })), NOTES)
    for (const g of set.groups) {
      expect(g).toMatchObject({ supported: false, notes: [] })
      expect(g.reason).toMatch(/alias recursivo/)
    }
    // Sem alias recursivo, alias comum continua valendo.
    const ok = resolveBases([{ path: 'A.base', text: 'p: &p Games\nfilters: file.inFolder("Games")\nviews:\n  - name: *p\n' }], NOTES)
    expect(ok.groups[0].supported).toBe(true)
  }, 5000)

  it('filtro fora do subconjunto: não suportada, com o motivo, e as chaves lidas de modo frouxo', () => {
    const set = resolveBases([{ path: 'A.base', text: 'filters: rating > 3\n' }], NOTES)
    expect(set.groups[0]).toMatchObject({ supported: false, notes: [], filterKeys: ['rating'] })
    expect(set.groups[0].reason).toMatch(/>/)
  })

  it('nota com resultado indefinido torna a base não suportada, citando a nota', () => {
    const set = resolveBases([{ path: 'A.base', text: 'filters: genres == "RPG"\n' }], NOTES)
    expect(set.groups[0]).toMatchObject({ supported: false, notes: [], filterKeys: ['genres'] })
    expect(set.groups[0].reason).toContain('Games/Alpha')
    expect(set.baseOf.size).toBe(0)
  })

  it('exceto quando outra cláusula já decide', () => {
    const text = 'filters:\n  and:\n    - file.inFolder("Other")\n    - genres == "RPG"\n'
    const set = resolveBases([{ path: 'A.base', text }], [note('Games/Alpha', { genres: ['RPG'] }), note('Other/Gamma', { genres: 'RPG' })])
    expect(set.groups[0]).toMatchObject({ supported: true, notes: ['Other/Gamma'] })
  })

  it('nota em duas bases suportadas vai para conflicts e sai de baseOf', () => {
    const set = resolveBases(
      [
        { path: 'Z.base', text: 'filters: genres.contains("RPG")\n' },
        { path: 'A.base', text: GAMES },
      ],
      NOTES,
    )
    expect(set.groups.map(g => g.path)).toEqual(['A.base', 'Z.base'])
    expect([...set.conflicts]).toEqual([['Games/Alpha', ['A.base', 'Z.base']]])
    expect([...set.baseOf]).toEqual([
      ['Games/Beta', 'A.base'],
      ['Other/Gamma', 'Z.base'],
    ])
    expect(set.groups[0].notes).toEqual(['Games/Alpha', 'Games/Beta'])
  })

  it('base não suportada não gera conflito', () => {
    const set = resolveBases(
      [
        { path: 'A.base', text: GAMES },
        { path: 'B.base', text: 'filters: file.hasTag("x")\n' },
      ],
      NOTES,
    )
    expect(set.conflicts.size).toBe(0)
    expect(set.baseOf.get('Games/Alpha')).toBe('A.base')
  })

  it('filtro de visão só entra em viewFilterKeys', () => {
    const text =
      'filters:\n  and:\n    - file.inFolder("Games")\n    - status\n' +
      'views:\n  - type: table\n    name: Feitos\n    filters:\n      and:\n        - rating > 3\n        - note["Nome com espaço"] == "x"\n'
    const g = resolveBases([{ path: 'A.base', text }], NOTES).groups[0]
    expect(g).toMatchObject({ supported: true, notes: ['Games/Alpha', 'Games/Beta'] })
    expect(g.filterKeys).toEqual(['status'])
    expect(g.viewFilterKeys).toEqual(['rating', 'Nome com espaço'])
  })

  it('fórmulas dão formulaKeys', () => {
    const text = GAMES + 'formulas:\n  x: \'note["A"] + B\'\n  y: if(C, formula.x, file.name)\n'
    expect(resolveBases([{ path: 'A.base', text }], NOTES).groups[0].formulaKeys).toEqual(['A', 'B', 'C'])
  })

  it('muitas chaves em fórmulas e filtros de visão: tempo linear', () => {
    const ids = (p: string) => Array.from({ length: 30_000 }, (_, i) => `${p}${i}`).join(' + ')
    const text = GAMES + `formulas:\n  f: '${ids('f')}'\n` +
      `views:\n  - type: table\n    filters: '${ids('v')}'\n  - type: table\n    filters: '${ids('w')}'\n`
    const t0 = performance.now()
    const g = resolveBases([{ path: 'A.base', text }], NOTES).groups[0]
    expect(performance.now() - t0).toBeLessThan(3000)
    expect(g.formulaKeys).toHaveLength(30_000)
    expect(g.viewFilterKeys).toHaveLength(60_000)
  })

  it('`not` do .base é NOR', () => {
    const text = 'filters:\n  not:\n    - file.inFolder("Games")\n    - file.inFolder("Other")\n'
    expect(resolveBases([{ path: 'A.base', text }], [...NOTES, note('Loose')]).groups[0].notes).toEqual(['Loose'])
  })
})

describe('summarizeBases', () => {
  it('chaves do grupo juntas em NFC sem caixa, em ordem pt-BR; motivo só na não suportada', () => {
    const set = resolveBases(
      [
        { path: 'A.base', text: GAMES + 'formulas:\n  f: B\n' },
        { path: 'B.base', text: 'filters: x > 1\n' },
      ],
      NOTES,
    )
    const rows = new Map([
      ['Games/Alpha', [{ key: 'status' }, { key: 'Situação' }]],
      ['Games/Beta', [{ key: 'Status' }, { key: 'situação' }, { key: 'genres' }]],
    ])
    expect(summarizeBases(set, p => rows.get(p))).toEqual([
      {
        path: 'A.base',
        supported: true,
        noteCount: 2,
        keys: ['genres', 'Situação', 'status'],
        filterKeys: [],
        viewFilterKeys: [],
        formulaKeys: ['B'],
      },
      {
        path: 'B.base',
        supported: false,
        reason: expect.stringMatching(/>/),
        noteCount: 0,
        keys: [],
        filterKeys: ['x'],
        viewFilterKeys: [],
        formulaKeys: [],
      },
    ])
  })

  it('muitas notas e chaves: tempo linear', () => {
    const notes = Array.from({ length: 1000 }, (_, i) => note(`Games/N${i}`))
    const set = resolveBases([{ path: 'A.base', text: GAMES }], notes)
    const rowsOf = (p: string) => {
      const i = Number(p.slice('Games/N'.length))
      return Array.from({ length: 20 }, (_, j) => ({ key: `k${(i * 20 + j) % 1000}` }))
    }
    const t0 = performance.now()
    const [s] = summarizeBases(set, rowsOf)
    expect(performance.now() - t0).toBeLessThan(1000)
    expect(s.keys).toHaveLength(1000)
  })

  it('as chaves de uma página sem linhas não somam nada', () => {
    const set = resolveBases([{ path: 'A.base', text: GAMES }], NOTES)
    expect(summarizeBases(set, () => undefined)[0]).toMatchObject({ noteCount: 2, keys: [] })
  })
})
