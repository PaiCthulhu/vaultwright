import { describe, it, expect } from 'vitest'
import { editFrontmatterValue, readFrontmatterData, yamlString } from '@/lib/frontmatter-edit'
import {
  duplicateFrontmatterKey,
  formatKey,
  insertFrontmatterKey,
  insertionAfter,
  putKeyBlock,
  readKeyBlock,
  readKeyLead,
  removeFrontmatterKey,
  renameFrontmatterKey,
  reorderFrontmatterKeys,
} from '@/lib/frontmatter-structure'
import { findKey } from '@/lib/nfc'
import type { PropertyType, PropertyValue } from '@/builder/types'

// ─── Auxiliares ───────────────────────────────────────────────────────────────

const BOM = String.fromCharCode(0xfeff)
const NFD = 'ação' // "ação" com o cedilha e o til decompostos

function insert(text: string, key: string, type: PropertyType, value: PropertyValue, after: string | null): string {
  const r = insertFrontmatterKey(text, key, { type, value }, after)
  if (!r.ok) throw new Error(`recusou: ${r.reason}`)
  return r.text
}

function dataOf(text: string): Record<string, unknown> {
  const r = readFrontmatterData(text)
  if (!r.ok) throw new Error(`ilegível: ${r.reason}`)
  return r.data
}

// A ordem em que o JS lista as chaves de um objeto montado nesta ordem (chave que parece
// índice de array vem antes): é a ordem que a releitura do YAML tem de dar.
const jsOrder = (keys: string[]): string[] => Object.keys(Object.fromEntries(keys.map((k) => [k, 0])))

const expectedValue = (type: PropertyType, value: PropertyValue): unknown =>
  type === 'date' ? new Date(`${value as string}T00:00:00.000Z`) : value

const LINES = /[^\n]*\n|[^\n]+$/g

// Os deslocamentos de começo de linha de `text`, depois do BOM.
function lineStarts(text: string): number[] {
  const out: number[] = []
  let at = text.startsWith(BOM) ? 1 : 0
  for (const line of text.slice(at).match(LINES) ?? []) {
    out.push(at)
    at += line.length
  }
  out.push(at)
  return out
}

// ─── formatKey ────────────────────────────────────────────────────────────────

describe('formatKey', () => {
  it('deixa simples a chave que o YAML lê igual', () => {
    for (const key of ['status', 'gênero', 'my key', "it's", 'a-b_c', '__proto__', '⭐ nota', NFD, 'x.y', 'a/b']) {
      expect(formatKey(key), key).toBe(key)
    }
  })

  it('põe entre aspas a chave que o YAML leria diferente ou não leria', () => {
    const quoted = [
      'Nota: final', '# x', '- a', 'true', 'false', 'null', '~', '123', '1.5', '0x1F', '.inf',
      '2024-01-02', '[x]', '{x}', 'a, b', '<<', '&a', '*a', '!a', '|', '>', '%x', '@x', '`x`',
      '"x"', "'x'", '?', ':', ' a', 'a ', 'a\tb', 'a#b', 'a # b', '', 'Yes', 'a:b',
      'a\u0085b', 'a\u2028b', '\uFEFFa', 'a\u0007b',
    ]
    for (const key of quoted) expect(formatKey(key), JSON.stringify(key)).toBe(yamlString(key))
  })

  it('toda chave formatada é lida de volta igual', () => {
    for (const key of ['status', 'Nota: final', '# x', '- a', 'true', '123', '[x]', '__proto__', '⭐', NFD, '<<', 'a\u2028b', '']) {
      const data = dataOf(`---\n${formatKey(key)}: 1\n---\n`)
      expect(Object.keys(data), JSON.stringify(key)).toEqual([key])
    }
  })
})

// ─── insertionAfter ───────────────────────────────────────────────────────────

describe('insertionAfter', () => {
  it('fica depois da chave anterior da order que a nota tem, na grafia da nota', () => {
    expect(insertionAfter(['a', 'b', 'c'], ['x', 'A', 'y'], 'c')).toBe('A')
    expect(insertionAfter(['a', 'b', 'c'], ['b', 'a'], 'c')).toBe('b')
  })

  it('vai para o começo quando nenhuma chave anterior da order está na nota', () => {
    expect(insertionAfter(['a', 'b'], ['x', 'b'], 'a')).toBeNull()
    expect(insertionAfter(['a', 'b'], ['x'], 'b')).toBeNull()
  })

  it('chave fora da order vai para o fim', () => {
    expect(insertionAfter(['a'], ['x', 'y'], 'z')).toBe('y')
    expect(insertionAfter([], [], 'z')).toBeNull()
  })

  it('acha a chave na order em outra grafia', () => {
    expect(insertionAfter(['a', 'Status'], ['a'], 'status')).toBe('a')
  })
})

// ─── insertFrontmatterKey: casos fixos ────────────────────────────────────────

describe('insertFrontmatterKey: nota sem frontmatter', () => {
  it('cria o bloco antes do corpo', () => {
    expect(insert('Corpo\n', 'status', 'text', 'x', null)).toBe('---\nstatus: "x"\n---\nCorpo\n')
  })

  it('usa o CRLF do arquivo', () => {
    expect(insert('Corpo\r\nmais\r\n', 'status', 'text', 'x', null)).toBe('---\r\nstatus: "x"\r\n---\r\nCorpo\r\nmais\r\n')
  })

  it('mantém o BOM no começo', () => {
    expect(insert(`${BOM}Corpo`, 'status', 'text', 'x', 'outra')).toBe(`${BOM}---\nstatus: "x"\n---\nCorpo`)
  })

  it('arquivo vazio', () => {
    expect(insert('', 'k', 'number', 3, null)).toBe('---\nk: 3\n---\n')
  })

  it('corpo começando com uma régua de quatro traços', () => {
    const out = insert('----\nx\n', 'status', 'text', 'x', null)
    expect(out).toBe('---\nstatus: "x"\n---\n----\nx\n')
    expect(dataOf(out)).toEqual({ status: 'x' })
  })

  it('lista vazia e valor vazio', () => {
    expect(insert('C', 'tags', 'tags', [], null)).toBe('---\ntags: []\n---\nC')
    expect(insert('C', 'k', 'text', null, null)).toBe('---\nk:\n---\nC')
    expect(insert('C', 'k', 'multitext', ['a', 'b'], null)).toBe('---\nk:\n  - "a"\n  - "b"\n---\nC')
  })
})

