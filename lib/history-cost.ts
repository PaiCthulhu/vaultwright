// Quanto custa mostrar formatada uma versão antiga (`lib/history-view.ts`), estimado antes do render.
// O build roda num processo à parte e pode demorar; aqui o render é síncrono dentro do servidor, e o
// markdown tem formas em que poucos KB o prendem por muitos segundos: tabelas, blocos curtos demais,
// colchetes sem par, blocos um dentro do outro. O tamanho sozinho não as pega.
//
// A conta é linear no texto e erra para mais: na dúvida se uma linha começa outro parágrafo, ela segue o
// anterior. Os pesos saíram de medidas, uma família de carga por vez (`docs/history.md`, "How an old
// version is rendered").

/** Acima disto nem se conta. As notas de verdade ficam bem abaixo. */
export const MAX_RENDER_CHARS = 100_000

// Quanto de cada coisa, sozinha, gasta o orçamento inteiro. A soma das frações não passa de 1.
const LIMIT = {
  lines: 6_000,
  // Células de tabela, com as que faltam numa linha curta (o render as cria), e 5 a mais por tabela.
  cells: 5_000,
  // Cada nível de um callout dentro de outro conta de novo: o conteúdo passa por um render por nível.
  callouts: 1_500,
  // Soma dos níveis de todas as linhas.
  levels: 40_000,
  items: 6_000,
  tags: 3_000,
  // Cada `$$` (dois por fórmula), o que elas têm dentro, e as colunas de uma matriz (`&`). O custo
  // do que está dentro cresce com o quadrado.
  math: 4_000,
  mathSymbols: 6_500,
  mathLetters: 25_000,
  mathColumns: 3_000,
  delimiters: 80_000,
  // Soma dos quadrados dos delimitadores de cada parágrafo: 5 mil num parágrafo só.
  inline: 25_000_000,
  // Passos das regexes que varrem até um fechamento que não vem.
  scan: 100_000_000,
} as const

// Marcadores de bloco (`>`, `-`, `1.`) ou recuos um dentro do outro numa linha.
const MAX_NESTING = 60

const QUOTE = /^(?:[ \t]{0,3}>)+/
const CALLOUT = /^(?:[ \t]*>)+[ \t]*\[!/
// Numa linha com os espaços já reduzidos a um: dois `[ \t]*` seguidos fariam a própria conta voltar atrás.
const DELIMITER_ROW = /^ ?\|? ?:?-+:? ?(?:\| ?:?-+:? ?)*(?:\| ?)?$/
const ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+\S/
const HEADING = /^ {0,3}#{1,6}[ \t]/

const columns = (row: string): number => row.trim().replace(/^\||\|$/g, '').split('|').length

function nesting(line: string): number {
  let levels = 0
  let indent = 0
  for (let i = 0; i < line.length; ) {
    const c = line[i]
    if (c === ' ' || c === '\t') {
      indent += c === '\t' ? 4 : 1
      i++
    } else if (c === '>') {
      levels++
      i++
    } else {
      const m = /^(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)/.exec(line.slice(i, i + 11))
      if (!m) break
      levels++
      i += m[0].length
    }
  }
  return levels + (indent >> 1)
}

// Cada `[[` leva as regexes de wikilink e de embed até o próximo `]`, e cada espaço de uma sequência
// longa, até o fim dela.
function scanSteps(text: string): number {
  let steps = 0
  let close = text.length
  for (let i = text.length - 1; i > 0; i--) {
    if (text[i] === ']') close = i
    else if (text[i] === '[' && text[i - 1] === '[') steps += close - i
  }
  for (const m of text.matchAll(/\s+/g)) if (m[0].length >= 100) steps += m[0].length ** 2
  // O autolink olha para trás na palavra inteira.
  for (const m of text.matchAll(/[\w.+-]+/g)) if (m[0].length >= 1000) steps += m[0].length ** 2 / 25
  return steps
}

// Há fórmula que não vem de `$$`: a cerca ou a classe que o KaTeX lê, também escrita com entidades.
function hasOtherMath(body: string, lines: string[]): boolean {
  for (const line of lines) {
    const fence = line.search(/`{3}|~{3}/)
    if (fence !== -1 && /math|&|\\/i.test(line.slice(fence))) return true
  }
  for (const m of body.matchAll(/class\s*=\s*(?:"[^"]*|'[^']*|[^\s>]*)/gi)) if (/math|&/i.test(m[0])) return true
  return false
}

// O que custa `text` se for todo de fórmula.
function formulaCost(text: string): number {
  const count = (re: RegExp) => { let n = 0; for (const m of text.matchAll(re)) n += m[0].length; return n }
  return (count(/[^\p{L}\s]+/gu) / LIMIT.mathSymbols) ** 2 + (count(/[\p{L}\s]+/gu) / LIMIT.mathLetters) ** 2 +
    count(/&+/g) / LIMIT.mathColumns
}

// O que custam as fórmulas. Dentro de um bloco `$$` tudo conta, e num parágrafo com `$$`, ele inteiro.
// Quando não dá para saber que linha `$$` abre e qual fecha (uma pode estar numa cerca, em HTML ou num
// item), o que parece fora também conta, bem menos: um texto comum não passa do limite por isso.
function mathCost(lines: string[]): number {
  const inside: string[] = []
  let open = false
  let doubt = false
  let outside = 0
  let block: string[] = []
  let inline = false
  const closeBlock = () => {
    if (inline) inside.push(...block)
    block = []
    inline = false
  }
  let seen = false
  for (const line of lines) {
    const text = line.trim()
    if (/^(?:`{3}|~{3}|<)/.test(text.replace(/^(?:[>\s]|[-*+]\s|\d+[.)]\s)+/, ''))) doubt = true
    const at = line.indexOf('$$')
    const before = line.slice(0, Math.max(0, at))
    const after = line.slice(at).replace(/^\$+/, '')
    if (at !== -1 && !after.includes('$') && /^(?:[>\s]|[-*+]\s|\d+[.)]\s)*$/.test(before)) {
      if (before.length > 3 || /\S/.test(before) || line.includes('$$$')) doubt = true
      if (!open) {
        closeBlock()
        open = seen = true
      } else if (after.trim() === '') open = false
      inside.push(line)
      continue
    }
    if (open) {
      inside.push(line)
      continue
    }
    if (seen) outside += line.length + 20 * (line.split(/[&\\^{+]/).length - 1)
    if (text === '') closeBlock()
    else {
      block.push(line)
      if (line.includes('$$')) inline = true
    }
  }
  closeBlock()
  return formulaCost(inside.join(' ')) + (doubt ? (outside / 40_000) ** 2 : 0)
}

