import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { baseTester, parsedFilterOf } from '../../builder/bases'
import type { BaseNote } from '../../builder/base-filter'
import { compareText } from '../../builder/plugins/properties'
import { basePlaces, comparePlaceText, folderPlaces, isWaitingNote, type RelationPlace } from '../../builder/relation-places'
import type { PropertyType } from '../../builder/types'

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

interface Options {
  notes?: BaseNote[]
  types?: Record<string, PropertyType>
  name?: string
  base?: string
}

// `yaml` é o valor de `filters`, em YAML de fluxo. O grupo sai do próprio filtro, como no build.
function run(yaml: string, { notes = [], types = {}, name, base = 'Notes/My.base' }: Options = {}) {
  const text = `filters: ${yaml}\n`
  const parsed = parsedFilterOf(text)
  if (!parsed.ok) throw new Error(parsed.reason)
  const accepts = baseTester(text)
  const map = new Map(Object.entries(types))
  return basePlaces(parsed.filter, base, notes.filter(n => accepts(n) === true), k => map.get(k), name)
}

const and = (...items: string[]) => `{ and: [${items.map(q).join(', ')}] }`
const or = (...items: string[]) => `{ or: [${items.map(q).join(', ')}] }`
const not = (...items: string[]) => `{ not: [${items.map(q).join(', ')}] }`
// Uma expressão vira texto YAML; um grupo já montado entra como está.
const q = (s: string) => (s.startsWith('{ ') ? s : `'${s.replaceAll("'", "''")}'`)

const NO_PLACE = { places: [], problem: 'no-place' }
const place = (folder: string, fill: RelationPlace['fill'] = [], ask: string[] = []): RelationPlace => ({ folder, fill, ask })

describe('parsedFilterOf', () => {
  it('lê o filtro global e dá o motivo quando não lê', () => {
    expect(parsedFilterOf('filters: file.inFolder("A")')).toEqual({ ok: true, filter: { kind: 'in-folder', folder: 'A' } })
    expect(parsedFilterOf('views: []')).toEqual({ ok: false, reason: 'sem filtro global' })
    expect(parsedFilterOf(null)).toEqual({ ok: false, reason: 'não consegui ler o arquivo' })
  })
})

describe('basePlaces: pastas', () => {
  it('uma pasta', () => {
    expect(run(and('file.inFolder("Places/Regions")', 'file.ext == "md"'))).toEqual({ places: [place('Places/Regions')] })
  })

  it('or de duas pastas: dois lugares, em ordem de texto', () => {
    expect(run(or('file.inFolder("Zeta")', 'file.folder == "Área"'))).toEqual({ places: [place('Área'), place('Zeta')] })
  })

  it('método de pasta: as pastas do grupo que o satisfazem', () => {
    const f = and('file.inFolder("C")', 'file.folder.endsWith("/Chapters")')
    const notes = [note('C/Y/Chapters/1'), note('C/X/Chapters/1'), note('C/X/Chapters/2'), note('C/X/Other')]
    expect(run(f, { notes })).toEqual({ places: [place('C/X/Chapters'), place('C/Y/Chapters')] })
    expect(run(f)).toEqual(NO_PLACE)
  })

  it('método de pasta que a própria pasta do inFolder satisfaz não depende do grupo', () => {
    expect(run(and('file.inFolder("C")', 'file.folder.startsWith("C")'))).toEqual({ places: [place('C')] })
  })

  it('sem pasta nenhuma: a do próprio .base, e / na raiz', () => {
    expect(run('Kind == "x"')).toEqual({ places: [place('Notes', [{ key: 'Kind', value: 'x' }])] })
    expect(run('file.ext == "md"', { base: 'My.base' })).toEqual({ places: [place('/')] })
  })

  it('duas pastas, uma dentro da outra, no mesmo and: a de dentro', () => {
    expect(run(and('file.inFolder("A")', 'file.inFolder("A/B")'))).toEqual({ places: [place('A/B')] })
    expect(run(and('file.inFolder("A")', 'file.inFolder("B")'))).toEqual(NO_PLACE)
  })

  it('condição negada não tira a pasta principal, e tira a que ela exclui', () => {
    expect(run(and('file.inFolder("A")', not('file.folder.endsWith("/Old")')))).toEqual({ places: [place('A')] })
    expect(run(and('file.inFolder("A/Old")', not('file.folder.endsWith("/Old")')))).toEqual(NO_PLACE)
  })

  it('usa a grafia do disco e junta grafias da mesma pasta', () => {
    const notes = [note('Places/Regions/North/a')]
    expect(run('file.inFolder("places/regions/")', { notes })).toEqual({ places: [place('Places/Regions')] })
    expect(run(or('file.inFolder("Places")', 'file.inFolder("places")'))).toEqual({ places: [place('Places')] })
    const nfd = 'A\u0301rea'
    expect(run('file.folder == "\u00c1rea"', { notes: [note(`${nfd}/a`)] })).toEqual({ places: [place(nfd)] })
  })

  it('pasta que o app não aceita como caminho não vira lugar', () => {
    expect(run('file.inFolder("../Out")')).toEqual(NO_PLACE)
    expect(run('file.inFolder(".hidden")')).toEqual(NO_PLACE)
  })

  it('outra extensão não é nota', () => {
    expect(run(and('file.inFolder("A")', 'file.ext == "canvas"'))).toEqual(NO_PLACE)
  })
})

