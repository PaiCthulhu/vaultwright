import { describe, it, expect } from 'vitest'
import type { BaseNote } from '../../builder/base-filter'
import { parsedFilterOf, resolveBases, type BaseFile } from '../../builder/bases'
import { LinkResolver } from '../../builder/link-resolver'
import { EMPTY_PROPERTY_CONFIG, parseVaultwrightProperties, type PropertyConfig } from '../../builder/property-types'
import { isWaitingNote } from '../../builder/relation-places'
import { collectRelationTargets, createTargetIndex } from '../../builder/relation-targets'
import type { PageProperty, PropertyType } from '../../builder/types'
import { baseView } from '../../builder/vaultwright'

type Fm = Record<string, unknown>

function noteOf(path: string, frontmatter: Fm): BaseNote {
  const slash = path.lastIndexOf('/')
  return { path, name: path.slice(slash + 1), folder: slash === -1 ? '/' : path.slice(0, slash), ext: 'md', frontmatter }
}

interface Setup {
  notes: Record<string, Fm>
  bases?: Record<string, string>
  config?: object
  types?: Record<string, PropertyType>
  hidden?: (folder: string) => boolean
  /** Pastas sem nota que existem no disco. */
  disk?: string[]
}

function setup({ notes: raw, bases = {}, config: json, types = {}, hidden = () => false, disk = [] }: Setup) {
  const notes = Object.entries(raw).map(([p, fm]) => noteOf(p, fm))
  const files: BaseFile[] = Object.entries(bases).map(([path, text]) => ({ path, text }))
  const set = resolveBases(files, notes)
  const config: PropertyConfig = {
    ...EMPTY_PROPERTY_CONFIG,
    ...(json ? parseVaultwrightProperties(JSON.stringify({ version: 2, ...json }))! : {}),
    types: new Map(Object.entries(types)),
  }
  const warns: string[] = []
  const diskCalls: string[] = []
  const resolver = new LinkResolver(notes.map(n => ({ absolutePath: `/v/${n.path}.md`, relativePath: n.path, title: n.name })))
  const index = createTargetIndex({
    notes, files, groups: set.groups, config, resolver,
    isShownFolder: f => !hidden(f),
    folderState: f => {
      diskCalls.push(f)
      const found = disk.find(d => d.toLowerCase() === f.toLowerCase())
      return found === undefined ? { kind: 'missing', folder: f } : { kind: 'folder', folder: found }
    },
    warn: m => warns.push(m),
  })
  const allBases = files.map(f => f.path)
  const collect = (pages: { base?: string; properties?: PageProperty[] }[] = []) =>
    collectRelationTargets(pages, set.groups, config, b => baseView(config, b, allBases), index, resolver, m => warns.push(m))
  return { index, collect, warns, diskCalls }
}

const row = (key: string, value: string[], extra: Partial<PageProperty> = {}): PageProperty => ({
  key, type: 'multitext', value, html: '', relation: true, ...extra,
})
const paths = (list: { path: string }[]) => list.map(c => c.path)

const PLACES = 'filters:\n  and:\n    - or:\n        - file.inFolder("World/Cities")\n        - file.inFolder("World/Regions")\n    - Scale\n'
const WORLD: Record<string, Fm> = {
  'World/Cities/Alpha': { Scale: 'City' },
  'World/Cities/Draft': {},
  'World/Regions/Beta': { Scale: 'Region' },
  'World/Regions/Gamma': { Scale: 'Region' },
  'Other/Delta': { Scale: 'City' },
}

