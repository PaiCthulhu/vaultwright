import { describe, it, expect } from 'vitest'
import { baseKeyUses, removeBaseKey, renameBaseKey } from '@/lib/base-edit'

// ─── Auxiliares ───────────────────────────────────────────────────────────────

const BOM = String.fromCharCode(0xfeff)

// Cabeçalho comum: filtro global e fórmula que citam `status`. Nenhuma operação pode mexer
// neles, e como o resultado é comparado por inteiro, o trecho fica conferido byte a byte.
const HEAD = [
  'filters:',
  '  and:',
  '    - file.inFolder("Games")',
  '    - status != "done"',
  '    - note["status"].contains("x")',
  'formulas:',
  '  dobro: note.status * 2 + note["status"]',
  '',
].join('\n')

const base = (body: string) => HEAD + body

function rename(text: string, from: string, to: string): string {
  const r = renameBaseKey(text, from, to)
  if (!r.ok) throw new Error('rename recusou')
  return r.text
}

function remove(text: string, key: string): string {
  const r = removeBaseKey(text, key)
  if (!r.ok) throw new Error('remove recusou')
  return r.text
}

// As quatro formas de citar `status`, e como cada uma fica renomeada para `state`.
const FORMS: [string, string][] = [
  ['status', 'state'],
  ['note.status', 'note.state'],
  ['note["status"]', 'note["state"]'],
  ["note['status']", "note['state']"],
]

// Cada lugar, com `{}` no ponto da citação.
const PLACES: [string, string][] = [
  ['properties', 'properties:\n  {}:\n    width: 1\n'],
  ['order', 'views:\n  - type: table\n    order:\n      - file.name\n      - {}\n'],
  ['sort', 'views:\n  - type: table\n    sort:\n      - property: {}\n        direction: ASC\n'],
  ['groupBy', 'views:\n  - type: table\n    groupBy:\n      property: {}\n      direction: DESC\n'],
  ['groupBy solto', 'views:\n  - type: table\n    groupBy: {}\n'],
  ['image', 'views:\n  - type: table\n    image: {}\n'],
  ['columnSize', 'views:\n  - type: table\n    columnSize:\n      {}: 120\n'],
  ['summaries', 'views:\n  - type: table\n    summaries:\n      {}: Average\n'],
]

const fill = (tpl: string, ref: string) => tpl.replace('{}', ref)

// ─── renameBaseKey ────────────────────────────────────────────────────────────

