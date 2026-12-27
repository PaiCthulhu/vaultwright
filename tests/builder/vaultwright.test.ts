import { describe, it, expect } from 'vitest'
import {
  EMPTY_PROPERTY_CONFIG,
  parseVaultwrightProperties,
  type PropertyConfig,
} from '../../builder/property-types'
import {
  baseView,
  FORMAT_DISK_TYPE,
  isBaseTarget,
  matchBaseEntry,
  matchBasePath,
  orphanEntries,
  type BaseConfig,
} from '../../builder/vaultwright'
import { toPageProperty, type PropertyRenderContext } from '../../builder/plugins/properties'
import { propertyColor } from '../../lib/property-color'
import { customChipStyle } from '../../lib/custom-color'

const BASE = 'Notes/My Base.base'

function v2(bases: unknown, properties: unknown = {}): string {
  return JSON.stringify({ version: 2, properties, bases })
}

function parse(text: string) {
  const warnings: string[] = []
  const out = parseVaultwrightProperties(text, msg => warnings.push(msg))
  return { out, warnings }
}

function baseOf(text: string, path = BASE): BaseConfig | undefined {
  return parse(text).out?.bases?.get(path)
}

describe('parser v2', () => {
  it('v1 continua lida, com versão 1 e sem bases', () => {
    const { out } = parse(JSON.stringify({ version: 1, properties: { status: { select: ['a'] } } }))
    expect(out?.version).toBe(1)
    expect(out?.bases?.size).toBe(0)
    expect(out?.select.get('status')).toEqual(['a'])
  })

  it('v2 lê properties como a v1 e as bases', () => {
    const text = v2(
      {
        [BASE]: {
          order: ['Nome', 'Status'],
          properties: {
            Status: {
              format: 'select',
              options: [
                { name: 'A fazer', color: 'red' },
                { name: 'Feito', color: 'green', custom: { hex: '#1f8f5f', opacity: 40 } },
              ],
              visibility: 'hide-empty',
              protected: true,
            },
          },
        },
      },
      { status: { readonly: true } },
    )
    const { out, warnings } = parse(text)
    expect(warnings).toEqual([])
    expect(out?.version).toBe(2)
    expect(out?.readonly.has('status')).toBe(true)
    const base = out?.bases?.get(BASE)
    expect(base?.order).toEqual(['Nome', 'Status'])
    expect(base?.properties.get('Status')).toEqual({
      format: 'select',
      options: [
        { name: 'A fazer', color: 'red' },
        { name: 'Feito', color: 'green', custom: { hex: '#1f8f5f', opacity: 40 } },
      ],
      visibility: 'hide-empty',
      protected: true,
    })
  })

  it('v2 sem properties nem bases é válida e vazia', () => {
    const { out } = parse(JSON.stringify({ version: 2 }))
    expect(out?.version).toBe(2)
    expect(out?.bases?.size).toBe(0)
    expect(out?.select.size).toBe(0)
  })

  it('version 3, properties ou bases que não são objeto: ilegível', () => {
    expect(parse(JSON.stringify({ version: 3, properties: {} })).out).toBeNull()
    expect(parse(JSON.stringify({ version: 2, properties: [] })).out).toBeNull()
    expect(parse(JSON.stringify({ version: 2, bases: [] })).out).toBeNull()
    expect(parse(JSON.stringify({ version: 2, bases: 'x' })).out).toBeNull()
  })

  it('opção sem nome, vazia, com quebra de linha, longa ou repetida em NFC sai sozinha, com aviso', () => {
    const decomposed = 'Ac\u0327a\u0303o'
    const { out, warnings } = parse(v2({
      [BASE]: {
        properties: {
          s: {
            options: [
              { color: 'red' },
              { name: '  ' },
              { name: 5 },
              'solta',
              { name: 'a\nb' },
              { name: 'x'.repeat(10_001) },
              { name: 'Ação' },
              { name: decomposed },
              { name: ' Feito ' },
            ],
          },
        },
      },
    }))
    expect(out?.bases?.get(BASE)?.properties.get('s')?.options).toEqual([{ name: 'Ação' }, { name: 'Feito' }])
    expect(warnings).toHaveLength(7)
    expect(warnings.every(w => w.startsWith('.vaultwright/properties.json: base "Notes/My Base.base": "s": '))).toBe(true)
  })

  it('cor desconhecida e custom inválido saem sozinhos; a opção fica', () => {
    const { out, warnings } = parse(v2({
      [BASE]: {
        properties: {
          s: {
            options: [
              { name: 'a', color: 'purple-ish' },
              { name: 'b', color: 'red', custom: { hex: '#12', opacity: 40 } },
              { name: 'c', color: 'red', custom: { hex: '#123456', opacity: 101 } },
              { name: 'd', color: 'red', custom: { hex: '#123456', opacity: 1.5 } },
              { name: 'e', custom: { hex: '#123456', opacity: 10 } },
              { name: 'f', color: 'default', custom: { hex: '#ABCDEF', opacity: 0 } },
            ],
          },
        },
      },
    }))
    expect(out?.bases?.get(BASE)?.properties.get('s')?.options).toEqual([
      { name: 'a' },
      { name: 'b', color: 'red' },
      { name: 'c', color: 'red' },
      { name: 'd', color: 'red' },
      { name: 'e' },
      { name: 'f', color: 'default', custom: { hex: '#ABCDEF', opacity: 0 } },
    ])
    expect(warnings).toHaveLength(5)
  })

  it('format e visibility desconhecidos saem sozinhos; options que não é lista sai', () => {
    const { out, warnings } = parse(v2({
      [BASE]: { properties: { s: { format: 'lista', visibility: 'às vezes', options: 'a', protected: true } } },
    }))
    expect(out?.bases?.get(BASE)?.properties.get('s')).toEqual({ protected: true })
    expect(warnings).toHaveLength(3)
  })

  it('protected só com true', () => {
    const base = baseOf(v2({ [BASE]: { properties: { a: { protected: 'true' }, b: { protected: 1 }, c: { protected: true } } } }))
    expect(base?.properties.get('a')).toEqual({})
    expect(base?.properties.get('b')).toEqual({})
    expect(base?.properties.get('c')).toEqual({ protected: true })
  })

  it('relation da entrada: aparada, sem / no fim, pasta ou .base', () => {
    const text = v2({ [BASE]: { properties: {
      places: { relation: ' World/Places.base ' }, games: { relation: 'Games/Sub/' },
    } } })
    const { warnings } = parse(text)
    expect(warnings).toEqual([])
    expect(baseOf(text)?.properties.get('places')).toEqual({ relation: 'World/Places.base' })
    expect(baseOf(text)?.properties.get('games')).toEqual({ relation: 'Games/Sub' })
  })

  it.each(['../x', '', '  ', '/', 5, null, 'a\\b', '.hidden/x.base'])(
    'relation %j da entrada sai com aviso e o resto fica', bad => {
      const text = v2({ [BASE]: { properties: { k: { format: 'relation', relation: bad, limit: 1, visibility: 'hide' } } } })
      const { warnings } = parse(text)
      expect(baseOf(text)?.properties.get('k')).toEqual({ format: 'relation', limit: 1, visibility: 'hide' })
      expect(warnings).toHaveLength(1)
      expect(warnings[0].startsWith(`.vaultwright/properties.json: base "${BASE}": "k": `)).toBe(true)
      expect(warnings[0]).toContain('relation')
      expect(warnings[0].endsWith('; ignorado')).toBe(true)
    },
  )

  it('limit só com o inteiro 1; outro valor sai com aviso e o resto fica', () => {
    const entry = (limit: unknown) => v2({ [BASE]: { properties: { k: { relation: 'Games', limit } } } })
    expect(baseOf(entry(1))?.properties.get('k')).toEqual({ relation: 'Games', limit: 1 })
    expect(parse(entry(1)).warnings).toEqual([])
    for (const bad of [2, 0, 1.5, '1', true, null]) {
      expect(baseOf(entry(bad))?.properties.get('k')).toEqual({ relation: 'Games' })
      const { warnings } = parse(entry(bad))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('limit')
    }
  })

  it('order que não é lista vira vazia, com aviso; item não texto ou repetido sai', () => {
    const a = parse(v2({ [BASE]: { order: 'Nome', properties: {} } }))
    expect(a.out?.bases?.get(BASE)?.order).toEqual([])
    expect(a.warnings).toHaveLength(1)
    const b = parse(v2({ [BASE]: { order: ['Nome', 3, 'Nome', 'Ac\u0327a\u0303o', 'Ação'] } }))
    expect(b.out?.bases?.get(BASE)?.order).toEqual(['Nome', 'Ac\u0327a\u0303o'])
    expect(b.warnings).toHaveLength(3)
  })

  it('entrada de base ou de chave que não é objeto sai com aviso; properties da base que não é objeto também', () => {
    const { out, warnings } = parse(v2({
      [BASE]: { properties: { s: 'select', t: { format: 'url' } } },
      'Other.base': [],
      'Third.base': { order: ['a'], properties: [] },
    }))
    expect([...(out?.bases?.keys() ?? [])]).toEqual([BASE, 'Third.base'])
    expect([...(out?.bases?.get(BASE)?.properties.keys() ?? [])]).toEqual(['t'])
    expect(out?.bases?.get('Third.base')).toEqual({ order: ['a'], properties: new Map() })
    expect(warnings).toHaveLength(3)
  })

  it('__proto__ é só uma chave, uma base e uma opção', () => {
    const text = '{"version":2,"properties":{"__proto__":{"select":["x"]}},' +
      '"bases":{"__proto__":{"order":["__proto__"],"properties":{"__proto__":{"options":[{"name":"__proto__"}]}}}}}'
    const { out } = parse(text)
    expect(out?.select.get('__proto__')).toEqual(['x'])
    const base = out?.bases?.get('__proto__')
    expect(base?.order).toEqual(['__proto__'])
    expect(base?.properties.get('__proto__')?.options).toEqual([{ name: '__proto__' }])
    expect(({} as Record<string, unknown>).order).toBeUndefined()
  })
})

