import { describe, it, expect } from 'vitest'
import { fromHtml } from 'hast-util-from-html'
import { toHtml } from 'hast-util-to-html'
import { rehypeSafeIds, safeAnchorId } from '../../builder/anchor-id'
import { renderMarkdown } from '../../builder/markdown'

describe('safeAnchorId', () => {
  it.each([
    ['__next_f', 'user-content-__next_f'],
    ['__NEXT_DATA__', 'user-content-__NEXT_DATA__'],
    ['TURBOPACK', 'user-content-TURBOPACK'],
    ['turbopack', 'turbopack'],
    ['_x', '_x'],
    ['intro', 'intro'],
    ['a__b', 'a__b'],
    ['user-content-fn-1', 'user-content-fn-1'],
    ['user-content-__x', 'user-content-__x'],
  ])('safeAnchorId(%j)', (i, o) => expect(safeAnchorId(i)).toBe(o))
})

// M3: o link para o cabeçalho acompanha o id novo (`#__x` vira `#user-content-__x`).
describe('rehypeSafeIds no href', () => {
  it('href que começa com #__ ganha o prefixo; o resto fica igual', () => {
    const tree = fromHtml(
      '<a href="#__x">a</a><a href="#__X">b</a><a href="#intro">c</a><a href="/vault/v/N#__x">d</a>' +
        '<a href="#user-content-__x">e</a><a href="#_x">f</a><a href="__x">g</a><map><area href="#__y"></map>',
      { fragment: true },
    )
    rehypeSafeIds()(tree)
    expect(toHtml(tree)).toBe(
      '<a href="#user-content-__x">a</a><a href="#user-content-__X">b</a><a href="#intro">c</a><a href="/vault/v/N#__x">d</a>' +
        '<a href="#user-content-__x">e</a><a href="#_x">f</a><a href="__x">g</a><map><area href="#user-content-__y"></map>',
    )
  })

  it('o global dos chunks do Turbopack: id e link', async () => {
    expect(await renderMarkdown('<p id="TURBOPACK"><a href="#TURBOPACK">x</a></p>'))
      .toBe('<p id="user-content-TURBOPACK"><a href="#user-content-TURBOPACK">x</a></p>')
  })

  it('link markdown e href cru no corpo acompanham o id', async () => {
    const out = await renderMarkdown('<h2 id="__init__">Init</h2>\n\n[x](#__init__) <a href="#__init__">y</a>')
    expect(out).toContain('<h2 id="user-content-__init__">Init</h2>')
    expect(out).toContain('<a href="#user-content-__init__">x</a>')
    expect(out).toContain('<a href="#user-content-__init__">y</a>')
  })
})
