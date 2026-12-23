// Mudança de estrutura no frontmatter de uma nota: criar uma chave que ela não tem, renomear,
// remover e duplicar uma que ela tem, e reordenar as chaves. Como na
// edição de valor (`frontmatter-edit.ts`), só entram as linhas novas: o resto do arquivo (as
// outras chaves, comentários YAML, ordem, aspas, CRLF, BOM e corpo) fica byte a byte, e o que
// o modelo de linhas não garante é recusado. Reordenar só muda a ordem dos blocos das chaves,
// cada um inteiro. Puro: não toca em disco.
import { parseYamlFrontmatter } from '@/builder/frontmatter'
import {
  BOM,
  decodeKey,
  editFrontmatterValue,
  expectedValue,
  formatLines,
  isPlainMap,
  keyBlock,
  readFrontmatterData,
  readFrontmatterModel,
  refuseOutput,
  sameList,
  sameYamlValue,
  scanKeyBlock,
  yamlString,
  type BlockMarks,
  type EditNext,
  type EditRefusal,
  type EditResult,
  type FrontmatterModel,
} from '@/lib/frontmatter-edit'
import { findKey, foldKey, sameKey } from '@/lib/nfc'

// ─── Nome da chave ────────────────────────────────────────────────────────────

// Primeiro caractere que é indicador do YAML: a chave sai entre aspas.
const INDICATOR_START = new Set('-?:,[]{}#&*!|>\'"%@`')
// Em qualquer lugar da chave: controles, quebras do Unicode, BOM, `:`, `#` e os de flow.
const UNSAFE_CHAR = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff:#,[\]{}]/
// Booleanos do YAML 1.1: o parser do app lê como texto, mas outra ferramenta pode ler como
// booleano. Entre aspas não custa nada.
const YAML11_BOOL = /^(y|n|yes|no|on|off)$/i

// `key` como valor simples é lido como o mesmo texto (não vira número, booleano, data, nulo).
function readsAsText(key: string): boolean {
  try {
    const data: unknown = parseYamlFrontmatter(`---\nk: ${key}\n---\n`).data
    return isPlainMap(data) && Object.keys(data).length === 1 && data.k === key
  } catch {
    return false
  }
}

/**
 * A chave como vai no começo da linha (sem o `:`): simples quando o YAML a lê igual, senão
 * entre aspas (`yamlString`). `true`, `123`, `Nota: final` e `# x` saem entre aspas.
 */
export function formatKey(key: string): string {
  const plain =
    key !== '' &&
    key.trim() === key &&
    !INDICATOR_START.has(key[0]) &&
    !UNSAFE_CHAR.test(key) &&
    !YAML11_BOOL.test(key) &&
    decodeKey(key) === key &&
    readsAsText(key)
  return plain ? key : yamlString(key)
}

// ─── Ponto de inserção ────────────────────────────────────────────────────────

/**
 * Depois de qual chave da nota entra `key`, para seguir a `order` da base: a chave anterior a
 * ela na `order` que a nota tem (na grafia da nota), ou null (no começo) quando nenhuma tem.
 * Chave fora da `order` vai para o fim: a última de `noteKeys`, que vem na ordem do arquivo.
 */
export function insertionAfter(order: readonly string[], noteKeys: readonly string[], key: string): string | null {
  const inOrder = findKey(order, key)
  const at = inOrder === undefined ? -1 : order.indexOf(inOrder)
  if (at < 0) return noteKeys.length > 0 ? noteKeys[noteKeys.length - 1] : null
  for (let i = at - 1; i >= 0; i--) {
    const present = findKey(noteKeys, order[i])
    if (present !== undefined) return present
  }
  return null
}

// ─── Inserção ─────────────────────────────────────────────────────────────────

const refuse = (reason: EditRefusal): EditResult => ({ ok: false, reason })

// A ordem em que o JS lista as chaves de um objeto montado nesta ordem (as que parecem índice
// de array vêm antes): é a que a releitura do YAML dá.
const jsOrder = (keys: string[]): string[] => Object.keys(Object.fromEntries(keys.map((k) => [k, 0])))