/**
 * O corpo `body` da nota inteira `text` (as propriedades também passam pelos wikilinks) prenderia o
 * servidor por mais de cerca de um segundo.
 */
export function tooHeavyToRender(text: string, body: string): boolean {
  if (body.length > MAX_RENDER_CHARS) return true
  let used = scanSteps(text) / LIMIT.scan
  const lines = body.split(/\r\n?|\n/)
  if (hasOtherMath(body, lines)) used += formulaCost(body)
  else if (body.includes('$$')) used += mathCost(lines)
  if (used > 1) return true

  let delimiters = 0
  const closeParagraph = () => {
    used += delimiters ** 2 / LIMIT.inline + delimiters / LIMIT.delimiters
    delimiters = 0
  }
  // A primeira linha do parágrafo, se pode ser o cabeçalho de uma tabela.
  let head: { quote: number; cols: number; sure: boolean } | null = null
  let fresh = true
  let table: { quote: number; cols: number; sure: boolean } | null = null
  // Onde começa o conteúdo do último item de lista do bloco, e se ele é numerado.
  let item: { at: number; ordered: boolean } = { at: 0, ordered: false }

  for (const line of lines) {
    used += 1 / LIMIT.lines
    const levels = nesting(line)
    if (levels > MAX_NESTING) return true
    used += levels / LIMIT.levels
    const quoted = QUOTE.exec(line)?.[0] ?? ''
    const quote = quoted.split('>').length - 1
    const rest = line.slice(quoted.length)
    if (rest.trim() === '') {
      closeParagraph()
      fresh = true
      head = table = null
      item = { at: 0, ordered: false }
      continue
    }
    if (CALLOUT.test(line)) used += quote / LIMIT.callouts

    const mark = ITEM.exec(rest)
    const indent = mark ? mark[1].replace(/\t/g, '    ').length : 0
    // Um número que não é 1 não interrompe um parágrafo: só vale ao lado de outro item numerado.
    const ordered = mark !== null && /\d/.test(mark[2])
    const isItem = mark !== null && indent <= item.at + 3 &&
      (!ordered || mark[2].slice(0, -1) === '1' || (item.ordered && indent < item.at))

    if (head && !/^(?: {4}| {0,3}\t)/.test(rest) && DELIMITER_ROW.test(rest.replace(/[ \t]+/g, ' ')) && (rest.includes('|') || rest.includes(':'))) {
      const cols = columns(rest)
      table = { quote, cols: Math.max(cols, head.cols), sure: head.sure && head.quote === quote && head.cols === cols }
      used += (5 + 2 * table.cols) / LIMIT.cells
    } else if (table) {
      used += Math.max(columns(rest), table.cols) / LIMIT.cells
      if (table.sure && table.quote === quote && !isItem) closeParagraph()
      else table.sure = false
    }
    head = null
    if (mark) used += 1 / LIMIT.items
    if (isItem || HEADING.test(rest)) {
      closeParagraph()
      if (isItem) item = { at: indent + mark![2].length + 1, ordered }
    }
    // Um wikilink, um escape ou um código no cabeçalho mudam quantas colunas ele tem.
    if (!table) head = { quote, cols: columns(rest), sure: fresh && !isItem && !/[[\\`]/.test(rest) }
    fresh = false

    for (let i = 0; i < line.length; i++) {
      const c = line[i]
      if (c === '<') {
        used += 1 / LIMIT.tags
        delimiters++
      } else if (c === '[' || c === ']' || c === '*' || c === '_' || c === '~' || c === '`' || c === '$' || c === '=') {
        delimiters++
        if (c === '$' && line[i + 1] === '$') used += 1 / LIMIT.math
      }
    }
    if (used > 1) return true
  }
  closeParagraph()
  return used > 1
}
