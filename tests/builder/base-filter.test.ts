import { describe, it, expect } from 'vitest'
import {
  evalBaseFilter,
  filterKeys,
  looseKeys,
  MAX_FILTER_DEPTH,
  parseBaseFilter,
  type BaseFilter,
  type BaseNote,
} from '../../builder/base-filter'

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

function parsed(raw: unknown): BaseFilter {
  const r = parseBaseFilter(raw)
  if (!r.ok) throw new Error(`recusado: ${r.reason}`)
  return r.filter
}

function run(raw: unknown, n: BaseNote): boolean | null {
  return evalBaseFilter(parsed(raw), n)
}

function reason(raw: unknown): string {
  const r = parseBaseFilter(raw)
  if (r.ok) throw new Error('aceito, mas devia ser recusado')
  return r.reason
}

describe('file.inFolder', () => {
  it('pasta X ou subpasta, sem diferenciar caixa', () => {
    const f = 'file.inFolder("Games")'
    expect(run(f, note('Games/Alpha'))).toBe(true)
    expect(run(f, note('games/Sub/Beta'))).toBe(true)
    expect(run(f, note('GamesOld/Gamma'))).toBe(false)
    expect(run(f, note('Delta'))).toBe(false)
  })

  it('apara as barras das pontas', () => {
    expect(run('file.inFolder("/Games/")', note('Games/Alpha'))).toBe(true)
  })

  it('pasta em NFD casa a nota em NFC', () => {
    expect(run('file.inFolder("Ação")', note('Ação/Jogo'))).toBe(true)
  })
})

describe('file.ext, file.name, file.folder', () => {
  it('file.ext == / !=', () => {
    expect(run('file.ext == "md"', note('A'))).toBe(true)
    expect(run('file.ext != "md"', note('A'))).toBe(false)
  })

  it('file.name == "X" casa X e X.md', () => {
    expect(run('file.name == "Alpha"', note('Games/Alpha'))).toBe(true)
    expect(run('file.name == "Alpha.md"', note('Games/Alpha'))).toBe(true)
    expect(run('file.name == "Beta"', note('Games/Alpha'))).toBe(false)
    expect(run('file.name != "Alpha"', note('Games/Alpha'))).toBe(false)
    expect(run('file.name != "Beta.md"', note('Games/Alpha'))).toBe(true)
  })

  it('file.folder == / != / startsWith / endsWith / contains', () => {
    const n = note('Games/Indie/Alpha')
    expect(run('file.folder == "Games/Indie"', n)).toBe(true)
    expect(run('file.folder != "Games/Indie"', n)).toBe(false)
    expect(run('file.folder.startsWith("Games")', n)).toBe(true)
    expect(run('file.folder.endsWith("Indie")', n)).toBe(true)
    expect(run('file.folder.contains("es/In")', n)).toBe(true)
    expect(run('file.folder.contains("RPG")', n)).toBe(false)
  })

  it('a pasta da raiz é "/"', () => {
    expect(run('file.folder == "/"', note('Alpha'))).toBe(true)
  })
})

describe('presença de chave', () => {
  it('chave, note.chave e note["chave"]', () => {
    const n = note('A', { status: 'done' })
    expect(run('status', n)).toBe(true)
    expect(run('note.status', n)).toBe(true)
    expect(run('note["status"]', n)).toBe(true)
    expect(run('rating', n)).toBe(false)
  })

  it('note["Nome com espaço"], com aspas simples e duplas', () => {
    const n = note('A', { 'Nome com espaço': 'x' })
    expect(run('note["Nome com espaço"]', n)).toBe(true)
    expect(run("note['Nome com espaço']", n)).toBe(true)
  })

  it('false, 0, "", [], null e ausente dão false', () => {
    for (const v of [false, 0, '', [], null]) expect(run('x', note('A', { x: v }))).toBe(false)
    expect(run('x', note('A'))).toBe(false)
    for (const v of [true, 1, 'a', ['a'], { a: 1 }]) expect(run('x', note('A', { x: v }))).toBe(true)
  })

  it('a chave casa em NFC, exata e depois sem caixa', () => {
    expect(run('note["Situação"]', note('A', { 'Situação': 'x' }))).toBe(true)
    expect(run('Status', note('A', { status: 'x' }))).toBe(true)
    expect(run('status', note('A', { status: '', Status: 'x' }))).toBe(false)
  })
})