describe('insertFrontmatterKey: nota com frontmatter', () => {
  it('frontmatter vazio', () => {
    expect(insert('---\n---\n', 'status', 'text', 'x', null)).toBe('---\nstatus: "x"\n---\n')
    expect(insert('---\n---\nCorpo', 'status', 'text', 'x', 'nada')).toBe('---\nstatus: "x"\n---\nCorpo')
  })

  it('BOM e CRLF', () => {
    expect(insert(`${BOM}---\r\na: 1\r\n---\r\nCorpo`, 'k', 'checkbox', true, 'a')).toBe(
      `${BOM}---\r\na: 1\r\nk: true\r\n---\r\nCorpo`,
    )
  })

  it('corpo começando com ---', () => {
    expect(insert('---\na: 1\n---\n---\nCorpo', 'k', 'text', 'x', 'a')).toBe('---\na: 1\nk: "x"\n---\n---\nCorpo')
  })

  it('corpo vazio e fechamento sem quebra', () => {
    expect(insert('---\na: 1\n---\n', 'k', 'text', 'x', 'a')).toBe('---\na: 1\nk: "x"\n---\n')
    expect(insert('---\na: 1\n---', 'k', 'text', 'x', 'a')).toBe('---\na: 1\nk: "x"\n---')
  })

  it('no começo: antes da primeira chave, depois dos comentários do topo', () => {
    expect(insert('---\n# topo\na: 1\n---\n', 'k', 'date', '2024-02-03', null)).toBe('---\n# topo\nk: 2024-02-03\na: 1\n---\n')
  })

  it('no meio, depois da chave `after`', () => {
    const out = insert('---\na: 1\nb: 2\nc: 3\n---\nC', 'k', 'text', 'x', 'b')
    expect(out).toBe('---\na: 1\nb: 2\nk: "x"\nc: 3\n---\nC')
    expect(Object.keys(dataOf(out))).toEqual(['a', 'b', 'k', 'c'])
  })

  it('`after` inexistente vai para o fim', () => {
    expect(insert('---\na: 1\nb: 2\n---\nC', 'k', 'text', 'x', 'zzz')).toBe('---\na: 1\nb: 2\nk: "x"\n---\nC')
  })

  it('depois de uma lista', () => {
    expect(insert('---\na: 1\nb:\n  - x\n  - y\n---\nC', 'k', 'number', 2, 'b')).toBe('---\na: 1\nb:\n  - x\n  - y\nk: 2\n---\nC')
  })

  it('depois de um valor em várias linhas', () => {
    const text = '---\na: "linha\n  continua"\nb: 2\n---\nC'
    expect(insert(text, 'k', 'text', 'x', 'a')).toBe('---\na: "linha\n  continua"\nk: "x"\nb: 2\n---\nC')
  })

  it('brancas e comentários do fim do bloco ficam depois da chave nova', () => {
    const text = '---\na: 1\n\n# sobre b\nb: 2\n---\n'
    expect(insert(text, 'k', 'text', 'x', 'a')).toBe('---\na: 1\nk: "x"\n\n# sobre b\nb: 2\n---\n')
  })

  it('bloco |+: a branca é do valor, a chave entra depois dela', () => {
    const text = '---\na: |+\n  x\n\nb: 1\n---\nC'
    const out = insert(text, 'k', 'text', 'y', 'a')
    expect(out).toBe('---\na: |+\n  x\n\nk: "y"\nb: 1\n---\nC')
    expect(dataOf(out)).toEqual({ a: 'x\n\n', k: 'y', b: 1 })
  })

  it('texto entre aspas aberto até um comentário de coluna 0', () => {
    const text = '---\na: "x\n# y"\nb: 1\n---\n'
    const out = insert(text, 'k', 'text', 'z', 'a')
    expect(dataOf(out)).toEqual({ a: 'x # y', k: 'z', b: 1 })
  })
})

describe('insertFrontmatterKey: nomes estranhos', () => {
  const NAMES = ['Nota: final', '# x', '- a', 'true', '123', '[x]', '__proto__', '⭐ nota', NFD, '<<', 'a\u2028b']

  for (const key of NAMES) {
    it(`grava ${JSON.stringify(key)} e as outras chaves não mudam`, () => {
      const text = '---\na: 1\nb: [x, y]\n---\nCorpo\n'
      const out = insert(text, key, 'text', 'v', 'a')
      const data = dataOf(out)
      expect(Object.keys(data)).toEqual(jsOrder(['a', key, 'b']))
      expect(data[key]).toBe('v')
      expect(data.a).toBe(1)
      expect(data.b).toEqual(['x', 'y'])
      expect(out.endsWith('---\nCorpo\n')).toBe(true)
      // a linha gravada é uma chave que a edição sabe reescrever
      const edited = editFrontmatterValue(out, key, { type: 'text', value: 'w' })
      expect(edited.ok).toBe(true)
      if (edited.ok) expect(dataOf(edited.text)[key]).toBe('w')
    })
  }
})

describe('insertFrontmatterKey: recusas', () => {
  const refused = (text: string, key: string, reason: string) =>
    expect(insertFrontmatterKey(text, key, { type: 'text', value: 'x' }, null)).toEqual({ ok: false, reason })

  it('chave que já existe, em qualquer caixa ou forma', () => {
    refused('---\nstatus: 1\n---\n', 'status', 'duplicate-key')
    refused('---\nStatus: 1\n---\n', 'status', 'duplicate-key')
    refused('---\nação: 1\n---\n', NFD, 'duplicate-key')
    refused(`---\n${NFD}: 1\n---\n`, 'AÇÃO', 'duplicate-key')
  })

  it('frontmatter em outro motor ou ilegível', () => {
    refused('---js\n{a: 1}\n---\n', 'k', 'unreadable')
    refused('---\na: [\n---\n', 'k', 'unreadable')
    refused('---\n- a\n---\n', 'k', 'not-a-map')
  })

  it('formas que o modelo de linhas não sabe', () => {
    refused('---\na: 1\n', 'k', 'unsupported')
    refused('---\na: &M {p: 1}\n<<: *M\n---\n', 'k', 'unsupported')
    refused('---\n? q\n---\n', 'k', 'unsupported')
  })

  it('lança quando o valor não tem a forma do tipo', () => {
    expect(() => insertFrontmatterKey('---\n---\n', 'k', { type: 'date', value: '2024-1-2' }, null)).toThrow(TypeError)
  })
})

// ─── Fuzz ─────────────────────────────────────────────────────────────────────

