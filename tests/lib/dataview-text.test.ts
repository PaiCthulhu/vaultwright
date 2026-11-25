import { describe, it, expect } from 'vitest'
import { visibleText } from '@/lib/dataview-text'

describe('visibleText', () => {
  it('link vira o texto dele', () =>
    expect(visibleText('<a href="/vault/v/x">Tom &#x26; Jerry</a>')).toBe('Tom & Jerry'))
  it('decodifica as referências', () =>
    expect(visibleText('a &lt; b &amp; c &#39;d&#39; &quot;e&quot;&nbsp;f &#60;')).toBe('a < b & c \'d\' "e" f <'))
  it('referência desconhecida fica', () => expect(visibleText('&foo; R&D')).toBe('&foo; R&D'))
  it('decodifica uma vez só', () => expect(visibleText('&amp;lt;')).toBe('&lt;'))
  it('referência fora do Unicode ou surrogate não lança e fica como está', () => {
    expect(visibleText('&#x110000;')).toBe('&#x110000;')
    expect(visibleText('&#xD800;')).toBe('&#xD800;')
    expect(visibleText('&#99999999999;')).toBe('&#99999999999;')
  })
  it('">" dentro de aspas de atributo não encerra a tag', () =>
    expect(visibleText('<a href="/x" title="x > y">Tom</a>')).toBe('Tom'))
  it('">" dentro de aspas simples de atributo também não encerra a tag', () =>
    expect(visibleText("<a href='/x' title='x > y'>Tom</a>")).toBe('Tom'))
  it('espaço sem quebra, em qualquer forma, vira espaço comum', () => {
    for (const h of ['a&nbsp;b', 'a&#160;b', 'a&#xA0;b', 'a\u00a0b']) expect(visibleText(h)).toBe('a b')
  })
})