function sameContent(before: string, after: string): boolean {
  try {
    return parseYamlFrontmatter(before).content === parseYamlFrontmatter(after).content
  } catch {
    return false
  }
}

// A rede de segurança: relê o texto novo e confere as chaves na ordem esperada, os valores
// antigos iguais, o valor novo e o corpo.
function verifyInsert(
  before: string,
  after: string,
  data: Record<string, unknown>,
  order: string[],
  key: string,
  next: EditNext,
): boolean {
  const reread = readFrontmatterData(after)
  if (!reread.ok) return false
  if (!sameList(Object.keys(reread.data), jsOrder(order))) return false
  for (const k of Object.keys(data)) if (!sameYamlValue(reread.data[k], data[k])) return false
  return sameYamlValue(reread.data[key], expectedValue(next)) && sameContent(before, after)
}

// Nota sem frontmatter: o bloco novo entra antes do corpo (depois do BOM), com a quebra da
// primeira linha do arquivo.
function createFrontmatter(text: string, key: string, next: EditNext, lines: string[]): EditResult {
  const bom = text.startsWith(BOM) ? BOM : ''
  const rest = text.slice(bom.length)
  const eol = /^[^\n]*\r\n/.test(rest) ? '\r\n' : '\n'
  const out = bom + `---${eol}` + lines.map((line) => line + eol).join('') + `---${eol}` + rest
  return verifyInsert(text, out, {}, [key], key, next) ? { ok: true, text: out } : refuseOutput(out)
}

/**
 * Cria `key` no frontmatter de `text` com o valor `next`, depois do bloco da chave `after`
 * (null = antes da primeira chave; uma chave que a nota não tem = no fim). Sem frontmatter,
 * cria o bloco antes do corpo. Recusa `duplicate-key` quando a chave já existe em qualquer
 * caixa ou forma Unicode, e as mesmas recusas da edição quando o frontmatter não é seguro.
 *
 * @throws {TypeError} quando `next.value` não tem a forma de `next.type`, como na edição.
 */
export function insertFrontmatterKey(text: string, key: string, next: EditNext, after: string | null): EditResult {
  const newLines = formatLines(`${formatKey(key)}:`, next)
  const read = readFrontmatterData(text)
  if (!read.ok) return read.reason === 'no-frontmatter' ? createFrontmatter(text, key, next, newLines) : refuse(read.reason)
  if (findKey(Object.keys(read.data), key) !== undefined) return refuse('duplicate-key')

  const model = readFrontmatterModel(text)
  if (!model.ok) return refuse(model.reason)
  const { data, bom, lines, close, keyLines, eol } = model.model
  const names = keyLines.map((k) => k.key)
  const chunk = newLines.map((line) => line + eol).join('')

  // Onde tentar, em ordem: [linha antes da qual entra, posição entre as chaves].
  const tries: [number, number][] = []
  const found = after === null ? undefined : findKey(names, after)
  const at = after === null ? -1 : found === undefined ? names.length - 1 : names.indexOf(found)
  if (at < 0) {
    tries.push([keyLines.length > 0 && after === null ? keyLines[0].index : close, 0])
  } else {
    // Logo depois do conteúdo do bloco; se a releitura mostrar que as brancas do fim eram do
    // valor (um `|+`, um texto entre aspas aberto), depois do bloco inteiro.
    const { end, blockEnd } = keyBlock(model.model, at)
    if (end < blockEnd) tries.push([end, at + 1])
    tries.push([blockEnd, at + 1])
  }

  let out = text
  for (const [index, position] of tries) {
    const order = [...names]
    order.splice(position, 0, key)
    out = bom + lines.slice(0, index).join('') + chunk + lines.slice(index).join('')
    if (verifyInsert(text, out, data, order, key, next)) return { ok: true, text: out }
  }
  return refuseOutput(out)
}

// ─── Renomear, remover e duplicar ─────────────────────────────────────────────

// Outra chave da nota (que não `self`) igual a `name` em NFC sem caixa: o nome está ocupado.
const taken = (keys: readonly string[], name: string, self: string | null): boolean =>
  keys.some((k) => k !== self && foldKey(k) === foldKey(name))

