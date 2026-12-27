import { describe, expect, it } from 'vitest'
import type { PropertyType, PropertyValue } from '@/builder/types'
import { FORMAT_DISK_TYPE } from '@/builder/vaultwright'
import { inferPropertyType, normalizePropertyValue } from '@/builder/property-types'
import { readFrontmatterData } from '@/lib/frontmatter-edit'
import { convertValue, hasSeconds, keepsSeconds, type CreatableFormat } from '@/lib/property-convert'
import { planNote } from '@/lib/property-ops'

const ALL: CreatableFormat[] = [
  'text', 'number', 'select', 'multi-select', 'date', 'datetime', 'checkbox', 'url', 'email', 'phone',
]

function conv(type: PropertyType, value: PropertyValue, to: CreatableFormat) {
  return convertValue({ type, value }, to)
}

function emptyOf(to: CreatableFormat): PropertyValue {
  if (to === 'checkbox') return false
  if (to === 'multi-select') return []
  return null
}

describe('convertValue: vazio', () => {
  const empties: Array<[PropertyType, PropertyValue]> = [
    ['text', null],
    ['text', ''],
    ['text', '  '],
    ['text', ' \t '],
    ['multitext', []],
    ['tags', []],
    ['number', null],
    ['checkbox', null],
    ['date', null],
    ['datetime', null],
    ['multitext', ['', '  ']],
  ]
  for (const to of ALL) {
    it(`vazio → ${to} dá o vazio do destino, nunca lost`, () => {
      for (const [type, value] of empties) {
        expect(conv(type, value, to)).toEqual({ value: emptyOf(to), lost: false })
      }
      expect(conv('text', undefined as unknown as PropertyValue, to)).toEqual({ value: emptyOf(to), lost: false })
    })
  }
})

describe('convertValue: forma inesperada', () => {
  it('objeto, lista com item que não é texto e número não finito dão o vazio com lost', () => {
    const bad: Array<[PropertyType, PropertyValue]> = [
      ['text', { a: 1 }],
      ['multitext', [{ a: 'x' }]],
      ['multitext', [1, 'a'] as PropertyValue],
      ['number', Number.NaN],
      ['number', Number.POSITIVE_INFINITY],
    ]
    for (const to of ALL) {
      for (const [type, value] of bad) {
        expect(conv(type, value, to)).toEqual({ value: emptyOf(to), lost: true })
      }
    }
  })
})

describe('convertValue: → text, url, email, phone (o texto mostrado)', () => {
  const textLike: CreatableFormat[] = ['text', 'url', 'email', 'phone']

  it('texto fica como está, sem aparar e com a quebra de linha', () => {
    for (const to of textLike) {
      expect(conv('text', '  a\nb  ', to)).toEqual({ value: '  a\nb  ', lost: false })
    }
  })

  it('número vira String(n)', () => {
    for (const to of textLike) {
      expect(conv('number', 1.5, to)).toEqual({ value: '1.5', lost: false })
      expect(conv('number', 0, to)).toEqual({ value: '0', lost: false })
      expect(conv('number', -12, to)).toEqual({ value: '-12', lost: false })
    }
  })

  it('checkbox vira "Sim"/"Não"', () => {
    expect(conv('checkbox', true, 'text')).toEqual({ value: 'Sim', lost: false })
    expect(conv('checkbox', false, 'text')).toEqual({ value: 'Não', lost: false })
  })

  it('data vira dd/MM/aaaa e datetime dd/MM/aaaa HH:mm', () => {
    expect(conv('date', '2024-01-02', 'text')).toEqual({ value: '02/01/2024', lost: false })
    expect(conv('datetime', '2024-01-02T09:05', 'text')).toEqual({ value: '02/01/2024 09:05', lost: false })
  })

  it('lista vira os itens juntados com ", ", com o wikilink cru', () => {
    expect(conv('multitext', ['[[Notes/My Note|Nota]]', 'b', '[[X]]'], 'text'))
      .toEqual({ value: '[[Notes/My Note|Nota]], b, [[X]]', lost: false })
    expect(conv('tags', ['a'], 'url')).toEqual({ value: 'a', lost: false })
  })

  it('texto com cara de data no tipo text fica como está', () => {
    expect(conv('text', '2024-01-02', 'text')).toEqual({ value: '2024-01-02', lost: false })
  })
})

