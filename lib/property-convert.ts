import type { PropertyType, PropertyValue } from '@/builder/types'
import type { PropertyFormat } from '@/builder/vaultwright'
import { foldKey } from './nfc'
import { isNoteItem } from './wikilink-label'

// Conversão do valor de uma propriedade quando o formato dela muda (texto → número, lista →
// seleção, …). Puro, sem Node: roda no servidor e no navegador. `lost` avisa que a conversão
// joga informação fora (um item da lista, a hora, um texto que não é número); um valor vazio
// nunca perde nada.

export type CreatableFormat = PropertyFormat

/**
 * Os nomes das notas que uma relação aceita, pelo `foldKey` do nome aparado: o link da nota, ou null
 * no nome que não leva a uma só, cujo texto fica solto.
 */
export type NoteNames = ReadonlyMap<string, string | null>

export interface ConvertResult {
  value: PropertyValue
  lost: boolean
}

/**
 * A origem lida pela forma do valor. `from.type` só decide se um texto é data ou data e hora:
 * uma linha com mismatch traz o tipo declarado e o valor na forma do tipo inferido, e ler pela
 * forma dá o que a linha mostra.
 */
type Source =
  | { kind: 'empty' }
  | { kind: 'bad' }
  | { kind: 'text'; text: string }
  | { kind: 'number'; n: number }
  | { kind: 'checkbox'; b: boolean }
  | { kind: 'date'; date: string }
  | { kind: 'datetime'; date: string; time: string }
  | { kind: 'list'; items: string[] }

// As mesmas quebras de linha que o builder e a API recusam num texto de uma linha.
const LINE_BREAK_G = /\r\n|[\r\n\u0085\u2028\u2029]/g

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/
// Formas de data aceitas num texto (já aparado).
const TEXT_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/
const TEXT_BR_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?: (\d{1,2}):(\d{2}))?$/

// Números aceitos num texto (já aparado), nesta ordem. Um só separador é sempre decimal.
const INT_RE = /^([+-]?)(\d+)$/
const DECIMAL_RE = /^([+-]?)(\d*)[.,](\d+)$/
const THOUSANDS_BR_RE = /^([+-]?)(\d{1,3}(?:\.\d{3})+)(?:,(\d+))?$/
const THOUSANDS_EN_RE = /^([+-]?)(\d{1,3}(?:,\d{3})+)(?:\.(\d+))?$/

const TRUE_TEXTS = new Set(['true', 'sim', 'yes', '1', 'x'])
const FALSE_TEXTS = new Set(['false', 'não', 'nao', 'no', '0'])

/**
 * `from.format` é o formato de partida: só um texto (`text`, ou sem formato) se separa por vírgula
 * ao virar seleção múltipla ou relação; de `select`, `url`, `email` e `phone` o valor vira um item só.
 * `links`, só para relação: ver `NoteNames`.
 */
export function convertValue(
  from: { type: PropertyType; value: PropertyValue; format?: PropertyFormat },
  to: CreatableFormat,
  links?: NoteNames,
): ConvertResult {
  const src = readSource(from.type, from.value)
  if (src.kind === 'empty') return { value: emptyOf(to), lost: false }
  if (src.kind === 'bad') return { value: emptyOf(to), lost: true }
  switch (to) {
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
      return { value: shownText(src), lost: false }
    case 'select':
      return toSelect(src)
    case 'multi-select':
      return toMultiSelect(src, from.format !== undefined && from.format !== 'text')
    case 'relation':
      return { value: unique(relationItems(from, links).map(i => (isNoteItem(i) ? i : links?.get(foldKey(i)) ?? i))), lost: false }
    case 'number':
      return toNumber(src)
    case 'date':
      return toDate(src)
    case 'datetime':
      return toDatetime(src)
    case 'checkbox':
      return toCheckbox(src)
  }
}

function emptyOf(to: CreatableFormat): PropertyValue {
  if (to === 'checkbox') return false
  if (to === 'multi-select' || to === 'relation') return []
  return null
}

function readSource(type: PropertyType, value: PropertyValue | undefined): Source {
  if (value === null || value === undefined) return { kind: 'empty' }
  if (typeof value === 'string') {
    if (value.trim() === '') return { kind: 'empty' }
    if (type === 'date') {
      const m = ISO_DATE_RE.exec(value)
      if (m && validDate(+m[1], +m[2], +m[3])) return { kind: 'date', date: value }
    }
    if (type === 'datetime') {
      const m = ISO_DATETIME_RE.exec(value)
      if (m && validDate(+m[1], +m[2], +m[3]) && validTime(+m[4], +m[5])) {
        return { kind: 'datetime', date: value.slice(0, 10), time: value.slice(11) }
      }
    }
    return { kind: 'text', text: value }
  }
  if (typeof value === 'number') return Number.isFinite(value) ? { kind: 'number', n: value } : { kind: 'bad' }
  if (typeof value === 'boolean') return { kind: 'checkbox', b: value }
  if (Array.isArray(value)) {
    if (!value.every(i => typeof i === 'string')) return { kind: 'bad' }
    const items = (value as string[]).map(i => i.trim()).filter(i => i !== '')
    return items.length === 0 ? { kind: 'empty' } : { kind: 'list', items }
  }
  return { kind: 'bad' }
}