// A linha da chave com outro nome: `nome:` no lugar do texto até o `:` separador, e o resto da
// linha como está. Um valor colado no `:` (`"a":b`, que o YAML aceita depois de chave entre
// aspas) ganha um espaço, senão o nome simples engoliria o valor. `head` é o nome já escrito, com
// o `:`, quando não é o do `formatKey`.
function renamedLine(line: string, prefix: string, name: string, head = `${formatKey(name)}:`): string {
  const rest = line.slice(prefix.length)
  const glue = rest === '' || /^[ \t\r\n]/.test(rest) ? '' : ' '
  return `${head}${glue}${rest}`
}

// A releitura de uma mudança de estrutura: as chaves em `order` (na ordem do arquivo), cada
// uma com o valor de `values` e o corpo igual.
function verifyStructure(before: string, after: string, order: string[], values: Map<string, unknown>): boolean {
  const reread = readFrontmatterData(after)
  if (!reread.ok) return false
  if (!sameList(Object.keys(reread.data), jsOrder(order))) return false
  for (const k of order) if (!sameYamlValue(reread.data[k], values.get(k))) return false
  return sameContent(before, after)
}

// O modelo de linhas e o bloco de `key`, recusando bloco com âncora, alias ou texto entre aspas
// que continua além dele, como a edição de valor.
function readBlock(text: string, key: string) {
  const model = readFrontmatterModel(text)
  if (!model.ok) return { ok: false as const, reason: model.reason }
  const at = model.model.keyLines.findIndex((k) => k.key === key)
  const block = keyBlock(model.model, at)
  const scan = scanKeyBlock(model.model, at, block.end)
  if (scan !== 'ok') return { ok: false as const, reason: scan === 'anchor' ? ('anchor' as const) : ('unsupported' as const) }
  return { ok: true as const, model: model.model, at, ...block }
}

/**
 * Troca o nome da chave `from` (exato) por `to`, só no texto da linha dela: o valor, os
 * comentários e a posição ficam. Renomear só a caixa ou a forma Unicode é permitido. Recusa
 * `missing-key` sem `from`, `duplicate-key` quando outra chave já é `to` em NFC sem caixa, e as
 * recusas da edição quando o frontmatter não é seguro. `written` (só ao desfazer) é o
 * nome `to` como estava escrito, até o `:` (`KeyToken.prefix`): volta igual, aspas inclusive.
 */
export function renameFrontmatterKey(text: string, from: string, to: string, written?: string): EditResult {
  const read = readFrontmatterData(text)
  if (!read.ok) return refuse(read.reason)
  if (!Object.hasOwn(read.data, from)) return refuse('missing-key')
  if (from === to) return { ok: true, text }
  if (taken(Object.keys(read.data), to, from)) return refuse('duplicate-key')

  const model = readFrontmatterModel(text)
  if (!model.ok) return refuse(model.reason)
  const { data, bom, lines, keyLines } = model.model
  const at = keyLines.findIndex((k) => k.key === from)
  const { index, prefix } = keyLines[at]

  const out = bom + lines.slice(0, index).join('') + renamedLine(lines[index], prefix, to, written) + lines.slice(index + 1).join('')
  const order = keyLines.map((k) => (k.key === from ? to : k.key))
  const values = new Map(keyLines.map((k) => [k.key === from ? to : k.key, data[k.key]]))
  return verifyStructure(text, out, order, values) ? { ok: true, text: out } : refuse('verify-failed')
}

/**
 * Tira a chave `key` (exata) e o valor dela. As brancas e os comentários de coluna 0 do fim do
 * bloco ficam. Remover a única chave deixa o frontmatter vazio (`---` e `---`). Recusa bloco
 * com âncora ou alias (`anchor`), como a edição.
 */