describe('renameBaseKey: cada lugar em cada forma', () => {
  for (const [place, tpl] of PLACES) {
    for (const [before, after] of FORMS) {
      it(`${place}: ${before} → ${after}`, () => {
        expect(rename(base(fill(tpl, before)), 'status', 'state')).toBe(base(fill(tpl, after)))
      })
    }
  }

  it('o filtro e a fórmula ficam intactos no texto mesmo citando a chave', () => {
    const text = base(
      [
        'views:',
        '  - type: table',
        '    name: status',
        '    filters:',
        '      and:',
        '        - note.status > 3',
        '        - status == "x"',
        '    order:',
        '      - status',
        '',
      ].join('\n'),
    )
    const out = rename(text, 'status', 'state')
    expect(out).toBe(text.replace('      - status\n', '      - state\n'))
    // O trecho do filtro e da fórmula, idêntico.
    expect(out.startsWith(HEAD)).toBe(true)
    expect(out).toContain('    name: status\n    filters:\n      and:\n        - note.status > 3\n        - status == "x"\n')
  })

  it('casa em NFC e sem caixa, e mantém a forma de cada citação', () => {
    const text = 'views:\n  - type: table\n    order:\n      - STATUS\n      - note.Status\n'
    expect(rename(text, 'status', 'state')).toBe('views:\n  - type: table\n    order:\n      - state\n      - note.state\n')
  })

  it('chave parecida não casa (Status × Status 2)', () => {
    const text = [
      'properties:',
      '  note.Status:',
      '    displayName: Status',
      '  note["Status 2"]:',
      '    displayName: Status 2',
      'views:',
      '  - type: table',
      '    order:',
      '      - Status',
      '      - note["Status 2"]',
      '      - Status 2',
      '',
    ].join('\n')
    expect(rename(text, 'Status', 'Estado')).toBe(
      [
        'properties:',
        '  note.Estado:',
        '    displayName: Estado',
        '  note["Status 2"]:',
        '    displayName: Status 2',
        'views:',
        '  - type: table',
        '    order:',
        '      - Estado',
        '      - note["Status 2"]',
        '      - Status 2',
        '',
      ].join('\n'),
    )
    // E renomear o `Status 2` não toca no `Status`.
    expect(rename(text, 'Status 2', 'Fase')).toBe(
      text.replace('  note["Status 2"]:\n    displayName: Status 2', '  note["Fase"]:\n    displayName: Fase').replace(
        '      - note["Status 2"]\n      - Status 2\n',
        '      - note["Fase"]\n      - Fase\n',
      ),
    )
  })

  it('nome novo que não é identificador vira note["..."] (espaço, acento decomposto, aspas)', () => {
    const tpl = 'views:\n  - type: table\n    order:\n      - {}\n    image: note.status\n'
    const out = (to: string) => rename(fill(tpl, 'status'), 'status', to)
    expect(out('Preço médio')).toBe(fill(tpl, 'note["Preço médio"]').replace('image: note.status', 'image: note["Preço médio"]'))
    expect(out('Diz "oi"')).toBe(fill(tpl, 'note["Diz \\"oi\\""]').replace('image: note.status', 'image: note["Diz \\"oi\\""]'))
    const nfd = 'Ação'.normalize('NFD')
    expect(out(nfd)).toBe(fill(tpl, `note["${nfd}"]`).replace('image: note.status', `image: note["${nfd}"]`))
    // Acento composto é letra: segue identificador.
    expect(out('Ação')).toBe(fill(tpl, 'Ação').replace('image: note.status', 'image: note.Ação'))
  })

  it('nome novo que o YAML leria como outro tipo sai entre aspas', () => {
    const text = 'properties:\n  status:\n    width: 1\nviews:\n  - type: table\n    order:\n      - status\n      - note.status\n'
    expect(rename(text, 'status', 'true')).toBe(
      'properties:\n  "true":\n    width: 1\nviews:\n  - type: table\n    order:\n      - "true"\n      - note.true\n',
    )
    // Começa com dígito: não é identificador.
    expect(rename(text, 'status', '123')).toBe(
      'properties:\n  note["123"]:\n    width: 1\nviews:\n  - type: table\n    order:\n      - note["123"]\n      - note["123"]\n',
    )
  })

  it("note['X'] com aspa simples ou barra no nome novo passa a aspas duplas", () => {
    const text = "views:\n  - type: table\n    order:\n      - note['status']\n"
    expect(rename(text, 'status', "O'Brien")).toBe('views:\n  - type: table\n    order:\n      - note["O\'Brien"]\n')
    expect(rename(text, 'status', 'a\\b')).toBe('views:\n  - type: table\n    order:\n      - note["a\\\\b"]\n')
  })

  it('em flow, o texto que não serve de escalar simples sai entre aspas duplas', () => {
    const text = 'views:\n  - type: table\n    order: [file.name, status]\n    columnSize: {status: 120}\n'
    expect(rename(text, 'status', 'Status 2')).toBe(
      'views:\n  - type: table\n    order: [file.name, "note[\\"Status 2\\"]"]\n    columnSize: {"note[\\"Status 2\\"]": 120}\n',
    )
    expect(rename(text, 'status', 'state')).toBe('views:\n  - type: table\n    order: [file.name, state]\n    columnSize: {state: 120}\n')
  })

  it('mantém aspas simples e duplas do original', () => {
    const text = `views:\n  - type: table\n    order:\n      - 'status'\n      - "note.status"\n      - 'note["status"]'\n`
    expect(rename(text, 'status', "it's")).toBe(
      `views:\n  - type: table\n    order:\n      - 'note["it''s"]'\n      - "note[\\"it's\\"]"\n      - 'note["it''s"]'\n`,
    )
  })

  it('renomear só a caixa é permitido', () => {
    const text = [
      'properties:',
      '  note.status:',
      '    displayName: status',
      'views:',
      '  - type: table',
      '    order:',
      '      - status',
      '    sort:',
      '      - property: note["status"]',
      '        direction: ASC',
      '',
    ].join('\n')
    expect(rename(text, 'status', 'Status')).toBe(
      [
        'properties:',
        '  note.Status:',
        '    displayName: Status',
        'views:',
        '  - type: table',
        '    order:',
        '      - Status',
        '    sort:',
        '      - property: note["Status"]',
        '        direction: ASC',
        '',
      ].join('\n'),
    )
  })

  it('nenhuma referência: devolve o texto igual', () => {
    const text = base('views:\n  - type: table\n    order:\n      - file.name\n')
    expect(renameBaseKey(text, 'status', 'state')).toEqual({ ok: true, text })
  })

  it('from igual a to: devolve o texto igual', () => {
    const text = 'views:\n  - type: table\n    order:\n      - STATUS\n'
    expect(renameBaseKey(text, 'status', 'status')).toEqual({ ok: true, text })
  })

  it('não toca em file., formula., this., nem em name e outros campos', () => {
    const text = [
      'properties:',
      '  formula.status:',
      '    displayName: status',
      'views:',
      '  - type: table',
      '    name: status',
      '    other: status',
      '    order:',
      '      - file.status',
      '      - formula.status',
      '      - this.status',
      '',
    ].join('\n')
    expect(renameBaseKey(text, 'status', 'state')).toEqual({ ok: true, text })
  })

  it('arquivo com CRLF, BOM, comentários e aspas: só as referências mudam', () => {
    const lines = (xs: string[]) => BOM + xs.join('\r\n') + '\r\n'
    const text = lines([
      '# Base de jogos',
      'filters:',
      '  and:',
      '    - file.inFolder("Games") # só a pasta',
      `    - 'status != "done"'`,
      'formulas:',
      `  dobro: 'note["status"] * 2' # fórmula`,
      'properties:',
      '  # a propriedade',
      '  "note.status": # chave entre aspas',
      `    displayName: 'status'`,
      '  formula.dobro:',
      '    displayName: Dobro',
      'views:',
      '  - type: table',
      '    name: "Tabela"',
      '    order:',
      '      - file.name',
      `      - 'status' # coluna`,
      '      # outra coluna',
      '      - "note[\\"status\\"]"',
      '    sort:',
      '      - property: note.status   # ordem',
      '        direction: ASC',
      '',
      '    columnSize:',
      '      note.status: 120 # largura',
    ])
    const expected = lines([
      '# Base de jogos',
      'filters:',
      '  and:',
      '    - file.inFolder("Games") # só a pasta',
      `    - 'status != "done"'`,
      'formulas:',
      `  dobro: 'note["status"] * 2' # fórmula`,
      'properties:',
      '  # a propriedade',
      '  "note.state": # chave entre aspas',
      `    displayName: 'state'`,
      '  formula.dobro:',
      '    displayName: Dobro',
      'views:',
      '  - type: table',
      '    name: "Tabela"',
      '    order:',
      '      - file.name',
      `      - 'state' # coluna`,
      '      # outra coluna',
      '      - "note[\\"state\\"]"',
      '    sort:',
      '      - property: note.state   # ordem',
      '        direction: ASC',
      '',
      '    columnSize:',
      '      note.state: 120 # largura',
    ])
    expect(rename(text, 'status', 'state')).toBe(expected)
  })

  it('chave __proto__ é uma chave como outra', () => {
    const text = 'properties:\n  __proto__:\n    displayName: __proto__\nviews:\n  - type: table\n    columnSize:\n      __proto__: 1\n'
    expect(rename(text, '__proto__', 'proto')).toBe(
      'properties:\n  proto:\n    displayName: proto\nviews:\n  - type: table\n    columnSize:\n      proto: 1\n',
    )
  })
})

