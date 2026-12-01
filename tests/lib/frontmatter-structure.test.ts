import { describe, it, expect } from 'vitest'
import { editFrontmatterValue, readFrontmatterData, yamlString } from '@/lib/frontmatter-edit'
import { formatKey, insertFrontmatterKey, insertionAfter } from '@/lib/frontmatter-structure'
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