export function removeFrontmatterKey(text: string, key: string): EditResult {
  const read = readFrontmatterData(text)
  if (!read.ok) return refuse(read.reason)
  if (!Object.hasOwn(read.data, key)) return refuse('missing-key')

  const block = readBlock(text, key)
  if (!block.ok) return refuse(block.reason)
  const { model, start, end, blockEnd } = block
  const { data, bom, lines, keyLines } = model
  const order = keyLines.map((k) => k.key).filter((k) => k !== key)
  const values = new Map(order.map((k) => [k, data[k]]))
  // Primeiro só o conteúdo do bloco, deixando as brancas e os comentários de coluna 0 do fim.
  // Se essas brancas passariam a ser do valor anterior (um `|+` logo antes), saem só as brancas
  // que vêm antes do primeiro comentário: o comentário fecha o escalar e fica. Nunca sai comentário.
  let keepFrom = end
  while (keepFrom < blockEnd && lines[keepFrom].trim() === '') keepFrom++
  for (const cut of keepFrom > end ? [end, keepFrom] : [end]) {
    const out = bom + lines.slice(0, start).join('') + lines.slice(cut).join('')
    if (verifyStructure(text, out, order, values)) return { ok: true, text: out }
  }
  return refuse('verify-failed')
}

// ─── Reordenar ────────────────────────────────────────────────────────────────

// As chaves de `keys` na ordem de `order` (cada item casa com uma chave pelo `findKey`), e as de
// fora dela depois, na ordem em que vieram: o algoritmo das linhas do bloco Propriedades.
function orderKeys(keys: readonly string[], order: readonly string[]): string[] {
  const rest = [...keys]
  const first: string[] = []
  for (const name of order) {
    const key = findKey(rest, name)
    if (key !== undefined) first.push(...rest.splice(rest.indexOf(key), 1))
  }
  return [...first, ...rest]
}

/**
 * Põe as chaves visíveis do frontmatter na ordem de `order` (cada item casa com uma chave pelo
 * `findKey`; as de fora dela vêm depois, na ordem do arquivo), trocando de lugar só entre si: cada
 * chave escondida (`isHidden`) fica na posição em que estava. Cada chave leva o bloco inteiro dela
 * (a linha da chave até a próxima chave, com os comentários recuados e as brancas do fim); o que
 * vem antes da primeira chave fica. Já na ordem, devolve o mesmo texto. Recusa `unsupported`
 * quando o frontmatter tem comentário de coluna 0 (ele não pertence a nenhuma chave), `anchor`
 * quando algum bloco tem âncora ou alias, e as recusas da edição quando o frontmatter não é seguro.
 */
export function reorderFrontmatterKeys(text: string, order: readonly string[], isHidden: (key: string) => boolean): EditResult {
  const model = readFrontmatterModel(text)
  if (!model.ok) return refuse(model.reason)
  const { data, bom, lines, close, keyLines } = model.model
  const names = keyLines.map((k) => k.key)
  const sorted = orderKeys(names.filter((k) => !isHidden(k)), order)
  const target = names.map((k) => (isHidden(k) ? k : (sorted.shift() as string)))
  if (target.every((k, i) => k === names[i])) return { ok: true, text }

  for (let i = 1; i < close; i++) if (lines[i].startsWith('#')) return refuse('unsupported')
  const blocks = new Map<string, string>()
  for (let at = 0; at < keyLines.length; at++) {
    const { start, blockEnd } = keyBlock(model.model, at)
    const scan = scanKeyBlock(model.model, at, blockEnd)
    if (scan !== 'ok') return refuse(scan === 'anchor' ? 'anchor' : 'unsupported')
    blocks.set(names[at], lines.slice(start, blockEnd).join(''))
  }
  const first = keyLines.length > 0 ? keyLines[0].index : close
  const out = bom + lines.slice(0, first).join('') + target.map((k) => blocks.get(k)).join('') + lines.slice(close).join('')
  return verifyStructure(text, out, target, new Map(names.map((k) => [k, data[k]]))) ? { ok: true, text: out } : refuse('verify-failed')
}

/**
 * Copia a chave `key` (exata) com o valor dela para `copy`, logo depois do bloco de `key`: as
 * linhas do bloco como estão, com o nome trocado na primeira. Recusa `duplicate-key` quando
 * `copy` já é chave da nota em NFC sem caixa, e `anchor` quando o bloco tem âncora ou alias.
 */
