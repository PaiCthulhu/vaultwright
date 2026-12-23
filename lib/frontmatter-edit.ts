// Edição cirúrgica de uma propriedade no frontmatter de uma nota, e a validação do valor
// novo. Só as linhas da chave mudam: o resto do arquivo (as outras chaves, comentários YAML,
// ordem, aspas, CRLF, BOM e corpo) fica byte a byte. Quando o módulo não consegue garantir
// isso, recusa com o motivo; nunca reescreve "o melhor possível". Puro: não toca em disco.
import { frontmatterTooHeavy, parseYamlFrontmatter, withinLimits } from '@/builder/frontmatter'
import { LIST_PROPERTY_TYPES, normalizePropertyValue } from '@/builder/property-types'
import type { PropertyType, PropertyValue } from '@/builder/types'

// Texto entre aspas JSON, que o YAML lê como texto entre aspas duplas. O JSON já escapa
// aspas, barra invertida e controles C0; os demais caracteres que o YAML trata como quebra
// de linha ou não imprimível saem como `\uXXXX`.
const BACKSLASH = String.fromCharCode(92)

export function yamlString(s: string): string {
  let out = ''
  for (const ch of JSON.stringify(s)) {
    const code = ch.charCodeAt(0)
    const escape = (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || code === 0xfeff
    out += escape ? `${BACKSLASH}u${code.toString(16).padStart(4, '0')}` : ch
  }
  return out
}

// ─── Validação do valor novo ──────────────────────────────────────────────────

export const MAX_PROPERTY_TEXT = 10_000

// Quebras recusadas num texto ou item: as do YAML e as que o Unicode trata como quebra.
const LINE_BREAK = /[\r\n\u0085\u2028\u2029]/

export type EditValidation = { ok: true; value: PropertyValue } | { ok: false; error: string }

// Os textos de recusa de um valor novo, por código: o motor grava o código na pendência e a faixa o traduz.
export const VALUE_ERRORS = {
  'not-text': 'O valor tem de ser um texto',
  'text-line-break': 'O texto não pode ter quebra de linha',
  'text-too-long': 'O texto passa de 10.000 caracteres',
  'not-number': 'O valor tem de ser um número',
  'not-boolean': 'O valor tem de ser verdadeiro ou falso',
  'not-date': 'A data tem de ser AAAA-MM-DD',
  'not-datetime': 'A data e hora têm de ser AAAA-MM-DDTHH:mm',
  'not-list': 'O valor tem de ser uma lista de textos',
  'item-line-break': 'Um item da lista não pode ter quebra de linha',
  'item-empty': 'A lista não pode ter item vazio',
  'item-too-long': 'Um item da lista passa de 10.000 caracteres',
  'item-repeated': 'A lista não pode ter item repetido',
} as const
export type ValueError = keyof typeof VALUE_ERRORS

const invalid = (code: ValueError): EditValidation => ({ ok: false, error: VALUE_ERRORS[code] })

function validateList(raw: unknown): EditValidation {
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === 'string')) {
    return invalid('not-list')
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw as string[]) {
    if (LINE_BREAK.test(item)) return invalid('item-line-break')
    const t = item.trim()
    if (t === '') return invalid('item-empty')
    if (t.length > MAX_PROPERTY_TEXT) return invalid('item-too-long')
    if (seen.has(t)) return invalid('item-repeated')
    seen.add(t)
    out.push(t)
  }
  return { ok: true, value: out }
}

/**
 * Confere o valor que o cliente mandou para uma propriedade do tipo `type` e devolve o
 * valor a gravar. `null` apaga o valor (a chave fica), exceto em lista, que se esvazia com `[]`.
 */
export function validateEditValue(type: PropertyType, raw: unknown): EditValidation {
  if (LIST_PROPERTY_TYPES.has(type)) return validateList(raw)
  if (raw === null) return { ok: true, value: null }
  if (type === 'text') {
    if (typeof raw !== 'string') return invalid('not-text')
    if (LINE_BREAK.test(raw)) return invalid('text-line-break')
    if (raw.length > MAX_PROPERTY_TEXT) return invalid('text-too-long')
    return { ok: true, value: raw.trim() === '' ? null : raw }
  }
  if (type === 'number') {
    return typeof raw === 'number' && Number.isFinite(raw) ? { ok: true, value: raw } : invalid('not-number')
  }
  if (type === 'checkbox') {
    return typeof raw === 'boolean' ? { ok: true, value: raw } : invalid('not-boolean')
  }
  // date e datetime: só o texto que o builder lê igual, sem mismatch e sem normalizar nada.
  if (typeof raw === 'string') {
    const r = normalizePropertyValue(type, raw)
    if (!r.mismatch && r.value === raw) return { ok: true, value: raw }
  }
  return invalid(type === 'date' ? 'not-date' : 'not-datetime')
}