describe('createTargetIndex', () => {
  it('alvo .base: os candidatos do grupo, de todas as pastas, sem a nota que o filtro exclui', () => {
    const { index } = setup({ notes: WORLD, bases: { 'World/Places.base': PLACES } })
    const t = index.get(index.canonical('World/Places.base'))
    expect(t.candidates).toEqual([
      { link: '[[Alpha]]', label: 'Alpha', path: 'World/Cities/Alpha' },
      { link: '[[Beta]]', label: 'Beta', path: 'World/Regions/Beta' },
      { link: '[[Gamma]]', label: 'Gamma', path: 'World/Regions/Gamma' },
    ])
    expect(t.places).toEqual([
      { folder: 'World/Cities', fill: [], ask: ['Scale'] },
      { folder: 'World/Regions', fill: [{ key: 'Scale', value: 'Region' }], ask: [] },
    ])
    expect(t.outside).toEqual([{ link: '[[Draft]]', label: 'Draft', path: 'World/Cities/Draft', ask: ['Scale'] }])
    expect('problem' in t).toBe(false)
  })

  it('nota em duas bases é candidata nas duas', () => {
    const { index } = setup({
      notes: { 'A/One': { x: 1 }, 'A/Two': {} },
      bases: { 'A.base': 'filters: file.inFolder("A")\n', 'X.base': 'filters: x\n' },
    })
    expect(paths(index.get('A.base').candidates)).toEqual(['A/One', 'A/Two'])
    expect(paths(index.get('X.base').candidates)).toEqual(['A/One'])
  })

  it('outside deixa de fora a nota que o filtro exclui por outro motivo, e pede só o que falta', () => {
    const { index } = setup({
      notes: {
        'N/In': { kind: 'a', state: 'x' },
        'N/In2': { kind: 'b', state: 'y' },
        'N/Half': { kind: 'a' },
        'N/Empty': {},
        'N/Closed': { closed: true },
        'Elsewhere/Zed': {},
      },
      bases: { 'N.base': 'filters:\n  and:\n    - file.inFolder("N")\n    - kind\n    - state\n    - "!closed"\n' },
    })
    expect(index.get('N.base').outside.map(o => [o.path, o.ask])).toEqual([
      ['N/Empty', ['kind', 'state']],
      ['N/Half', ['state']],
    ])
  })

  it('nota em lugares aninhados aparece uma vez, pelo mais fundo', () => {
    const { index } = setup({
      notes: { 'P/One': { a: 1 }, 'P/Two': { a: 2 }, 'P/Sub/Three': { b: 1 }, 'P/Sub/Four': { b: 2 }, 'P/Sub/New': {} },
      bases: {
        'P.base': 'filters:\n  or:\n    - and:\n        - file.inFolder("P")\n        - a\n    - and:\n        - file.inFolder("P/Sub")\n        - b\n',
      },
    })
    expect(index.get('P.base').outside.map(o => [o.path, o.ask])).toEqual([['P/Sub/New', ['b']]])
  })

  it('outside é o mesmo de provar cada nota em cada lugar, do mais fundo ao mais raso', () => {
    const notes: Record<string, Fm> = {}
    const dirs = ['P', 'P/Sub', 'P/Sub/Deep', 'p2', 'Q', 'P/Other']
    for (let i = 0; i < 120; i++) {
      notes[`${dirs[i % dirs.length]}/N${i}`] = {
        ...(i % 2 ? { a: i } : {}), ...(i % 3 ? { b: i } : {}), ...(i % 5 ? {} : { closed: true }),
      }
    }
    const text = 'filters:\n  or:\n    - and: [\'file.inFolder("P")\', a, b, "!closed"]\n' +
      '    - and: [\'file.inFolder("P/Sub")\', b, c]\n    - and: [\'file.inFolder("P2")\', c]\n'
    const { index } = setup({ notes, bases: { 'P.base': text } })
    const parsed = parsedFilterOf(text)
    if (!parsed.ok) throw new Error(parsed.reason)
    const t = index.get('P.base')
    const places = [...t.places].sort((x, y) => y.folder.split('/').length - x.folder.split('/').length)
    const expected = Object.entries(notes).flatMap(([p, fm]) => {
      const place = places.find(l => isWaitingNote(parsed.filter, l, noteOf(p, fm)))
      return place ? [[p, place.ask.filter(k => !(k in fm))]] : []
    })
    expect(expected.length).toBeGreaterThan(20)
    expect(new Map(t.outside.map(o => [o.path, o.ask]))).toEqual(new Map(expected as [string, string[]][]))
  })

  it('pasta em outra forma Unicode é o mesmo alvo', () => {
    const { index } = setup({ notes: { 'Estac\u0327o\u0303es/Alpha': {} } })
    expect(index.canonical('estações')).toBe('Estac\u0327o\u0303es')
    expect(paths(index.get('Estações').candidates)).toEqual(['Estac\u0327o\u0303es/Alpha'])
  })

  it('lugar numa pasta com nota de fora da base: a grafia do disco, sem ir a ele', () => {
    const { index, diskCalls } = setup({ notes: { 'World/New': {} }, bases: { 'P.base': 'filters:\n  and: [\'file.inFolder("world")\', Scale]\n' } })
    const t = index.get('P.base')
    expect(t.places.map(p => p.folder)).toEqual(['World'])
    expect(paths(t.outside)).toEqual(['World/New'])
    expect(diskCalls).toEqual([])
  })

  it('alvo inexistente e base não suportada', () => {
    const { index } = setup({ notes: WORLD, bases: { 'Bad.base': 'filters: file.hasTag("x")\n' } })
    const empty = { candidates: [], outside: [], places: [] }
    expect(index.get('Gone.base')).toEqual({ ...empty, problem: 'missing-target' })
    expect(index.get('Gone')).toEqual({ ...empty, problem: 'missing-target' })
    expect(index.get('Bad.base')).toEqual({ ...empty, problem: 'unsupported-base' })
  })

  it('filtro com alternativas demais: candidatos sim, lugares não', () => {
    const or = (k: string) => `    - or: [${Array.from({ length: 9 }, (_, i) => `'${k} == "${i}"'`).join(', ')}]\n`
    const { index } = setup({
      notes: { 'A/One': { a: '1', b: '2' } },
      bases: { 'Big.base': `filters:\n  and:\n${or('a')}${or('b')}` },
    })
    const t = index.get('Big.base')
    expect(paths(t.candidates)).toEqual(['A/One'])
    expect(t).toMatchObject({ outside: [], places: [], problem: 'filter-too-big' })
  })

  it('alvo pasta: um lugar, na grafia do disco; o mesmo alvo para as duas caixas', () => {
    const { index, diskCalls } = setup({ notes: WORLD })
    expect(index.canonical('world/cities')).toBe('World/Cities')
    expect(index.get(index.canonical('world/cities'))).toEqual({
      candidates: [
        { link: '[[Alpha]]', label: 'Alpha', path: 'World/Cities/Alpha' },
        { link: '[[Draft]]', label: 'Draft', path: 'World/Cities/Draft' },
      ],
      outside: [],
      places: [{ folder: 'World/Cities', fill: [], ask: [] }],
    })
    expect(diskCalls).toEqual([])
  })

  it('pasta sem nota que existe no disco aceita criar', () => {
    const { index } = setup({ notes: WORLD, disk: ['New'] })
    expect(index.canonical('new')).toBe('New')
    expect(index.get('New')).toEqual({ candidates: [], outside: [], places: [{ folder: 'New', fill: [], ask: [] }] })
  })

  it('lugar que o app não varre sai; sem nenhum, no-place', () => {
    const { index } = setup({
      notes: WORLD, bases: { 'World/Places.base': PLACES }, disk: ['Private'],
      hidden: f => f === 'World/Cities' || f === 'Private',
    })
    const t = index.get('World/Places.base')
    expect(t.places.map(p => p.folder)).toEqual(['World/Regions'])
    expect(t.outside).toEqual([])
    expect(index.get('Private')).toMatchObject({ places: [], problem: 'no-place' })
  })

  it('cada alvo é calculado uma vez', () => {
    const { index } = setup({ notes: WORLD, bases: { 'World/Places.base': PLACES } })
    const first = index.get(index.canonical('World/Places.base'))
    // Movida ou com outra caixa, é a mesma base.
    expect(index.get(index.canonical('old/places.BASE'))).toBe(first)
  })
})

