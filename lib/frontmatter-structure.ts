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
  sameList,
  sameYamlValue,
  scanKeyBlock,
  yamlString,
  type EditNext,
  type EditRefusal,
  type EditResult,
} from '@/lib/frontmatter-edit'
import { findKey, foldKey } from '@/lib/nfc'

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
  return verifyInsert(text, out, {}, [key], key, next) ? { ok: true, text: out } : refuse('verify-failed')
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

  for (const [index, position] of tries) {
    const order = [...names]
    order.splice(position, 0, key)
    const out = bom + lines.slice(0, index).join('') + chunk + lines.slice(index).join('')
    if (verifyInsert(text, out, data, order, key, next)) return { ok: true, text: out }
  }
  return refuse('verify-failed')
}

// ─── Renomear, remover e duplicar ─────────────────────────────────────────────

// Outra chave da nota (que não `self`) igual a `name` em NFC sem caixa: o nome está ocupado.
const taken = (keys: readonly string[], name: string, self: string | null): boolean =>
  keys.some((k) => k !== self && foldKey(k) === foldKey(name))

// A linha da chave com outro nome: `nome:` no lugar do texto até o `:` separador, e o resto da
// linha como está. Um valor colado no `:` (`"a":b`, que o YAML aceita depois de chave entre
// aspas) ganha um espaço, senão o nome simples engoliria o valor.
function renamedLine(line: string, prefix: string, name: string): string {
  const rest = line.slice(prefix.length)
  const glue = rest === '' || /^[ \t\r\n]/.test(rest) ? '' : ' '
  return `${formatKey(name)}:${glue}${rest}`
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
 * recusas da edição quando o frontmatter não é seguro.
 */
export function renameFrontmatterKey(text: string, from: string, to: string): EditResult {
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

  const out = bom + lines.slice(0, index).join('') + renamedLine(lines[index], prefix, to) + lines.slice(index + 1).join('')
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
  for (const cut of end < blockEnd ? [end, blockEnd] : [end]) {
    const chunk = [renamedLine(lines[start], keyLines[at].prefix, copy), ...lines.slice(start + 1, cut)].join('')
    const out = bom + lines.slice(0, cut).join('') + chunk + lines.slice(cut).join('')
    if (verifyStructure(text, out, order, values)) return { ok: true, text: out }
  }
  return refuse('verify-failed')
}

// ─── Itens de uma lista ───────────────────────────────────────────────────────

const KEY_LINE_REST = /^(?:[ \t]+(?:#.*)?)?$/
const ITEM_LINE = /^[ \t]*-(?:[ \t].*)?$/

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
 * Troca ou tira itens da lista de `key` (exata), linha por linha: `edits` leva a posição do item
 * na lista ao texto novo (gravado como `yamlString`) ou a null, que o tira. Os outros itens ficam
 * como estão escritos (aspas, números, datas, comentários); a linha do item trocado é escrita de
 * novo, e o comentário de fim de linha dela sai junto. Só sabe reescrever a lista em bloco
 * com um item por linha (`  - x`): outra forma (lista em flow, item em várias linhas, linha que
 * não é item nem comentário) é `unsupported`, e o valor que não é lista também. A lista que fica
 * vazia vira `key: []`, como na edição de valor.
 */
export function editListItems(text: string, key: string, edits: ReadonlyMap<number, string | null>): EditResult {
  const read = readFrontmatterData(text)
  if (!read.ok) return refuse(read.reason)
  if (!Object.hasOwn(read.data, key)) return refuse('missing-key')
  const list = read.data[key]
  if (!Array.isArray(list)) return refuse('unsupported')
  const next: unknown[] = []
  list.forEach((item, i) => {
    if (!edits.has(i)) next.push(item)
    else if (edits.get(i) !== null) next.push(edits.get(i))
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
      if (to !== null && to !== undefined) {
        const indent = /^[ \t]*/.exec(body)![0]
        out.push(`${indent}- ${yamlString(to)}${eolOf(lines[i]) || model.eol}`)
      }
    }
    item++
  }
  if (item !== list.length) return refuse('unsupported')

  const text2 = bom + lines.slice(0, start + 1).join('') + out.join('') + lines.slice(end).join('')
  const order = keyLines.map((k) => k.key)
  const values = new Map<string, unknown>(order.map((k) => [k, k === key ? next : data[k]]))
  return verifyStructure(text, text2, order, values) ? { ok: true, text: text2 } : refuse('verify-failed')
}