/** O texto que a linha mostra: a base de toda conversão para texto. */
function shownText(src: Source): string {
  switch (src.kind) {
    case 'text': return src.text
    case 'number': return String(src.n)
    case 'checkbox': return src.b ? 'Sim' : 'Não'
    case 'date': return brDate(src.date)
    case 'datetime': return `${brDate(src.date)} ${src.time}`
    case 'list': return src.items.join(', ')
    default: return ''
  }
}

/**
 * O texto de um destino de valor único: de uma lista cujos itens são todos o mesmo, o item;
 * de uma lista com itens diferentes, o texto juntado; dos outros, o texto mostrado.
 */
function singleText(src: Source): string {
  if (src.kind === 'list') {
    const items = unique(src.items)
    return items.length === 1 ? items[0] : items.join(', ')
  }
  return shownText(src)
}

function oneLine(s: string): string {
  return s.replace(LINE_BREAK_G, ' ').trim()
}

/** Sem repetido, comparação exata; fica o primeiro. */
function unique(items: string[]): string[] {
  return [...new Set(items)]
}

function toSelect(src: Source): ConvertResult {
  if (src.kind === 'list') {
    const items = unique(src.items)
    const v = oneLine(items[0])
    return { value: v === '' ? null : v, lost: items.length > 1 }
  }
  const v = oneLine(shownText(src))
  return { value: v === '' ? null : v, lost: false }
}

function toMultiSelect(src: Source, single: boolean): ConvertResult {
  if (src.kind === 'list') return { value: unique(src.items), lost: false }
  if (single) {
    const v = oneLine(shownText(src))
    return { value: v === '' ? [] : [v], lost: false }
  }
  const items = splitItems(shownText(src).replace(LINE_BREAK_G, ' '))
    .map(i => i.trim())
    .filter(i => i !== '')
  return { value: unique(items), lost: false }
}

/**
 * Os itens de um valor ao virar relação, antes de os textos virarem links: os da seleção múltipla,
 * menos o texto que, inteiro, é o nome de uma nota (`Silva, Ana`), que não se parte nas vírgulas. Só
 * o texto inteiro: `Silva, Ana, Bob` se separa em todas elas.
 */
export function relationItems(from: { type: PropertyType; value: PropertyValue; format?: PropertyFormat }, links?: NoteNames): string[] {
  const src = readSource(from.type, from.value)
  if (src.kind === 'empty' || src.kind === 'bad') return []
  const single = from.format !== undefined && from.format !== 'text'
  const whole = src.kind !== 'list' && links?.has(foldKey(oneLine(shownText(src)))) === true
  return toMultiSelect(src, single || whole).value as string[]
}

/** Separa por vírgula, menos a vírgula dentro de um wikilink fechado (`[[Silva, Ana]]`). */
function splitItems(s: string): string[] {
  const parts: string[] = []
  let start = 0
  for (let i = 0; i < s.length; i++) {
    if (s.startsWith('[[', i)) {
      const end = s.indexOf(']]', i + 2)
      if (end !== -1) {
        i = end + 1
        continue
      }
    }
    if (s[i] === ',') {
      parts.push(s.slice(start, i))
      start = i + 1
    }
  }
  parts.push(s.slice(start))
  return parts
}

function toNumber(src: Source): ConvertResult {
  if (src.kind === 'number') return { value: src.n, lost: false }
  const p = parseNumber(singleText(src).trim())
  return p === null ? { value: null, lost: true } : { value: p.n, lost: !p.exact }
}

// Cada forma com o separador de milhar que sai da parte inteira (null: não tem).
const NUMBER_FORMS: ReadonlyArray<readonly [RegExp, RegExp | null]> = [
  [INT_RE, null],
  [DECIMAL_RE, null],
  [THOUSANDS_BR_RE, /\./g],
  [THOUSANDS_EN_RE, /,/g],
]

/**
 * O número de um texto e se ele guarda o que o texto dizia (`exact`): o `+`, o separador de
 * milhar, a vírgula decimal e o zero à direita da fração não são informação (`1,50` é `1.5`); um
 * zero à esquerda (`0012`) ou um dígito que o número não guarda (precisão) é perda.
 */