// Semente fixa: frontmatters sorteados de fragmentos comuns e hostis. Toda inserção tem de dar
// recusa ou um texto que é o original com as linhas da chave nova num começo de linha, no lugar
// pedido; as outras chaves lidas iguais, na mesma ordem, e o corpo byte a byte. Nunca lança.
describe('insertFrontmatterKey: fuzz determinístico', () => {
  it('recusa ou insere exato, sem lançar', () => {
    let seed = 54321
    const rnd = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n)
    }
    const FRAGS: ((k: string) => string)[] = [
      (k) => `${k}: v`, (k) => `${k}: "q: #x"`, (k) => `${k}: 'it''s'`, (k) => `${k}: [a, b]`,
      (k) => `${k}: {x: 1}`, (k) => `${k}:\n  - a\n  - b`, (k) => `${k}:\n- a\n- b`,
      (k) => `${k}: |\n  x\n  # y`, (k) => `${k}: >-\n  a\n  b`, (k) => `${k}: 1 # c`, (k) => `${k}:`,
      (k) => `${k}: 2024-01-02`, (k) => `${k}: &A 1`, (k) => `${k}: *A`, (k) => `${k}: "multi\n  line"`,
      (k) => `${k}:\n  n: 1\n  m: [1, 2]`, (k) => `${k}: !!str 5`, (k) => `${k}:\n  - a\n# c\n  - b`,
      (k) => `${k}: |+\n  x\n`, (k) => `${k}: x\n  continua`, (k) => `${k}: [x,\n  y]`,
      (k) => `${k}: "a\nzz: c"`, (k) => `${k}: "x\n# y"`, (k) => `${k}: 1\r`, (k) => `${k}: 'x\n\n  y'`,
      (k) => `${k}: |+\n  x\n\n# c`, (k) => `${k}: {"p":"v\n# z"}`, (k) => `${k}: x, &y`,
    ]
    const OTHER = ['# comentário', '', '   ', '  # indentado', '...', '? q', '  x: 1', '{z: 1}']
    const NAMES = ['a', '"b c"', "'d''e'", 'gênero', 'f  ', '1', '__proto__', 'g#h', 'Status']
    const NEW = ['novo', 'Nota: final', '# x', '- a', 'true', '123', '[x]', '__proto__', '⭐', NFD, 'status', 'GÊNERO']
    const decoded = new Map(NAMES.map((n) => [Object.keys(dataOf(`---\n${n}: 0\n---\n`))[0], n]))
    const EDITS: [PropertyType, PropertyValue][] = [
      ['text', 'novo'], ['text', null], ['number', 7], ['checkbox', false], ['date', '2020-05-06'],
      ['datetime', '2020-05-06T07:08'], ['multitext', ['x', 'y']], ['tags', []],
    ]

    let ok = 0
    let refused = 0
    let duplicates = 0
    for (let n = 0; n < 3000; n++) {
      const parts: string[] = []
      const starts = new Map<string, number>() // linha de começo do fragmento de cada chave escrita
      let lineCount = 1
      const count = rnd(6)
      for (let i = 0; i < count; i++) {
        let part: string
        if (rnd(3) === 0) part = OTHER[rnd(OTHER.length)]
        else {
          const name = NAMES[rnd(NAMES.length)]
          if (starts.has(name)) continue
          starts.set(name, lineCount)
          part = FRAGS[rnd(FRAGS.length)](name)
        }
        parts.push(part)
        lineCount += part.split('\n').length
      }
      const eol = rnd(2) ? '\n' : '\r\n'
      const tail = ['---', 'Corpo', '---', 'x: 1', ''].join(eol)
      const text = (rnd(5) === 0 ? BOM : '') + ['---', ...parts, ''].join('\n').replace(/\n/g, eol) + tail
      const before = readFrontmatterData(text)
      if (!before.ok) continue
      const keys = Object.keys(before.data)
      const key = NEW[rnd(NEW.length)]
      const pick = rnd(keys.length + 2)
      const after = pick === keys.length ? null : pick === keys.length + 1 ? 'inexistente' : keys[pick]
      const [type, value] = EDITS[rnd(EDITS.length)]
      const r = insertFrontmatterKey(text, key, { type, value }, after)
      if (!r.ok) {
        const dup = keys.some((k) => k.normalize('NFC').toLowerCase() === key.normalize('NFC').toLowerCase())
        if (dup) {
          expect(r.reason).toBe('duplicate-key')
          duplicates++
        } else refused++
        continue
      }
      ok++
      // o texto novo é o original com as linhas da chave num começo de linha
      const chunkLength = r.text.length - text.length
      const at = lineStarts(text).filter(
        (p) => text.slice(0, p) === r.text.slice(0, p) && text.slice(p) === r.text.slice(p + chunkLength),
      )
      expect(at.length, `${JSON.stringify(key)} em ${JSON.stringify(text)} deu ${JSON.stringify(r.text)}`).toBeGreaterThan(0)
      expect(r.text.endsWith(tail)).toBe(true)
      // a chave nova fica na posição pedida entre as linhas de chave
      const keyStarts = keys.map((k) => {
        const raw = decoded.get(k)
        expect(raw, `chave ${JSON.stringify(k)} não escrita em ${JSON.stringify(text)}`).toBeDefined()
        return starts.get(raw as string) as number
      })
      const sorted = [...keyStarts].sort((x, y) => x - y)
      const lineOf = (p: number) => lineStarts(text).indexOf(p)
      const before_ = sorted.filter((s) => s < lineOf(at[0])).length
      const wanted = after === null ? 0 : after === 'inexistente' ? keys.length : sorted.indexOf(keyStarts[pick]) + 1
      expect(before_, `posição de ${JSON.stringify(key)} depois de ${JSON.stringify(after)} em ${JSON.stringify(text)}`).toBe(wanted)
      // releitura: as outras chaves iguais e na mesma ordem, a nova com o valor
      const reread = dataOf(r.text)
      const fileOrder = sorted.map((s) => keys[keyStarts.indexOf(s)])
      fileOrder.splice(wanted, 0, key)
      expect(Object.keys(reread)).toEqual(jsOrder(fileOrder))
      for (const k of keys) expect(reread[k]).toEqual(before.data[k])
      expect(reread[key]).toEqual(expectedValue(type, value))
    }
    expect(ok).toBeGreaterThan(800)
    expect(refused).toBeGreaterThan(200)
    expect(duplicates).toBeGreaterThan(50)
  })
})

// ─── Renomear, remover e duplicar ─────────────────────────────────────────────