describe('igualdade com escalar', () => {
  it('texto, número e true/false', () => {
    const n = note('A', { status: 'done', rating: 4, owned: true })
    expect(run('status == "done"', n)).toBe(true)
    expect(run("status == 'todo'", n)).toBe(false)
    expect(run('status != "todo"', n)).toBe(true)
    expect(run('rating == 4', n)).toBe(true)
    expect(run('rating != 4', n)).toBe(false)
    expect(run('owned == true', n)).toBe(true)
    expect(run('owned == false', n)).toBe(false)
  })

  it('número negativo e decimal', () => {
    expect(run('x == -1.5', note('A', { x: -1.5 }))).toBe(true)
  })

  it('texto compara em NFC', () => {
    expect(run('genre == "Ação"', note('A', { genre: 'Ação' }))).toBe(true)
  })

  it('ausente: == dá false e != dá true', () => {
    expect(run('status == "done"', note('A'))).toBe(false)
    expect(run('status != "done"', note('A'))).toBe(true)
  })

  it('lista comparada com escalar é indefinido', () => {
    expect(run('genres == "RPG"', note('A', { genres: ['RPG'] }))).toBeNull()
  })

  it('tipos diferentes são indefinidos', () => {
    expect(run('rating == "4"', note('A', { rating: 4 }))).toBeNull()
    expect(run('status == 1', note('A', { status: 'done' }))).toBeNull()
  })
})

describe('chave.contains', () => {
  it('texto: contém', () => {
    expect(run('title.contains("ell")', note('A', { title: 'Hello' }))).toBe(true)
    expect(run('title.contains("xyz")', note('A', { title: 'Hello' }))).toBe(false)
  })

  it('lista: tem o item exato', () => {
    const n = note('A', { genres: ['RPG', 'Indie'] })
    expect(run('genres.contains("RPG")', n)).toBe(true)
    expect(run('genres.contains("RP")', n)).toBe(false)
  })

  it('ausente dá false; número dá indefinido', () => {
    expect(run('genres.contains("RPG")', note('A'))).toBe(false)
    expect(run('rating.contains("4")', note('A', { rating: 4 }))).toBeNull()
  })
})

describe('negação e lógica de três valores', () => {
  it('!expressão', () => {
    expect(run('!status', note('A'))).toBe(true)
    expect(run('!file.inFolder("Games")', note('Games/A'))).toBe(false)
    expect(run('!(status == "done")', note('A', { status: 'done' }))).toBe(false)
    expect(run('!genres.contains("RPG")', note('A', { genres: ['RPG'] }))).toBe(false)
    expect(run('!!status', note('A', { status: 'x' }))).toBe(true)
  })

  it('not: com duas cláusulas é NOR', () => {
    const f = { not: ['status == "done"', 'file.inFolder("Archive")'] }
    expect(run(f, note('A', { status: 'todo' }))).toBe(true)
    expect(run(f, note('A', { status: 'done' }))).toBe(false)
    expect(run(f, note('Archive/A', { status: 'todo' }))).toBe(false)
  })

  it('and com um falso e um indefinido dá false', () => {
    const f = { and: ['file.inFolder("Games")', 'genres == "RPG"'] }
    expect(run(f, note('Other/A', { genres: ['RPG'] }))).toBe(false)
    expect(run(f, note('Games/A', { genres: ['RPG'] }))).toBeNull()
  })

  it('or com um verdadeiro e um indefinido dá true', () => {
    const f = { or: ['genres == "RPG"', 'file.inFolder("Games")'] }
    expect(run(f, note('Games/A', { genres: ['RPG'] }))).toBe(true)
    expect(run(f, note('Other/A', { genres: ['RPG'] }))).toBeNull()
  })

  it('not de indefinido dá indefinido', () => {
    expect(run({ not: ['genres == "RPG"'] }, note('A', { genres: ['RPG'] }))).toBeNull()
    expect(run('!(genres == "RPG")', note('A', { genres: ['RPG'] }))).toBeNull()
  })

  it('aninhado', () => {
    const f = { and: ['file.inFolder("Games")', { or: ['status == "done"', { not: ['rating'] }] }] }
    expect(run(f, note('Games/A', { status: 'done', rating: 3 }))).toBe(true)
    expect(run(f, note('Games/A', { status: 'todo', rating: 3 }))).toBe(false)
    expect(run(f, note('Games/A', { status: 'todo' }))).toBe(true)
  })
})