describe('convertValue: → select', () => {
  it('de lista de 2 itens fica o primeiro, com lost', () => {
    expect(conv('multitext', ['a', 'b'], 'select')).toEqual({ value: 'a', lost: true })
  })

  it('de lista de 1 item fica o item, sem lost', () => {
    expect(conv('multitext', ['[[X]]'], 'select')).toEqual({ value: '[[X]]', lost: false })
  })

  it('de lista com o mesmo item repetido fica o item, sem lost', () => {
    expect(conv('multitext', ['a', 'a'], 'select')).toEqual({ value: 'a', lost: false })
  })

  it('item de lista com quebra de linha vira uma linha', () => {
    expect(conv('multitext', ['a\nb', 'c'], 'select')).toEqual({ value: 'a b', lost: true })
  })

  it('texto multilinha vira uma linha: cada quebra vira um espaço, depois apara', () => {
    expect(conv('text', ' a\r\nb\rc\nd\u0085e\u2028f\u2029g ', 'select'))
      .toEqual({ value: 'a b c d e f g', lost: false })
  })

  it('texto só de quebras de linha estranhas vira vazio, sem lost', () => {
    expect(conv('text', '\u0085', 'select')).toEqual({ value: null, lost: false })
  })

  it('dos outros tipos vem o texto mostrado', () => {
    expect(conv('number', 1.5, 'select')).toEqual({ value: '1.5', lost: false })
    expect(conv('checkbox', true, 'select')).toEqual({ value: 'Sim', lost: false })
    expect(conv('date', '2024-01-02', 'select')).toEqual({ value: '02/01/2024', lost: false })
    expect(conv('datetime', '2024-01-02T10:30', 'select')).toEqual({ value: '02/01/2024 10:30', lost: false })
  })
})

describe('convertValue: → multi-select', () => {
  it('de lista: os mesmos itens, sem repetido (fica o primeiro)', () => {
    expect(conv('multitext', ['b', 'a', 'b', '[[X]]'], 'multi-select'))
      .toEqual({ value: ['b', 'a', '[[X]]'], lost: false })
    expect(conv('aliases', ['a', 'A'], 'multi-select')).toEqual({ value: ['a', 'A'], lost: false })
  })

  it('de lista: item com quebra de linha fica como está', () => {
    expect(conv('multitext', ['a\nb'], 'multi-select')).toEqual({ value: ['a\nb'], lost: false })
  })

  it('"a, b, a" vira ["a", "b"]', () => {
    expect(conv('text', 'a, b, a', 'multi-select')).toEqual({ value: ['a', 'b'], lost: false })
  })

  it('de texto: aparado, sem item vazio, quebra de linha vira espaço', () => {
    expect(conv('text', ' a ,, b\nc ,  ', 'multi-select')).toEqual({ value: ['a', 'b c'], lost: false })
  })

  it('de texto: a vírgula dentro de um wikilink não separa', () => {
    expect(conv('text', '[[Silva, Ana]], b, [[x', 'multi-select'))
      .toEqual({ value: ['[[Silva, Ana]]', 'b', '[[x'], lost: false })
  })

  it('dos outros tipos vem o texto mostrado', () => {
    expect(conv('number', 1.5, 'multi-select')).toEqual({ value: ['1.5'], lost: false })
    expect(conv('checkbox', false, 'multi-select')).toEqual({ value: ['Não'], lost: false })
    expect(conv('date', '2024-01-02', 'multi-select')).toEqual({ value: ['02/01/2024'], lost: false })
  })
})

