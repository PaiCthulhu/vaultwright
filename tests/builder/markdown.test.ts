import { describe, it, expect } from 'vitest'
import { renderMarkdown } from '../../builder/markdown'

describe('renderMarkdown — LaTeX math', () => {
  it('renderiza um bloco $$...$$ via KaTeX', async () => {
    const md = [
      '$$',
      '\\sf{Alfa}\\mskip{2.95em}\\sf{NV}\\mskip{0.25em}\\sf{12?}\\mskip{0.25em}\\sf{(PX}\\mskip{0.25em}\\sf{1,234,567)}',
      '$$',
    ].join('\n')
    const html = await renderMarkdown(md)
    expect(html).toContain('katex')
    // O \mskip foi convertido em <span class="mspace">; só deve sobrar dentro do
    // <annotation> que o KaTeX preserva com o TeX-fonte original — nunca como
    // texto literal renderizado para o leitor.
    expect(html).toContain('mspace')
    const withoutAnnotation = html.replace(/<annotation[^>]*>[\s\S]*?<\/annotation>/g, '')
    expect(withoutAnnotation).not.toContain('\\mskip')
  })

  it('não trata $ avulso (preços) em prosa como math', async () => {
    const md = 'O item custa $50 e o outro $100 no mercado.'
    const html = await renderMarkdown(md)
    expect(html).not.toContain('katex')
    expect(html).toContain('$50')
    expect(html).toContain('$100')
  })
})

describe('renderMarkdown: ids que escondem globais', () => {
  it('cabeçalho __next_f ganha prefixo', async () => {
    expect(await renderMarkdown('## __next_f')).toContain('id="user-content-__next_f"')
  })
  it('name que começa com __ ganha prefixo', async () => {
    expect(await renderMarkdown('<a name="__x"></a>')).toContain('name="user-content-__x"')
  })
  it('id legítimo com _ simples e o id de footnote não mudam', async () => {
    expect(await renderMarkdown('## _x')).toContain('id="_x"')
    expect(await renderMarkdown('oi[^1]\n\n[^1]: nota')).toContain('id="user-content-fn-1"')
  })
})

describe('renderMarkdown: tabela numa caixa de rolagem', () => {
  it('embrulha a tabela num div.vault-table-scroll', async () => {
    const html = await renderMarkdown('| a | b |\n|---|---|\n| 1 | 2 |')
    expect(html.trim()).toMatch(/^<div class="vault-table-scroll"><table>/)
    expect(html.trim()).toMatch(/<\/table><\/div>$/)
  })

  it('embrulha também a tabela escrita em HTML cru', async () => {
    const html = await renderMarkdown('<table><tr><td>x</td></tr></table>')
    expect(html).toContain('<div class="vault-table-scroll"><table>')
  })

  it('não embrulha de novo a tabela que já chega embrulhada (render de dentro de um callout)', async () => {
    const inner = await renderMarkdown('| a |\n|---|\n| 1 |')
    const html = await renderMarkdown(`<div class="callout">\n${inner}\n</div>`)
    expect(html.match(/vault-table-scroll/g)).toHaveLength(1)
  })
})
