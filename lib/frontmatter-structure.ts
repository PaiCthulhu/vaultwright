// Mudança de estrutura no frontmatter de uma nota: criar uma chave que ela não tem. Como na
// edição de valor (`frontmatter-edit.ts`), só entram as linhas novas: o resto do arquivo (as
// outras chaves, comentários YAML, ordem, aspas, CRLF, BOM e corpo) fica byte a byte, e o que
// o modelo de linhas não garante é recusado. Puro: não toca em disco.
import { parseYamlFrontmatter } from '@/builder/frontmatter'
import {
  BOM,
  decodeKey,
  expectedValue,
  formatLines,
  isPlainMap,
  keyBlock,
  readFrontmatterData,
  readFrontmatterModel,
  sameList,
  sameYamlValue,
  yamlString,
  type EditNext,
  type EditRefusal,
  type EditResult,
} from '@/lib/frontmatter-edit'
import { findKey } from '@/lib/nfc'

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