describe('FORMAT_DISK_TYPE', () => {
  it('tipo de disco de cada formato', () => {
    expect(FORMAT_DISK_TYPE).toEqual({
      text: 'text', number: 'number', select: 'text', 'multi-select': 'multitext', date: 'date',
      datetime: 'datetime', checkbox: 'checkbox', url: 'text', email: 'text', phone: 'text', relation: 'multitext',
    })
  })
})

describe('matchBaseEntry e orphanEntries', () => {
  it('casa exato, depois sem caixa, depois pelo nome do arquivo', () => {
    expect(matchBaseEntry(['A/X.base'], 'A/X.base', ['A/X.base'])).toBe('A/X.base')
    expect(matchBaseEntry(['a/x.BASE'], 'A/X.base', ['A/X.base'])).toBe('a/x.BASE')
    expect(matchBaseEntry(['Old/X.base'], 'New/X.base', ['New/X.base'])).toBe('Old/X.base')
    expect(orphanEntries(['Old/X.base'], ['New/X.base'])).toEqual([])
  })

  it('o exato ganha da entrada que só casaria pelo nome', () => {
    const entries = ['New/X.base', 'Old/X.base']
    expect(matchBaseEntry(entries, 'New/X.base', ['New/X.base'])).toBe('New/X.base')
    expect(orphanEntries(entries, ['New/X.base'])).toEqual(['Old/X.base'])
  })

  it('duas bases candidatas pelo nome: nenhuma casa e a entrada fica órfã', () => {
    const all = ['A/X.base', 'B/X.base']
    expect(matchBaseEntry(['Old/X.base'], 'A/X.base', all)).toBeUndefined()
    expect(matchBaseEntry(['Old/X.base'], 'B/X.base', all)).toBeUndefined()
    expect(orphanEntries(['Old/X.base'], all)).toEqual(['Old/X.base'])
  })

  it('duas entradas candidatas para uma base: nenhuma casa', () => {
    expect(matchBaseEntry(['Old/X.base', 'Older/X.base'], 'New/X.base', ['New/X.base'])).toBeUndefined()
    expect(matchBaseEntry(['a.base', 'A.BASE'], 'A.base', ['A.base'])).toBeUndefined()
  })

  it('base com entrada própria não pega a entrada órfã de mesmo nome', () => {
    const all = ['A/X.base', 'B/X.base']
    expect(matchBaseEntry(['A/X.base', 'Old/X.base'], 'B/X.base', all)).toBe('Old/X.base')
    expect(matchBaseEntry(['A/X.base', 'Old/X.base'], 'A/X.base', all)).toBe('A/X.base')
  })

  it('base que não existe em allBases não casa nada', () => {
    expect(matchBaseEntry(['Old/X.base'], 'New/X.base', [])).toBeUndefined()
  })
})