describe('collectRelationTargets', () => {
  const bases = { 'World/Places.base': PLACES, 'Notes/Log.base': 'filters: file.inFolder("Log")\n' }
  const notes = { ...WORLD, 'Log/Day': {} }

  it('sem relação nenhuma: null', () => {
    expect(setup({ notes, bases }).collect()).toBeNull()
    expect(setup({ notes, bases, config: { bases: { 'Notes/Log.base': { properties: { k: { relation: 'World', format: 'text' } } } } } }).collect())
      .toBeNull()
  })

  it('gerais e por base, com os itens resolvidos das notas da base', () => {
    const { collect } = setup({
      notes, bases,
      config: {
        properties: { place: { relation: 'Other' } },
        bases: {
          'Notes/Log.base': { properties: { Place: { format: 'relation', relation: 'world/places.base', limit: 1 } } },
          'World/Places.base': { properties: { inside: { relation: 'World/Places.base' } } },
        },
      },
    })
    const out = collect([
      { base: 'Notes/Log.base', properties: [row('place', ['[[alpha]]', '[[Delta]]', '[[Nope]]', 'x'])] },
      { base: 'World/Places.base', properties: [row('inside', ['[[Beta]]'])] },
      { properties: [row('place', ['[[Gamma]]'])] },
    ])!
    expect(out.general).toEqual({ place: 'Other' })
    expect(out.bases).toEqual({
      'Notes/Log.base': { Place: { target: 'World/Places.base', resolved: { '[[alpha]]': 'World/Cities/Alpha' }, limit: 1 } },
      // A base que aponta para si mesma lista as próprias notas.
      'World/Places.base': { inside: { target: 'World/Places.base', resolved: { '[[Beta]]': 'World/Regions/Beta' } } },
    })
    expect(Object.keys(out.targets)).toEqual(['Other', 'World/Places.base'])
    expect(paths(out.targets['World/Places.base'].candidates)).toEqual(['World/Cities/Alpha', 'World/Regions/Beta', 'World/Regions/Gamma'])
  })

  it('chave declarada que nenhuma nota tem entra; o alvo pode vir do geral', () => {
    const { collect } = setup({
      notes, bases,
      config: {
        properties: { b: { relation: 'Other' } },
        bases: {
          'Notes/Log.base': {
            properties: {
              a: { format: 'relation', relation: 'World' },
              b: { format: 'relation', limit: 1 },
              // Sem alvo, ou com outro tipo no disco, não é relação.
              c: { format: 'relation' },
              d: { format: 'relation', relation: 'World' },
            },
          },
        },
      },
      types: { d: 'text' },
    })
    expect(collect()!.bases).toEqual({
      'Notes/Log.base': { a: { target: 'World', resolved: {} }, b: { target: 'Other', resolved: {}, limit: 1 } },
    })
  })

  it('linha travada ou que não é relação não conta', () => {
    const { collect } = setup({
      notes, bases, config: { bases: { 'Notes/Log.base': { properties: { a: { relation: 'World' }, b: { relation: 'World' } } } } },
    })
    expect(collect([{
      base: 'Notes/Log.base',
      properties: [row('a', ['[[Alpha]]'], { locked: 'readonly' }), row('b', ['[[Alpha]]'], { relation: undefined })],
    }])).toBeNull()
  })

  it('__proto__ é uma chave como outra', () => {
    const properties = JSON.parse('{"__proto__": {"format": "relation", "relation": "World"}}')
    const { collect } = setup({ notes, bases, config: { properties, bases: { 'Notes/Log.base': { properties } } } })
    const out = JSON.parse(JSON.stringify(collect()))
    expect(Object.hasOwn(out.general, '__proto__')).toBe(true)
    expect(Object.hasOwn(out.bases['Notes/Log.base'], '__proto__')).toBe(true)
  })

  it('avisa do alvo que não serve; base com grupo vazio não é pasta sem nota', () => {
    const { collect, warns } = setup({
      notes,
      bases: { ...bases, 'Empty.base': 'filters: file.inFolder("Nada")\n', 'Bad.base': 'filters: file.hasTag("x")\n' },
      config: {
        properties: { a: { relation: 'Empty.base' }, b: { relation: 'Missing' }, c: { relation: 'Gone.base' } },
        bases: { 'Notes/Log.base': { properties: { d: { format: 'relation', relation: 'Bad.base' }, a: { format: 'relation' } } } },
      },
    })
    collect()
    expect(warns).toEqual([
      '.vaultwright/properties.json: "b": nenhuma nota na pasta "Missing"',
      '.vaultwright/properties.json: "c": a base "Gone.base" não foi encontrada',
      '.vaultwright/properties.json: base "Notes/Log.base": "d": a base "Bad.base" não é suportada',
    ])
  })
})