// ─── Leitura do frontmatter ───────────────────────────────────────────────────

export const BOM = '\uFEFF'

export type FrontmatterRead =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; reason: 'no-frontmatter' | 'too-heavy' | 'unreadable' | 'duplicate-key' | 'not-a-map' }

export function isPlainMap(x: unknown): x is Record<string, unknown> {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false
  const proto: unknown = Object.getPrototypeOf(x)
  return proto === Object.prototype || proto === null
}

/**
 * Lê o frontmatter como o builder (só YAML), menos o pesado demais: isto roda no servidor.
 * O que o parser expandiria não chega a ele, e o que se expandiria depois não sai daqui. O BOM sai pelo gray-matter.
 */
export function readFrontmatterData(text: string): FrontmatterRead {
  const lf = text.replace(/\r\n/g, '\n')
  const bare = lf.startsWith(BOM) ? lf.slice(1) : lf
  if (!bare.startsWith('---') || bare.startsWith('----')) return { ok: false, reason: 'no-frontmatter' }
  if (frontmatterTooHeavy(lf)) return { ok: false, reason: 'too-heavy' }
  let data: unknown
  try {
    data = parseYamlFrontmatter(lf).data
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return { ok: false, reason: message.includes('duplicated mapping key') ? 'duplicate-key' : 'unreadable' }
  }
  if (!isPlainMap(data)) return { ok: false, reason: 'not-a-map' }
  return withinLimits(data) ? { ok: true, data } : { ok: false, reason: 'too-heavy' }
}

// ─── Modelo de linhas ─────────────────────────────────────────────────────────

const LINE = /[^\n]*\n|[^\n]+$/g
const content = (line: string): string => line.replace(/\r?\n$/, '')
const wsOrEnd = (line: string, i: number): boolean => i >= line.length || line[i] === ' ' || line[i] === '\t'

type LineKind = 'blank' | 'comment' | 'continuation' | 'key'

function classify(line: string): LineKind {
  if (/^[ \t]*$/.test(line)) return 'blank'
  if (line[0] === '#') return 'comment'
  if (line[0] === ' ' || line[0] === '\t' || (line[0] === '-' && wsOrEnd(line, 1))) return 'continuation'
  return 'key'
}

// Primeiro caractere que não abre chave simples: indicadores do YAML (pergunta, âncora,
// alias, etiqueta, bloco, diretiva, reservados e flow).
const NOT_PLAIN_KEY_START = new Set('?&*!|>%@`[]{},')

// A chave como o js-yaml a lê, ou null quando o token não é uma chave só.
export function decodeKey(token: string): string | null {
  try {
    const data: unknown = parseYamlFrontmatter(`---\n${token}: 0\n---\n`).data
    if (!isPlainMap(data)) return null
    const keys = Object.keys(data)
    return keys.length === 1 ? keys[0] : null
  } catch {
    return null
  }
}

export interface KeyToken {
  key: string
  prefix: string // o texto da linha da coluna 0 até o `:` separador, inclusive
}

// Lê a chave de uma linha de chave. null = não é uma chave que se saiba reescrever.
function readKeyToken(line: string): KeyToken | null {
  let tokenEnd: number
  let colon: number
  const q = line[0]
  if (q === '"' || q === "'") {
    let i = 1
    for (; i < line.length; i++) {
      if (q === '"' && line[i] === '\\') i++
      else if (line[i] === q) {
        if (q === "'" && line[i + 1] === "'") i++
        else break
      }
    }
    if (i >= line.length) return null
    tokenEnd = i + 1
    colon = tokenEnd
    while (line[colon] === ' ' || line[colon] === '\t') colon++
    if (line[colon] !== ':' || !wsOrEnd(line, colon + 1)) return null
  } else {
    if (line === '...' || NOT_PLAIN_KEY_START.has(q)) return null
    colon = -1
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '#' && i > 0 && (line[i - 1] === ' ' || line[i - 1] === '\t')) return null
      if (line[i] === ':' && wsOrEnd(line, i + 1)) {
        colon = i
        break
      }
    }
    if (colon < 0 || line.slice(0, colon).trim() === '') return null
    tokenEnd = colon
  }
  const key = decodeKey(line.slice(0, tokenEnd))
  return key === null ? null : { key, prefix: line.slice(0, colon + 1) }
}