describe('convertValue: → number', () => {
  it('número fica', () => {
    expect(conv('number', 42.5, 'number')).toEqual({ value: 42.5, lost: false })
    expect(conv('number', 0, 'number')).toEqual({ value: 0, lost: false })
  })

  it('inteiro com sinal opcional, aparado', () => {
    expect(conv('text', '  42 ', 'number')).toEqual({ value: 42, lost: false })
    expect(conv('text', '-3', 'number')).toEqual({ value: -3, lost: false })
    expect(conv('text', '+7', 'number')).toEqual({ value: 7, lost: false })
  })

  it('um só separador decimal, ponto ou vírgula', () => {
    expect(conv('text', '1,5', 'number')).toEqual({ value: 1.5, lost: false })
    expect(conv('text', '1.5', 'number')).toEqual({ value: 1.5, lost: false })
    expect(conv('text', ',5', 'number')).toEqual({ value: 0.5, lost: false })
    expect(conv('text', '-.25', 'number')).toEqual({ value: -0.25, lost: false })
  })

  it('um só separador é sempre decimal, mesmo com 3 dígitos depois', () => {
    expect(conv('text', '1.234', 'number')).toEqual({ value: 1.234, lost: false })
    expect(conv('text', '1,234', 'number')).toEqual({ value: 1.234, lost: false })
  })

  it('milhar pt-BR', () => {
    expect(conv('text', '1.234,5', 'number')).toEqual({ value: 1234.5, lost: false })
    expect(conv('text', '1.234.567', 'number')).toEqual({ value: 1234567, lost: false })
    expect(conv('text', '-12.345.678,25', 'number')).toEqual({ value: -12345678.25, lost: false })
  })

  it('milhar en', () => {
    expect(conv('text', '1,234.5', 'number')).toEqual({ value: 1234.5, lost: false })
    expect(conv('text', '1,234,567', 'number')).toEqual({ value: 1234567, lost: false })
  })

  it('qualquer outra coisa é null com lost', () => {
    for (const s of ['Sim', 'abc', '1.2.3', '1,2,3', '1.23.456', '1234.567,8', '1.234,567.8', '1e5', '1 234', '5.', '-', '0x10']) {
      expect(conv('text', s, 'number'), s).toEqual({ value: null, lost: true })
    }
  })

  it('resultado que não é finito é null com lost', () => {
    expect(conv('text', '9'.repeat(400), 'number')).toEqual({ value: null, lost: true })
  })

  it('de lista: 1 item vale o item; mais de 1, o texto juntado', () => {
    expect(conv('multitext', ['12'], 'number')).toEqual({ value: 12, lost: false })
    expect(conv('multitext', ['1', '2'], 'number')).toEqual({ value: null, lost: true })
  })

  it('checkbox e data não viram número', () => {
    expect(conv('checkbox', true, 'number')).toEqual({ value: null, lost: true })
    expect(conv('date', '2024-01-02', 'number')).toEqual({ value: null, lost: true })
  })
})

describe('convertValue: → date', () => {
  it('data fica', () => {
    expect(conv('date', '2024-01-02', 'date')).toEqual({ value: '2024-01-02', lost: false })
  })

  it('datetime 00:00 vira a data sem lost', () => {
    expect(conv('datetime', '2024-01-02T00:00', 'date')).toEqual({ value: '2024-01-02', lost: false })
  })

  it('datetime com hora vira a data com lost', () => {
    expect(conv('datetime', '2024-01-02T10:30', 'date')).toEqual({ value: '2024-01-02', lost: true })
  })

  it('texto "2024-01-02T10:30" vira "2024-01-02" com lost por causa da hora', () => {
    expect(conv('text', '2024-01-02T10:30', 'date')).toEqual({ value: '2024-01-02', lost: true })
  })

  it('texto nas formas aceitas', () => {
    expect(conv('text', ' 2024-01-02 ', 'date')).toEqual({ value: '2024-01-02', lost: false })
    expect(conv('text', '2024-01-02 00:00', 'date')).toEqual({ value: '2024-01-02', lost: false })
    expect(conv('text', '02/01/2024', 'date')).toEqual({ value: '2024-01-02', lost: false })
    expect(conv('text', '2/1/2024', 'date')).toEqual({ value: '2024-01-02', lost: false })
    expect(conv('text', '02/01/2024 23:59', 'date')).toEqual({ value: '2024-01-02', lost: true })
  })

  it('"31/02/2024" não existe: null com lost', () => {
    expect(conv('text', '31/02/2024', 'date')).toEqual({ value: null, lost: true })
  })

  it('ano bissexto certo', () => {
    expect(conv('text', '29/02/2024', 'date')).toEqual({ value: '2024-02-29', lost: false })
    expect(conv('text', '29/02/2000', 'date')).toEqual({ value: '2000-02-29', lost: false })
    expect(conv('text', '29/02/2023', 'date')).toEqual({ value: null, lost: true })
    expect(conv('text', '29/02/1900', 'date')).toEqual({ value: null, lost: true })
  })

  it('texto inválido é null com lost', () => {
    for (const s of ['amanhã', '2024-1-2', '2024-13-01', '00/01/2024', '02/01/24', '2024-01-02T24:00',
      '2024-01-02T10:60', '2024-01-02T10:30:00', '02/01/2024T10:30']) {
      expect(conv('text', s, 'date'), s).toEqual({ value: null, lost: true })
    }
  })

  it('número e checkbox não viram data', () => {
    expect(conv('number', 2024, 'date')).toEqual({ value: null, lost: true })
    expect(conv('checkbox', true, 'date')).toEqual({ value: null, lost: true })
  })

  it('de lista de 1 item vale o item', () => {
    expect(conv('multitext', ['02/01/2024'], 'date')).toEqual({ value: '2024-01-02', lost: false })
    expect(conv('multitext', ['02/01/2024', '03/01/2024'], 'date')).toEqual({ value: null, lost: true })
  })
})