describe('basePlaces: valores', () => {
  it('contains numa lista vira lista; em texto, texto', () => {
    const f = and('file.inFolder("P")', 'Tags.contains("City")')
    expect(run(f, { types: { Tags: 'tags' } })).toEqual({ places: [place('P', [{ key: 'Tags', value: ['City'] }])] })
    expect(run(f, { types: { Tags: 'text' } })).toEqual({ places: [place('P', [{ key: 'Tags', value: 'City' }])] })
  })

  it('contains sem tipo declarado: tags pelo nome, lista pelas notas, senão texto', () => {
    expect(run(and('file.inFolder("P")', 'tags.contains("a")')).places[0].fill).toEqual([{ key: 'tags', value: ['a'] }])
    const f = and('file.inFolder("P")', 'Kind.contains("a")')
    expect(run(f).places[0].fill).toEqual([{ key: 'Kind', value: 'a' }])
    expect(run(f, { notes: [note('P/1', { kind: ['a', 'b'] })] }).places[0].fill).toEqual([{ key: 'kind', value: ['a'] }])
  })

  it('dois contains da mesma chave: a lista leva os dois; o texto pede', () => {
    const f = and('file.inFolder("P")', 'Tags.contains("A")', 'tags.contains("B")')
    expect(run(f, { types: { Tags: 'multitext' } })).toEqual({ places: [place('P', [{ key: 'Tags', value: ['A', 'B'] }])] })
    expect(run(f, { types: { Tags: 'text' } })).toEqual({ places: [place('P', [], ['Tags'])] })
    expect(run(and('Kind.contains("ab")', 'Kind.contains("abc")')).places[0].fill).toEqual([{ key: 'Kind', value: 'abc' }])
  })

  it('número e booleano ficam no tipo do filtro', () => {
    expect(run(and('Level == 3', 'Done == false'))).toEqual({
      places: [place('Notes', [{ key: 'Level', value: 3 }, { key: 'Done', value: false }])],
    })
  })

  it('valor que não cabe no tipo declarado tira o lugar', () => {
    expect(run('Kind == "x"', { types: { Kind: 'multitext' } })).toEqual(NO_PLACE)
    expect(run('Level == "3"', { types: { Level: 'number' } })).toEqual(NO_PLACE)
    expect(run('Level.contains("3")', { types: { Level: 'number' } })).toEqual(NO_PLACE)
    // Mesmo com outra chave por preencher, que salvaria um lugar apenas rejeitado.
    expect(run(and('Kind == "x"', 'Scale'), { types: { Kind: 'multitext' } })).toEqual(NO_PLACE)
    // Preenchida, a chave daria indefinido na base inteira.
    expect(run(and('Kind', 'Kind != "x"'), { types: { Kind: 'multitext' } })).toEqual(NO_PLACE)
  })

  it('um pedaço de data não é data: pede', () => {
    expect(run('Day.contains("2026")', { types: { Day: 'date' } })).toEqual({ places: [place('Notes', [], ['Day'])] })
  })

  it('pedaço igual a um valor recusado por != ainda pode ser completado', () => {
    const f = and('file.inFolder("P")', 'Kind.contains("City")', 'Kind != "City"')
    const notes = [note('P/1', { Kind: 'Old City' }), note('P/2', { Kind: 'New City' })]
    expect(run(f, { notes, types: { Kind: 'text' } })).toEqual({ places: [place('P', [], ['Kind'])] })
    expect(run(and('Kind.contains("City")', '!Kind', 'Scale'))).toEqual(NO_PLACE)
  })

  it('"tem valor" num checkbox só se cumpre com true', () => {
    const types: Record<string, PropertyType> = { Done: 'checkbox' }
    expect(run('Done', { types })).toEqual({ places: [place('Notes', [{ key: 'Done', value: true }])] })
    expect(run(and('Done', 'Done != true', 'Scale'), { types })).toEqual(NO_PLACE)
    expect(run(and('Done', '!Done', 'Scale'), { types })).toEqual(NO_PLACE)
  })

  it('a chave sai na grafia mais comum das notas do grupo; no empate, a primeira em ordem de texto', () => {
    const f = and('kind == "x"', 'scale')
    const a = note('N/1', { Kind: 'x', Scale: 1 })
    const b = note('N/2', { KIND: 'x', Scale: 2 })
    const c = note('N/3', { KIND: 'x', scale: 3 })
    expect(run(f, { notes: [a, b, c] })).toEqual({ places: [place('Notes', [{ key: 'KIND', value: 'x' }], ['Scale'])] })
    const first = ['Kind', 'KIND'].sort(compareText)[0]
    expect(run(f, { notes: [a, b] }).places[0].fill[0].key).toBe(first)
    expect(run(f, { notes: [b, a] }).places[0].fill[0].key).toBe(first)
    expect(run(f)).toEqual({ places: [place('Notes', [{ key: 'kind', value: 'x' }], ['scale'])] })
  })

  it('negada não pede nada', () => {
    expect(run(and('file.inFolder("P")', 'Kind != "x"', '!Archived', not('Tags.contains("Old")')))).toEqual({ places: [place('P')] })
  })

  it('negação de grupo vai às folhas: not de or, not de and, dupla negação', () => {
    expect(run(not('Kind != "x"', 'Archived'))).toEqual({ places: [place('Notes', [{ key: 'Kind', value: 'x' }])] })
    expect(run(not(and('Kind != "x"', 'file.ext == "md"')))).toEqual({ places: [place('Notes', [{ key: 'Kind', value: 'x' }])] })
    expect(run(not(not('file.inFolder("A")', 'file.inFolder("B")')))).toEqual({ places: [place('A'), place('B')] })
  })

  it('alternativa contraditória sai, mesmo com outra chave por preencher', () => {
    expect(run(and('Kind == "x"', 'Kind == "y"', 'Scale'))).toEqual(NO_PLACE)
    expect(run(and('Kind == "x"', 'kind != "x"', 'Scale'))).toEqual(NO_PLACE)
    expect(run(and('Scale', '!scale'))).toEqual(NO_PLACE)
    expect(run(and('Done == false', 'Done', 'Scale'))).toEqual(NO_PLACE)
    expect(run(and('Tags.contains("A")', '!Tags.contains("A")', 'Scale'), { types: { Tags: 'tags' } })).toEqual(NO_PLACE)
    expect(run(and('T.contains("ab")', 'T.contains("cd")', '!T.contains("a")'))).toEqual(NO_PLACE)
    expect(run(or(and('file.inFolder("A")', 'Kind', '!Kind'), 'file.inFolder("B")'))).toEqual({ places: [place('B')] })
  })

  it('chaves iguais sem caixa ou em outra forma Unicode são uma só', () => {
    expect(run(or('A\u00e7\u00e3o == "x"', 'ac\u0327a\u0303o == "x"'))).toEqual({
      places: [place('Notes', [{ key: 'A\u00e7\u00e3o', value: 'x' }])],
    })
    expect(run(and('Scale', 'scale == "x"')).places).toEqual([place('Notes', [{ key: 'Scale', value: 'x' }])])
  })

  it('chave com nome de membro de Object', () => {
    expect(run('note["__proto__"] == "x"')).toEqual({ places: [place('Notes', [{ key: '__proto__', value: 'x' }])] })
    expect(run('note["constructor"]')).toEqual({ places: [place('Notes', [], ['constructor'])] })
  })
})

