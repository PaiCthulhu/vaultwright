// O CSS da janela do histórico: cores só pelos tokens, sem pílula, e a salvo do CSS que a nota aberta
// embaixo aplica na página (`button {…}`, `p {…}`): a janela apaga tudo e declara o que usa. Dentro
// do quadro de uma versão as regras partem de `.vault-history-frame`, a classe do `body` dele.
import { describe, expect, it } from 'vitest'
import { block, globals, read } from './contrast-helpers'

const css = read('app/history.css')
const rules = [...css.matchAll(/([^@{};]+)\{([^{}]*)\}/g)].map(m => ({ selector: m[1].trim(), body: m[2] }))

describe('app/history.css', () => {
  it('é carregado, e cobre o aviso do Dataview', () => {
    expect(globals).toContain('@import "./history.css";')
    expect(block(css, '.vault-history-dataview')).toContain('var(--text-muted)')
  })

  it('nenhuma cor escrita à mão, nenhuma pílula', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba\(|\bhsl/i)
    expect(css).not.toMatch(/border-radius:\s*(?:\d{3,}px|\d{2,}rem)/)
  })

  it('a janela parte do zero: a raiz não herda, e cada elemento e pseudo-elemento esquece o resto', () => {
    expect(rules[0].selector).toBe('.vault-history.vault-history')
    expect(rules[0].body).toMatch(/^\s*all: initial;/)
    for (const inherited of ['color', 'font', 'position', 'display']) expect(rules[0].body).toMatch(new RegExp(`\\n\\s*${inherited}: `))
    expect(rules[1].selector).toBe('.vault-history.vault-history :where(*)')
    expect(rules[1].body).toMatch(/^\s*all: unset;/)
    expect(rules[2].selector.replace(/\s+/g, ' ')).toBe('.vault-history.vault-history :where(*)::before, .vault-history.vault-history :where(*)::after')
    expect(rules[2].body).toMatch(/^\s*all: unset;/)
  })

  // Com menos que duas classes, a regra perderia para o `all: unset` e não valeria nada.
  it('cada regra da janela tem o prefixo e ao menos uma classe a mais', () => {
    const loose = rules.flatMap(r => r.selector.split(/,\s*\n/)).map(s => s.trim()).filter(s =>
      !/^\.vault-history(\.vault-history)? [^ ]*(\.vault-history|\[|:is\(|:where\()/.test(s) && s !== '.vault-history.vault-history' &&
      !/^\.vault-history-frame\b/.test(s) && !/^\.vault-history(-open(:[\w-]+)?|-dataview)$/.test(s) && !/^html:has\(> \.vault-history-frame\)$/.test(s))
    expect(loose).toEqual([])
  })

  it('desligado, o botão continua legível: muda de cor, e não de opacidade', () => {
    const off = rules.find(r => r.selector.includes('.vault-history-btn[aria-disabled="true"]') && !r.selector.includes(':hover'))!
    expect(off.body).toContain('color: var(--text-muted)')
    expect(off.body).not.toContain('opacity')
  })

  it('todo controle da janela tem foco visível', () => {
    const focus = rules.filter(r => r.selector.includes(':focus-visible') && r.body.includes('outline: 2px solid var(--accent)')).map(r => r.selector).join()
    for (const c of ['.vault-history-btn', '.vault-history-switch button', '.vault-history-item', '.vault-history-undo', '.vault-history-frame', '.vault-history-open']) expect(focus, c).toContain(c)
  })
})