describe('convertValue: → datetime', () => {
  it('datetime fica', () => {
    expect(conv('datetime', '2024-01-02T10:30', 'datetime')).toEqual({ value: '2024-01-02T10:30', lost: false })
  })

  it('data vira T00:00 sem lost', () => {
    expect(conv('date', '2024-01-02', 'datetime')).toEqual({ value: '2024-01-02T00:00', lost: false })
  })

  it('texto só com data vira T00:00; com hora, a hora', () => {
    expect(conv('text', '02/01/2024', 'datetime')).toEqual({ value: '2024-01-02T00:00', lost: false })
    expect(conv('text', '2024-01-02', 'datetime')).toEqual({ value: '2024-01-02T00:00', lost: false })
    expect(conv('text', '2024-01-02 10:30', 'datetime')).toEqual({ value: '2024-01-02T10:30', lost: false })
    expect(conv('text', '2024-01-02T10:30', 'datetime')).toEqual({ value: '2024-01-02T10:30', lost: false })
    expect(conv('text', '2/1/2024 9:05', 'datetime')).toEqual({ value: '2024-01-02T09:05', lost: false })
  })

  it('texto inválido é null com lost', () => {
    expect(conv('text', '31/02/2024 10:00', 'datetime')).toEqual({ value: null, lost: true })
    expect(conv('text', 'ontem', 'datetime')).toEqual({ value: null, lost: true })
    expect(conv('number', 5, 'datetime')).toEqual({ value: null, lost: true })
  })
})

describe('convertValue: → checkbox', () => {
  it('checkbox fica', () => {
    expect(conv('checkbox', true, 'checkbox')).toEqual({ value: true, lost: false })
    expect(conv('checkbox', false, 'checkbox')).toEqual({ value: false, lost: false })
  })

  it('"Sim" vira true', () => {
    expect(conv('text', 'Sim', 'checkbox')).toEqual({ value: true, lost: false })
  })

  it('textos verdadeiros, aparados e sem caixa', () => {
    for (const s of ['true', ' TRUE ', 'sim', 'yes', 'Yes', '1', 'x', 'X']) {
      expect(conv('text', s, 'checkbox'), s).toEqual({ value: true, lost: false })
    }
  })

  it('textos falsos dão false sem lost, em NFC', () => {
    for (const s of ['false', 'não', 'NÃO', 'não', 'nao', 'no', 'No', '0']) {
      expect(conv('text', s, 'checkbox'), s).toEqual({ value: false, lost: false })
    }
  })

  it('outro texto dá false com lost', () => {
    expect(conv('text', 'talvez', 'checkbox')).toEqual({ value: false, lost: true })
  })

  it('número: 1 é true, 0 é false, outro é false com lost', () => {
    expect(conv('number', 1, 'checkbox')).toEqual({ value: true, lost: false })
    expect(conv('number', 0, 'checkbox')).toEqual({ value: false, lost: false })
    expect(conv('number', 2, 'checkbox')).toEqual({ value: false, lost: true })
  })

  it('lista: 1 item segue a regra do item; mais de 1, o texto juntado', () => {
    expect(conv('multitext', ['sim'], 'checkbox')).toEqual({ value: true, lost: false })
    expect(conv('multitext', ['sim', 'não'], 'checkbox')).toEqual({ value: false, lost: true })
  })

  it('data dá false com lost', () => {
    expect(conv('date', '2024-01-02', 'checkbox')).toEqual({ value: false, lost: true })
  })
})

describe('convertValue: tipo de origem que não bate com o valor', () => {
  it('o valor é lido pela forma dele (linha com mismatch)', () => {
    // `rating: três` declarado number: o valor vem como texto.
    expect(conv('number', 'três', 'text')).toEqual({ value: 'três', lost: false })
    // `tags: foo` solto: texto numa chave de lista.
    expect(conv('tags', 'foo', 'multi-select')).toEqual({ value: ['foo'], lost: false })
    // texto no tipo date que não é uma data AAAA-MM-DD válida conta como texto.
    expect(conv('date', '2024-02-30', 'text')).toEqual({ value: '2024-02-30', lost: false })
  })
})

