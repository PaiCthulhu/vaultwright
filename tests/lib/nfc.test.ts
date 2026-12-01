import { describe, it, expect } from 'vitest'
import { nfc, sameKey, findKey } from '../../lib/nfc'
import { chipColor, propertyColor } from '../../lib/property-color'
import { collectPropertyValues } from '../../builder/plugins/properties'
import {
  EMPTY_PROPERTY_CONFIG,
  isReadonlyProperty,
  lookupChosenColors,
  lookupPropertyType,
  lookupSelectOptions,
  type PropertyConfig,
} from '../../builder/property-types'
import type { PageMeta } from '../../builder/types'
import { enterPick, menuEntries, menuModel, sameValue, textDraftValue } from '../../lib/property-edit'

const ACAO_NFC = 'Ação' // "Ação" composto
const ACAO_NFD = 'Ação' // "Ação" decomposto

function config(over: Partial<PropertyConfig>): PropertyConfig {
  return { ...EMPTY_PROPERTY_CONFIG, ...over }
}

function listRow(key: string, value: string[]): Pick<PageMeta, 'properties'> {
  return { properties: [{ key, type: 'multitext', value, html: '' }] }
}

describe('nfc, sameKey, findKey', () => {
  it('nfc compõe', () => {
    expect(ACAO_NFC).not.toBe(ACAO_NFD)
    expect(nfc(ACAO_NFD)).toBe(ACAO_NFC)
  })

  it('sameKey ignora caixa e forma', () => {
    expect(sameKey('Ação', 'ação')).toBe(true)
    expect(sameKey(ACAO_NFD, 'AÇÃO')).toBe(true)
    expect(sameKey('status', 'statu')).toBe(false)
  })

  it('findKey: exata primeiro', () => {
    expect(findKey(['status', 'Status'], 'Status')).toBe('Status')
    expect(findKey(['status', 'Status'], 'status')).toBe('status')
  })

  it('findKey: uma chave NFD acha a NFC, e a NFC acha a NFD', () => {
    expect(findKey(['Situação'], 'Situação')).toBe('Situação')
    expect(findKey(['Situação'], 'Situação')).toBe('Situação')
  })

  it('findKey: NFC antes de sem caixa', () => {
    expect(findKey(['situação', 'Situação'], 'Situação')).toBe('Situação')
    expect(findKey(['SITUAÇÃO'], 'Situação')).toBe('SITUAÇÃO')
    expect(findKey(['outra'], 'Situação')).toBeUndefined()
  })

  it('findKey aceita um Set e trata __proto__ como chave comum', () => {
    expect(findKey(new Set(['__proto__']), '__PROTO__')).toBe('__proto__')
    expect(findKey([], '__proto__')).toBeUndefined()
  })
})

describe('configuração casada em NFC', () => {
  it('tipo, opções, cores e travas acham a chave em outra forma', () => {
    const c = config({
      types: new Map([['Situação', 'number' as const]]),
      select: new Map([['Situação', ['a']]]),
      colors: new Map([['Situação', new Map([['a', 'red' as const]])]]),
      readonly: new Set(['Situação']),
    })
    const nfd = 'Situação'
    expect(lookupPropertyType(c, nfd)).toBe('number')
    expect(lookupSelectOptions(c, nfd)).toEqual(['a'])
    expect(lookupChosenColors(c, nfd)?.get('a')).toBe('red')
    expect(isReadonlyProperty(c, nfd)).toBe(true)
    expect(isReadonlyProperty(c, 'SITUAÇÃO')).toBe(true)
  })
})

describe('chipColor em NFC', () => {
  it('uma opção NFC com cor escolhida colore o valor NFD', () => {
    const colors = { [ACAO_NFC]: 'default' as const }
    expect(chipColor('genero', ACAO_NFD, colors)).toBe('default')
    expect(chipColor('genero', ACAO_NFC, colors)).toBe('default')
  })

  it('e a opção NFD colore o valor NFC', () => {
    expect(chipColor('genero', ACAO_NFC, { [ACAO_NFD]: 'green' })).toBe('green')
  })

  it('sem cor escolhida, o hash (que já é NFC)', () => {
    expect(chipColor('genero', ACAO_NFD, { outra: 'red' })).toBe(propertyColor('genero', ACAO_NFC))
  })
})