describe('renameBaseKey: displayName', () => {
  it('igual ao nome velho vira o nome novo', () => {
    const text = 'properties:\n  note.status:\n    displayName: status\n'
    expect(rename(text, 'status', 'state')).toBe('properties:\n  note.state:\n    displayName: state\n')
  })

  it('igual à grafia citada (não ao from) também vira o nome novo', () => {
    const text = 'properties:\n  note.Status:\n    displayName: "Status"\n'
    expect(rename(text, 'status', 'state')).toBe('properties:\n  note.state:\n    displayName: "state"\n')
  })

  it('compara em NFC', () => {
    const nfd = 'situação'.normalize('NFD')
    const text = `properties:\n  note.situação:\n    displayName: ${nfd}\n`
    expect(rename(text, 'situação', 'fase')).toBe('properties:\n  note.fase:\n    displayName: fase\n')
  })

  it('personalizado fica', () => {
    const text = 'properties:\n  note.status:\n    displayName: Situação\n'
    expect(rename(text, 'status', 'state')).toBe('properties:\n  note.state:\n    displayName: Situação\n')
  })

  it('o nome novo no displayName sai como texto, não como note[...]', () => {
    const text = 'properties:\n  note.status:\n    displayName: status\n'
    expect(rename(text, 'status', 'Status 2')).toBe('properties:\n  note["Status 2"]:\n    displayName: Status 2\n')
  })
})