describe('isBaseTarget e matchBasePath', () => {
  it('isBaseTarget: termina em .base, sem diferenciar caixa', () => {
    expect(isBaseTarget('World/Places.base')).toBe(true)
    expect(isBaseTarget('Places.BASE')).toBe(true)
    expect(isBaseTarget('World/Places')).toBe(false)
    expect(isBaseTarget('World.base/Sub')).toBe(false)
    expect(isBaseTarget('database')).toBe(false)
  })

  it('matchBasePath: exato, depois NFC sem caixa, depois o nome do arquivo', () => {
    expect(matchBasePath('A/X.base', ['A/X.base', 'a/x.base', 'B/X.base'])).toBe('A/X.base')
    expect(matchBasePath('a/ac\u0327a\u0303o.BASE', ['A/Ação.base', 'B/Ação.base'])).toBe('A/Ação.base')
    expect(matchBasePath('Old/x.base', ['New/X.base', 'New/Y.base'])).toBe('New/X.base')
  })

  it('matchBasePath: ambíguo ou sem par é undefined', () => {
    expect(matchBasePath('Old/X.base', ['A/X.base', 'B/X.base'])).toBeUndefined()
    expect(matchBasePath('a/X.base', ['A/x.base', 'A/X.base'])).toBeUndefined()
    expect(matchBasePath('Old/Z.base', ['A/X.base'])).toBeUndefined()
    expect(matchBasePath('A/X.base', [])).toBeUndefined()
  })
})

