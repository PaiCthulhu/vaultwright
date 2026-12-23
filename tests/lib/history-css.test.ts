// O CSS da janela do histórico: cores só pelos tokens, sem pílula, e cada regra da janela com o
// prefixo dela, para o CSS de um vault (`button {…}`, `.vault-article p {…}`) não a alcançar.
import { describe, expect, it } from 'vitest'
import { block, globals, read } from './contrast-helpers'

const css = read('app/history.css')

describe('app/history.css', () => {
  it('é carregado, e cobre o aviso do Dataview', () => {
    expect(globals).toContain('@import "./history.css";')
    expect(block(css, '.vault-history-dataview')).toContain('var(--text-muted)')
  })

  it('nenhuma cor escrita à mão, nenhuma pílula', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba\(|\bhsl/i)
    expect(css).not.toMatch(/border-radius:\s*(?:\d{3,}px|\d{2,}rem)/)
  })

  it('o que é da janela leva o prefixo dela', () => {
    const selectors = [...css.matchAll(/(?:^|[}{;])\s*([^@{};]+)\{/g)].flatMap(m => m[1].trim().split(/,\s*\n/))
    const loose = selectors.map(s => s.trim()).filter(s => !/^\.vault-history [.:]/.test(s) && !/^\.vault-history(-open(:[\w-]+)?|-dataview)?$/.test(s))
    expect(loose).toEqual([])
  })
})