function done(r: ReturnType<typeof renameFrontmatterKey>): string {
  if (!r.ok) throw new Error(`recusou: ${r.reason}`)
  return r.text
}

const STRANGE = ['Nota: final', '# x', '- a', 'true', '123', '[x]', '__proto__', '⭐ nota', NFD, '<<', 'a b', 'k (cópia)']

describe('renameFrontmatterKey', () => {
  it('troca só o texto da chave; valor, comentário e posição ficam', () => {
    const text = '---\na: 1\nstatus: x # c\nb: 2\n---\nCorpo\n'
    expect(done(renameFrontmatterKey(text, 'status', 'Estado'))).toBe('---\na: 1\nEstado: x # c\nb: 2\n---\nCorpo\n')
  })

  it('só a caixa', () => {
    expect(done(renameFrontmatterKey('---\nstatus: x\n---\n', 'status', 'Status'))).toBe('---\nStatus: x\n---\n')
  })

  it('só a forma Unicode', () => {
    const out = done(renameFrontmatterKey(`---\n${NFD}: x\n---\n`, NFD, NFD.normalize('NFC')))
    expect(Object.keys(dataOf(out))).toEqual([NFD.normalize('NFC')])
  })

  it('mesmo nome não muda nada', () => {
    const text = '---\nstatus: x\n---\n'
    expect(done(renameFrontmatterKey(text, 'status', 'status'))).toBe(text)
  })

  it('chave entre aspas no arquivo e valor em várias linhas', () => {
    const text = '---\n"a b" :\n  - x\n  - y\nz: 1\n---\n'
    expect(done(renameFrontmatterKey(text, 'a b', 'c'))).toBe('---\nc:\n  - x\n  - y\nz: 1\n---\n')
  })

  it('BOM e CRLF ficam', () => {
    const text = `${BOM}---\r\na: 1\r\nb: 2\r\n---\r\nCorpo\r\n`
    expect(done(renameFrontmatterKey(text, 'a', 'Novo'))).toBe(`${BOM}---\r\nNovo: 1\r\nb: 2\r\n---\r\nCorpo\r\n`)
  })

  it('valor com âncora usada fora continua valendo', () => {
    const out = done(renameFrontmatterKey('---\nk: &A 1\nm: *A\n---\n', 'k', 'j'))
    expect(out).toBe('---\nj: &A 1\nm: *A\n---\n')
    expect(dataOf(out)).toEqual({ j: 1, m: 1 })
  })

  for (const to of STRANGE) {
    it(`renomeia para ${JSON.stringify(to)}: o YAML lê igual e as outras linhas não mudam`, () => {
      const text = '---\n# topo\nantes: 1\nk: [a, b]\ndepois: 2\n---\nCorpo\n'
      const out = done(renameFrontmatterKey(text, 'k', to))
      const before = text.split('\n')
      const after = out.split('\n')
      expect(after.length).toBe(before.length)
      expect(after.filter((line, i) => line !== before[i]).length).toBe(1)
      const data = dataOf(out)
      expect(Object.keys(data)).toEqual(jsOrder(['antes', to, 'depois']))
      expect(data[to]).toEqual(['a', 'b'])
    })
  }

  it('recusas', () => {
    expect(renameFrontmatterKey('---\na: 1\n---\n', 'b', 'c')).toEqual({ ok: false, reason: 'missing-key' })
    expect(renameFrontmatterKey('---\nA: 1\n---\n', 'a', 'c')).toEqual({ ok: false, reason: 'missing-key' })
    expect(renameFrontmatterKey('---\na: 1\nB: 2\n---\n', 'a', 'b')).toEqual({ ok: false, reason: 'duplicate-key' })
    expect(renameFrontmatterKey(`---\na: 1\n${NFD}: 2\n---\n`, 'a', 'AÇÃO')).toEqual({ ok: false, reason: 'duplicate-key' })
    expect(renameFrontmatterKey('Corpo\n', 'a', 'b')).toEqual({ ok: false, reason: 'no-frontmatter' })
    expect(renameFrontmatterKey('---js\n{a: 1}\n---\n', 'a', 'b')).toEqual({ ok: false, reason: 'unreadable' })
    expect(renameFrontmatterKey('---\n<<: {x: 1}\na: 1\n---\n', 'a', 'b')).toMatchObject({ ok: false })
  })
})

describe('removeFrontmatterKey', () => {
  it('remove o bloco e mais nada', () => {
    const text = '---\na: 1\nk:\n  - x\n  - y # c\nb: 2\n---\nCorpo\n'
    expect(done(removeFrontmatterKey(text, 'k'))).toBe('---\na: 1\nb: 2\n---\nCorpo\n')
  })

  it('a única chave deixa ---\\n---\\n', () => {
    expect(done(removeFrontmatterKey('---\nk: 1\n---\nCorpo\n', 'k'))).toBe('---\n---\nCorpo\n')
    expect(done(removeFrontmatterKey(`${BOM}---\r\nk: 1\r\n---\r\nCorpo`, 'k'))).toBe(`${BOM}---\r\n---\r\nCorpo`)
    expect(dataOf('---\n---\nCorpo\n')).toEqual({})
  })

  it('as brancas e os comentários de coluna 0 do fim do bloco ficam', () => {
    expect(done(removeFrontmatterKey('---\na: 1\n\n# c\nb: 2\n---\n', 'a'))).toBe('---\n\n# c\nb: 2\n---\n')
  })

  it('bloco |+ e valor dobrado', () => {
    expect(dataOf(done(removeFrontmatterKey('---\nk: |+\n  x\n\nb: 2\n---\n', 'k')))).toEqual({ b: 2 })
    expect(done(removeFrontmatterKey('---\nk: >-\n  a\n  b\nb: 2\n---\n', 'k'))).toBe('---\nb: 2\n---\n')
  })

  it('depois de um |+, o comentário de coluna 0 do fim fica (saem só as brancas antes dele)', () => {
    const text = '---\nx: |+\n  foo\na: 1\n\n# comentario\n\n# outro\nb: 2\n---\nbody'
    const out = done(removeFrontmatterKey(text, 'a'))
    expect(out).toBe('---\nx: |+\n  foo\n# comentario\n\n# outro\nb: 2\n---\nbody')
    expect(dataOf(out)).toEqual({ x: 'foo\n', b: 2 })
    const crlf = text.replace(/\n/g, '\r\n')
    expect(done(removeFrontmatterKey(crlf, 'a'))).toBe('---\r\nx: |+\r\n  foo\r\n# comentario\r\n\r\n# outro\r\nb: 2\r\n---\r\nbody')
  })

  it('âncora definida no bloco e usada fora → anchor', () => {
    expect(removeFrontmatterKey('---\na: &A 1\nb: *A\n---\n', 'a')).toEqual({ ok: false, reason: 'anchor' })
  })

  it('alias no bloco também recusa (como na edição)', () => {
    expect(removeFrontmatterKey('---\na: &A 1\nb: *A\n---\n', 'b')).toEqual({ ok: false, reason: 'anchor' })
  })

  it('recusas', () => {
    expect(removeFrontmatterKey('---\na: 1\n---\n', 'b')).toEqual({ ok: false, reason: 'missing-key' })
    expect(removeFrontmatterKey('Corpo\n', 'a')).toEqual({ ok: false, reason: 'no-frontmatter' })
    expect(removeFrontmatterKey('---\na: "x\n# y"\nb: 1\n---\n', 'a')).toMatchObject({ ok: false })
  })
})