describe('convertValue: idempotência', () => {
  const sources: Array<[PropertyType, PropertyValue]> = [
    ['text', '  a\nb, c  '],
    ['text', '1.234,5'],
    ['text', '02/01/2024 10:30'],
    ['text', 'Sim'],
    ['text', '[[Silva, Ana]], b'],
    ['number', 1.5],
    ['number', -0],
    ['checkbox', true],
    ['checkbox', false],
    ['date', '2024-01-02'],
    ['datetime', '2024-01-02T10:30'],
    ['multitext', ['a\nb', 'c', 'a\nb']],
    ['multitext', ['12']],
    ['tags', ['x', 'y']],
    ['text', null],
    ['multitext', []],
  ]
  for (const to of ALL) {
    it(`converter de novo para ${to} dá o mesmo valor, sem lost`, () => {
      for (const [type, value] of sources) {
        const first = conv(type, value, to)
        const again = conv(FORMAT_DISK_TYPE[to], first.value, to)
        expect(again, `${type} ${JSON.stringify(value)}`).toEqual({ value: first.value, lost: false })
      }
    })
  }
})

describe('formato de partida e perda (rodada de correção)', () => {
  it('de seleção, URL, email e telefone, o texto vira um item só; só o texto separa por vírgula', () => {
    for (const format of ['select', 'url', 'email', 'phone'] as const) {
      expect(convertValue({ type: 'text', value: 'a, b', format }, 'multi-select')).toEqual({ value: ['a, b'], lost: false })
    }
    expect(convertValue({ type: 'text', value: 'a, b', format: 'text' }, 'multi-select').value).toEqual(['a', 'b'])
    expect(convertValue({ type: 'text', value: 'a, b' }, 'multi-select').value).toEqual(['a', 'b'])
    expect(convertValue({ type: 'text', value: '  ', format: 'select' }, 'multi-select').value).toEqual([])
  })

  it('número: grava o convertido e conta perda quando ele não guarda o que o texto dizia', () => {
    const num = (value: string) => convertValue({ type: 'text', value }, 'number')
    expect(num('1,50')).toEqual({ value: 1.5, lost: false })
    expect(num('+5')).toEqual({ value: 5, lost: false })
    expect(num('1.234,50')).toEqual({ value: 1234.5, lost: false })
    expect(num('0,5')).toEqual({ value: 0.5, lost: false })
    expect(num('0,0000001')).toEqual({ value: 1e-7, lost: false })
    expect(num('-0')).toEqual({ value: 0, lost: false })
    expect(num('0012')).toEqual({ value: 12, lost: true })
    expect(num('12345678901234567890')).toEqual({ value: 12345678901234567000, lost: true })
    expect(num('0.1000000000000000055')).toEqual({ value: 0.1, lost: true })
  })

  it('hasSeconds: segundos ou fração diferentes de zero', () => {
    expect(hasSeconds(new Date('2024-01-05T10:20:30Z'))).toBe(true)
    expect(hasSeconds(new Date('2024-01-05T10:20:00.5Z'))).toBe(true)
    expect(hasSeconds(new Date('2024-01-05T10:20:00Z'))).toBe(false)
    expect(hasSeconds('2024-01-05T10:20:30')).toBe(true)
    expect(hasSeconds('2024-01-05 10:20:00')).toBe(false)
    expect(hasSeconds('2024-01-05')).toBe(false)
    expect(hasSeconds(30)).toBe(false)
  })
})

