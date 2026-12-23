// A guarda do render de uma versão: o que passa e o que vira texto. As medidas que deram os pesos
// estão em docs/history.md; aqui só a forma, sem tempo.
import { describe, expect, it } from 'vitest'
import { MAX_RENDER_CHARS, tooHeavyToRender } from '@/lib/history-cost'

const heavy = (body: string, text = body) => tooHeavyToRender(text, body)
const times = (unit: string, n: number) => unit.repeat(n)
const to = (unit: string, chars: number) => unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars)

describe('notas de verdade passam', () => {
  const PROSE = 'Um parágrafo com **negrito**, [[Tomas]] e [site](https://example.com), do tamanho de um parágrafo comum de uma nota.\n\n'
  it.each([
    ['vazia', ''],
    ['70 KB de texto', to(PROSE, 70_000)],
    ['tabela de 245 linhas, com links e estilo', '| Nome | Nível | Base | Nota | Link |\n|---|:-:|---|---|---|\n' + times('| [[Tomas]] | 12 | **forte** | um texto curto | [x](https://example.com) |\n', 245)],
    ['tabela larga', `|${times(' a |', 12)}\n|${times('---|', 12)}\n` + times(`|${times(' `x` |', 12)}\n`, 245)],
    ['lista longa sem linha em branco', times('- [ ] [[Tomas]] com **estilo** e `código`\n', 1_200)],
    ['lista numerada e aninhada', times('1. um [[a]]\n   - dois **b**\n     - três `c`\n', 400)],
    ['callouts', times('> [!info] Título\n> Um texto com [[Tomas]].\n\n', 300)],
    ['código', '```js\n' + times('const a = b[0] * c_d\n', 700) + '```\n'],
    ['HTML', times('<div class="x"><b>a</b></div>\n\n', 400)],
    ['fórmulas no meio de 60 KB de texto', times(`${times(PROSE, 10)}$$\nE = mc^2\n$$\n\n`, 50)],
    ['22 KB com fórmulas em todo parágrafo', to('Seja $$x_1 + y^2 = \\frac{a}{b}$$ a soma de que se falou antes, com um texto comum em volta dela até o fim da linha.\n\n', 22_000)],
    ['fórmula e cerca, com muito texto depois', '```\na\n```\n\n$$\nx\n$$\n\n' + to(PROSE, 22_000)],
    ['colunas', '````col\n```col-md\nflexGrow=1\n===\n# A\ntexto\n```\n```col-md\nb\n```\n````\n'],
  ])('%s', (_, body) => expect(heavy(body)).toBe(false))
})

describe('cargas que prenderiam o servidor não passam', () => {
  it.each([
    ['tamanho', times('a', MAX_RENDER_CHARS + 1)],
    ['linhas de tabela', '|a|b|\n|-|-|\n' + times('|x|y|\n', 3_000)],
    ['tabela sem barra nenhuma', 'a\n:-\n' + times('a\n', 6_000)],
    ['células que faltam em linhas curtas', `|${times('a|', 200)}\n|${times('-|', 200)}\n` + times('a\n', 100)],
    ['muitas tabelas', times('|a\n|-\n|a\n\n', 1_000)],
    ['tabela com quebras de linha de Mac antigo', '|a\r|-\r' + times('|a\r', 6_000)],
    ['colchetes seguidos', times('[', 20_000)],
    ['colchetes fechados', times(']', 10_000)],
    ['colchetes em muitos parágrafos', times(`${times(']', 1_000)}\n\n`, 40)],
    ['wikilinks abertos em muitos parágrafos', times('[[a\n\n', 15_000)],
    ['ênfase que não fecha', times('a* ', 10_000)],
    ['blocos de uma letra', times('a\n\n', 10_000)],
    ['itens de uma letra', times('- a\n', 10_000)],
    ['callouts vazios', times('>[!a]\n\n', 5_000)],
    ['citações uma dentro da outra', times('>', 500) + 'a'],
    ['citações vazias uma dentro da outra', times(' >', 500)],
    ['callouts fundos', times(`${times('>', 40)}[!a] b\n\n`, 200)],
    ['citações fundas em muitos blocos', times(`${times('>', 50)}a\n\n`, 1_900)],
    ['listas uma dentro da outra', times('- ', 500) + 'a'],
    ['recuo de lista cada vez maior', Array.from({ length: 200 }, (_, i) => `${times('  ', i)}- a\n`).join('')],
    ['HTML', times('<b><p>', 5_000)],
    ['fórmulas', times('$$x$$ ', 5_000)],
    ['matriz', `$$\n\\begin{matrix}${times('a&', 5_000)}\\end{matrix}\n$$`],
    ['fórmula numa cerca com o nome em entidades', `~~~m&#97;th\n${times('x+', 10_000)}\n~~~`],
    ['fórmula depois de uma cerca que engana a contagem', `~~~\n$$\n~~~\n$$\n${times('x+', 10_000)}\n$$`],
    ['espaços sem fim depois de um asterisco', `*a${times(' ', 50_000)}b`],
  ])('%s', (_, body) => expect(heavy(body)).toBe(true))

  // O que parece começar outro parágrafo, e para o parser é o mesmo.
  it.each([
    ['item com recuo de código', 'a\n' + times('    - ]]]]]]]]\n', 2_000)],
    ['item numerado que não interrompe', '1. a\n' + times('   2. ]]]]]]]]\n', 2_000)],
    ['tabela cujo cabeçalho está num item', '- a|b\n-|-\n' + times(']]|]]\n', 2_000)],
    ['tabela cujo cabeçalho é um wikilink', '[[a|b]]\n-|-\n' + times(']]|]]\n', 2_000)],
    ['tabela com colunas a menos', 'a|b|c\n-|-\n' + times(']]|]]\n', 2_000)],
  ])('parágrafo disfarçado: %s', (_, body) => expect(heavy(body)).toBe(true))

  // A conta roda no servidor, em qualquer texto: não pode ela mesma ser quadrática.
  it.each(['<', '`', '```', '~~~', '$', '$ $$', ' ', '- ', '-', '- |', '>', '1', 'class=', 'class="', '[[', 'a ', '|', ':-|'])(
    'a própria conta é rápida: %j', unit => {
      for (const body of [to(unit, 99_000), `a|b\n${to(unit, 99_000)}x`, `a|b\n-${to(unit, 99_000)}x$`]) {
        const started = performance.now()
        heavy(body)
        expect(performance.now() - started).toBeLessThan(500)
      }
    })

  it('os wikilinks abertos das propriedades contam', () => {
    expect(heavy('corpo', `---\na: "${times('[[', 30_000)}"\n---\ncorpo`)).toBe(true)
  })
})