// Fim de nome de âncora ou alias.
const ANCHOR_NAME_STOP = ' \t[]{},'
const FLOW_INDICATORS = ',[]{}'

/** O que `scanKeyBlock` anota no bloco além da âncora: comentário e etiqueta (`!!str`). */
export interface BlockMarks {
  comment: boolean
  tag: boolean
}

// Varre o bloco da chave atrás de âncora ou alias em início de nó. `open-quote` = o bloco
// termina dentro de um texto entre aspas, ou seja, o valor continua além do que este modelo
// de linhas vê (uma linha de coluna 0 que é texto, não comentário nem chave).
function scanBlock(block: string[], valueStart: number, marks?: BlockMarks): 'ok' | 'anchor' | 'open-quote' {
  let quote: string | null = null
  let depth = 0 // profundidade de flow: `[` e `{` abertos
  let scalarIndent = -1 // >= 0: dentro de um bloco `|`/`>`, cujas linhas têm recuo maior que este
  for (let n = 0; n < block.length; n++) {
    const line = block[n]
    const indent = /^[ \t]*/.exec(line)![0].length
    if (n > 0 && scalarIndent >= 0) {
      if (indent === line.length || indent > scalarIndent) continue
      scalarIndent = -1
    }
    // Começo de nó: logo depois do `:` da linha da chave, ou no conteúdo de uma continuação.
    let start = quote === null
    // Coluna do nó dono de um `|`/`>`: a do último `-` de item ou a da chave cujo `:` passou.
    // O conteúdo do bloco tem recuo maior que ela, não maior que o da linha (`- k: |`).
    let owner = n === 0 ? 0 : indent
    let token = owner // coluna onde começou o último nó
    let afterQuote = false // o último nó foi um texto entre aspas: `"k":v` é par em flow
    for (let i = n === 0 ? valueStart : indent; i < line.length; i++) {
      const c = line[i]
      if (quote !== null) {
        if (quote === '"' && c === '\\') i++
        else if (c === quote) {
          if (quote === "'" && line[i + 1] === "'") i++
          else {
            quote = null
            start = false
            afterQuote = true
          }
        }
        continue
      }
      if (c === ' ' || c === '\t') continue
      if (c === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
        if (marks) marks.comment = true
        break
      }
      if (start) {
        if ((c === '&' || c === '*') && i + 1 < line.length && !ANCHOR_NAME_STOP.includes(line[i + 1])) return 'anchor'
        if (c === '"' || c === "'") {
          quote = c
          token = i
          continue
        }
        if ((c === '|' || c === '>') && depth === 0) {
          scalarIndent = owner
          if (marks && /[ \t]#/.test(line.slice(i))) marks.comment = true
          break
        }
        // Etiqueta (`!t`): a âncora pode vir depois dela, no mesmo nó.
        if (c === '!') {
          if (marks) marks.tag = true
          while (i + 1 < line.length && !wsOrEnd(line, i + 1)) i++
          continue
        }
        if ((c === '-' || c === '?') && wsOrEnd(line, i + 1)) {
          owner = i
          continue
        }
        token = i
      }
      const quoted = afterQuote
      afterQuote = false
      // `[`, `{` e `,` só abrem nó dentro de flow (ou `[`/`{` no começo de um): no meio de um
      // escalar simples em bloco são texto (`Livro, *edição*`).
      if ((c === '[' || c === '{') && (start || depth > 0)) {
        depth++
        start = true
      } else if ((c === ']' || c === '}') && depth > 0) {
        depth--
        start = false
      } else if (c === ',' && depth > 0) {
        start = true
      } else if (c === ':' && (wsOrEnd(line, i + 1) || (depth > 0 && (quoted || FLOW_INDICATORS.includes(line[i + 1]))))) {
        if (depth === 0) owner = token
        start = true
      } else {
        start = false
      }
    }
  }
  return quote === null ? 'ok' : 'open-quote'
}

// ─── Formato gravado ──────────────────────────────────────────────────────────

export interface EditNext {
  type: PropertyType
  value: PropertyValue
}

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/
const DATETIME_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/

// As linhas novas da chave, sem a quebra. Lança se o valor não tem a forma do tipo: o valor
// chega já validado, e data sem aspas fora do formato poderia escrever outra chave.
export function formatLines(prefix: string, { type, value }: EditNext): string[] {
  if (LIST_PROPERTY_TYPES.has(type)) {
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      return value.length === 0 ? [`${prefix} []`] : [prefix, ...value.map((item) => `  - ${yamlString(item as string)}`)]
    }
  } else if (value === null) {
    return [prefix]
  } else if (type === 'text' && typeof value === 'string') {
    return [`${prefix} ${yamlString(value)}`]
  } else if (type === 'number' && typeof value === 'number') {
    return [`${prefix} ${String(value)}`]
  } else if (type === 'checkbox' && typeof value === 'boolean') {
    return [`${prefix} ${value}`]
  } else if (
    typeof value === 'string' &&
    ((type === 'date' && DATE_SHAPE.test(value)) || (type === 'datetime' && DATETIME_SHAPE.test(value)))
  ) {
    return [`${prefix} ${value}`]
  }
  throw new TypeError(`valor fora da forma do tipo ${type}`)
}