function parseNumber(s: string): { n: number; exact: boolean } | null {
  for (const [re, thousands] of NUMBER_FORMS) {
    const m = re.exec(s)
    if (!m) continue
    const [, sign, int, frac] = m
    const digits = thousands ? int.replace(thousands, '') : int
    const n = Number(`${sign}${digits || '0'}${frac ? `.${frac}` : ''}`)
    if (!Number.isFinite(n)) return null
    const v = n === 0 ? 0 : n
    const fracSaid = (frac ?? '').replace(/0+$/, '')
    const said = `${v !== 0 && sign === '-' ? '-' : ''}${digits === '' ? '0' : digits}${fracSaid ? `.${fracSaid}` : ''}`
    return { n: v, exact: said === plainNumber(v) }
  }
  return null
}

/** O número escrito por extenso, sem expoente (`1e-7` → `0.0000001`). */
function plainNumber(n: number): string {
  const s = String(n)
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(s)
  if (!m) return s
  const digits = m[2] + (m[3] ?? '')
  const point = 1 + Number(m[4])
  if (point <= 0) return `${m[1]}0.${'0'.repeat(-point)}${digits}`
  if (point >= digits.length) return `${m[1]}${digits}${'0'.repeat(point - digits.length)}`
  return `${m[1]}${digits.slice(0, point)}.${digits.slice(point)}`
}

/**
 * Um valor de data e hora com segundos (ou fração) diferentes de zero: um `Date` do YAML ou um
 * texto ISO. A linha mostra só `HH:mm`, então os segundos se perdem em qualquer formato que não
 * seja data e hora.
 */
export function hasSeconds(raw: unknown): boolean {
  if (raw instanceof Date) return !Number.isNaN(raw.getTime()) && (raw.getUTCSeconds() !== 0 || raw.getUTCMilliseconds() !== 0)
  if (typeof raw !== 'string') return false
  const m = /^\s*\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:(\d{2})(?:[.,](\d+))?/.exec(raw)
  return m !== null && (m[1] !== '00' || /[1-9]/.test(m[2] ?? ''))
}

/**
 * O valor convertido ainda traz os segundos do valor bruto: algum texto dele (ou item da lista) tem
 * a hora inteira como estava escrita, com a fração. Um `Date` do YAML nunca: o resultado é feito da
 * hora já cortada em `HH:mm`.
 */
export function keepsSeconds(raw: unknown, value: PropertyValue): boolean {
  if (typeof raw !== 'string') return false
  const time = /\d{2}:\d{2}:\d{2}(?:[.,]\d+)?/.exec(raw)?.[0]
  if (time === undefined) return false
  return (Array.isArray(value) ? value : [value]).some(x => typeof x === 'string' && x.includes(time))
}

function toDate(src: Source): ConvertResult {
  if (src.kind === 'date') return { value: src.date, lost: false }
  if (src.kind === 'datetime') return { value: src.date, lost: src.time !== '00:00' }
  const d = parseDateText(singleText(src).trim())
  if (d === null) return { value: null, lost: true }
  return { value: d.date, lost: d.time !== undefined && d.time !== '00:00' }
}

function toDatetime(src: Source): ConvertResult {
  if (src.kind === 'datetime') return { value: `${src.date}T${src.time}`, lost: false }
  if (src.kind === 'date') return { value: `${src.date}T00:00`, lost: false }
  const d = parseDateText(singleText(src).trim())
  if (d === null) return { value: null, lost: true }
  return { value: `${d.date}T${d.time ?? '00:00'}`, lost: false }
}

function toCheckbox(src: Source): ConvertResult {
  if (src.kind === 'checkbox') return { value: src.b, lost: false }
  if (src.kind === 'number') {
    if (src.n === 1) return { value: true, lost: false }
    return { value: false, lost: src.n !== 0 }
  }
  const t = foldKey(singleText(src).trim())
  if (TRUE_TEXTS.has(t)) return { value: true, lost: false }
  return { value: false, lost: !FALSE_TEXTS.has(t) }
}

/** Data (`AAAA-MM-DD`) e hora (`HH:mm`, quando há) de um texto aparado; null se não é data. */
function parseDateText(s: string): { date: string; time?: string } | null {
  const iso = TEXT_ISO_RE.exec(s)
  const br = iso ? null : TEXT_BR_RE.exec(s)
  const m = iso ?? br
  if (m === null) return null
  // ISO: ano, mês, dia; com barra: dia, mês, ano. A hora é sempre o 4º e o 5º grupo.
  const [y, mo, d] = iso ? [+m[1], +m[2], +m[3]] : [+m[3], +m[2], +m[1]]
  const h: string | undefined = m[4]
  const mi: string | undefined = m[5]
  if (!validDate(y, mo, d)) return null
  const date = `${pad(y, 4)}-${pad(mo)}-${pad(d)}`
  if (h === undefined || mi === undefined) return { date }
  if (!validTime(+h, +mi)) return null
  return { date, time: `${pad(+h)}:${pad(+mi)}` }
}

function validDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]
  return d <= days
}

function validTime(h: number, m: number): boolean {
  return h >= 0 && h <= 23 && m >= 0 && m <= 59
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0')
}

/** `AAAA-MM-DD` → `dd/MM/aaaa`. */
function brDate(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`
}