describe('trocar o formato: três grafias YAML de cada valor, todo par de formatos', () => {
  const FORMATS: CreatableFormat[] = ['text', 'number', 'checkbox', 'date', 'datetime', 'select', 'multi-select', 'url', 'email', 'phone']
  const SINGLE = new Set<string>(['select', 'url', 'email', 'phone'])
  // Valores que as três grafias escrevem igual: o YAML lê a forma sem aspas como texto ou como
  // o próprio valor (número, booleano, data), nunca como outro.
  const VALUES: Record<string, string[]> = {
    text: ['abc', 'a, b', 'Sim', 'true', '12', '1.5', '2024-01-05', '2024-01-05T10:30', '05/01/2024', '05/01/2024 10:30', 'https://x.com/a,b', 'a@x.com'],
    number: ['12', '1.5', '-3', '0'],
    checkbox: ['true', 'false'],
    date: ['2024-01-05'],
    datetime: ['2024-01-05T10:30', '2024-01-05 10:30'],
    multitext: ['abc', '2024-01-05', '12', 'true', 'a b'],
  }
  const spellings = (s: string): string[] => [s, `"${s}"`, `'${s}'`]
  const noteOf = (source: string) => `---\n${source}\nz: 1\n---\nCorpo\n`
  const rawOf = (text: string): unknown => {
    const r = readFrontmatterData(text)
    if (!r.ok) throw new Error('frontmatter ilegível')
    return r.data.k
  }

  const cases: {
    from: CreatableFormat
    to: CreatableFormat
    value: string
    spelling: string
    source: string
    fromType: PropertyType | undefined
    toType: PropertyType
    plan: Parameters<typeof planNote>[1]
  }[] = []
  for (const from of FORMATS) {
    const disk = FORMAT_DISK_TYPE[from]
    for (const to of FORMATS) {
      for (const value of VALUES[disk]) {
        for (const spelling of spellings(value)) {
          // Tipo declarado no `types.json` e tipo inferido.
          for (const fromType of [disk, undefined]) {
            const toType = FORMAT_DISK_TYPE[to]
            cases.push({
              from, to, value, spelling, fromType, toType,
              source: disk === 'multitext' ? `k:\n  - ${spelling}` : `k: ${spelling}`,
              plan: {
                kind: 'retype', key: 'k', format: to, toType,
                ...(fromType ? { fromType } : {}),
                ...(SINGLE.has(from) ? { fromFormat: from } : {}),
              } as Parameters<typeof planNote>[1],
            })
          }
        }
      }
    }
  }

  it('primeira execução: as três grafias dão o valor da tabela de conversão, e o mesmo entre si', () => {
    const bad: unknown[] = []
    const byValue = new Map<string, string>()
    for (const c of cases) {
      const text = noteOf(c.source)
      const r = planNote(text, c.plan)
      const id = { from: c.from, to: c.to, spelling: c.spelling, fromType: c.fromType }
      if (r.kind === 'fail') {
        bad.push({ ...id, reason: r.reason })
        continue
      }
      const raw = rawOf(text)
      const type = c.fromType ?? inferPropertyType('k', raw)
      const value = normalizePropertyValue(type, raw).value as PropertyValue
      const expected = convertValue({ type, value, format: c.plan.fromFormat }, c.to).value
      const after = normalizePropertyValue(c.toType, rawOf(r.kind === 'write' ? r.text : text))
      const got = JSON.stringify(after.value)
      if (after.mismatch || got !== JSON.stringify(expected)) bad.push({ ...id, expected, got })
      // Com o tipo declarado, as três grafias são o mesmo valor: o mesmo resultado. Menos num
      // checkbox, em que `"true"` é um texto fora do tipo, e se converte como o texto que é.
      if (c.fromType && c.fromType !== 'checkbox') {
        const key = `${c.from} → ${c.to} ${c.value}`
        const first = byValue.get(key)
        if (first === undefined) byValue.set(key, got)
        else if (first !== got) bad.push({ key, spelling: c.spelling, first, got })
      }
    }
    expect(bad.slice(0, 10)).toEqual([])
    expect(cases.length).toBeGreaterThan(2000)
  })

  it('Continuar: a nota gravada logo antes da queda fica como está, mesmo regravada em outra grafia', () => {
    const bad: unknown[] = []
    let rewritten = 0
    for (const c of cases) {
      const text = noteOf(c.source)
      const once = planNote(text, c.plan)
      if (once.kind !== 'write') continue
      const done = { value: once.value as PropertyValue }
      const id = { from: c.from, to: c.to, spelling: c.spelling, fromType: c.fromType }
      // A nota que a queda não deixou gravar é convertida igual à primeira vez.
      expect(planNote(text, c.plan, done)).toEqual(once)
      if (planNote(once.text, c.plan, done).kind !== 'same') bad.push({ ...id, written: once.text })
      const written = normalizePropertyValue(c.toType, rawOf(once.text)).value
      const others: string[] = []
      if (Array.isArray(written)) {
        const items = written as string[]
        for (const q of ['"', "'", '']) others.push(`k: [${items.map(i => q + i + q).join(', ')}]`)
        others.push(['k:', ...items.map(i => `- '${i}'`)].join('\n'))
      } else if (written !== null) {
        others.push(...spellings(String(written)).map(y => `k: ${y}`))
      }
      for (const other of others) {
        const r2 = readFrontmatterData(noteOf(other))
        if (!r2.ok) continue
        const back = normalizePropertyValue(c.toType, r2.data.k)
        // Só a grafia que se lê como o mesmo valor no tipo novo.
        if (back.mismatch || JSON.stringify(back.value) !== JSON.stringify(written)) continue
        rewritten++
        if (planNote(noteOf(other), c.plan, done).kind !== 'same') bad.push({ ...id, other })
      }
    }
    expect(bad.slice(0, 10)).toEqual([])
    expect(rewritten).toBeGreaterThan(1000)
  })

  // Separado nas vírgulas, o texto (que não cita imagem) daria o item `y.png`, que cita: o valor
  // convertido segue a regra da API de valor (`valueCitesImage`), e a nota é falha.
  it('o item novo que cita imagem é falha; Continuar ainda reconhece a nota já gravada pelo registro', () => {
    const plan = { kind: 'retype' as const, key: 'k', format: 'multi-select' as const, toType: 'multitext' as const, fromType: 'text' as const }
    expect(planNote('---\nk: "y.png, x"\n---\n', plan)).toEqual({ kind: 'fail', reason: 'image-value' })
    // Uma nota gravada por uma rodada de antes desta regra, que parou no meio.
    const written = '---\nk:\n  - "y.png"\n  - "x"\n---\n'
    expect(planNote(written, plan, { value: ['y.png', 'x'] }).kind).toBe('same')
    // Sem o registro, é uma nota que cita imagem.
    expect(planNote(written, plan).kind).toBe('fail')
  })

  it('um valor que outra pessoa gravou depois da queda é convertido', () => {
    const plan = { kind: 'retype' as const, key: 'k', format: 'text' as const, toType: 'text' as const, fromType: 'date' as const }
    const r = planNote('---\nk: "2024-02-10"\n---\n', plan, { value: '05/01/2024' })
    expect(r).toMatchObject({ kind: 'write', text: '---\nk: "10/02/2024"\n---\n' })
  })
})

