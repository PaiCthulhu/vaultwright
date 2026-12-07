import { describe, it, expect } from 'vitest'
import type { PageProperty } from '@/builder/types'
import type { BaseConfigState } from '@/lib/property-config'
import {
  customVarsForText, inOptionOrder, movedAmong, movedNames, optionColors, optionNameProblem, optionsOf, pruneLocalColors, recolorChips,
  rowColor, setLocalColor, undoLocalColor, withLocalColors, type LocalColors,
} from '@/lib/property-options'
import { customChipStyle, customChipVars, nearestChipColor } from '@/lib/custom-color'

const NFD = 'Ação' // "Ação" decomposto
const NFC = 'Ação'

describe('optionNameProblem', () => {
  it('aceita um nome novo, aparado', () => {
    expect(optionNameProblem('  done ', ['todo'])).toBeNull()
  })

  it('vazio ou só espaço', () => {
    expect(optionNameProblem('', [])).toBe('empty')
    expect(optionNameProblem('   ', [])).toBe('empty')
  })

  it('quebra de linha no meio, de qualquer tipo', () => {
    for (const br of ['\r', '\n', '\u0085', '\u2028', '\u2029']) {
      expect(optionNameProblem('a' + br + 'b', [])).toBe('lineBreak')
    }
  })

  it('a quebra de linha nas pontas sai com o aparo, menos a U+0085, que o trim não tira', () => {
    expect(optionNameProblem('a\n', [])).toBeNull()
    expect(optionNameProblem('a\u0085', [])).toBe('lineBreak')
  })

  it('mais de 10.000 unidades UTF-16 depois do aparo', () => {
    expect(optionNameProblem('a'.repeat(10_000), [])).toBeNull()
    expect(optionNameProblem(' ' + 'a'.repeat(10_000) + ' ', [])).toBeNull()
    expect(optionNameProblem('a'.repeat(10_001), [])).toBe('tooLong')
  })

  it('o limite conta o nome em NFC, como o servidor o mede', () => {
    // 6.000 "á" decompostos: 12.000 unidades em NFD, 6.000 em NFC.
    expect(optionNameProblem('a\u0301'.repeat(6_000), [])).toBeNull()
  })

  it('igual a um nome da lista em NFC (a caixa conta)', () => {
    expect(optionNameProblem(NFD, [NFC])).toBe('exists')
    expect(optionNameProblem(' todo ', ['todo'])).toBe('exists')
    expect(optionNameProblem('Todo', ['todo'])).toBeNull()
  })

  it('igual ao nome atual em NFC é "same", antes de "exists"', () => {
    expect(optionNameProblem(NFD + ' ', [NFC, 'x'], NFC)).toBe('same')
    expect(optionNameProblem('x', [NFC, 'x'], NFC)).toBe('exists')
  })
})

describe('optionsOf', () => {
  const config = (options: Record<string, unknown>) => ({ options }) as unknown as BaseConfigState
  const list = [{ name: 'todo', declared: true }]

  it('a chave exata primeiro, depois a mesma dobra', () => {
    expect(optionsOf(config({ status: list }), 'status')).toBe(list)
    expect(optionsOf(config({ Status: list }), 'status')).toBe(list)
    const other = [{ name: 'x', declared: true }]
    expect(optionsOf(config({ Status: other, status: list }), 'status')).toBe(list)
  })

  it('sem a chave, sem `options` (servidor antigo) ou sem configuração, lista vazia', () => {
    expect(optionsOf(config({ other: list }), 'status')).toEqual([])
    expect(optionsOf({} as BaseConfigState, 'status')).toEqual([])
    expect(optionsOf(null, 'status')).toEqual([])
  })

  it('`__proto__` é só uma chave', () => {
    expect(optionsOf(config({}), '__proto__')).toEqual([])
    expect(optionsOf(config(JSON.parse('{"__proto__":[{"name":"a","declared":true}]}')), '__proto__')).toEqual([
      { name: 'a', declared: true },
    ])
  })
})

describe('optionColors', () => {
  it('só as opções com cor', () => {
    expect(optionColors([
      { name: 'todo', color: 'green', declared: true },
      { name: 'doing', declared: true },
      { name: 'done', color: 'default', declared: false },
    ])).toEqual({ todo: 'green', done: 'default' })
  })

  it('`__proto__` vira chave própria', () => {
    const colors = optionColors([{ name: '__proto__', color: 'red', declared: true }])
    expect(Object.hasOwn(colors, '__proto__')).toBe(true)
  })
})

describe('movedNames', () => {
  it('tira de `from` e põe em `to`', () => {
    expect(movedNames(['a', 'b', 'c', 'd'], 0, 2)).toEqual(['b', 'c', 'a', 'd'])
    expect(movedNames(['a', 'b', 'c', 'd'], 3, 0)).toEqual(['d', 'a', 'b', 'c'])
    expect(movedNames(['a', 'b'], 1, 1)).toEqual(['a', 'b'])
  })
})