describe('basePlaces: valor que cita imagem do vault', () => {
  it.each(['Cover == "img/a.png"', 'Cover == "[[a.png]]"', 'Text == "x ![[a.png]]"', 'Tags.contains("a.png")'])('%s: sem lugar', cond => {
    expect(run(and('file.inFolder("P")', cond, 'Scale'), { types: { Tags: 'tags' } })).toEqual({ places: [], problem: 'no-place' })
  })

  it('a alternativa que não pede imagem segue, sem o valor da outra', () => {
    const image = 'Cover == "a.png"'
    for (const cond of [or(image, 'Kind == "x"'), or('Kind == "x"', image)]) {
      expect(run(and('file.inFolder("P")', cond))).toEqual({ places: [place('P', [{ key: 'Kind', value: 'x' }])] })
    }
  })

  it('a imagem que as notas da pasta têm em comum não se copia: fica por preencher', () => {
    const notes = [note('P/1', { Cover: 'a.png' }), note('P/2', { Cover: 'a.png' })]
    expect(run(and('file.inFolder("P")', 'Cover'), { notes })).toEqual({ places: [place('P', [], ['Cover'])] })
  })
})

describe('basePlaces: alternativas da mesma pasta', () => {
  it('o que varia vai para ask; o que é igual fica em fill', () => {
    const types: Record<string, PropertyType> = { Tags: 'tags' }
    expect(run(and('file.inFolder("P")', or('Tags.contains("A")', 'Tags.contains("B")')), { types })).toEqual({
      places: [place('P', [], ['Tags'])],
    })
    expect(run(and('file.inFolder("P")', 'Kind == "x"', or('Tags.contains("A")', 'Tags.contains("B")')), { types })).toEqual({
      places: [place('P', [{ key: 'Kind', value: 'x' }], ['Tags'])],
    })
    expect(run(or(and('Kind == "x"', 'Scale'), and('Kind == "x"', 'Level == 1')))).toEqual({
      places: [place('Notes', [{ key: 'Kind', value: 'x' }], ['Scale', 'Level'])],
    })
  })

  it('a mesma lista em outra ordem é igual', () => {
    const a = and('Tags.contains("A")', 'Tags.contains("B")')
    const b = and('Tags.contains("B")', 'Tags.contains("A")')
    expect(run(or(a, b), { types: { Tags: 'tags' } })).toEqual({ places: [place('Notes', [{ key: 'Tags', value: ['A', 'B'] }])] })
  })

  it('lugar que já entra na base não pede nada', () => {
    expect(run(or('file.inFolder("P")', and('file.inFolder("P")', 'Kind')))).toEqual({ places: [place('P')] })
    // A pasta de dentro já é aceita pela alternativa da de fora.
    expect(run(or('file.inFolder("P")', and('file.inFolder("P/Q")', 'Kind')))).toEqual({ places: [place('P'), place('P/Q')] })
  })
})