describe('recusas, com motivo', () => {
  it('filtro ausente', () => {
    expect(reason(undefined)).toBe('sem filtro global')
    expect(reason(null)).toBe('sem filtro global')
  })

  it('! colado numa comparação sem parênteses: no Obsidian o ! liga antes do ==', () => {
    expect(reason('!status == "done"')).toMatch(/!/)
    expect(reason('!file.name == "A"')).toMatch(/!/)
    expect(reason('!!status != "x"')).toMatch(/!/)
    expect(reason({ and: ['file.inFolder("Games")', '!status == "done"'] })).toMatch(/!/)
  })

  it('método que o app não entende', () => {
    expect(reason('file.hasTag("x")')).toMatch(/file\.hasTag/)
    expect(reason('status.startsWith("a")')).toMatch(/startsWith/)
  })

  it('operador que o app não entende', () => {
    expect(reason('a > 1')).toMatch(/>/)
    expect(reason('a == 1 && b')).toMatch(/&&/)
  })

  it('fórmula e this', () => {
    expect(reason('formula.x')).toMatch(/formula/)
    expect(reason('this.status == "x"')).toMatch(/this/)
  })

  it('texto solto', () => {
    expect(reason('status done')).toBeTruthy()
    expect(reason('ver as notas de RPG')).toBeTruthy()
  })

  it('objeto com duas chaves', () => {
    expect(reason({ and: ['a'], or: ['b'] })).toMatch(/uma chave/)
  })

  it('outras formas', () => {
    expect(reason({ xor: ['a'] })).toBeTruthy()
    expect(reason({ and: [] })).toBeTruthy()
    expect(reason({ and: 'a' })).toBeTruthy()
    expect(reason({ and: [5] })).toBeTruthy()
    expect(reason(5)).toBeTruthy()
    expect(reason(['a'])).toBeTruthy()
    expect(reason('')).toBeTruthy()
    expect(reason('"x" == status')).toBeTruthy()
    expect(reason('status == null')).toBeTruthy()
    expect(reason('status == "a" == "b"')).toBeTruthy()
    expect(reason('status == "sem fim')).toBeTruthy()
    expect(reason('status == "a\\qb"')).toBeTruthy()
    expect(reason('note.a.b')).toBeTruthy()
    expect(reason('file')).toBeTruthy()
    expect(reason('file.ext')).toBeTruthy()
    expect(reason('if(a)')).toBeTruthy()
    expect(reason('(status')).toBeTruthy()
    expect(reason('title.contains(5)')).toBeTruthy()
  })

  it('aninhamento fundo demais é recusado, sem estourar a pilha', () => {
    expect(reason('!'.repeat(100_000) + 'a')).toMatch(/aninhamento/)
    expect(reason('('.repeat(100_000) + 'a' + ')'.repeat(100_000))).toMatch(/aninhamento/)
    let deep: unknown = 'a'
    for (let i = 0; i < 100_000; i++) deep = { and: [deep] }
    expect(reason(deep)).toMatch(/aninhamento/)
    expect(parseBaseFilter('!'.repeat(MAX_FILTER_DEPTH) + 'a').ok).toBe(true)
  })

  it('motivo em uma recusa aninhada', () => {
    expect(reason({ and: ['file.inFolder("A")', { or: ['file.hasTag("x")'] }] })).toMatch(/file\.hasTag/)
  })

  it('__proto__ é uma chave comum', () => {
    expect(reason(JSON.parse('{"__proto__": ["a"]}'))).toMatch(/__proto__/)
    expect(run('note["__proto__"]', note('A'))).toBe(false)
  })
})

describe('escapes de string', () => {
  it('aceita \\" \\\' \\\\ \\n \\t \\r', () => {
    expect(run('t == "a\\"b"', note('A', { t: 'a"b' }))).toBe(true)
    expect(run("t == 'a\\'b'", note('A', { t: "a'b" }))).toBe(true)
    expect(run('t == "a\\\\b"', note('A', { t: 'a\\b' }))).toBe(true)
  })
})

describe('filterKeys', () => {
  it('as chaves que o filtro lê, uma vez cada, na ordem em que aparecem', () => {
    const f = parsed({
      and: ['file.inFolder("Games")', 'status == "done"', { or: ['note["Nome com espaço"]', 'genres.contains("x")', 'status'] }],
    })
    expect(filterKeys(f)).toEqual(['status', 'Nome com espaço', 'genres'])
  })
})

describe('looseKeys', () => {
  it('fórmula: note["A"] + B dá A e B', () => {
    expect(looseKeys('note["A"] + B')).toEqual(['A', 'B'])
  })

  it('ignora file, formula, this, métodos, funções e literais', () => {
    expect(looseKeys('if(file.name == "x", formula.y, this.z) + note.Q + R.contains("s") + true')).toEqual(['Q', 'R'])
  })

  it('percorre listas e objetos de filtro, e nunca lança', () => {
    expect(looseKeys({ and: ['a > 1', { or: ['b.contains("x")'] }], not: ['c'] })).toEqual(['a', 'b', 'c'])
    expect(looseKeys('a @ "sem fim')).toEqual(['a'])
    expect(looseKeys(42)).toEqual([])
    expect(looseKeys(null)).toEqual([])
  })

  it('muitos nomes distintos: tempo linear', () => {
    const src = Array.from({ length: 50_000 }, (_, i) => `k${i}`).join(' + ')
    const t0 = performance.now()
    const keys = looseKeys(src)
    expect(performance.now() - t0).toBeLessThan(2000)
    expect(keys).toHaveLength(50_000)
  })
})

describe('looseKeys com objeto repetido ou circular', () => {
  it('visita cada objeto uma vez: termina e lê as chaves', () => {
    const list: unknown[] = ['note.alpha']
    list.push(list, list, list)
    const shared = { f: 'beta + 1' }
    expect(looseKeys([list, shared, shared, { g: list }])).toEqual(['alpha', 'beta'])
  }, 5000)
})