describe('renameBaseKey: recusas', () => {
  it('YAML ilegível', () => {
    expect(renameBaseKey('properties:\n  a: [1, 2\n', 'a', 'b')).toEqual({ ok: false })
    expect(renameBaseKey('a: 1\na: 2\n', 'a', 'b')).toEqual({ ok: false })
  })

  it('topo que não é mapa', () => {
    expect(renameBaseKey('- status\n', 'status', 'state')).toEqual({ ok: false })
  })

  it('documento vazio devolve o texto igual', () => {
    expect(renameBaseKey('', 'status', 'state')).toEqual({ ok: true, text: '' })
    expect(renameBaseKey('# só comentário\n', 'status', 'state')).toEqual({ ok: true, text: '# só comentário\n' })
  })

  it('nome novo que já está num mapa: a citação renomeada ganha e a órfã sai', () => {
    const text =
      'properties:\n  note.state:\n    displayName: b\n  note.status:\n    displayName: a\n' +
      'views:\n  - type: table\n    columnSize:\n      note.state: 2\n      # da largura\n      note.status: 1\n' +
      '    summaries:\n      status: Average\n      state: Sum\n'
    expect(rename(text, 'status', 'state')).toBe(
      'properties:\n  note.state:\n    displayName: a\n' +
        'views:\n  - type: table\n    columnSize:\n      # da largura\n      note.state: 1\n' +
        '    summaries:\n      state: Average\n',
    )
  })

  it('nome novo que já está numa lista: sem item repetido (order, sort)', () => {
    const text =
      'views:\n  - type: table\n    order:\n      - state\n      - status\n      - x\n' +
      '    sort:\n      - property: state\n        direction: DESC\n      - property: note.status\n        direction: ASC\n'
    expect(rename(text, 'status', 'state')).toBe(
      'views:\n  - type: table\n    order:\n      - state\n      - x\n' +
        '    sort:\n      - property: note.state\n        direction: ASC\n',
    )
    // Em flow, o Document é escrito de novo, e o comentário da linha fica.
    const flow = rename('views:\n  - order: [state, status, x] # c\n', 'status', 'state')
    expect(flow).toContain('# c')
    expect(flow.replace(/\s+/g, '')).toBe('views:-order:[state,x]#c')
  })

  it('alias que cita a chave por uma âncora fora dos lugares: recusa', () => {
    const text = 'views:\n  - type: table\n    name: &n status\n    order:\n      - *n\n'
    expect(renameBaseKey(text, 'status', 'state')).toEqual({ ok: false })
  })

  it('âncora num lugar que um filtro usa: recusa (o filtro mudaria)', () => {
    const text = 'filters: &f status\nviews:\n  - type: table\n    image: *f\n'
    expect(renameBaseKey(text, 'status', 'state')).toEqual({ ok: false })
  })

  it('chave de properties com âncora que o filtro usa: recusa (o filtro mudaria)', () => {
    const text = 'properties:\n  &k status:\n    width: 1\nfilters: *k\n'
    expect(renameBaseKey(text, 'status', 'state')).toEqual({ ok: false })
  })

  it('escalar em bloco (| ou >) citando a chave: recusa', () => {
    const text = 'views:\n  - type: table\n    image: |-\n      status\n'
    expect(renameBaseKey(text, 'status', 'state')).toEqual({ ok: false })
  })

  it('alias recursivo conta como ilegível (e não trava)', () => {
    const text = 'formulas:\n  x: &r [*r, *r, note.status]\nviews:\n  - type: table\n    image: status\n'
    expect(renameBaseKey(text, 'status', 'state')).toEqual({ ok: false })
    expect(removeBaseKey(text, 'status')).toEqual({ ok: false })
    expect(baseKeyUses(text, 'status')).toEqual({ filter: false, viewFilter: false, formula: false, view: false })
    const filter = 'filters: &f {and: [*f, *f]}\nviews:\n  - type: table\n    image: status\n'
    expect(baseKeyUses(filter, 'status')).toEqual({ filter: false, viewFilter: false, formula: false, view: false })
  })

  it('nome novo vazio com referência: recusa', () => {
    expect(renameBaseKey('views:\n  - type: table\n    image: status\n', 'status', '')).toEqual({ ok: false })
  })
})