// O valor que o YAML tem de devolver para o que `formatLines` escreveu.
export function expectedValue({ type, value }: EditNext): unknown {
  if (type === 'date' && typeof value === 'string') {
    const [y, m, d] = value.split('-').map(Number)
    return new Date(Date.UTC(y, m - 1, d))
  }
  return value
}

// ─── Conferência ──────────────────────────────────────────────────────────────

export function sameYamlValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime())
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameYamlValue(x, b[i]))
  }
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    const ra = a as Record<string, unknown>
    const rb = b as Record<string, unknown>
    return sameList(ka, kb) && ka.every((k) => sameYamlValue(ra[k], rb[k]))
  }
  return a === b || (Number.isNaN(a) && Number.isNaN(b))
}

export const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i])

// A rede de segurança: relê o texto novo e confere que só a chave mudou, e para o valor certo.
function verifyEdit(before: string, after: string, data: Record<string, unknown>, key: string, next: EditNext): boolean {
  const reread = readFrontmatterData(after)
  if (!reread.ok) return false
  const keys = Object.keys(data)
  if (!sameList(keys, Object.keys(reread.data))) return false
  for (const k of keys) {
    if (!sameYamlValue(reread.data[k], k === key ? expectedValue(next) : data[k])) return false
  }
  try {
    return parseYamlFrontmatter(before).content === parseYamlFrontmatter(after).content
  } catch {
    return false
  }
}

// ─── Edição ───────────────────────────────────────────────────────────────────

export type EditRefusal =
  | 'no-frontmatter'
  | 'too-heavy'
  | 'unreadable'
  | 'duplicate-key'
  | 'not-a-map'
  | 'missing-key'
  | 'anchor'
  | 'unsupported'
  | 'verify-failed'

export type EditResult = { ok: true; text: string } | { ok: false; reason: EditRefusal }

const refuse = (reason: EditRefusal): EditResult => ({ ok: false, reason })

/** A recusa de um texto novo que não conferiu: a edição pode ter deixado o frontmatter pesado demais. */
export function refuseOutput(out: string): EditResult {
  const read = readFrontmatterData(out)
  return refuse(!read.ok && read.reason === 'too-heavy' ? 'too-heavy' : 'verify-failed')
}

// ─── Modelo do frontmatter ────────────────────────────────────────────────────

export interface KeyLine extends KeyToken {
  index: number // a linha da chave em `lines`
}

/** O frontmatter lido como linhas: o que a edição e a inserção de chave reescrevem. */
export interface FrontmatterModel {
  data: Record<string, unknown>
  bom: string
  lines: string[] // as linhas depois do BOM, cada uma com a sua quebra
  close: number // a linha do `---` de fechamento
  keyLines: KeyLine[]
  eol: string // a quebra da linha de abertura, a das linhas novas
}

export type ModelRead = { ok: true; model: FrontmatterModel } | { ok: false; reason: EditRefusal }

/**
 * Lê o frontmatter de `text` como linhas, ou recusa quando o modelo de linhas não garante
 * reescrever só o que se pede: frontmatter ilegível, sem fechamento, com `\r` solto ou com
 * linha de coluna 0 que não é chave que se saiba ler.
 */
