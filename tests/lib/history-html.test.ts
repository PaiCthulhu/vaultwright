// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { inertHtml } from '@/lib/history-html'

const dom = (html: string) => {
  const root = document.createElement('div')
  root.innerHTML = inertHtml(html, k => `[${k}]`, '.lado')
  return root
}

describe('inertHtml', () => {
  it('links perdem o destino e ficam com o texto', () => {
    const root = dom('<p><a href="/vault/v/N" target="_blank" class="x">N</a> <svg><a xlink:href="#i"><text>t</text></a></svg></p>')
    expect(root.querySelector('p > a')!.outerHTML).toBe('<a class="x">N</a>')
    expect(root.innerHTML).not.toContain('href')
  })

  it('ids, nomes e o que põe o foco saem; o id dentro de um svg fica, que o desenho usa', () => {
    const root = dom('<h2 id="a" tabindex="0">A</h2><details name="g" open><summary accesskey="k">s</summary></details><svg><g id="grad"></g></svg>')
    expect(root.innerHTML).toBe('<h2>A</h2><details open=""><summary>s</summary></details><svg><g id="grad"></g></svg>')
  })

  it('controles e quadros ficam inertes, e nenhum evento do HTML roda', () => {
    const root = dom('<button onclick="x()">b</button><input type="checkbox" checked autofocus><iframe src="about:blank"></iframe><img src="x" onerror="y()"><div contenteditable>e</div>')
    for (const sel of ['button', 'input', 'iframe', 'div']) expect(root.querySelector(sel)!.hasAttribute('inert'), sel).toBe(true)
    expect(root.innerHTML).not.toMatch(/ on\w+=|autofocus/)
    expect(root.querySelector('img')!.getAttribute('src')).toBe('x')
  })

  it('o CSS da nota só vale no lado dela', () => {
    expect(dom('<div><style>button { color: red }</style></div>').querySelector('style')!.textContent)
      .toBe('@scope (.lado) {\nbutton { color: red }\n}')
  })

  it('o texto do builder sai na língua da tela', () => {
    expect(dom('<div data-i18n="history.dataviewOff">x</div>').textContent).toBe('[history.dataviewOff]')
  })
})