// ─── removeBaseKey ────────────────────────────────────────────────────────────

describe('removeBaseKey: em bloco, por remendo de texto', () => {
  const KEEP: Record<string, string> = {
    properties: 'properties:\n  file.name:\n    width: 1\n',
    order: 'views:\n  - type: table\n    order:\n      - file.name\n',
    sort: 'views:\n  - type: table\n    sort:\n      - property: file.name\n        direction: DESC\n',
    columnSize: 'views:\n  - type: table\n    columnSize:\n      file.name: 200\n',
    summaries: 'views:\n  - type: table\n    summaries:\n      file.name: Sum\n',
  }
  const WITH: Record<string, (ref: string) => string> = {
    properties: ref => `properties:\n  ${ref}:\n    width: 1\n  file.name:\n    width: 1\n`,
    order: ref => `views:\n  - type: table\n    order:\n      - ${ref}\n      - file.name\n`,
    sort: ref =>
      `views:\n  - type: table\n    sort:\n      - property: ${ref}\n        direction: ASC\n      - property: file.name\n        direction: DESC\n`,
    columnSize: ref => `views:\n  - type: table\n    columnSize:\n      ${ref}: 120\n      file.name: 200\n`,
    summaries: ref => `views:\n  - type: table\n    summaries:\n      ${ref}: Average\n      file.name: Sum\n`,
  }
  for (const place of Object.keys(WITH)) {
    for (const [ref] of FORMS) {
      it(`${place}: ${ref}`, () => {
        expect(remove(base(WITH[place](ref)), 'status')).toBe(base(KEEP[place]))
      })
    }
  }
  for (const [ref] of FORMS) {
    it(`groupBy, groupBy solto e image: ${ref}`, () => {
      const text = base(
        `views:\n  - type: table\n    groupBy:\n      property: ${ref}\n      direction: DESC\n    image: ${ref}\n    name: Tabela\n` +
          `  - type: cards\n    groupBy: ${ref}\n    name: Cards\n`,
      )
      expect(remove(text, 'status')).toBe(base('views:\n  - type: table\n    name: Tabela\n  - type: cards\n    name: Cards\n'))
    })
  }

  it('tudo de uma vez, com comentários de outras linhas mantidos', () => {
    const text = base(
      [
        'properties:',
        '  note.status:',
        '    displayName: status',
        '  # comentário de propriedades',
        '  formula.dobro:',
        '    displayName: Dobro',
        'views:',
        '  - type: table',
        '    filters:',
        '      and:',
        '        - status == "x"',
        '    order:',
        '      - file.name',
        '      # comentário de outra linha',
        '      - status # sai junto',
        '      - note.price',
        '    sort:',
        '      - property: note.status',
        '        direction: ASC',
        '      - property: file.name',
        '        direction: DESC',
        '    groupBy:',
        '      property: note["status"]',
        '      direction: DESC',
        '    # depois do groupBy',
        "    image: note['status']",
        '    columnSize:',
        '      note.status: 120',
        '      file.name: 200',
        '    summaries:',
        '      status: Average',
        '      note.price: Sum',
        '',
      ].join('\n'),
    )
    expect(remove(text, 'status')).toBe(
      base(
        [
          'properties:',
          '  # comentário de propriedades',
          '  formula.dobro:',
          '    displayName: Dobro',
          'views:',
          '  - type: table',
          '    filters:',
          '      and:',
          '        - status == "x"',
          '    order:',
          '      - file.name',
          '      # comentário de outra linha',
          '      - note.price',
          '    sort:',
          '      - property: file.name',
          '        direction: DESC',
          '    # depois do groupBy',
          '    columnSize:',
          '      file.name: 200',
          '    summaries:',
          '      note.price: Sum',
          '',
        ].join('\n'),
      ),
    )
  })

  it('CRLF e BOM ficam', () => {
    const text = BOM + 'views:\r\n  - type: table\r\n    order:\r\n      - status # x\r\n      - file.name\r\n'
    expect(remove(text, 'STATUS')).toBe(BOM + 'views:\r\n  - type: table\r\n    order:\r\n      - file.name\r\n')
  })

  it('item de sort em flow numa lista em bloco sai pela linha', () => {
    const text = 'views:\n  - type: table\n    sort:\n      - {property: status, direction: ASC} # x\n      - {property: file.name, direction: DESC}\n'
    expect(remove(text, 'status')).toBe('views:\n  - type: table\n    sort:\n      - {property: file.name, direction: DESC}\n')
  })

  it('último item sem quebra de linha no fim do arquivo', () => {
    const text = 'views:\n  - type: table\n    order:\n      - file.name\n      - status'
    expect(remove(text, 'status')).toBe('views:\n  - type: table\n    order:\n      - file.name\n')
  })

  it('chave parecida fica (Status × Status 2)', () => {
    const text = 'views:\n  - type: table\n    order:\n      - Status\n      - note["Status 2"]\n      - Status 2\n'
    expect(remove(text, 'Status')).toBe('views:\n  - type: table\n    order:\n      - note["Status 2"]\n      - Status 2\n')
  })

  it('alias que cita a chave sai como item; a âncora fora dos lugares fica', () => {
    const text = 'views:\n  - type: table\n    name: &n status\n    order:\n      - *n\n      - file.name\n'
    expect(remove(text, 'status')).toBe('views:\n  - type: table\n    name: &n status\n    order:\n      - file.name\n')
  })
})

