// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { FRAME_SANDBOX, frameSource, inertHtml } from '@/lib/history-html'

const dom = (html: string) => {
  const root = document.createElement('div')
  root.innerHTML = inertHtml(html, k => `[${k}]`)
  return root
}

describe('o quadro de uma versão', () => {
  // `allow-scripts` junto de `allow-same-origin` deixaria a versão tirar o próprio sandbox.
  it('o sandbox é exatamente este, sem scripts', () => {
    expect(FRAME_SANDBOX).toBe('allow-same-origin')
  })

  const head = (html: string) => {
    const page = document.implementation.createHTMLDocument()
    page.documentElement.innerHTML = html
    return page
  }

  it('leva as folhas do app e o tema, e nada do CSS da nota de baixo', () => {
    const page = head('<head><link rel="stylesheet" href="/_next/a.css" data-precedence="next"><link rel="preload" href="/x.js" as="script"><script>1</script><style>.app{}</style></head>' +
      '<body><style>.nota{}</style><link rel="stylesheet" href="https://x.test/nota.css"></body>')
    page.documentElement.className = 'dark"x'
    page.documentElement.setAttribute('style', 'color-scheme: dark;')
    page.documentElement.lang = 'pt-BR'
    const src = frameSource(page, 'http://app.test')
    const out = new DOMParser().parseFromString(src, 'text/html')
    expect(src).toMatch(/^<!doctype html>/)
    expect([...out.querySelectorAll('link')].map(l => l.outerHTML)).toEqual(['<link rel="stylesheet" href="http://app.test/_next/a.css">'])
    expect([...out.querySelectorAll('style')].map(s => s.textContent)).toEqual(['.app{}'])
    expect(out.querySelector('script')).toBeNull()
    expect(out.documentElement.className).toBe('dark"x')
    expect(out.documentElement.getAttribute('style')).toBe('color-scheme: dark;')
    expect(out.documentElement.lang).toBe('pt-BR')
    expect(out.body.tabIndex).toBe(0)
  })

  it('a política do documento não deixa rodar script, abrir quadro, trocar a base nem buscar CSS de fora', () => {
    const csp = new DOMParser().parseFromString(frameSource(head(''), 'http://app.test'), 'text/html')
      .head.firstElementChild!.getAttribute('content')!
    for (const rule of ["default-src 'none'", "base-uri 'none'", "form-action 'none'", "style-src 'self' 'unsafe-inline'"]) expect(csp).toContain(rule)
    expect(csp).not.toMatch(/script-src|frame-src|connect-src/)
  })
})