describe('duplicateFrontmatterKey', () => {
  it('copia o bloco logo depois, com o valor', () => {
    const text = '---\na: 1\nk: x # c\nb: 2\n---\nCorpo\n'
    expect(done(duplicateFrontmatterKey(text, 'k', 'k (cópia)'))).toBe('---\na: 1\nk: x # c\nk (cópia): x # c\nb: 2\n---\nCorpo\n')
  })

  it('lista, mapa aninhado e CRLF', () => {
    const text = '---\r\nk:\r\n  - x\r\n  - y\r\nm:\r\n  n: 1\r\n---\r\n'
    expect(done(duplicateFrontmatterKey(text, 'k', 'c'))).toBe('---\r\nk:\r\n  - x\r\n  - y\r\nc:\r\n  - x\r\n  - y\r\nm:\r\n  n: 1\r\n---\r\n')
    expect(dataOf(done(duplicateFrontmatterKey(text, 'm', 'c'))).c).toEqual({ n: 1 })
  })

  it('a cópia entra antes das brancas e dos comentários do fim do bloco', () => {
    expect(done(duplicateFrontmatterKey('---\nk: 1\n\n# c\nb: 2\n---\n', 'k', 'c'))).toBe('---\nk: 1\nc: 1\n\n# c\nb: 2\n---\n')
  })

  it('bloco |+: a branca é do valor e vai junto', () => {
    const data = dataOf(done(duplicateFrontmatterKey('---\nk: |+\n  x\n\nb: 2\n---\n', 'k', 'c')))
    expect(data.c).toBe(data.k)
    expect(Object.keys(data)).toEqual(['k', 'c', 'b'])
  })

  for (const copy of STRANGE) {
    it(`cópia ${JSON.stringify(copy)} é lida igual`, () => {
      const data = dataOf(done(duplicateFrontmatterKey('---\nk: [a, b]\nz: 1\n---\n', 'k', copy)))
      expect(Object.keys(data)).toEqual(jsOrder(['k', copy, 'z']))
      expect(data[copy]).toEqual(['a', 'b'])
    })
  }

  it('recusas', () => {
    expect(duplicateFrontmatterKey('---\na: 1\n---\n', 'b', 'c')).toEqual({ ok: false, reason: 'missing-key' })
    expect(duplicateFrontmatterKey('---\na: 1\nC: 2\n---\n', 'a', 'c')).toEqual({ ok: false, reason: 'duplicate-key' })
    expect(duplicateFrontmatterKey('---\na: &A 1\n---\n', 'a', 'c')).toEqual({ ok: false, reason: 'anchor' })
  })
})