describe('movedAmong', () => {
  it('com a lista toda visível, é o movedNames', () => {
    expect(movedAmong(['a', 'b', 'c'], ['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a'])
  })
  it('os escondidos ficam onde estavam', () => {
    expect(movedAmong(['a', 'x', 'b', 'c'], ['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'x', 'b'])
  })
  it('desce passando por um escondido: fica logo depois da de cima', () => {
    expect(movedAmong(['a', 'x', 'b', 'y', 'c'], ['a', 'b', 'c'], 0, 1)).toEqual(['x', 'b', 'a', 'y', 'c'])
  })
  it('para o fim da lista visível, os escondidos do fim ficam depois', () => {
    expect(movedAmong(['a', 'b', 'x'], ['a', 'b'], 0, 1)).toEqual(['b', 'a', 'x'])
  })
  it('soltar no topo com um escondido antes da primeira visível', () => {
    expect(movedAmong(['x', 'a', 'b'], ['a', 'b'], 1, 0)).toEqual(['x', 'b', 'a'])
  })
  it('subir a última visível com um escondido depois dela: o escondido continua no fim', () => {
    expect(movedAmong(['a', 'b', 'x'], ['a', 'b'], 1, 0)).toEqual(['b', 'a', 'x'])
  })
  it('from igual a to: a ordem não muda, com escondidos', () => {
    expect(movedAmong(['a', 'x', 'b'], ['a', 'b'], 0, 0)).toEqual(['a', 'x', 'b'])
  })
  it('from igual a to com um só visível: a ordem não muda', () => {
    expect(movedAmong(['x', 'a', 'y'], ['a'], 0, 0)).toEqual(['x', 'a', 'y'])
  })
})

describe('inOptionOrder', () => {
  const declared = (name: string) => ({ name, declared: true })
  const id = (s: string) => s

  it('as declaradas na ordem da lista, antes das outras, que ficam na ordem em que vieram', () => {
    const options = [declared('c'), declared('a'), { name: 'u', declared: false }, declared('b')]
    expect(inOptionOrder(['z', 'a', 'u', 'b', 'y', 'c'], id, options)).toEqual(['c', 'a', 'b', 'z', 'u', 'y'])
  })

  it('compara em NFC, e o texto da sugestão fica como veio', () => {
    expect(inOptionOrder(['x', NFD, 'b'], id, [declared('b'), declared(NFC)])).toEqual(['b', NFD, 'x'])
  })

  it('duas sugestões da mesma opção (grafias diferentes) ficam juntas, na ordem em que vieram', () => {
    expect(inOptionOrder([NFD, 'b', NFC], id, [declared(NFC), declared('b')])).toEqual([NFD, NFC, 'b'])
  })

  it('pelo texto que `valueOf` tira de cada item', () => {
    const items = [{ value: 'a' }, { value: 'b' }]
    expect(inOptionOrder(items, i => i.value, [declared('b'), declared('a')])).toEqual([items[1], items[0]])
  })

  it('sem declarada entre as sugestões (a configuração carregando, ou só usadas), devolve as mesmas', () => {
    const items = ['a', 'b']
    expect(inOptionOrder(items, id, [])).toBe(items)
    expect(inOptionOrder(items, id, [{ name: 'a', declared: false }, declared('z')])).toBe(items)
  })
})

describe('recolorChips', () => {
  const chip = (color: string, text: string) => `<span class="vault-prop-chip" data-color="${color}">${text}</span>`

  it('troca o data-color dos chips de texto cujo texto (decodificado, aparado, NFC) é o nome', () => {
    const html = chip('gray', 'todo') + chip('blue', ' A &amp; B ') + chip('red', NFD)
    expect(recolorChips(html, 'todo', 'green')).toBe(chip('green', 'todo') + chip('blue', ' A &amp; B ') + chip('red', NFD))
    expect(recolorChips(html, 'A & B', 'pink')).toBe(chip('gray', 'todo') + chip('pink', ' A &amp; B ') + chip('red', NFD))
    expect(recolorChips(html, NFC, 'default')).toBe(chip('gray', 'todo') + chip('blue', ' A &amp; B ') + chip('default', NFD))
  })

  it('chip sem data-color ganha o atributo', () => {
    expect(recolorChips('<span class="vault-prop-chip">todo</span>', 'todo', 'green')).toBe(chip('green', 'todo'))
  })

  it('não mexe no chip com link nem em outro texto', () => {
    const link = '<span class="vault-prop-chip" data-color="gray"><a href="/vault/v/todo">todo</a></span>'
    expect(recolorChips(link, 'todo', 'green')).toBe(link)
    expect(recolorChips('todo', 'todo', 'green')).toBe('todo')
    expect(recolorChips(chip('gray', 'Todo'), 'todo', 'green')).toBe(chip('gray', 'Todo'))
  })
})

const row = (colors?: Record<string, string>, html = '<span class="vault-prop-chip" data-color="gray">todo</span>'): PageProperty =>
  ({ key: 'status', type: 'text', value: 'todo', html, select: true, ...(colors ? { colors } : {}) }) as PageProperty

describe('rowColor', () => {
  it('a cor escolhida do nome (exata, depois NFC), ou "" sem cor', () => {
    expect(rowColor(row({ todo: 'green' }), 'todo')).toBe('green')
    expect(rowColor(row({ [NFD]: 'red' }), NFC)).toBe('red')
    expect(rowColor(row(), 'todo')).toBe('')
    expect(rowColor(undefined, 'todo')).toBe('')
  })
})

describe('cores locais', () => {
  const empty: LocalColors = new Map()

  it('a cor nova vale na linha (colors e chips) até o servidor trazê-la', () => {
    const map = setLocalColor(empty, row(), 'status', 'todo', 'green')
    const shown = withLocalColors(row(), map.get('status'))
    expect(shown.colors).toEqual({ todo: 'green' })
    expect(shown.html).toBe('<span class="vault-prop-chip" data-color="green">todo</span>')
    // Um refresh sem a cor nova ainda: fica.
    expect(pruneLocalColors(map, [row()]).get('status')?.size).toBe(1)
    // O build trouxe a cor: sai.
    expect(pruneLocalColors(map, [row({ todo: 'green' })]).has('status')).toBe(false)
  })

  it('outra cor no servidor (mudança de outra pessoa) ganha', () => {
    const map = setLocalColor(empty, row(), 'status', 'todo', 'green')
    expect(pruneLocalColors(map, [row({ todo: 'red' })]).has('status')).toBe(false)
  })

  it('uma opção chamada __proto__ ganha a cor como qualquer outra', () => {
    const map = setLocalColor(empty, row(), 'status', '__proto__', 'green')
    const shown = withLocalColors(row(), map.get('status'))
    expect(Object.hasOwn(shown.colors!, '__proto__')).toBe(true)
    expect(shown.colors!['__proto__']).toBe('green')
  })

  it('a linha sumiu: sai', () => {
    const map = setLocalColor(empty, row(), 'status', 'todo', 'green')
    expect(pruneLocalColors(map, []).size).toBe(0)
  })

  it('duas trocas seguidas: o build da primeira não traz a cor intermediária de volta', () => {
    const one = setLocalColor(empty, row(), 'status', 'todo', 'green')
    const two = setLocalColor(one, row(), 'status', 'todo', 'blue')
    expect(withLocalColors(row(), two.get('status')).colors).toEqual({ todo: 'blue' })
    const afterFirstBuild = pruneLocalColors(two, [row({ todo: 'green' })])
    expect(withLocalColors(row({ todo: 'green' }), afterFirstBuild.get('status')).colors).toEqual({ todo: 'blue' })
    expect(pruneLocalColors(two, [row({ todo: 'blue' })]).size).toBe(0)
  })

  it('o nome casa em NFC: a cor escolhida em outra grafia é trocada, não somada', () => {
    const r = row({ [NFD]: 'red' }, `<span class="vault-prop-chip" data-color="red">${NFD}</span>`)
    const map = setLocalColor(empty, r, 'status', NFC, 'green')
    const shown = withLocalColors(r, map.get('status'))
    expect(shown.colors).toEqual({ [NFC]: 'green' })
    expect(shown.html).toBe(`<span class="vault-prop-chip" data-color="green">${NFD}</span>`)
  })

  it('desfazer volta ao que havia antes, só se a entrada ainda é a desta troca', () => {
    const one = setLocalColor(empty, row(), 'status', 'todo', 'green')
    const entry = one.get('status')!.get('todo')!
    expect(undoLocalColor(one, 'status', entry, undefined).size).toBe(0)
    const two = setLocalColor(one, row(), 'status', 'todo', 'blue')
    // A primeira falhou depois de a segunda entrar: a segunda fica.
    expect(undoLocalColor(two, 'status', entry, undefined)).toBe(two)
    const second = two.get('status')!.get('todo')!
    expect(undoLocalColor(two, 'status', second, entry).get('status')!.get('todo')).toBe(entry)
  })

  it('sem entradas, a linha é a mesma', () => {
    const r = row()
    expect(withLocalColors(r, undefined)).toBe(r)
  })
})

describe('cor personalizada local', () => {
  const empty: LocalColors = new Map()
  const CUSTOM = { hex: '#22aa55', opacity: 60 }
  const built = `<span class="vault-prop-chip" data-color="custom" style="${customChipStyle('#22aa55', 60)}">todo</span>`
  const withCustom = (c = CUSTOM) =>
    ({ ...row({ todo: nearestChipColor(c.hex) }, built), custom: { todo: c } }) as PageProperty

  it('recolorChips: o chip personalizado do build perde o style ao ganhar cor com nome', () => {
    expect(recolorChips(built, 'todo', 'blue')).toBe('<span class="vault-prop-chip" data-color="blue">todo</span>')
  })

  it('recolorChips com custom: só data-color="custom", sem style no HTML', () => {
    expect(recolorChips(row().html, 'todo', 'green', CUSTOM)).toBe('<span class="vault-prop-chip" data-color="custom">todo</span>')
    expect(recolorChips(built, 'todo', 'green', CUSTOM)).toBe('<span class="vault-prop-chip" data-color="custom">todo</span>')
  })

  it('a cor personalizada nova vale na linha (colors, custom e chip) até o servidor trazê-la', () => {
    const named = nearestChipColor(CUSTOM.hex)
    const before = row({ todo: named }, `<span class="vault-prop-chip" data-color="${named}">todo</span>`)
    const map = setLocalColor(empty, before, 'status', 'todo', named, CUSTOM)
    const shown = withLocalColors(before, map.get('status'))
    expect(shown.colors).toEqual({ todo: named })
    expect(shown.custom).toEqual({ todo: CUSTOM })
    expect(shown.html).toBe('<span class="vault-prop-chip" data-color="custom">todo</span>')
    // Um refresh que ainda traz a cor com nome de antes: fica.
    expect(pruneLocalColors(map, [before]).has('status')).toBe(true)
    // O build trouxe a cor personalizada: sai.
    expect(pruneLocalColors(map, [withCustom()]).has('status')).toBe(false)
    // Outra pessoa gravou outra opacidade: ganha.
    expect(pruneLocalColors(map, [withCustom({ hex: '#22aa55', opacity: 30 })]).has('status')).toBe(false)
  })

  it('uma cor com nome por cima da personalizada tira o custom da linha até o build', () => {
    const map = setLocalColor(empty, withCustom(), 'status', 'todo', 'blue')
    const shown = withLocalColors(withCustom(), map.get('status'))
    expect(shown.colors).toEqual({ todo: 'blue' })
    expect('custom' in shown).toBe(false)
    expect(shown.html).toBe('<span class="vault-prop-chip" data-color="blue">todo</span>')
    expect(pruneLocalColors(map, [withCustom()]).has('status')).toBe(true)
    expect(pruneLocalColors(map, [row({ todo: 'blue' })]).has('status')).toBe(false)
  })

  it('a mesma cor com nome que o custom já tinha também tira o custom', () => {
    const named = nearestChipColor(CUSTOM.hex)
    const map = setLocalColor(empty, withCustom(), 'status', 'todo', named)
    expect('custom' in withLocalColors(withCustom(), map.get('status'))).toBe(false)
    expect(pruneLocalColors(map, [withCustom()]).has('status')).toBe(true)
    expect(pruneLocalColors(map, [row({ todo: named })]).has('status')).toBe(false)
  })

  it('o custom das outras opções fica', () => {
    const r = { ...withCustom(), custom: { todo: CUSTOM, done: { hex: '#000000', opacity: 5 } } } as PageProperty
    const map = setLocalColor(empty, r, 'status', 'todo', 'blue')
    expect(withLocalColors(r, map.get('status')).custom).toEqual({ done: { hex: '#000000', opacity: 5 } })
  })
})

describe('customVarsForText', () => {
  const C1 = { hex: '#aa0000', opacity: 50 }
  const C2 = { hex: '#00aa00', opacity: 70 }
  const vars = (c: { hex: string; opacity: number }) => customChipVars(c.hex, c.opacity)

  it('o nome da opção ganha do rótulo de um wikilink com o mesmo texto visível, em qualquer ordem', () => {
    expect(customVarsForText({ '[[Notes/A|X]]': C1, X: C2 }, 'X')).toEqual(vars(C2))
    expect(customVarsForText({ X: C2, '[[Notes/A|X]]': C1 }, 'X')).toEqual(vars(C2))
  })

  it('o nome em NFC também ganha do rótulo', () => {
    expect(customVarsForText({ [`[[Notes/A|${NFC}]]`]: C1, [NFD]: C2 }, NFC)).toEqual(vars(C2))
  })

  it('sem opção com esse nome, vale o rótulo do wikilink', () => {
    expect(customVarsForText({ '[[Notes/A|X]]': C1, Y: C2 }, ' X ')).toEqual(vars(C1))
  })

  it('a opção com esse nome e custom inválido fica sem cor personalizada (não pega a do rótulo)', () => {
    expect(customVarsForText({ '[[Notes/A|X]]': C1, X: { hex: 'red', opacity: 50 } }, 'X')).toBeNull()
  })
})