describe('inertHtml', () => {
  it('links perdem o destino e ficam com o texto', () => {
    const root = dom('<p><a href="/vault/v/N" target="_blank" class="x">N</a> <svg><a xlink:href="#i"><text>t</text></a></svg></p><math href="https://x.test"><mi>x</mi></math>')
    expect(root.querySelector('p > a')!.outerHTML).toBe('<a class="x">N</a>')
    expect(root.innerHTML).not.toContain('href')
  })

  it('a animação que devolveria o destino a um link sai; as outras ficam', () => {
    const root = dom('<svg><a><set attributeName="href" to="javascript:x()"/><animate attributeName="xlink:href" values="javascript:x()"/></a><circle><animate attributeName="r" to="9"/></circle></svg>')
    expect(root.querySelector('set')).toBeNull()
    expect([...root.querySelectorAll('animate')].map(a => a.getAttribute('attributeName'))).toEqual(['r'])
  })

  it('o que só faria o quadro navegar ou buscar coisa de fora sai', () => {
    const root = dom('<p>a</p><meta http-equiv="refresh" content="0;url=https://x.test"><base href="https://x.test/"><link rel="stylesheet" href="https://x.test/a.css"><script>x()</script><svg><script>x()</script></svg>')
    expect(root.innerHTML).toBe('<p>a</p><svg></svg>')
  })

  it('um quadro incorporado vira um aviso, um só mesmo aninhado', () => {
    for (const html of [
      '<iframe srcdoc="<script>x()</script>"></iframe>', '<iframe src="javascript:x()"></iframe>', '<embed src="https://x.test">',
      '<object data="https://x.test"><embed src="https://x.test"></object>',
    ]) expect(dom(html).innerHTML, html).toBe('<span class="vault-history-dataview">[history.embedOff]</span>')
  })

  it('o que põe o foco e os eventos saem; os ids ficam, que o documento é só da versão', () => {
    const root = dom('<h2 id="a" tabindex="0">A</h2><details name="g" open ontoggle="x()"><summary accesskey="k">s</summary></details><img src="x" onerror="y()">')
    expect(root.innerHTML).toBe('<h2 id="a">A</h2><details open=""><summary>s</summary></details><img src="x">')
  })

  // `document.createElement` passaria a ser a imagem, e o React lançaria ao desenhar no quadro.
  describe('nada da versão encobre um método do documento', () => {
    const shadowed = (html: string) => {
      const doc = document.implementation.createHTMLDocument()
      doc.body.innerHTML = inertHtml(html, k => k)
      return typeof doc.createElement !== 'function' || doc.querySelector('[name]') !== null
    }

    it.each(['img', 'form', 'embed', 'iframe', 'object'])('<%s> com name e id', tag => {
      expect(shadowed(`<${tag} name="createElement" id="createElement"></${tag}>`)).toBe(false)
    })

    it('nem o que só aparece quando o HTML é lido de novo', () => {
      const html = '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 name=createElement onerror=x()&gt;"></table></mtext></math>'
      expect(shadowed(html)).toBe(false)
      const once = inertHtml(html, k => k)
      expect(inertHtml(once, k => k)).toBe(once)
      expect(dom(html).querySelector('[onerror]')).toBeNull()
    })
  })

  // Cada leitura do HTML come a primeira quebra de linha destes blocos.
  describe('as linhas em branco no começo de um bloco', () => {
    it.each(['pre', 'textarea', 'listing'])('<%s> fica com todas, e o resto formatado', tag => {
      const html = `<p><b>a</b></p><${tag}>${'\n'.repeat(9)}x</${tag}>`
      const out = dom(html)
      expect(out.querySelector(tag)!.textContent).toBe('\n'.repeat(8) + 'x')
      expect(out.querySelector('b')).not.toBeNull()
    })

    it.each([
      ['o que vinha antes delas saiu', '<pre><script>x</script>\n\n\n\n\n\nx</pre>'],
      ['num elemento do SVG, que não perde a quebra', '<svg><textarea>\n\nx</textarea></svg>'],
      ['dentro de um elemento do bloco', '<pre><b>\n\nx</b></pre>'],
    ])('%s', (_, html) => {
      const want = document.createElement('div')
      want.innerHTML = html
      const out = dom(html + '<i>fim</i>')
      expect(out.querySelector('i')).not.toBeNull()
      expect(out.textContent!.replace('fim', '')).toBe(want.textContent!.replace(/^x\n/, '\n'))
    })

    it('um `<template>`, que nada mostra, sai', () => {
      const out = dom(`<b>a</b><template><pre>${'\n'.repeat(9)}x</pre></template>`)
      expect(out.innerHTML).toBe('<b>a</b>')
    })

    it('não abrem caminho para o que só aparece na segunda leitura', () => {
      const trick = '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 name=createElement onerror=x()&gt;"></table></mtext></math>'
      for (const html of [`<pre>${'\n'.repeat(9)}${trick}</pre>`, `<pre>${'\n'.repeat(9)}</pre>${trick}`, trick.replace('<style>', '<style><pre>\n\n\n')]) {
        expect(dom(html).querySelector('[onerror], [name]')).toBeNull()
        const once = inertHtml(html, k => k)
        expect(inertHtml(once, k => k)).toBe(once)
      }
    })
  })

  it('mídia não toca sozinha', () => {
    expect(dom('<video src="x" autoplay></video>').innerHTML).toBe('<video src="x" inert=""></video>')
  })

  it('controles ficam inertes', () => {
    const root = dom('<button>b</button><input type="checkbox" checked autofocus><div contenteditable>e</div>')
    for (const sel of ['button', 'input', 'div']) expect(root.querySelector(sel)!.hasAttribute('inert'), sel).toBe(true)
    expect(root.innerHTML).not.toContain('autofocus')
  })

  it('o texto do builder sai na língua da tela', () => {
    expect(dom('<div data-i18n="history.dataviewOff">x</div>').textContent).toBe('[history.dataviewOff]')
  })
})