describe('removeBaseKey: pela API de Document', () => {
  it('em flow', () => {
    const text = 'views:\n  - type: table\n    order: [file.name, status, note.price]\n    columnSize: {note.status: 120, file.name: 200}\n'
    expect(remove(text, 'status')).toBe(
      'views:\n  - type: table\n    order: [ file.name, note.price ]\n    columnSize: { file.name: 200 }\n',
    )
  })

  it('o único item de order: fica a lista vazia', () => {
    const text = 'views:\n  - type: table\n    order:\n      - status\n    image: note.cover\n'
    expect(remove(text, 'status')).toBe('views:\n  - type: table\n    order: []\n    image: note.cover\n')
  })

  it('item que divide linha (primeiro par do item da lista)', () => {
    const text = 'views:\n  - image: status\n    type: table\n'
    expect(remove(text, 'status')).toBe('views:\n  - type: table\n')
  })

  it('mantém comentários, ordem, CRLF e BOM', () => {
    const text =
      BOM +
      [
        '# cabeçalho',
        'filters:',
        '  and:',
        '    - status != "done" # filtro',
        'views:',
        '  - type: table',
        '    # antes da ordem',
        '    order: [file.name, status]',
        '    # antes da imagem',
        '    image: note.cover # capa',
        '',
      ].join('\r\n')
    expect(remove(text, 'status')).toBe(
      BOM +
        [
          '# cabeçalho',
          'filters:',
          '  and:',
          '    - status != "done" # filtro',
          'views:',
          '  - type: table',
          '    # antes da ordem',
          '    order: [ file.name ]',
          '    # antes da imagem',
          '    image: note.cover # capa',
          '',
        ].join('\r\n'),
    )
  })

  it('comentário acima do item removido não se perde', () => {
    const text = 'views:\n  - type: table\n    order: [file.name, status]\n    columnSize:\n      # largura da situação\n      status: 1\n'
    const out = remove(text, 'status')
    expect(out).toContain('# largura da situação')
    expect(out).not.toMatch(/^\s*status: 1$/m)
  })
})