export function readFrontmatterModel(text: string): ModelRead {
  const read = readFrontmatterData(text)
  if (!read.ok) return { ok: false, reason: read.reason }
  const { data } = read

  const bom = text.startsWith(BOM) ? BOM : ''
  const lines: string[] = text.slice(bom.length).match(LINE) ?? []
  // Fechamento: a primeira linha depois da abertura que começa com `---`, como no gray-matter.
  const close = lines.findIndex((line, i) => i > 0 && line.startsWith('---'))
  if (close < 0) return { ok: false, reason: 'unsupported' }

  // Um `\r` solto é quebra de linha para o js-yaml, mas não para este modelo de linhas.
  for (let i = 0; i < close; i++) if (content(lines[i]).includes('\r')) return { ok: false, reason: 'unsupported' }

  const keyLines: KeyLine[] = []
  for (let i = 1; i < close; i++) {
    const line = content(lines[i])
    const kind = classify(line)
    if (kind === 'key') {
      const token = readKeyToken(line)
      if (token === null) return { ok: false, reason: 'unsupported' }
      keyLines.push({ ...token, index: i })
    } else if (kind === 'continuation' && keyLines.length === 0 && !/^[ \t]+#/.test(line)) {
      return { ok: false, reason: 'unsupported' }
    }
  }

  // As chaves que o modelo de linhas vê têm de ser as que o YAML leu: isso cobre merge e
  // continuação de valor sem recuo, que pareceriam linhas de chave.
  const names = keyLines.map((k) => k.key)
  if (new Set(names).size !== names.length) return { ok: false, reason: 'duplicate-key' }
  if (!sameList([...names].sort(), Object.keys(data).sort())) return { ok: false, reason: 'unsupported' }

  const eol = lines[0].endsWith('\r\n') ? '\r\n' : '\n'
  return { ok: true, model: { data, bom, lines, close, keyLines, eol } }
}

/**
 * O bloco da chave `at` (índice em `keyLines`): da linha dela até antes da próxima linha de
 * chave ou do fechamento (`blockEnd`), e `end`, o mesmo sem as brancas e os comentários de
 * coluna 0 do fim, que ficam no arquivo como estão.
 */
export function keyBlock(model: FrontmatterModel, at: number): { start: number; end: number; blockEnd: number } {
  const { lines, keyLines, close } = model
  const start = keyLines[at].index
  const blockEnd = at + 1 < keyLines.length ? keyLines[at + 1].index : close
  let end = blockEnd
  while (end > start + 1 && classify(content(lines[end - 1])) !== 'continuation') end--
  return { start, end, blockEnd }
}

/**
 * Varre as linhas do bloco da chave `at`, do começo até `end` (exclusivo), atrás de âncora ou
 * alias (`anchor`) ou de texto entre aspas que continua além delas (`open-quote`). `marks`, quando
 * vem, sai com o que mais o bloco tem; só vale com o resultado `ok`.
 */
export function scanKeyBlock(model: FrontmatterModel, at: number, end: number, marks?: BlockMarks): 'ok' | 'anchor' | 'open-quote' {
  const { lines, keyLines } = model
  return scanBlock(lines.slice(keyLines[at].index, end).map(content), keyLines[at].prefix.length, marks)
}

/**
 * Troca o valor de `key` no frontmatter de `text` (o arquivo decodificado, com BOM e CRLF se
 * houver), reescrevendo só o bloco dessa chave. `next.value` vem de `validateEditValue`.
 *
 * @throws {TypeError} quando `next.value` não tem a forma de `next.type` (uma data fora de
 * `AAAA-MM-DD`, por exemplo). É erro de quem chama, fora do contrato de recusas.
 */
export function editFrontmatterValue(text: string, key: string, next: EditNext): EditResult {
  const read = readFrontmatterModel(text)
  if (!read.ok) return refuse(read.reason)
  const { data, bom, lines, keyLines, eol } = read.model
  if (!Object.hasOwn(data, key)) return refuse('missing-key')

  const at = keyLines.findIndex((k) => k.key === key)
  const { start, end, blockEnd } = keyBlock(read.model, at)

  const scan = scanKeyBlock(read.model, at, end)
  if (scan === 'anchor') return refuse('anchor')
  if (scan === 'open-quote') return refuse('unsupported')

  // As brancas e os comentários de coluna 0 que saíram do fim do bloco ficam no arquivo. Sem
  // confiar no modelo de aspas: o original sem essas linhas tem de ler igual, senão alguma
  // delas é parte de um valor (um texto entre aspas aberto até ali, a branca de um `|+`).
  if (end < blockEnd) {
    const probe = readFrontmatterData(bom + lines.slice(0, end).join('') + lines.slice(blockEnd).join(''))
    if (!probe.ok || !sameYamlValue(probe.data, data)) return refuse('unsupported')
  }

  const replacement = formatLines(keyLines[at].prefix, next).map((line) => line + eol).join('')
  const out = bom + lines.slice(0, start).join('') + replacement + lines.slice(end).join('')
  return verifyEdit(text, out, data, key, next) ? { ok: true, text: out } : refuseOutput(out)
}