export function duplicateFrontmatterKey(text: string, key: string, copy: string): EditResult {
  const read = readFrontmatterData(text)
  if (!read.ok) return refuse(read.reason)
  if (!Object.hasOwn(read.data, key)) return refuse('missing-key')
  if (taken(Object.keys(read.data), copy, null)) return refuse('duplicate-key')

  const block = readBlock(text, key)
  if (!block.ok) return refuse(block.reason)
  const { model, at, start, end, blockEnd } = block
  const { data, bom, lines, keyLines } = model
  const order = keyLines.map((k) => k.key)
  order.splice(at + 1, 0, copy)
  const values = new Map<string, unknown>(keyLines.map((k) => [k.key, data[k.key]]))
  values.set(copy, data[key])
  // Logo depois do conteúdo do bloco; se as brancas do fim eram do valor, depois do bloco todo.
  let out = text
  for (const cut of end < blockEnd ? [end, blockEnd] : [end]) {
    const chunk = [renamedLine(lines[start], keyLines[at].prefix, copy), ...lines.slice(start + 1, cut)].join('')
    out = bom + lines.slice(0, cut).join('') + chunk + lines.slice(cut).join('')
    if (verifyStructure(text, out, order, values)) return { ok: true, text: out }
  }
  return refuseOutput(out)
}

// ─── Texto cru de uma entrada ─────────────────────────────────────────────────

const isBlank = (line: string): boolean => line.trim() === ''
const LINES = /[^\n]*\n|[^\n]+$/g

// Onde a entrada `at` termina: antes das brancas e dos comentários de coluna 0 do fim do bloco
// dela, menos as brancas que são do valor (um `|+`). null = alguma outra linha do fim é do valor
// (um texto entre aspas aberto até ali). O `#` no lugar das linhas tiradas fecha o valor em bloco:
// sem ele, no fim do frontmatter, o gray-matter comeria a última quebra do valor.
function entryEnd(model: FrontmatterModel, at: number): number | null {
  const { data, bom, lines } = model
  const { end, blockEnd } = keyBlock(model, at)
  if (end === blockEnd) return end
  let blanks = end
  while (blanks < blockEnd && isBlank(lines[blanks])) blanks++
  for (const cut of blanks > end ? [end, blanks] : [end]) {
    if (cut === blockEnd) return cut
    const probe = readFrontmatterData(bom + lines.slice(0, cut).join('') + '#\n' + lines.slice(blockEnd).join(''))
    if (probe.ok && sameYamlValue(probe.data, data)) return cut
  }
  return null
}

/**
 * O texto YAML exato da entrada de `key` (achada pelo `findKey`): a linha da chave e as do valor,
 * com os comentários recuados e a quebra do fim. As brancas e os comentários de coluna 0 que vêm
 * depois não são dela. null quando a nota não tem a chave ou quando o texto não vale fora dali:
 * frontmatter que o modelo de linhas não garante, bloco com âncora ou alias.
 */
export function readKeyBlock(text: string, key: string): string | null {
  const read = readFrontmatterModel(text)
  if (!read.ok) return null
  const { lines, keyLines } = read.model
  const name = findKey(keyLines.map((k) => k.key), key)
  if (name === undefined) return null
  const at = keyLines.findIndex((k) => k.key === name)
  const end = entryEnd(read.model, at)
  if (end === null || scanKeyBlock(read.model, at, end) !== 'ok') return null
  return lines.slice(keyLines[at].index, end).join('')
}

/** Se a entrada de `key` tem comentário ou etiqueta; null nos casos do `readKeyBlock`. */
export function readKeyMarks(text: string, key: string): BlockMarks | null {
  const read = readFrontmatterModel(text)
  if (!read.ok) return null
  const name = findKey(read.model.keyLines.map((k) => k.key), key)
  if (name === undefined) return null
  const at = read.model.keyLines.findIndex((k) => k.key === name)
  const end = entryEnd(read.model, at)
  const marks: BlockMarks = { comment: false, tag: false }
  return end !== null && scanKeyBlock(read.model, at, end, marks) === 'ok' ? marks : null
}