describe('trocar o formato é idempotente na nota (Continuar depois de uma queda)', () => {
  const FORMATS: CreatableFormat[] = ['text', 'number', 'checkbox', 'date', 'datetime', 'select', 'multi-select', 'url', 'email', 'phone']
  const SOURCES = [
    'k: "0,0000001"', 'k:\n  - "2024-01-05"', 'k: 2024-01-05', 'k: 2024-01-05T10:20:30', 'k: "2024-01-05T10:20"', 'k: 12',
    'k: 1.5', 'k: true', 'k: "a, b"', 'k: "0012"', 'k:', 'k: [a, b]', 'k: "Sim"', 'k: "05/01/2024 10:20"', 'k: "http://x.com/a,b"',
  ]
  const STARTS: { fromType?: PropertyType; fromFormat?: 'select' | 'url' }[] = [{}, { fromType: 'text' }, { fromType: 'text', fromFormat: 'select' }, { fromFormat: 'url' }]
  it('aplicar duas vezes dá o mesmo que uma, para todo par', () => {
    for (const source of SOURCES) {
      for (const format of FORMATS) {
        for (const start of STARTS) {
          const plan = { kind: 'retype' as const, key: 'k', format, toType: FORMAT_DISK_TYPE[format], ...start }
          const text = `---\n${source}\nz: 1\n---\nCorpo\n`
          const once = planNote(text, plan)
          if (once.kind === 'fail') continue
          const after = once.kind === 'write' ? once.text : text
          const twice = planNote(after, plan, once.kind === 'write' ? { value: once.value as PropertyValue } : undefined)
          expect({ source, format, start, twice: twice.kind }).toEqual({ source, format, start, twice: 'same' })
        }
      }
    }
  })

  it('os dois casos da sonda: 0,0000001 → número e ["2024-01-05"] → texto', () => {
    const num = { kind: 'retype' as const, key: 'k', format: 'number' as const, toType: 'number' as const, fromType: 'text' as const }
    const a = planNote('---\nk: "0,0000001"\n---\n', num)
    expect(a).toEqual({ kind: 'write', text: '---\nk: 1e-7\n---\n', lost: false, value: 1e-7 })
    expect(planNote('---\nk: 1e-7\n---\n', num, { value: 1e-7 })).toEqual({ kind: 'same' })
    expect(planNote('---\nk: 1.0e-7\n---\n', num, { value: 1e-7 })).toEqual({ kind: 'same' })
    for (const format of ['text', 'select', 'url'] as const) {
      const plan = { kind: 'retype' as const, key: 'k', format, toType: 'text' as const }
      const b = planNote('---\nk:\n  - "2024-01-05"\n---\n', plan)
      expect(b).toEqual({ kind: 'write', text: '---\nk: "2024-01-05"\n---\n', lost: false, value: '2024-01-05' })
      expect(planNote('---\nk: "2024-01-05"\n---\n', plan, { value: '2024-01-05' })).toEqual({ kind: 'same' })
    }
  })

  it('data e hora com segundos → texto conta perda', () => {
    const plan = { kind: 'retype' as const, key: 'k', format: 'text' as const, toType: 'text' as const }
    const r = planNote('---\nk: 2024-01-05T10:20:30\n---\n', plan)
    expect(r.kind === 'write' && r.lost).toBe(true)
    const r0 = planNote('---\nk: 2024-01-05T10:20:00\n---\n', plan)
    expect(r0.kind === 'write' && r0.lost).toBe(false)
  })

  it('segundos que o resultado mantém não contam perda; os que ele tira contam', () => {
    const lost = (source: string, format: CreatableFormat, fromType?: PropertyType) => {
      const plan = { kind: 'retype' as const, key: 'k', format, toType: FORMAT_DISK_TYPE[format], ...(fromType ? { fromType } : {}) }
      const r = planNote(`---\nk: ${source}\n---\n`, plan)
      return r.kind === 'write' ? r.lost : r.kind
    }
    for (const raw of ['2024-01-05T10:30:45', '2024-01-05 10:30:45', '2024-01-05T10:30:45.5']) {
      // Texto declarado: a lista guarda o texto inteiro.
      expect([raw, lost(`"${raw}"`, 'multi-select', 'text')]).toEqual([raw, false])
      // Para data, os segundos saem; para data e hora, nunca contam.
      expect([raw, lost(`"${raw}"`, 'date', 'text')]).toEqual([raw, true])
    }
    // Data e hora sem aspas (o YAML lê como data): o texto do destino não os tem.
    expect(lost('2024-01-05T10:30:45', 'text')).toBe(true)
    expect(lost('2024-01-05T10:30:45', 'multi-select')).toBe(true)
  })

  it('keepsSeconds: só o texto que traz a hora inteira do valor bruto', () => {
    expect(keepsSeconds('2024-01-05T10:30:45', ['2024-01-05T10:30:45'])).toBe(true)
    expect(keepsSeconds('2024-01-05T10:30:45', '05/01/2024 10:30')).toBe(false)
    expect(keepsSeconds('2024-01-05T10:30:45.5', '2024-01-05T10:30:45')).toBe(false)
    expect(keepsSeconds('2024-01-05T10:30:45', null)).toBe(false)
    expect(keepsSeconds(new Date('2024-01-05T10:30:45Z'), '2024-01-05T10:30:45')).toBe(false)
  })
})