describe('visão efetiva', () => {
  function config(over: Partial<PropertyConfig> = {}, text?: string): PropertyConfig {
    const vw = text ? parseVaultwrightProperties(text) : null
    return { ...EMPTY_PROPERTY_CONFIG, ...(vw ?? {}), ...over }
  }

  it('options da base ganha de select e colors gerais', () => {
    const cfg = config({}, JSON.stringify({
      version: 2,
      properties: { status: { select: ['velho'], colors: { velho: 'red', novo: 'blue' } } },
      bases: { [BASE]: { properties: { status: { options: [{ name: 'novo', color: 'green' }, { name: 'sem cor' }] } } } },
    }))
    const view = baseView(cfg, BASE, [BASE])
    expect(view.options('status')).toEqual([{ name: 'novo', color: 'green' }, { name: 'sem cor' }])
    expect([...(view.colors('status') ?? [])]).toEqual([['novo', 'green']])
    expect(view.format('status', 'text')).toBe('select')
  })

  it('chave sem entrada na base usa a geral', () => {
    const cfg = config({}, JSON.stringify({
      version: 2,
      properties: { status: { select: ['a', 'b'], colors: { b: 'red', fora: 'blue' } } },
      bases: { [BASE]: { properties: { outra: { visibility: 'hide' } } } },
    }))
    const view = baseView(cfg, BASE, [BASE])
    expect(view.options('status')).toEqual([{ name: 'a' }, { name: 'b', color: 'red' }])
    expect([...(view.colors('status') ?? [])]).toEqual([['b', 'red'], ['fora', 'blue']])
    expect(view.format('status', 'text')).toBe('select')
    expect(view.visibility('status')).toBe('always')
    expect(view.visibility('outra')).toBe('hide')
  })

  it('format incompatível com o tipo de disco é ignorado', () => {
    const cfg = config({}, v2({ [BASE]: { properties: { links: { format: 'url' }, n: { format: 'select' } } } }))
    const view = baseView(cfg, BASE, [BASE])
    expect(view.format('links', 'multitext')).toBe('multi-select')
    expect(view.format('links', 'text')).toBe('url')
    expect(view.format('n', 'number')).toBe('number')
  })

  it('multitext sem relation dá multi-select; com pasta geral, relation', () => {
    const cfg = config({ relation: new Map([['games', 'Games']]) })
    const view = baseView(cfg, null, [])
    expect(view.format('genres', 'multitext')).toBe('multi-select')
    expect(view.format('games', 'multitext')).toBe('relation')
    expect(view.format('tags', 'tags')).toBe('multi-select')
    expect(view.format('t', 'text')).toBe('text')
    expect(view.format('d', 'date')).toBe('date')
  })

  it('format relation sem pasta geral não vale; multi-select declarado tira a relation', () => {
    const cfg = config(
      { relation: new Map([['games', 'Games']]) },
      v2({ [BASE]: { properties: { other: { format: 'relation' }, games: { format: 'multi-select' } } } }),
    )
    const view = baseView({ ...cfg, relation: new Map([['games', 'Games']]) }, BASE, [BASE])
    expect(view.format('other', 'multitext')).toBe('multi-select')
    expect(view.format('games', 'multitext')).toBe('multi-select')
  })

  it('protected só com true', () => {
    const cfg = config({}, v2({ [BASE]: { properties: { a: { protected: true }, b: { protected: 'yes' } } } }))
    const view = baseView(cfg, BASE, [BASE])
    expect(view.isProtected('a')).toBe(true)
    expect(view.isProtected('b')).toBe(false)
    expect(view.isProtected('c')).toBe(false)
  })

  it('relationTarget: o da entrada, senão o geral; relationLimit só da entrada', () => {
    const cfg = config({}, v2(
      { [BASE]: { properties: {
        games: { relation: 'World/Places.base', limit: 1 }, refs: { limit: 1 },
      } } },
      { games: { relation: 'Games' }, refs: { relation: 'Notes' } },
    ))
    const view = baseView(cfg, BASE, [BASE])
    expect(view.relationTarget('GAMES')).toBe('World/Places.base')
    expect(view.relationLimit('GAMES')).toBe(1)
    expect(view.relationTarget('refs')).toBe('Notes')
    expect(view.relationLimit('refs')).toBe(1)
    expect(view.relationTarget('constructor')).toBeUndefined()
    expect(view.relationLimit('constructor')).toBeUndefined()
    const general = baseView(cfg, null, [BASE])
    expect(general.relationTarget('games')).toBe('Games')
    expect(general.relationLimit('games')).toBeUndefined()
  })

  it('relation só na entrada: relação em multitext, com ou sem format relation; outro format declarado ganha', () => {
    const cfg = config({}, v2({ [BASE]: { properties: {
      a: { relation: 'Games' }, b: { format: 'relation', relation: 'X.base' }, c: { format: 'multi-select', relation: 'Games' },
    } } }))
    const view = baseView(cfg, BASE, [BASE])
    expect(view.format('a', 'multitext')).toBe('relation')
    expect(view.format('a', 'text')).toBe('text')
    expect(view.format('a', 'tags')).toBe('multi-select')
    expect(view.format('b', 'multitext')).toBe('relation')
    expect(view.format('b', 'text')).toBe('text')
    expect(view.format('c', 'multitext')).toBe('multi-select')
    expect(baseView(cfg, null, [BASE]).format('a', 'multitext')).toBe('multi-select')
  })

  it('base movida casa pelo nome', () => {
    const cfg = config({}, v2({ 'Old/My Base.base': { properties: { s: { visibility: 'hide' } } } }))
    expect(baseView(cfg, BASE, [BASE]).visibility('s')).toBe('hide')
  })

  it('duas candidatas não casam: a base fica sem entrada', () => {
    const cfg = config({}, v2({ 'Old/My Base.base': { properties: { s: { visibility: 'hide' } } } }))
    const all = [BASE, 'Other/My Base.base']
    expect(baseView(cfg, BASE, all).visibility('s')).toBe('always')
    expect(orphanEntries(cfg.bases?.keys() ?? [], all)).toEqual(['Old/My Base.base'])
  })

  it('nota sem base ignora bases', () => {
    const cfg = config({}, v2({ [BASE]: { properties: { s: { options: [{ name: 'a' }], visibility: 'hide' } } } }))
    const view = baseView(cfg, null, [BASE])
    expect(view.path).toBeNull()
    expect(view.options('s')).toBeUndefined()
    expect(view.visibility('s')).toBe('always')
    expect(view.managedKeys()).toEqual([])
    expect(view.order).toEqual([])
  })

  it('chave da base casa em NFC e sem caixa', () => {
    const cfg = config({}, v2({ [BASE]: { properties: { 'Situac\u0327a\u0303o': { visibility: 'hide' } } } }))
    const view = baseView(cfg, BASE, [BASE])
    expect(view.visibility('situação')).toBe('hide')
  })

  it('managedKeys: na ordem de order, depois o resto na ordem do arquivo', () => {
    const cfg = config({}, v2({
      [BASE]: { order: ['c', 'Fora', 'A'], properties: { a: {}, b: {}, c: {}, d: {} } },
    }))
    const view = baseView(cfg, BASE, [BASE])
    expect(view.order).toEqual(['c', 'Fora', 'A'])
    expect(view.managedKeys()).toEqual(['c', 'a', 'b', 'd'])
  })

  it('declared: a entrada da chave na base, ou undefined', () => {
    const cfg = config({}, v2({ [BASE]: { properties: { s: { options: [] } } } }))
    const view = baseView(cfg, BASE, [BASE])
    expect(view.declared('s')).toEqual({ options: [] })
    expect(view.declared('t')).toBeUndefined()
    expect(view.options('s')).toEqual([])
    expect(view.colors('s')).toBeUndefined()
  })
})