/**
 * O que há entre a entrada anterior (ou a abertura) e a de `key` (achada pelo `findKey`): brancas
 * e comentários de coluna 0, '' sem nada. null nos casos do `readKeyBlock`, menos âncora e alias.
 */
export function readKeyLead(text: string, key: string): string | null {
  const read = readFrontmatterModel(text)
  if (!read.ok) return null
  const { lines, keyLines } = read.model
  const name = findKey(keyLines.map((k) => k.key), key)
  if (name === undefined) return null
  const at = keyLines.findIndex((k) => k.key === name)
  const from = at === 0 ? 1 : entryEnd(read.model, at - 1)
  return from === null ? null : lines.slice(from, keyLines[at].index).join('')
}

// O valor de um bloco que é a entrada de `key` e mais nada, lido sozinho. São dois quando ele é um
// `|+`: o gray-matter come a última quebra do valor que termina junto com o frontmatter.
function readEntry(block: string, key: string): { ok: true; values: unknown[] } | { ok: false; reason: EditRefusal } {
  if (!block.endsWith('\n')) return { ok: false, reason: 'unsupported' }
  const values: unknown[] = []
  for (const end of ['#\n', '']) {
    const read = readFrontmatterModel(`---\n${block}${end}---\n`)
    if (!read.ok) return read
    const { data, lines, close, keyLines } = read.model
    if (close !== lines.length - 1 || keyLines.length !== 1 || keyLines[0].index !== 1 || keyLines[0].key !== key) {
      return { ok: false, reason: 'unsupported' }
    }
    const scan = scanKeyBlock(read.model, 0, close)
    if (scan !== 'ok') return { ok: false, reason: scan === 'anchor' ? 'anchor' : 'unsupported' }
    values.push(data[key])
  }
  return { ok: true, values }
}

/**
 * Põe `block`, o texto exato de uma entrada (`readKeyBlock`), no lugar da entrada de `key`, em
 * qualquer grafia que a nota a tenha, ou, sem ela, depois da entrada de `after` (null = antes da
 * primeira chave; uma chave que a nota não tem = no fim). `lead` são as brancas e os comentários de
 * coluna 0 que havia em cima da entrada (`readKeyLead`): ela entra depois deles; se havia
 * comentário e agora há outro ali, ou se ele está noutro lugar do frontmatter,
 * recusa. Sem frontmatter, cria o bloco antes do corpo. Recusa `duplicate-key` quando a nota tem
 * mais de uma grafia da chave, e as recusas da edição.
 */
