import { describe, it, expect } from 'vitest'
import { extractToc } from '../../lib/toc'

describe('extractToc', () => {
  it('extracts anchorable headings in order, skipping titles and id-less ones', () => {
    const html = `
      <div class="vault-banner-wrap">
        <div class="vault-banner-title">Banner Title</div>
      </div>
      <article class="vault-article">
        <h1 class="vault-page-title">Page Title</h1>
        <h2 id="intro">Introdução</h2>
        <h3 id="details">Detalhes &amp; <strong>mais</strong></h3>
        <h3>Sem âncora</h3>
        <h2 id="conclusao">  Conclusão  </h2>
      </article>`

    const toc = extractToc(html)

    expect(toc).toEqual([
      { level: 2, id: 'intro', text: 'Introdução' },
      { level: 3, id: 'details', text: 'Detalhes & mais' },
      { level: 2, id: 'conclusao', text: 'Conclusão' },
    ])
  })

  it('skips headings whose text is empty after stripping tags', () => {
    const html = '<h2 id="empty"><span></span></h2><h2 id="ok">Real</h2>'
    const toc = extractToc(html)
    expect(toc).toEqual([{ level: 2, id: 'ok', text: 'Real' }])
  })

  it('returns [] when there are no qualifying headings', () => {
    expect(extractToc('<p>no headings here</p>')).toEqual([])
    expect(extractToc('')).toEqual([])
  })

  it('decodes common entities and collapses whitespace', () => {
    const html = `<h2 id="x">A   &lt;b&gt; &quot;c&quot; &#39;d&#39;\n  e</h2>`
    const toc = extractToc(html)
    expect(toc).toEqual([{ level: 2, id: 'x', text: 'A <b> "c" \'d\' e' }])
  })

  it('decodes numeric entities, hex and decimal (rehype writes & as &#x26;)', () => {
    const html = '<h2 id="a">Personas &#x26; Factions</h2><h2 id="b">A &#38; B &#X3C; C</h2>'
    expect(extractToc(html)).toEqual([
      { level: 2, id: 'a', text: 'Personas & Factions' },
      { level: 2, id: 'b', text: 'A & B < C' },
    ])
  })

  it('keeps a numeric entity past the last code point as written', () => {
    const html = '<h2 id="a">X &#x110000; &#1114112; Y</h2>'
    expect(extractToc(html)).toEqual([{ level: 2, id: 'a', text: 'X &#x110000; &#1114112; Y' }])
  })

  it('does not decode twice: a reference written as text stays text', async () => {
    // What rehype writes for the heading `## Code &#60; and &amp;amp;` with the references as code.
    const { renderMarkdown } = await import('../../builder/markdown')
    const html = await renderMarkdown('## Code `&#60;` and `&amp;`')
    expect(html).toContain('&#x26;#60;')
    expect(extractToc(html).map(e => e.text)).toEqual(['Code &#60; and &amp;'])
  })
})