describe('renomear, remover e duplicar: fuzz determinístico', () => {
  it('recusa ou muda exato, sem lançar', () => {
    let seed = 98765
    const rnd = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = seed
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n)
    }
    const FRAGS: ((k: string) => string)[] = [
      (k) => `${k}: v`, (k) => `${k}: "q: #x"`, (k) => `${k}: 'it''s'`, (k) => `${k}: [a, b]`,
      (k) => `${k}: {x: 1}`, (k) => `${k}:\n  - a\n  - b`, (k) => `${k}:\n- a\n- b`,
      (k) => `${k}: |\n  x\n  # y`, (k) => `${k}: >-\n  a\n  b`, (k) => `${k}: 1 # c`, (k) => `${k}:`,
      (k) => `${k}: 2024-01-02`, (k) => `${k}: &A 1`, (k) => `${k}: *A`, (k) => `${k}: "multi\n  line"`,
      (k) => `${k}:\n  n: 1\n  m: [1, 2]`, (k) => `${k}: !!str 5`, (k) => `${k}:\n  - a\n# c\n  - b`,
      (k) => `${k}: |+\n  x\n`, (k) => `${k}: x\n  continua`, (k) => `${k}: [x,\n  y]`,
      (k) => `${k}: "a\nzz: c"`, (k) => `${k}: "x\n# y"`, (k) => `${k}: 1\r`, (k) => `${k}: 'x\n\n  y'`,
      (k) => `${k}: |+\n  x\n\n# c`, (k) => `${k}: {"p":"v\n# z"}`, (k) => `${k}: x, &y`,
    ]
    const OTHER = ['# comentário', '', '   ', '  # indentado', '...', '? q', '  x: 1', '{z: 1}']
    const NAMES = ['a', '"b c"', "'d''e'", 'gênero', 'f  ', '1', '__proto__', 'g#h', 'Status']
    const NEW = ['novo', 'Nota: final', '# x', '- a', 'true', '123', '[x]', '__proto__', '⭐', NFD, 'status', 'GÊNERO', 'A', '7']
    const decoded = new Map(NAMES.map((n) => [Object.keys(dataOf(`---\n${n}: 0\n---\n`))[0], n]))
    const fold = (s: string) => s.normalize('NFC').toLowerCase()

    const counts = { rename: 0, remove: 0, duplicate: 0, refused: 0, duplicates: 0 }
    for (let n = 0; n < 3000; n++) {
      const parts: string[] = []
      const written: string[] = [] // nomes crus na ordem do arquivo
      const count = 1 + rnd(5)
      for (let i = 0; i < count; i++) {
        if (rnd(3) === 0) parts.push(OTHER[rnd(OTHER.length)])
        else {
          const name = NAMES[rnd(NAMES.length)]
          if (written.includes(name)) continue
          written.push(name)
          parts.push(FRAGS[rnd(FRAGS.length)](name))
        }
      }
      const eol = rnd(2) ? '\n' : '\r\n'
      const tail = ['---', 'Corpo', '---', 'x: 1', ''].join(eol)
      const text = (rnd(5) === 0 ? BOM : '') + ['---', ...parts, ''].join('\n').replace(/\n/g, eol) + tail
      const before = readFrontmatterData(text)
      if (!before.ok) continue
      const keys = Object.keys(before.data)
      // A ordem das chaves no arquivo (Object.keys põe as que parecem índice antes).
      const pick = rnd(keys.length + 1)
      const key = pick === keys.length ? 'inexistente' : keys[pick]
      const op = rnd(3)
      const name = NEW[rnd(NEW.length)]
      const r =
        op === 0 ? renameFrontmatterKey(text, key, name) : op === 1 ? removeFrontmatterKey(text, key) : duplicateFrontmatterKey(text, key, name)
      if (!r.ok) {
        if (key === 'inexistente') expect(r.reason).toBe('missing-key')
        else if (op !== 1 && keys.some((k) => (op === 0 ? k !== key : true) && fold(k) === fold(name))) {
          expect(r.reason).toBe('duplicate-key')
          counts.duplicates++
        } else counts.refused++
        continue
      }
      expect(key).not.toBe('inexistente')
      expect(r.text.endsWith(tail)).toBe(true)
      if (op === 0 && key === name) {
        // Mesmo nome: devolve o texto como está, sem nem ler o modelo de linhas.
        expect(r.text).toBe(text)
        continue
      }
      // Mudou: toda chave lida veio de uma linha de chave do fuzz (`? q` é recusado antes).
      const fileOrder = written.map((raw) => keys.find((k) => decoded.get(k) === raw)).filter((k): k is string => k !== undefined)
      expect(fileOrder.length, JSON.stringify(text)).toBe(keys.length)
      const reread = dataOf(r.text)
      const where = `${JSON.stringify(key)} → ${JSON.stringify(name)} (op ${op}) em ${JSON.stringify(text)} deu ${JSON.stringify(r.text)}`
      if (op === 0) {
        counts.rename++
        // Só a linha da chave muda.
        const a = text.split('\n')
        const b = r.text.split('\n')
        expect(b.length, where).toBe(a.length)
        expect(b.filter((line, i) => line !== a[i]).length, where).toBeLessThanOrEqual(1)
        expect(Object.keys(reread), where).toEqual(jsOrder(fileOrder.map((k) => (k === key ? name : k))))
        for (const k of keys) expect(reread[k === key ? name : k], where).toEqual(before.data[k])
      } else if (op === 1) {
        counts.remove++
        // O texto novo é o original sem um trecho de linhas inteiras.
        const cut = text.length - r.text.length
        const at = lineStarts(text).filter((p) => text.slice(0, p) === r.text.slice(0, p) && text.slice(p + cut) === r.text.slice(p))
        expect(at.length, where).toBeGreaterThan(0)
        expect(Object.keys(reread), where).toEqual(jsOrder(fileOrder.filter((k) => k !== key)))
        for (const k of keys) if (k !== key) expect(reread[k], where).toEqual(before.data[k])
      } else {
        counts.duplicate++
        // O texto novo é o original com um trecho de linhas inteiras a mais.
        const grow = r.text.length - text.length
        const at = lineStarts(text).filter((p) => text.slice(0, p) === r.text.slice(0, p) && text.slice(p) === r.text.slice(p + grow))
        expect(at.length, where).toBeGreaterThan(0)
        const expected = [...fileOrder]
        expected.splice(fileOrder.indexOf(key) + 1, 0, name)
        expect(Object.keys(reread), where).toEqual(jsOrder(expected))
        for (const k of keys) expect(reread[k], where).toEqual(before.data[k])
        expect(reread[name], where).toEqual(before.data[key])
      }
    }
    expect(counts.rename).toBeGreaterThan(200)
    expect(counts.remove).toBeGreaterThan(200)
    expect(counts.duplicate).toBeGreaterThan(200)
    expect(counts.refused).toBeGreaterThan(300)
    expect(counts.duplicates).toBeGreaterThan(30)
  })
})

// ─── Reordenar ────────────────────────────────────────────────────────────────

const noneHidden = (): boolean => false

function reorder(text: string, order: string[], isHidden: (k: string) => boolean = noneHidden): string {
  const r = reorderFrontmatterKeys(text, order, isHidden)
  if (!r.ok) throw new Error(`recusou: ${r.reason}`)
  return r.text
}