describe('basePlaces: valor que as notas da pasta já têm', () => {
  const folders = ['A', 'B', 'C', 'D', 'E']
  const FIVE = and('Scale', or(...folders.map(f => `file.inFolder("${f}")`)))

  it('duas ou mais notas de mesmo valor preenchem; valores mistos ou uma nota só pedem', () => {
    const notes = [
      ...[1, 2, 3, 4].map(i => note(`A/${i}`, { Scale: 'Continent' })),
      note('B/1', { Scale: 'City' }), note('B/2', { Scale: 'Country' }),
      note('C/1', { Scale: 'Continent' }),
      note('D/1', { Scale: 'City' }), note('D/2', { scale: 'City' }), note('D/3'),
    ]
    expect(run(FIVE, { notes })).toEqual({
      places: [
        place('A', [{ key: 'Scale', value: 'Continent' }]),
        place('B', [], ['Scale']),
        place('C', [], ['Scale']),
        place('D', [{ key: 'Scale', value: 'City' }]),
        place('E', [], ['Scale']),
      ],
    })
  })

  it('a subpasta conta na pasta, menos quando ela mesma é um lugar', () => {
    const notes = [
      note('A/1', { Scale: 'Continent' }), note('A/2', { Scale: 'Continent' }),
      note('A/Sub/1', { Scale: 'City' }), note('A/Sub/2', { Scale: 'City' }),
    ]
    expect(run(and('Scale', 'file.inFolder("A")'), { notes })).toEqual({ places: [place('A', [], ['Scale'])] })
    expect(run(and('Scale', or('file.inFolder("A")', 'file.inFolder("A/Sub")')), { notes })).toEqual({
      places: [place('A', [{ key: 'Scale', value: 'Continent' }]), place('A/Sub', [{ key: 'Scale', value: 'City' }])],
    })
  })

  it('lista: compara o conjunto e preenche lista, também de um valor solto', () => {
    const f = and('file.inFolder("A")', 'Tags')
    const types: Record<string, PropertyType> = { Tags: 'tags' }
    expect(run(f, { types, notes: [note('A/1', { Tags: ['x', 'y'] }), note('A/2', { Tags: ['y', 'x'] })] })).toEqual({
      places: [place('A', [{ key: 'Tags', value: ['x', 'y'] }])],
    })
    expect(run(f, { types, notes: [note('A/1', { Tags: 'x' }), note('A/2', { Tags: ['x'] })] })).toEqual({
      places: [place('A', [{ key: 'Tags', value: ['x'] }])],
    })
  })

  it('valor que não cabe no tipo declarado, ou que não é um valor simples, não preenche', () => {
    const two = (v: unknown) => [note('A/1', { K: v }), note('A/2', { K: v })]
    const f = and('file.inFolder("A")', 'K')
    expect(run(f, { types: { K: 'number' }, notes: two('x') })).toEqual({ places: [place('A', [], ['K'])] })
    expect(run(f, { notes: two({ a: 1 }) })).toEqual({ places: [place('A', [], ['K'])] })
    expect(run(f, { notes: two([1, 2]) })).toEqual({ places: [place('A', [], ['K'])] })
  })
})