describe('convertValue: relação', () => {
  const links = new Map([['a', '[[A]]'], ['silva, ana', '[[Silva, Ana]]']])
  const to = (type: PropertyType, value: PropertyValue, format?: 'select' | 'text') =>
    convertValue({ type, value, format }, 'relation', links)

  it('o link fica, o texto do mapa vira o link dele (NFC, sem caixa) e o resto fica solto; nada se perde', () => {
    expect(to('multitext', ['[[B|b]]', ' A ', 'x'])).toEqual({ value: ['[[B|b]]', '[[A]]', 'x'], lost: false })
    expect(to('multitext', ['[[A]]', 'a', 'A'])).toEqual({ value: ['[[A]]'], lost: false })
  })
  it('texto se separa por vírgula; de seleção é um item só', () => {
    expect(to('text', 'a, x, [[Silva, Ana]]')).toEqual({ value: ['[[A]]', 'x', '[[Silva, Ana]]'], lost: false })
    expect(to('text', 'Silva, Ana', 'select')).toEqual({ value: ['[[Silva, Ana]]'], lost: false })
  })
  it('vazio é a lista vazia; sem mapa, só separa', () => {
    expect(to('text', null)).toEqual({ value: [], lost: false })
    expect(convertValue({ type: 'text', value: 'a, b' }, 'relation')).toEqual({ value: ['a', 'b'], lost: false })
  })
  it('o texto inteiro que é o nome de uma nota não se parte; o de duas (null) fica um item solto', () => {
    const names = new Map([['silva, ana', '[[Silva, Ana]]'], ['silva', '[[Silva]]'], ['lima, bia', null]])
    const from = (value: string) => convertValue({ type: 'text', value }, 'relation', names).value
    expect(from(' SILVA, Ana ')).toEqual(['[[Silva, Ana]]'])
    expect(from('Lima, Bia')).toEqual(['Lima, Bia'])
    expect(from('Silva, Ana, Bob')).toEqual(['[[Silva]]', 'Ana', 'Bob'])
  })
})