describe('exibição com a visão da base', () => {
  function ctxWith(text: string, base: string | null = BASE): PropertyRenderContext {
    const config = { ...EMPTY_PROPERTY_CONFIG, ...(parseVaultwrightProperties(text) ?? {}) }
    return {
      renderWikilinks: s => `<wl>${s}</wl>`,
      resolveImage: p => '/vault-assets/my-vault/' + p,
      config,
      view: baseView(config, base, base === null ? [] : [base]),
    }
  }
  const fmt = (format: string) => ctxWith(v2({ [BASE]: { properties: { k: { format } } } }))

  it('url: http(s) vira link; outro esquema é texto escapado', () => {
    const ctx = fmt('url')
    const row = toPageProperty('k', 'https://a.b', ctx)
    expect(row.html).toBe('<a href="https://a.b">https://a.b</a>')
    expect(row.format).toBe('url')
    expect(row.type).toBe('text')
    expect(toPageProperty('k', 'javascript:x', ctx).html).toBe('javascript:x')
    expect(toPageProperty('k', '<b>"x"</b>', ctx).html).toBe('&lt;b&gt;&quot;x&quot;&lt;/b&gt;')
  })

  it('url, e-mail e telefone não viram wikilink nem miniatura, e não travam', () => {
    for (const f of ['url', 'email', 'phone']) {
      const ctx = fmt(f)
      const img = toPageProperty('k', 'pasta/img.png', ctx)
      expect(img.html).toBe('pasta/img.png')
      expect(img.locked).toBeUndefined()
      expect(toPageProperty('k', '[[Nota]]', ctx).html).toBe('[[Nota]]')
    }
  })

  it('e-mail válido vira mailto:, inválido é texto', () => {
    const ctx = fmt('email')
    expect(toPageProperty('k', 'ana.b+x@exemplo.com.br', ctx).html)
      .toBe('<a href="mailto:ana.b+x@exemplo.com.br">ana.b+x@exemplo.com.br</a>')
    for (const bad of ['ana', 'ana@', '@x.com', 'a b@x.com', 'a@x', 'a@-x.com', 'javascript:a@x.com']) {
      expect(toPageProperty('k', bad, ctx).html).not.toContain('<a')
    }
  })

  it('telefone válido vira tel: com os dígitos, inválido é texto', () => {
    const ctx = fmt('phone')
    expect(toPageProperty('k', '+55 (11) 99999-0000', ctx).html)
      .toBe('<a href="tel:+5511999990000">+55 (11) 99999-0000</a>')
    expect(toPageProperty('k', '3333.4444', ctx).html).toBe('<a href="tel:33334444">3333.4444</a>')
    for (const bad of ['abc', '12', '1+2', '+'.concat('1'.repeat(16)), '12a34']) {
      expect(toPageProperty('k', bad, ctx).html).not.toContain('<a')
    }
  })

  it('seleção com options da base usa as cores delas (a personalizada no chip); sem cor, o hash', () => {
    const ctx = ctxWith(v2({
      [BASE]: { properties: { s: { options: [{ name: 'Feito', color: 'green', custom: { hex: '#1f8f5f', opacity: 40 } }, { name: 'Outro' }] } } },
    }, { s: { select: ['Feito'], colors: { Feito: 'red' } } }))
    const row = toPageProperty('s', 'Feito', ctx)
    expect(row.select).toBe(true)
    // A cor personalizada vale na leitura: o chip leva só as variáveis calculadas dela.
    expect(row.html).toBe(`<span class="vault-prop-chip" data-color="custom" style="${customChipStyle('#1f8f5f', 40)}">Feito</span>`)
    expect(row.colors).toEqual({ Feito: 'green' })
    expect(row.custom).toEqual({ Feito: { hex: '#1f8f5f', opacity: 40 } })
    expect(row.format).toBeUndefined()
    const other = toPageProperty('s', 'Outro', ctx)
    expect(other.html).toContain(`data-color="${propertyColor('s', 'Outro')}"`)
  })

  it('multi-select sem cor usa o hash; format declarado aparece na linha', () => {
    const ctx = fmt('multi-select')
    const row = toPageProperty('k', ['a', 'b'], ctx)
    expect(row.format).toBe('multi-select')
    expect(row.colors).toBeUndefined()
    expect(row.html).toBe(
      `<span class="vault-prop-chip" data-color="${propertyColor('k', 'a')}">a</span>` +
      `<span class="vault-prop-chip" data-color="${propertyColor('k', 'b')}">b</span>`,
    )
  })

  it('format incompatível com o tipo não aparece nem muda a exibição', () => {
    const ctx = fmt('url')
    const row = toPageProperty('k', ['https://a.b'], ctx)
    expect(row.format).toBeUndefined()
    expect(row.type).toBe('multitext')
  })

  it('options declarada numa chave de texto a faz seleção única', () => {
    const ctx = ctxWith(v2({ [BASE]: { properties: { s: { options: [{ name: 'a' }] } } } }))
    expect(toPageProperty('s', 'a', ctx).select).toBe(true)
    expect(toPageProperty('s', 'a', ctxWith(v2({}))).select).toBeUndefined()
  })

  it('a mesma linha sem view e com a visão de nota sem base', () => {
    const text = JSON.stringify({ version: 1, properties: { s: { select: ['a'], colors: { a: 'red' } } } })
    const config = { ...EMPTY_PROPERTY_CONFIG, ...(parseVaultwrightProperties(text) ?? {}) }
    const plain: PropertyRenderContext = { renderWikilinks: s => s, resolveImage: p => p, config }
    for (const [key, raw] of [['s', 'a'], ['l', ['x', 'y']], ['u', 'https://a.b'], ['n', 3]] as const) {
      expect(toPageProperty(key, raw, plain)).toEqual(toPageProperty(key, raw, { ...plain, view: baseView(config, null, []) }))
    }
  })
})