describe('basePlaces: nome da nota', () => {
  it('file.name != só pesa quando o nome é conhecido', () => {
    const f = and('file.inFolder("A")', 'file.name != "Index"')
    expect(run(f, { name: 'Index' })).toEqual(NO_PLACE)
    expect(run(f, { name: 'Other' })).toEqual({ places: [place('A')] })
    expect(run(f)).toEqual({ places: [place('A')] })
  })

  it('file.name == só vale para a nota com esse nome', () => {
    const f = or(and('file.inFolder("A")', 'file.name == "Index"'), and('file.inFolder("B")', 'Kind'))
    expect(run(f)).toEqual({ places: [place('B', [], ['Kind'])] })
    expect(run(f, { name: 'Index' })).toEqual({ places: [place('A'), place('B', [], ['Kind'])] })
    expect(run(f, { name: 'Other' })).toEqual({ places: [place('B', [], ['Kind'])] })
  })
})

describe('basePlaces: teto de alternativas', () => {
  const ors = (n: number) => and(...Array.from({ length: n }, (_, i) => or(`A${i} == 1`, `B${i} == 1`)))

  it('64 passam, 128 não', () => {
    expect(run(ors(6)).places).toHaveLength(1)
    expect(run(ors(7))).toEqual({ places: [], problem: 'filter-too-big' })
  })

  it('a conta vem antes de abrir: um filtro enorme responde na hora', () => {
    expect(run(ors(2000))).toEqual({ places: [], problem: 'filter-too-big' })
    // De Morgan: o not de vários and abre alternativas do mesmo jeito.
    const nots = and(...Array.from({ length: 7 }, (_, i) => not(and(`A${i}`, `B${i}`))))
    expect(run(nots)).toEqual({ places: [], problem: 'filter-too-big' })
  })
})

describe('folderPlaces', () => {
  it('um lugar, sem fill nem ask', () => {
    expect(folderPlaces('People')).toEqual({ places: [place('People')] })
  })
})