describe('collectPropertyValues em NFC', () => {
  it('NFC e NFD na mesma chave dão uma entrada só, em NFC', () => {
    const out = collectPropertyValues([listRow('genres', [ACAO_NFD]), listRow('genres', [ACAO_NFC, 'RPG'])])
    expect(out.genres).toEqual([ACAO_NFC, 'RPG'])
    expect(out.genres[0]).toBe(ACAO_NFC)
  })

  it('só NFD no vault: a entrada sai em NFC', () => {
    expect(collectPropertyValues([listRow('genres', [ACAO_NFD])]).genres).toEqual([ACAO_NFC])
  })

  it('com a opção declarada em NFD, devolve a grafia da opção, uma vez', () => {
    const c = config({ select: new Map([['genres', [ACAO_NFD, 'Drama']]]) })
    const out = collectPropertyValues([listRow('genres', [ACAO_NFC, 'Zeta']), listRow('genres', [ACAO_NFD])], c)
    expect(out.genres).toEqual([ACAO_NFD, 'Drama', 'Zeta'])
  })

  it('as opções de uma chave NFD acham a chave NFC', () => {
    const c = config({ select: new Map([['Gênero', ['Drama']]]) })
    const out = collectPropertyValues([listRow('Gênero', ['Zeta'])], c)
    expect(out['Gênero']).toEqual(['Drama', 'Zeta'])
  })
})

describe('texto novo sai em NFC', () => {
  it('textDraftValue de texto compõe', () => {
    expect(textDraftValue('text', `  ${ACAO_NFD} `)).toEqual({ ok: true, value: ACAO_NFC })
  })

  it('o "Criar" do menu é o texto digitado em NFC', () => {
    const model = menuModel(menuEntries([]), ACAO_NFD, { exclude: [], taken: [] })
    expect(model.create).toBe(ACAO_NFC)
  })

  it('o Enter sem sugestão adiciona o texto em NFC', () => {
    expect(enterPick(menuEntries(['RPG']), ACAO_NFD, [])).toEqual({ value: ACAO_NFC, chosen: false })
  })

  it('o Enter prefere a sugestão igual em NFC a uma só sem caixa', () => {
    expect(enterPick(menuEntries(['ação', ACAO_NFC]), ACAO_NFD, [])).toEqual({ value: ACAO_NFC, chosen: false })
  })

  it('sameValue compara textos em NFC: confirmar sem mudança não regrava a nota', () => {
    const draft = textDraftValue('text', ACAO_NFD)
    expect(draft.ok && sameValue(draft.value, ACAO_NFD)).toBe(true)
    expect(sameValue([ACAO_NFC, 'RPG'], [ACAO_NFD, 'RPG'])).toBe(true)
    expect(sameValue(ACAO_NFC, 'Acao')).toBe(false)
  })

  it('item que já estava em NFD fica como estava: não volta como sugestão nem como "Criar"', () => {
    const model = menuModel(menuEntries([ACAO_NFC, 'RPG']), '', { exclude: [ACAO_NFD], taken: [ACAO_NFD] })
    expect(model.suggested).toEqual(['RPG'])
    const typed = menuModel(menuEntries([ACAO_NFC, 'RPG']), ACAO_NFC, { exclude: [ACAO_NFD], taken: [ACAO_NFD] })
    expect(typed.create).toBeNull()
    expect(typed.suggested).toEqual([])
    expect(enterPick(menuEntries([ACAO_NFC]), ACAO_NFC, [ACAO_NFD])).toEqual({ value: ACAO_NFD, chosen: true })
  })
})