describe('removeBaseKey: casos de borda', () => {
  it('nenhuma referência: texto igual', () => {
    const text = base('views:\n  - type: table\n    order:\n      - file.name\n')
    expect(removeBaseKey(text, 'status')).toEqual({ ok: true, text })
  })

  it('YAML ilegível', () => {
    expect(removeBaseKey('views: [\n', 'status')).toEqual({ ok: false })
  })

  it('topo que não é mapa', () => {
    expect(removeBaseKey('just text\n', 'status')).toEqual({ ok: false })
  })

  it('documento vazio', () => {
    expect(removeBaseKey('', 'status')).toEqual({ ok: true, text: '' })
  })

  it('âncora removida que o filtro usa: recusa', () => {
    const text = 'views:\n  - type: table\n    order:\n      - &s status\n      - file.name\n    filters: *s\n'
    expect(removeBaseKey(text, 'status')).toEqual({ ok: false })
  })

  it('chave __proto__', () => {
    const text = 'views:\n  - type: table\n    columnSize:\n      __proto__: 1\n      file.name: 2\n'
    expect(remove(text, '__proto__')).toBe('views:\n  - type: table\n    columnSize:\n      file.name: 2\n')
  })
})

// ─── baseKeyUses ──────────────────────────────────────────────────────────────

describe('baseKeyUses', () => {
  const none = { filter: false, viewFilter: false, formula: false, view: false }

  it('filtro entendido', () => {
    expect(baseKeyUses('filters:\n  and:\n    - status != "done"\n', 'status')).toEqual({ ...none, filter: true })
    expect(baseKeyUses('filters: note["Situação"]\n', 'SITUAÇÃO')).toEqual({ ...none, filter: true })
  })

  it('filtro não entendido: leitura frouxa', () => {
    expect(baseKeyUses('filters: note.rating > 3\n', 'rating')).toEqual({ ...none, filter: true })
    expect(baseKeyUses('filters: note.rating > 3\n', 'other')).toEqual(none)
  })

  it('filtro de visão', () => {
    const text = 'views:\n  - type: table\n    filters:\n      and:\n        - note.rating > 3\n'
    expect(baseKeyUses(text, 'rating')).toEqual({ ...none, viewFilter: true })
  })

  it('fórmula', () => {
    expect(baseKeyUses('formulas:\n  ppu: note.price / note["age"]\n', 'age')).toEqual({ ...none, formula: true })
    expect(baseKeyUses('formulas:\n  ppu: note.price / note["age"]\n', 'price')).toEqual({ ...none, formula: true })
  })

  for (const [place, tpl] of PLACES) {
    for (const [ref] of FORMS) {
      it(`visão: ${place} com ${ref}`, () => {
        expect(baseKeyUses(fill(tpl, ref), 'Status')).toEqual({ ...none, view: true })
      })
    }
  }

  it('visão por alias', () => {
    expect(baseKeyUses('views:\n  - type: table\n    name: &n status\n    order:\n      - *n\n', 'status')).toEqual({
      ...none,
      view: true,
    })
  })

  it('tudo junto, e nada nos outros campos', () => {
    const text = base(
      'properties:\n  note.status:\n    displayName: x\nviews:\n  - type: table\n    name: status\n    filters: status == "a"\n',
    )
    expect(baseKeyUses(text, 'status')).toEqual({ filter: true, viewFilter: true, formula: true, view: true })
    expect(baseKeyUses('views:\n  - type: table\n    name: status\n    other: [status]\n', 'status')).toEqual(none)
    expect(baseKeyUses('properties:\n  formula.status:\n    displayName: status\n', 'status')).toEqual(none)
  })

  it('chave parecida não casa (Status × Status 2)', () => {
    const text = 'views:\n  - type: table\n    order:\n      - note["Status 2"]\n      - Status 2\n'
    expect(baseKeyUses(text, 'Status')).toEqual(none)
    expect(baseKeyUses(text, 'status 2')).toEqual({ ...none, view: true })
  })

  it('YAML ilegível, topo que não é mapa e vazio: tudo false', () => {
    expect(baseKeyUses('filters: [status\n', 'status')).toEqual(none)
    expect(baseKeyUses('- status\n', 'status')).toEqual(none)
    expect(baseKeyUses('', 'status')).toEqual(none)
  })

  it('BOM no começo não atrapalha', () => {
    expect(baseKeyUses(BOM + 'filters: status\n', 'status')).toEqual({ ...none, filter: true })
  })

  it('chave __proto__', () => {
    expect(baseKeyUses('formulas:\n  __proto__: note.x\nviews:\n  - order: [__proto__]\n', '__proto__')).toEqual({
      ...none,
      view: true,
    })
    expect(baseKeyUses('formulas:\n  __proto__: note.x\n', 'x')).toEqual({ ...none, formula: true })
  })
})