describe('isWaitingNote', () => {
  const waits = (yaml: string, p: RelationPlace, n: BaseNote) => {
    const parsed = parsedFilterOf(`filters: ${yaml}\n`)
    if (!parsed.ok) throw new Error(parsed.reason)
    return isWaitingNote(parsed.filter, p, n)
  }
  const inP = (...items: string[]) => and('file.inFolder("P")', 'Scale', ...items)
  const p = place('P', [], ['Scale'])

  it('fora da base, na pasta ou subpasta, e só falta preencher a chave', () => {
    expect(waits(inP(), p, note('P/X'))).toBe(true)
    expect(waits(inP(), p, note('p/Sub/X', { scale: null }))).toBe(true)
    expect(waits(inP(), p, note('P/X', { Scale: '' }))).toBe(true)
    expect(waits(inP(), p, note('P/X', { Scale: [] }))).toBe(true)
    // Duas chaves por preencher, uma já preenchida.
    expect(waits(inP('Kind'), place('P', [], ['Scale', 'Kind']), note('P/X', { Kind: 'a' }))).toBe(true)
    // Negação de desconhecido é desconhecido; a grafia da chave no lugar é a das notas.
    expect(waits(and('scale', not('Scale == "x"')), p, note('P/X'))).toBe(true)
  })

  it('não: aceita, em outra pasta, tudo preenchido, lugar sem ask ou nota não lida', () => {
    expect(waits(inP(), p, note('P/X', { Scale: 'City' }))).toBe(false)
    expect(waits(or('Scale', 'file.inFolder("P")'), p, note('P/X'))).toBe(false)
    expect(waits('Scale', p, note('POld/X'))).toBe(false)
    expect(waits(inP(), p, note('P/X', { Scale: 0 }))).toBe(false)
    expect(waits(inP(), place('P'), note('P/X'))).toBe(false)
    expect(waits(inP(), p, { ...note('P/X'), unread: true })).toBe(false)
  })

  it('não: outra condição a exclui, e preencher não bastaria', () => {
    expect(waits(inP(not('file.inFolder("P/Old")')), p, note('P/Old/X'))).toBe(false)
    expect(waits(and('file.folder == "P"', 'Scale'), p, note('P/Sub/X'))).toBe(false)
    expect(waits(inP('!Archived'), p, note('P/X', { Archived: true }))).toBe(false)
    expect(waits(inP('file.name != "Index"'), p, note('P/Index'))).toBe(false)
    const filled = place('P', [{ key: 'Kind', value: 'x' }], ['Scale'])
    expect(waits(inP('Kind == "x"'), filled, note('P/X', { Kind: 'y' }))).toBe(false)
    expect(waits(inP('Kind == "x"'), filled, note('P/X', { Kind: 'x' }))).toBe(true)
  })

  it('folha indefinida por si só não é espera, nem negada; num or, a chave que falta ainda basta', () => {
    const n = note('P/X', { Kind: ['x'] })
    expect(waits(inP('Kind == "x"'), p, n)).toBe(false)
    expect(waits(inP('Kind != "x"'), p, n)).toBe(false)
    expect(waits(or('Kind == "x"', 'Scale'), p, n)).toBe(true)
    // Preenchida com um valor que o filtro não compara.
    expect(waits(and('Kind', 'Kind == "x"'), place('P', [], ['Kind']), n)).toBe(false)
  })
})

describe('relation-places: módulo', () => {
  it('a ordem de texto é a do compareText', () => {
    const list = ['b', 'Á', 'a', 'A\u0301', 'Z', 'ç', 'c', 'a/b', '/']
    expect([...list].sort(comparePlaceText)).toEqual([...list].sort(compareText))
  })

  it('não puxa node:fs, nem por outro módulo', () => {
    const root = path.resolve(__dirname, '../..')
    const seen = new Set<string>()
    const visit = (file: string) => {
      if (seen.has(file)) return
      seen.add(file)
      const src = readFileSync(file, 'utf8')
      for (const m of src.matchAll(/^import (?!type )[^;]*? from '([^']+)'/gm)) {
        expect(m[1], file).not.toMatch(/^(node:|fs$|path$)/)
        if (m[1].startsWith('@/')) visit(path.join(root, `${m[1].slice(2)}.ts`))
        else if (m[1].startsWith('.')) visit(path.join(path.dirname(file), `${m[1]}.ts`))
      }
    }
    visit(path.join(root, 'builder/relation-places.ts'))
    expect(seen.size).toBeGreaterThan(2)
  })
})