describe('reorderFrontmatterKeys', () => {
  it('as chaves visíveis seguem a order; as de fora dela vêm depois, na ordem do arquivo', () => {
    const text = '---\nx: 0\na: 1\ny: 2\nb: 3\n---\nCorpo\n'
    expect(reorder(text, ['b', 'a'])).toBe('---\nb: 3\na: 1\nx: 0\ny: 2\n---\nCorpo\n')
  })

  it('cada item da order casa com a chave pelo findKey (caixa e forma Unicode)', () => {
    const text = `---\nnome: N\n${NFD}: A\nstatus: s\n---\n`
    expect(reorder(text, ['STATUS', 'ação', 'ausente'])).toBe(`---\nstatus: s\n${NFD}: A\nnome: N\n---\n`)
  })

  it('a chave escondida fica na mesma posição; só as visíveis trocam de lugar entre si', () => {
    const text = '---\na: 1\ncover: c.png\nb: 2\nnote_type: x\nc: 3\n---\n'
    const hidden = (k: string) => k === 'cover' || k === 'note_type'
    expect(reorder(text, ['c', 'b', 'a', 'cover'], hidden)).toBe('---\nc: 3\ncover: c.png\nb: 2\nnote_type: x\na: 1\n---\n')
  })

  it('já na ordem: devolve o mesmo texto', () => {
    const text = '---\na: 1\n# fica\nb: 2\n---\nCorpo\n'
    const r = reorderFrontmatterKeys(text, ['a', 'b'], noneHidden)
    expect(r).toEqual({ ok: true, text })
    expect(reorderFrontmatterKeys(text, [], noneHidden)).toEqual({ ok: true, text })
  })

  it('o bloco inteiro muda de lugar: lista, bloco | e comentário recuado; o cabeçalho fica', () => {
    const text = [
      '---',
      '  # cabeçalho',
      'a:',
      '  - x',
      '  - y',
      'b: |',
      '  linha 1',
      '',
      '  linha 3',
      'c: 1 # fim de linha',
      '  # recuado de c',
      'd:',
      '- p',
      '- q',
      '---',
      'Corpo',
      '',
    ].join('\n')
    const out = reorder(text, ['d', 'c', 'b', 'a'])
    expect(out).toBe(
      [
        '---',
        '  # cabeçalho',
        'd:',
        '- p',
        '- q',
        'c: 1 # fim de linha',
        '  # recuado de c',
        'b: |',
        '  linha 1',
        '',
        '  linha 3',
        'a:',
        '  - x',
        '  - y',
        '---',
        'Corpo',
        '',
      ].join('\n'),
    )
    expect(dataOf(out)).toEqual(dataOf(text))
  })

  it('as linhas em branco do fim de um bloco vão junto com ele', () => {
    expect(reorder('---\na: 1\n\nb: 2\n---\n', ['b', 'a'])).toBe('---\nb: 2\na: 1\n\n---\n')
  })

  it('um |+ guarda as brancas do fim no valor, e elas vão junto', () => {
    const text = '---\na: 1\nb: |+\n  x\n\nc: 2\n---\n'
    const out = reorder(text, ['b', 'a', 'c'])
    expect(out).toBe('---\nb: |+\n  x\n\na: 1\nc: 2\n---\n')
    expect(dataOf(out)).toEqual(dataOf(text))
    // No fim do frontmatter as brancas do |+ não contam mais (o gray-matter as tira): o valor
    // mudaria, e a rede de segurança recusa.
    expect(reorderFrontmatterKeys(text, ['a', 'c', 'b'], noneHidden)).toEqual({ ok: false, reason: 'verify-failed' })
  })

  it('CRLF e BOM ficam; o corpo fica byte a byte', () => {
    const text = `${BOM}---\r\nb: "dois"\r\na: 1\r\n---\r\nCorpo\r\n---\r\nx: 1\r\n`
    expect(reorder(text, ['a', 'b'])).toBe(`${BOM}---\r\na: 1\r\nb: "dois"\r\n---\r\nCorpo\r\n---\r\nx: 1\r\n`)
  })

  it('comentário de coluna 0 no frontmatter: recusa (unsupported)', () => {
    expect(reorderFrontmatterKeys('---\na: 1\n# c\nb: 2\n---\n', ['b', 'a'], noneHidden)).toEqual({ ok: false, reason: 'unsupported' })
    expect(reorderFrontmatterKeys('---\n# topo\na: 1\nb: 2\n---\n', ['b', 'a'], noneHidden)).toEqual({ ok: false, reason: 'unsupported' })
  })

  it('âncora ou alias em algum bloco: recusa (anchor)', () => {
    expect(reorderFrontmatterKeys('---\na: &x 1\nb: *x\n---\n', ['b', 'a'], noneHidden)).toEqual({ ok: false, reason: 'anchor' })
  })

  it('formas que o modelo de linhas não lê: recusa', () => {
    const order = ['b', 'a']
    expect(reorderFrontmatterKeys('Sem frontmatter\n', order, noneHidden)).toEqual({ ok: false, reason: 'no-frontmatter' })
    expect(reorderFrontmatterKeys('---\na: [\n---\n', order, noneHidden)).toEqual({ ok: false, reason: 'unreadable' })
    expect(reorderFrontmatterKeys('---\na: 1\n<<: {b: 2}\n---\n', order, noneHidden).ok).toBe(false)
    expect(reorderFrontmatterKeys('---\na: 1\na: 2\n---\n', order, noneHidden).ok).toBe(false)
  })
})

describe('reorderFrontmatterKeys: fuzz determinístico', () => {
  it('recusa ou reordena sem mudar valor nem corpo, e é idempotente', () => {
    let seed = 24680
    const rnd = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = seed
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n)
    }
    const FRAGS: ((k: string) => string)[] = [
      (k) => `${k}: v`, (k) => `${k}: "q: #x"`, (k) => `${k}: 'it''s'`, (k) => `${k}: [a, b]`,
      (k) => `${k}: {x: 1}`, (k) => `${k}:\n  - a\n  - b`, (k) => `${k}:\n- a\n- b`,
      (k) => `${k}: |\n  x\n  # y`, (k) => `${k}: >-\n  a\n  b`, (k) => `${k}: 1 # c`, (k) => `${k}:`,
      (k) => `${k}: 2024-01-02`, (k) => `${k}: &A 1`, (k) => `${k}: *A`, (k) => `${k}: "multi\n  line"`,
      (k) => `${k}:\n  n: 1\n  m: [1, 2]`, (k) => `${k}: !!str 5`, (k) => `${k}:\n  - a\n# c\n  - b`,
      (k) => `${k}: |+\n  x\n`, (k) => `${k}: x\n  continua`, (k) => `${k}: [x,\n  y]`,
      (k) => `${k}: "a\nzz: c"`, (k) => `${k}: "x\n# y"`, (k) => `${k}: 1\r`, (k) => `${k}: 'x\n\n  y'`,
      (k) => `${k}: |+\n  x\n\n# c`, (k) => `${k}: {"p":"v\n# z"}`, (k) => `${k}: x, &y`, (k) => `${k}: |-\n  a\n\n  b\n`,
    ]
    const OTHER = ['# comentário', '', '   ', '  # indentado', '? q', '  x: 1']
    const NAMES = ['a', '"b c"', "'d''e'", 'gênero', 'f  ', '1', '__proto__', 'g#h', 'Status', 'cover', 'z']
    const ORDER = ['a', 'b c', "d'e", 'GÊNERO', 'status', 'f', '1', '__proto__', 'cover', 'ausente', 'z']
    const decoded = new Map(NAMES.map((n) => [Object.keys(dataOf(`---\n${n}: 0\n---\n`))[0], n]))

    const counts = { moved: 0, same: 0, refused: 0 }
    for (let n = 0; n < 5000; n++) {
      const parts: string[] = []
      const written: string[] = []
      const count = 2 + rnd(6)
      for (let i = 0; i < count; i++) {
        if (rnd(4) === 0) parts.push(OTHER[rnd(OTHER.length)])
        else {
          const name = NAMES[rnd(NAMES.length)]
          if (written.includes(name)) continue
          written.push(name)
          parts.push(FRAGS[rnd(FRAGS.length)](name))
        }
      }
      const eol = rnd(2) ? '\n' : '\r\n'
      const tail = ['---', 'Corpo', '---', 'x: 1', ''].join(eol)
      const text = (rnd(5) === 0 ? BOM : '') + ['---', ...parts, ''].join('\n').replace(/\n/g, eol) + tail
      const before = readFrontmatterData(text)
      if (!before.ok) continue
      const keys = Object.keys(before.data)
      const fileOrder = written.map((raw) => keys.find((k) => decoded.get(k) === raw)).filter((k): k is string => k !== undefined)
      if (fileOrder.length !== keys.length) continue // uma chave que não veio de linha de chave do fuzz

      const order = ORDER.filter(() => rnd(3) > 0)
      for (let i = order.length - 1; i > 0; i--) {
        const j = rnd(i + 1)
        ;[order[i], order[j]] = [order[j], order[i]]
      }
      const hiddenSet = new Set(fileOrder.filter(() => rnd(4) === 0))
      const isHidden = (k: string) => hiddenSet.has(k)
      const r = reorderFrontmatterKeys(text, order, isHidden)

      // A ordem esperada: as visíveis pelo algoritmo do bloco, cada escondida no seu lugar.
      const rest = fileOrder.filter((k) => !isHidden(k))
      const sorted: string[] = []
      for (const name of order) {
        const k = findKey(rest, name)
        if (k !== undefined) sorted.push(...rest.splice(rest.indexOf(k), 1))
      }
      sorted.push(...rest)
      const expected = fileOrder.map((k) => (isHidden(k) ? k : sorted.shift()!))
      const changes = expected.some((k, i) => k !== fileOrder[i])
      const where = `${JSON.stringify(order)} em ${JSON.stringify(text)}`

      if (!r.ok) {
        counts.refused++
        continue
      }
      expect(r.text.endsWith(tail), where).toBe(true)
      if (!changes) {
        expect(r.text, where).toBe(text)
        counts.same++
        continue
      }
      counts.moved++
      // Comentário de coluna 0 no frontmatter nunca deixa reordenar.
      const head = text.slice(0, text.length - tail.length)
      expect(/(^|\n)#/.test(head), where).toBe(false)
      const reread = dataOf(r.text)
      expect(Object.keys(reread), where).toEqual(jsOrder(expected))
      for (const k of keys) expect(reread[k], where).toEqual(before.data[k])
      // As mesmas linhas, em outra ordem.
      expect([...r.text.split('\n')].sort(), where).toEqual([...text.split('\n')].sort())
      // Idempotente.
      expect(reorderFrontmatterKeys(r.text, order, isHidden), where).toEqual({ ok: true, text: r.text })
    }
    for (let n = 0; n < 20; n++) {
      // Coluna 0 com mudança de ordem: sempre recusa.
      const r = reorderFrontmatterKeys(`---\nb: 1\n# c${n}\na: 2\n---\n`, ['a'], noneHidden)
      expect(r).toEqual({ ok: false, reason: 'unsupported' })
    }
    expect(counts.moved).toBeGreaterThan(300)
    expect(counts.same).toBeGreaterThan(100)
    expect(counts.refused).toBeGreaterThan(100)
  })
})

