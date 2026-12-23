// Quanto custa mostrar formatada uma versão antiga (`lib/history-view.ts`), estimado antes do render.
// O build roda num processo à parte e pode demorar; aqui o render é síncrono dentro do servidor, e o
// markdown tem formas em que poucos KB o prendem por muitos segundos: tabelas, blocos curtos demais,
// colchetes sem par, blocos um dentro do outro. O tamanho sozinho não as pega.
//
// Um callout passa o que tem dentro por um render a mais, e o HTML dele volta pelos de fora: cada nível
// se conta como um render do seu texto. A conta erra para mais: na dúvida se uma linha começa outro
// parágrafo, ela segue o anterior. Os pesos saíram de medidas, uma família de carga por vez
// (`docs/history.md`, "How an old version is rendered").

/** Acima disto nem se conta. As notas de verdade ficam bem abaixo. */
export const MAX_RENDER_CHARS = 100_000

// Quanto de cada coisa, sozinha, gasta o orçamento inteiro. A soma das frações não passa de 1.
const LIMIT = {
  chars: 500_000,
  // O texto de um bloco de código só passa: nem o markdown nem o HTML dele se leem.
  codeChars: 350_000,
  lines: 6_000,
  // Células de tabela, com as que faltam numa linha curta (o render as cria), e 5 a mais por tabela.
  cells: 5_500,
  callouts: 1_500,
  // Soma dos níveis de todas as linhas.
  levels: 40_000,
  items: 6_000,
  tags: 3_000,
  // Tags de formatação que não se fecham, vezes os blocos: o parser de HTML refaz cada uma em cada bloco.
  reopened: 150_000,
  // `www.`, `://` e `@`, que o parser tenta como link.
  autolinks: 25_000,
  // Cada `$$` (dois por fórmula), o que elas têm dentro, e as colunas de uma matriz (`&`). O custo
  // do que está dentro cresce com o quadrado.
  math: 4_000,
  mathSymbols: 6_500,
  mathLetters: 28_000,
  mathColumns: 3_000,
  // Dentro de um callout, o HTML de cada símbolo ainda se relê nos níveis de fora.
  mathSymbolsNested: 20_000,
  delimiters: 80_000,
  // Soma dos quadrados dos delimitadores de cada parágrafo: 5,3 mil num parágrafo só.
  inline: 28_000_000,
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

// Só espaço e tab: para o markdown, uma linha com outro espaço em branco não separa parágrafos.
const isBlank = (line: string): boolean => /^[ \t]*$/.test(line)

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
function formulaCost(text: string, nested: boolean): number {
  const count = (re: RegExp) => { let n = 0; for (const m of text.matchAll(re)) n += m[0].length; return n }
  const symbols = count(/[^\p{L}\s]+/gu)
  return (symbols / LIMIT.mathSymbols) ** 2 + (nested ? symbols / LIMIT.mathSymbolsNested : 0) + (count(/[\p{L}\s]+/gu) / LIMIT.mathLetters) ** 2 +
    count(/&+/g) / LIMIT.mathColumns
}

// O que custam as fórmulas. Dentro de um bloco `$$` tudo conta, e num parágrafo com `$$`, ele inteiro.
// Quando não dá para saber que linha `$$` abre e qual fecha (uma pode estar numa cerca, em HTML ou num
// item), o que parece fora também conta, bem menos: um texto comum não passa do limite por isso.
function mathCost(lines: string[], nested: boolean): number {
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
  return formulaCost(inside.join(' '), nested) + (doubt ? (outside / 40_000) ** 2 : 0)
}

// ─── Blocos de código ─────────────────────────────────────────────────────────

// A cerca de fora de tudo, na primeira coluna; `$`, `&` e `\` podem fazer dela uma fórmula.
const FENCE = /^(`{3,}|~{3,})([^`$&\\]*)$/
// O que pode ser uma cerca, em qualquer lugar da linha onde uma pode abrir.
const FENCE_LIKE = /^[ \t>*+\-\d.)]*(?:`{3}|~{3})/
// O que engole linhas em branco, e uma cerca com elas. Um `[[` que a linha não fecha casa com o `]]` de outra.
const SWALLOWS = /<(?:[!?]|(?:pre|script|style|textarea)\b)|\$\$|\[\[[^\]]*$/i

// Tira os blocos de código e soma o tamanho deles. Só os que não deixam dúvida: abertos na primeira
// coluna depois de uma linha em branco, fechados, e sem nada antes que pudesse engolir a cerca ou
// trocar qual abre e qual fecha. Na primeira dúvida o resto da nota conta como texto.
function withoutCode(body: string, lines: string[]): { lines: string[]; code: number } {
  if (/[\r\u2028\u2029]/.test(body)) return { lines, code: 0 }
  const out: string[] = []
  let code = 0
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE.exec(lines[i])
    if (!open || (i > 0 && !isBlank(lines[i - 1])) || /math|^[ \t]*col/i.test(open[2])) {
      if (FENCE_LIKE.test(lines[i]) || SWALLOWS.test(lines[i])) return { lines: out.concat(lines.slice(i)), code }
      out.push(lines[i])
      continue
    }
    // O Dataview e as colunas casam as cercas deles por fora do markdown.
    const dataview = /^[ \t]*dataview/i.test(open[2])
    let end = i + 1
    let size = 0
    for (; end < lines.length; end++) {
      const line = lines[end]
      const mark = /^(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1]
      if (mark && mark[0] === open[1][0] && mark.length >= open[1].length) break
      // Um `[[` aberto no bloco também casa com o `]]` de fora, e leva a cerca de fechar junto.
      if (/^`{3,}(?:col|dataview)|\[\[[^\]]*$/.test(line) || (dataview && line.startsWith('```'))) return { lines: out.concat(lines.slice(i)), code }
      size += line.length + 1
    }
    if (end === lines.length || (dataview && !/^```[ \t]*$/.test(lines[end]))) return { lines: out.concat(lines.slice(i)), code }
    code += size
    out.push('')
    i = end
  }
  return { lines: out, code }
}

// ─── Callouts ─────────────────────────────────────────────────────────────────

// Quantos callouts têm cada linha dentro. Uma linha com menos `>` que a de cima ainda pode continuar o
// parágrafo dela, e então está tão fundo quanto ela.
function calloutLevels(lines: string[]): number[] {
  const levels = lines.map(() => 0)
  let start = 0
  let deepest = 0
  const closeRun = (end: number) => {
    for (let i = start; i < end; i++) levels[i] = Math.min(levels[i], deepest)
    start = end + 1
    deepest = 0
  }
  for (let i = 0; i < lines.length; i++) {
    const quoted = QUOTE.exec(lines[i])?.[0] ?? ''
    const quote = quoted.split('>').length - 1
    const blank = isBlank(lines[i].slice(quoted.length))
    if (quote === 0 && blank) {
      closeRun(i)
      continue
    }
    levels[i] = blank || i === start ? quote : Math.max(quote, levels[i - 1])
    if (CALLOUT.test(lines[i])) deepest = Math.max(deepest, quote)
  }
  closeRun(lines.length)
  return levels
}

// O texto que o render do nível `level` recebe.
function insideCallouts(lines: string[], levels: number[], level: number): string[] {
  const prefix = new RegExp(`^(?:[ \\t]*>){1,${level}}[ \\t]?`)
  const out: string[] = []
  lines.forEach((line, i) => {
    if (levels[i] >= level) out.push(line.replace(prefix, ''))
    else if (out.length > 0 && out.at(-1) !== '') out.push('')
  })
  return out
}

// ─── Tags que não se fecham ───────────────────────────────────────────────────

const TAG = /<(\/?)([a-z][a-z0-9]*)\b((?:"[^"<]*"|'[^'<]*'|[^"'<>])*)/gi
const FORMATTING = new Set(['a', 'b', 'big', 'code', 'em', 'font', 'i', 'nobr', 's', 'small', 'strike', 'strong', 'tt', 'u'])
// Um `<a>` fecha o que estava aberto, e um `<nobr>` também, a não ser que uma destas os separe.
const ISOLATES = /<(?:t[dh]|caption|object|applet|marquee|template)\b/i
// Onde um `</b>` pode não fechar nada: comentário, código, texto cru, link, fórmula, e o que isola o que
// vem dentro.
const HIDES_CLOSING = /<[!?]|`|~~~|\\<|\$|\[\[|!\[|\]:|\]\((?![^\s<()]*\))|^(?: {4}| {0,3}\t)|<(?:table|t[dh]|caption|object|applet|marquee|template|select|svg|math|title|textarea|style|script|xmp|iframe|no\w+|plaintext)\b/im

// Uma tag bem escrita. Depois da que não é, o `</b>` pode estar num atributo dela.
const CLEAN_TAG = /<\/[a-z]\w*>|<[a-z]\w*(?:\s+[\w:-]+(?:=(?:"[^"<>]*"|'[^'<>]*'|[^\s"'<>=`]+))?)*\s*\/?>/gi

// Quantas tags de formatação são refeitas. O parser guarda no máximo 3 iguais.
function reopenedTags(text: string, blocks: number): number {
  const trusted = !HIDES_CLOSING.test(text) && !/<[a-z/]/i.test(text.replace(CLEAN_TAG, ''))
  const isolated = ISOLATES.test(text)
  const open = new Map<string, string[]>()
  const same = new Map<string, number>()
  let live = 0
  let most = 0
  let others = 0
  for (const [, slash, rawName, attrs] of text.matchAll(TAG)) {
    const name = rawName.toLowerCase()
    if (!FORMATTING.has(name)) {
      others++
      continue
    }
    const stack = open.get(name) ?? []
    open.set(name, stack)
    if (slash) {
      const last = trusted ? stack.pop() : undefined
      if (last !== undefined) {
        same.set(last, same.get(last)! - 1)
        live--
      }
      continue
    }
    if (!isolated && (name === 'a' || name === 'nobr') && stack.length > 0) continue
    const id = `${name} ${attrs.trim()}`
    const n = same.get(id) ?? 0
    if (n >= 3) continue
    same.set(id, n + 1)
    stack.push(id)
    most = Math.max(most, ++live)
  }
  return most * (blocks + others)
}

/**
 * O corpo `body` da nota inteira `text` (as propriedades também passam pelos wikilinks) prenderia o
 * servidor por mais de cerca de um segundo.
 */
export function tooHeavyToRender(text: string, body: string): boolean {
  if (body.length > MAX_RENDER_CHARS) return true
  const { lines, code } = withoutCode(body, body.split(/\r\n?|\n/))
  let used = scanSteps(text) / LIMIT.scan + code / LIMIT.codeChars + renderCost(lines)
  const levels = calloutLevels(lines)
  const deepest = levels.reduce((a, b) => Math.max(a, b), 0)
  for (let level = 1; level <= deepest && used <= 1; level++) {
    const inside = insideCallouts(lines, levels, level)
    used += renderCost(inside, true) + scanSteps(inside.join('\n')) / LIMIT.scan
  }
  return used > 1
}

// Quanto do orçamento gasta um render de `lines`; infinito quando já passou dele.
function renderCost(lines: string[], nested = false): number {
  const body = lines.join('\n')
  let used = body.length / LIMIT.chars
  used += (body.match(/www\.|:\/\/|@/gi)?.length ?? 0) / LIMIT.autolinks
  if (body.includes('<')) used += reopenedTags(body, lines.reduce((n, line) => n + (isBlank(line) ? 0 : 1), 0)) / LIMIT.reopened
  if (hasOtherMath(body, lines)) used += formulaCost(body, nested)
  else if (body.includes('$$')) used += mathCost(lines, nested)
  if (used > 1) return Infinity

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
    if (levels > MAX_NESTING) return Infinity
    used += levels / LIMIT.levels
    const quoted = QUOTE.exec(line)?.[0] ?? ''
    const quote = quoted.split('>').length - 1
    const rest = line.slice(quoted.length)
    if (isBlank(rest)) {
      closeParagraph()
      fresh = true
      head = table = null
      item = { at: 0, ordered: false }
      continue
    }
    if (CALLOUT.test(line)) used += 1 / LIMIT.callouts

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
    if (used > 1) return Infinity
  }
  closeParagraph()
  return used
}