export function putKeyBlock(text: string, key: string, block: string, after: string | null, lead?: string): EditResult {
  const entry = readEntry(block, key)
  if (!entry.ok) return refuse(entry.reason)
  const verified = (out: string, order: string[], others: [string, unknown][]): EditResult =>
    entry.values.some((value) => verifyStructure(text, out, order, new Map([...others, [key, value]])))
      ? { ok: true, text: out }
      : refuse('verify-failed')
  const read = readFrontmatterModel(text)
  if (!read.ok) {
    if (read.reason !== 'no-frontmatter') return refuse(read.reason)
    const bom = text.startsWith(BOM) ? BOM : ''
    const eol = block.endsWith('\r\n') ? '\r\n' : '\n'
    const out = `${bom}---${eol}${block}---${eol}${text.slice(bom.length)}`
    return verified(out, [key], [])
  }
  const { data, bom, lines, close, keyLines } = read.model
  const names = keyLines.map((k) => k.key)
  const present = names.filter((k) => sameKey(k, key))
  if (present.length > 1) return refuse('duplicate-key')

  const order = [...names]
  let from: number
  let to: number
  if (present.length === 1) {
    const at = names.indexOf(present[0])
    const end = entryEnd(read.model, at)
    if (end === null) return refuse('unsupported')
    const scan = scanKeyBlock(read.model, at, end)
    if (scan !== 'ok') return refuse(scan === 'anchor' ? 'anchor' : 'unsupported')
    from = keyLines[at].index
    to = end
    order[at] = key
  } else {
    const found = after === null ? undefined : findKey(names, after)
    const at = after === null ? -1 : found === undefined ? names.length - 1 : names.indexOf(found)
    const gapStart = at < 0 ? 1 : entryEnd(read.model, at)
    if (gapStart === null) return refuse('unsupported')
    const gapEnd = at + 1 < keyLines.length ? keyLines[at + 1].index : close
    from = at < 0 && lead === undefined ? gapEnd : gapStart
    if (lead) {
      const above = lead.replace(/\r\n/g, '\n').match(LINES) ?? []
      const there = lines.slice(gapStart, gapEnd).map((line) => line.replace(/\r\n$/, '\n'))
      if (above.every((line, i) => line === there[i])) from += above.length
      else if (!above.every(isBlank)) {
        // O comentário dela saiu da nota (uma regravação tira todos) ou só está noutro lugar, em cima
        // de outra chave? Só no primeiro caso a entrada volta sem ele.
        const comments = new Set(lines.slice(1, close).filter((line) => /^[ \t]*#/.test(line)).map((line) => line.trimEnd()))
        if (!there.every(isBlank) || above.some((line) => comments.has(line.trimEnd()))) return refuse('unsupported')
      }
    }
    to = from
    order.splice(at + 1, 0, key)
  }

  // As brancas do fim de um `|+` podem já estar no arquivo, onde ficaram quando a entrada saiu:
  // o bloco as reaproveita em vez de repetir, porque uma a mais mudaria o valor.
  const own = block.match(LINES) ?? []
  for (let i = own.length - 1; i >= 0 && isBlank(own[i]) && isBlank(lines[to]); i--) to++
  const out = bom + lines.slice(0, from).join('') + block + lines.slice(to).join('')
  return verified(out, order, names.map((k) => [k, data[k]]))
}

// ─── Itens de uma lista ───────────────────────────────────────────────────────

const KEY_LINE_REST = /^(?:[ \t]+(?:#.*)?)?$/
const ITEM_LINE = /^[ \t]*-(?:[ \t].*)?$/

// O que vem depois do `:` ou do `-` quando é um escalar numa linha só, entre aspas ou simples; o primeiro
// grupo é o escalar, e o segundo, o fim da linha, com o comentário se houver. Etiqueta, âncora, bloco e flow não casam.
const SCALAR_REST = /^[ \t]+("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'#&*!|>%@`[{].*?)([ \t]+#.*|[ \t]*)$/

/**
 * Um escalar como está escrito e o comentário de fim de linha depois dele, com os espaços antes (''
 * sem comentário). `rest` é o que vem depois do `:` ou do `-`, sem a quebra. null = outra forma.
 */
export function splitScalar(rest: string): { scalar: string; tail: string } | null {
  const m = SCALAR_REST.exec(rest)
  return m === null ? null : { scalar: m[1], tail: m[2].trimEnd() }
}

// Uma linha de item lida sozinha: a lista de um item só, ou null quando não é isso.
function readItemLine(line: string): unknown[] | null {
  try {
    const data: unknown = parseYamlFrontmatter(`---\nk:\n${line}\n---\n`).data
    return isPlainMap(data) && Array.isArray(data.k) && data.k.length === 1 ? data.k : null
  } catch {
    return null
  }
}

/**
 * O item `index` da lista de `key` (exata), ou o valor solto dela, como está escrito no arquivo,
 * sem o comentário. null quando ele não está numa linha só, sozinho (lista em flow, por exemplo).
 */
export function readItemText(text: string, key: string, index: number): string | null {
  const read = readFrontmatterModel(text)
  const block = readKeyBlock(text, key)
  if (!read.ok || block === null) return null
  const value = read.model.data[key]
  const { prefix } = read.model.keyLines.find((k) => k.key === key)!
  const lines = block.replace(/\r\n/g, '\n').split('\n')
  let rest: string | undefined
  if (Array.isArray(value)) {
    const items = lines.slice(1).filter((line) => ITEM_LINE.test(line))
    if (items.length === value.length) rest = items[index].replace(/^[ \t]*-/, '')
  } else rest = lines[0].slice(prefix.length)
  const split = rest === undefined ? null : splitScalar(rest)
  if (split === null) return null
  const alone = readItemLine(`- ${split.scalar}`)
  return alone !== null && sameYamlValue(alone[0], Array.isArray(value) ? value[index] : value) ? split.scalar : null
}

/**
 * Troca ou tira itens da lista de `key` (exata), linha por linha: `edits` leva a posição do item
 * na lista ao texto novo (gravado como `yamlString`) ou a null, que o tira. Os outros itens ficam
 * como estão escritos (aspas, números, datas, comentários); a linha do item trocado é escrita de
 * novo, e o comentário de fim de linha dela sai junto. Só sabe reescrever a lista em bloco
 * com um item por linha (`  - x`): outra forma (lista em flow, item em várias linhas, linha que
 * não é item nem comentário) é `unsupported`, e o valor que não é lista também. A lista que fica
 * vazia vira `key: []`, como na edição de valor. Com `written` (só ao desfazer), o item trocado
 * é escrito com esse texto YAML, que vale `value`, em vez do de `edits`; o comentário de fim de linha
 * dele fica, e é `unsupported` o que perderia um comentário.
 */
export function editListItems(
  text: string,
  key: string,
  edits: ReadonlyMap<number, string | null>,
  written?: { text: string; value: unknown },
): EditResult {
  const read = readFrontmatterData(text)
  if (!read.ok) return refuse(read.reason)
  if (!Object.hasOwn(read.data, key)) return refuse('missing-key')
  const list = read.data[key]
  if (!Array.isArray(list)) return refuse('unsupported')
  const next: unknown[] = []
  list.forEach((item, i) => {
    if (!edits.has(i)) next.push(item)
    else if (edits.get(i) !== null) next.push(written ? written.value : edits.get(i))
  })
  if (next.length === 0) return editFrontmatterValue(text, key, { type: 'multitext', value: [] })

  const block = readBlock(text, key)
  if (!block.ok) return refuse(block.reason)
  const { model, at, start, end } = block
  const { data, bom, lines, keyLines } = model
  const eolOf = (line: string): string => (line.endsWith('\r\n') ? '\r\n' : line.endsWith('\n') ? '\n' : '')
  const bodyOf = (line: string): string => line.slice(0, line.length - eolOf(line).length)
  if (!KEY_LINE_REST.test(bodyOf(lines[start]).slice(keyLines[at].prefix.length))) return refuse('unsupported')

  const out: string[] = []
  let item = 0
  for (let i = start + 1; i < end; i++) {
    const body = bodyOf(lines[i])
    if (body.trim() === '' || /^[ \t]*#/.test(body)) {
      out.push(lines[i])
      continue
    }
    if (!ITEM_LINE.test(body)) return refuse('unsupported')
    const alone = readItemLine(body)
    if (alone === null || item >= list.length || !sameYamlValue(alone[0], list[item])) return refuse('unsupported')
    if (!edits.has(item)) out.push(lines[i])
    else {
      const to = edits.get(item)
      const indent = /^[ \t]*/.exec(body)![0]
      const tail = written ? splitScalar(body.slice(indent.length + 1))?.tail : ''
      if (tail === undefined) return refuse('unsupported')
      if (to !== null && to !== undefined) {
        out.push(`${indent}- ${written ? written.text : yamlString(to)}${tail}${eolOf(lines[i]) || model.eol}`)
      } else if (tail !== '') return refuse('unsupported')
    }
    item++
  }
  if (item !== list.length) return refuse('unsupported')

  const text2 = bom + lines.slice(0, start + 1).join('') + out.join('') + lines.slice(end).join('')
  const order = keyLines.map((k) => k.key)
  const values = new Map<string, unknown>(order.map((k) => [k, k === key ? next : data[k]]))
  return verifyStructure(text, text2, order, values) ? { ok: true, text: text2 } : refuseOutput(text2)
}