// ─── Texto cru de uma entrada ─────────────────────────────────────────────────

describe('readKeyBlock', () => {
  it('o texto exato, sem as brancas e os comentários de coluna 0 do fim', () => {
    const text = `${BOM}---\r\na: 1 # c\r\n  # rec\r\n\r\n# d\r\nb:\r\n  - x\r\n---\r\n`
    expect(readKeyBlock(text, 'a')).toBe('a: 1 # c\r\n  # rec\r\n')
    expect(readKeyBlock(text, 'B')).toBe('b:\r\n  - x\r\n')
    expect(readKeyLead(text, 'b')).toBe('\r\n# d\r\n')
    expect(readKeyLead(text, 'a')).toBe('')
  })

  it('as brancas que são do valor vão junto', () => {
    expect(readKeyBlock('---\na: |+\n  x\n\n# c\nb: 1\n---\n', 'a')).toBe('a: |+\n  x\n\n')
    expect(readKeyBlock('---\na: |\n  x\n\nb: 1\n---\n', 'a')).toBe('a: |\n  x\n')
  })

  it('null sem a chave, com âncora ou alias, ou com o frontmatter que não se lê', () => {
    for (const text of ['corpo', '---\nb: 1\n---\n', '---\na: &x 1\n---\n', '---\nb: &x 1\na: *x\n---\n', '---\na: "\n---\n']) {
      expect(readKeyBlock(text, 'a'), text).toBeNull()
    }
  })
})

describe('putKeyBlock', () => {
  const put = (text: string, key: string, block: string, after: string | null, lead?: string) => putKeyBlock(text, key, block, after, lead)

  it('troca a entrada no lugar, ou a põe depois de `after`', () => {
    const text = '---\n# t\na: 1\n# b\nb: 2\n---\nx'
    expect(put(text, 'a', "a: 'z' # c\n", 'b')).toEqual({ ok: true, text: "---\n# t\na: 'z' # c\n# b\nb: 2\n---\nx" })
    expect(put(text, 'n', 'n:\n  - 1\n', 'a')).toEqual({ ok: true, text: '---\n# t\na: 1\nn:\n  - 1\n# b\nb: 2\n---\nx' })
    expect(put(text, 'n', 'n: 1\n', 'a', '# b\n')).toEqual({ ok: true, text: '---\n# t\na: 1\n# b\nn: 1\nb: 2\n---\nx' })
    expect(put(text, 'n', 'n: 1\n', null)).toEqual({ ok: true, text: '---\n# t\nn: 1\na: 1\n# b\nb: 2\n---\nx' })
    expect(put(text, 'n', 'n: 1\n', 'falta')).toEqual({ ok: true, text: '---\n# t\na: 1\n# b\nb: 2\nn: 1\n---\nx' })
    expect(put('x', 'n', 'n: 1\n', null)).toEqual({ ok: true, text: '---\nn: 1\n---\nx' })
  })

  it('recusa bloco que não é uma entrada só de `key`', () => {
    for (const block of ['', 'n: 1', 'm: 1\n', 'n: 1\nm: 2\n', 'n: 1\n---\n', 'n: "\n', '# c\nn: 1\n', 'n: 1\nn: 2\n']) {
      expect(put('---\na: 1\n---\n', 'n', block, null).ok, block).toBe(false)
    }
    expect(put('---\na: &x 1\n---\n', 'n', 'n: *x\n', null).ok).toBe(false)
  })

  it('recusa trocar entrada com âncora e nota com duas grafias da chave', () => {
    expect(put('---\na: &x 1\nb: *x\n---\n', 'a', 'a: 2\n', null)).toEqual({ ok: false, reason: 'anchor' })
    expect(put('---\na: 1\nA: 2\n---\n', 'a', 'a: 2\n', null)).toEqual({ ok: false, reason: 'duplicate-key' })
  })
})
