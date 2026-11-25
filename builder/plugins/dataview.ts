import fs from 'fs'
import path from 'path'
import vm from 'vm'
import type { PageMeta } from '../types'
import { sanitizeDataviewHtml } from '../dataview-sanitize'

// ─── DQL ─────────────────────────────────────────────────────────────────────
//
// Um subconjunto do DQL do Dataview. O resultado usa o MESMO placeholder de dv.table e
// dv.list, que o DataviewTable e o DataviewList hidratam: na tabela, uma lista de linhas,
// cada linha um array de células HTML na ordem das colunas; na lista, uma lista de itens
// HTML. Consulta com alguma cláusula fora do subconjunto vira um aviso: um resultado que
// ignorasse o que não entendeu (o filtro, por exemplo) mostraria o que o Obsidian não mostra.

// Rótulo da coluna da nota (o `tableIdColumnName` padrão do Dataview).
const DQL_ID_COLUMN = 'File'

interface ParsedDQLCol {
  field: string
  label: string
}

interface WherePredicate {
  negated: boolean
  field: string
  value: string
  op: 'AND' | 'OR'
}

interface ParsedDQL {
  type: 'TABLE' | 'LIST' | 'TASK' | 'UNKNOWN'
  withoutId: boolean
  // TABLE: as colunas; LIST: a expressão, quando há.
  columns: ParsedDQLCol[]
  // Pasta (ou nota) do FROM, sem a barra final; null sem FROM.
  from: string | null
  where: WherePredicate[] | null
  sort: { field: string; direction: 'ASC' | 'DESC' } | null
  limit: number | null
  // O texto de cada parte que o viewer não sabe avaliar.
  unsupported: string[]
}

// Caminho de campo: `Patamar`, `file.name`, `data-de-início`.
const FIELD_PATH = /^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*$/u
const WORD_BEFORE = '(?<![\\p{L}\\p{N}_.-])'
const WORD_AFTER = '(?![\\p{L}\\p{N}_.-])'
const CLAUSE_RX = new RegExp(`${WORD_BEFORE}(FROM|WHERE|SORT|LIMIT|GROUP\\s+BY|FLATTEN)${WORD_AFTER}`, 'iyu')
const BOOL_RX = new RegExp(`${WORD_BEFORE}(AND|OR)${WORD_AFTER}`, 'iyu')
const COMMA_RX = /,/y
const CONTAINS_RX = /^(!?)\s*contains\s*\(\s*([\p{L}\p{N}_.-]+)\s*,\s*"((?:[^"\\]|\\.)*)"\s*\)$/iu
const COLUMN_AS_RX = /^([\s\S]+?)\s+AS\s+(?:"([^"]*)"|([^\s"]+))$/iu
// As cláusulas aceitas, na ordem em que o viewer as aplica. O Dataview roda os comandos na
// ordem escrita (um LIMIT antes do SORT corta antes de ordenar), então outra ordem é aviso.
const CLAUSE_RANK = new Map([['FROM', 0], ['WHERE', 1], ['SORT', 2], ['LIMIT', 3]])
// Os campos de `file` que o viewer sabe dar (fora `frontmatter`, que pede um subcampo).
const DQL_FILE_FIELDS = new Set(['name', 'path', 'folder', 'ext', 'link', 'tags', 'etags'])

// Um campo que o viewer sabe resolver: um caminho de nomes, sem `this` (a nota atual, que o
// DQL daqui não conhece), sem literal (`5`, `true`) e, dentro de `file`, só o que ele tem.
// Um `file.mtime` daria uma coluna vazia e um SORT que não ordena.
function isDqlField(field: string): boolean {
  if (!FIELD_PATH.test(field)) return false
  const segs = field.split('.')
  const head = canonicalKey(segs[0])
  if (/^\d/.test(head) || ['this', 'true', 'false', 'null'].includes(head)) return false
  if (head !== 'file') return true
  const sub = segs.length > 1 ? canonicalKey(segs[1]) : ''
  if (sub === 'frontmatter') return segs.length > 2
  return segs.length === 2 && DQL_FILE_FIELDS.has(sub)
}

// Corta `text` onde `rx` (com a flag `y`) casa fora de aspas e de parênteses. Devolve os
// pedaços entre os cortes e o texto de cada corte.
function splitTopLevel(text: string, rx: RegExp): { parts: string[]; seps: string[] } {
  const parts: string[] = []
  const seps: string[] = []
  let quote = false
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === '"') quote = false
      continue
    }
    if (c === '"') { quote = true; continue }
    if (c === '(') { depth++; continue }
    if (c === ')') { depth = Math.max(0, depth - 1); continue }
    if (depth > 0) continue
    rx.lastIndex = i
    const m = rx.exec(text)
    if (!m) continue
    parts.push(text.slice(start, i))
    seps.push(m[0])
    start = i + m[0].length
    i = start - 1
  }
  parts.push(text.slice(start))
  return { parts, seps }
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

// `!contains(campo, "texto")` ligados por AND/OR, e nada mais; null se sobrar outra coisa.
function parseWhere(clause: string): WherePredicate[] | null {
  const { parts, seps } = splitTopLevel(clause, BOOL_RX)
  const predicates: WherePredicate[] = []
  for (let i = 0; i < parts.length; i++) {
    const m = CONTAINS_RX.exec(parts[i].trim())
    if (!m || !isDqlField(m[2])) return null
    const op = i > 0 && seps[i - 1].toUpperCase() === 'OR' ? 'OR' : 'AND'
    predicates.push({ negated: m[1] === '!', field: m[2], value: m[3].replace(/\\(.)/g, '$1'), op })
  }
  return predicates
}

function parseColumn(expr: string): ParsedDQLCol & { as: boolean } {
  const m = COLUMN_AS_RX.exec(expr)
  if (m) return { field: m[1].trim(), label: m[2] ?? m[3], as: true }
  return { field: expr, label: expr, as: false }
}

// Aplica uma cláusula aceita; false quando o corpo dela está fora do subconjunto.
function applyClause(parsed: ParsedDQL, keyword: string, body: string): boolean {
  if (keyword === 'FROM') {
    const m = /^"([^"]*)"$/.exec(body)
    if (!m) return false
    parsed.from = m[1].replace(/\.md$/i, '').replace(/\/+$/, '')
    return true
  }
  if (keyword === 'WHERE') {
    parsed.where = parseWhere(body)
    return parsed.where !== null
  }
  if (keyword === 'SORT') {
    const m = /^([\p{L}\p{N}_.-]+)(?:\s+(ASC|DESC|ASCENDING|DESCENDING))?$/iu.exec(body)
    if (!m || !isDqlField(m[1])) return false
    parsed.sort = { field: m[1], direction: m[2]?.toUpperCase().startsWith('DESC') ? 'DESC' : 'ASC' }
    return true
  }
  if (keyword === 'LIMIT' && /^\d+$/.test(body)) {
    parsed.limit = parseInt(body, 10)
    return true
  }
  return false
}

function parseDQL(query: string): ParsedDQL {
  const parsed: ParsedDQL = {
    type: 'UNKNOWN', withoutId: false, columns: [], from: null, where: null, sort: null, limit: null, unsupported: [],
  }
  const { parts, seps } = splitTopLevel(query, CLAUSE_RX)
  const typeMatch = /^\s*(TABLE|LIST|TASK)(?![\p{L}\p{N}_])/iu.exec(parts[0])
  if (!typeMatch) {
    parsed.unsupported.push(oneLine(query))
    return parsed
  }
  parsed.type = typeMatch[1].toUpperCase() as ParsedDQL['type']
  if (parsed.type === 'TASK') return parsed

  let head = parts[0].slice(typeMatch[0].length)
  const withoutId = /^\s*WITHOUT\s+ID(?![\p{L}\p{N}_])/iu.exec(head)
  if (withoutId) {
    parsed.withoutId = true
    head = head.slice(withoutId[0].length)
  }
  const exprs = splitTopLevel(head, COMMA_RX).parts.map(s => s.trim()).filter(Boolean)
  if (parsed.type === 'LIST' && exprs.length > 1) parsed.unsupported.push(oneLine(head))
  // Uma tabela sem nenhuma coluna não tem o que mostrar.
  if (parsed.type === 'TABLE' && parsed.withoutId && exprs.length === 0) parsed.unsupported.push(oneLine(parts[0]))
  for (const expr of exprs) {
    const { as, ...col } = parseColumn(expr)
    // O LIST do Dataview não aceita AS.
    if (isDqlField(col.field) && !(as && parsed.type === 'LIST')) parsed.columns.push(col)
    else parsed.unsupported.push(oneLine(expr))
  }

  let lastRank = -1
  for (let i = 0; i < seps.length; i++) {
    const keyword = oneLine(seps[i]).toUpperCase()
    const body = parts[i + 1].trim()
    const rank = CLAUSE_RANK.get(keyword)
    if (rank !== undefined && rank > lastRank && applyClause(parsed, keyword, body)) {
      lastRank = rank
      continue
    }
    parsed.unsupported.push(oneLine(`${seps[i]} ${body}`))
  }
  return parsed
}

// O Dataview acha um campo sem diferenciar maiúsculas e com espaço no lugar de `-`.
function canonicalKey(k: string): string {
  return k.trim().toLowerCase().replace(/\s+/g, '-')
}

function lookupKey(obj: Record<string, unknown>, key: string): unknown {
  if (Object.hasOwn(obj, key)) return obj[key]
  const want = canonicalKey(key)
  for (const k of Object.keys(obj)) if (canonicalKey(k) === want) return obj[k]
  return undefined
}

// Valor de `file.name`, `Patamar`… sobre o mesmo objeto que o DataviewJS recebe (pageToProxy).
function resolveField(row: Record<string, unknown>, field: string): unknown {
  let cur: unknown = row
  for (const seg of field.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined
    cur = lookupKey(cur as Record<string, unknown>, seg)
  }
  return cur
}

function evaluateWhere(row: Record<string, unknown>, predicates: WherePredicate[]): boolean {
  let result = false
  predicates.forEach((pred, i) => {
    const raw = resolveField(row, pred.field)
    const arr = Array.isArray(raw) ? raw.map(String) : [String(raw ?? '')]
    const found = arr.some(v => v.toLowerCase().includes(pred.value.toLowerCase()))
    const match = pred.negated ? !found : found
    if (i === 0) result = match
    else result = pred.op === 'OR' ? result || match : result && match
  })
  return result
}

const pad2 = (n: number) => String(n).padStart(2, '0')

// Data como o bloco Propriedades a mostra (dd/MM/yyyy, com HH:mm quando há hora), nas horas
// UTC em que o js-yaml lê a data do frontmatter. `String(date)` daria o fuso da máquina.
function dqlDate(d: Date): string {
  if (Number.isNaN(d.getTime())) return ''
  const day = `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)}/${String(d.getUTCFullYear()).padStart(4, '0')}`
  const hasTime = d.getUTCHours() + d.getUTCMinutes() + d.getUTCSeconds() + d.getUTCMilliseconds() > 0
  return hasTime ? `${day} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}` : day
}

function dqlCellValue(v: unknown): unknown {
  if (v instanceof Date) return dqlDate(v)
  if (Array.isArray(v)) return v.map(dqlCellValue)
  return v
}

// Ordem total: números, depois datas, depois o resto como texto (pt-BR). Comparar número com
// texto pelo valor de um e pelo texto do outro não seria transitivo.
function sortKey(v: unknown): [number, number | string] {
  if (typeof v === 'number' && !Number.isNaN(v)) return [0, v]
  if (v instanceof Date && !Number.isNaN(v.getTime())) return [1, v.getTime()]
  return [2, renderCell(dqlCellValue(v))]
}

function compareValues(a: unknown, b: unknown): number {
  const [ra, ka] = sortKey(a)
  const [rb, kb] = sortKey(b)
  if (ra !== rb) return ra - rb
  return typeof ka === 'number' ? ka - (kb as number) : ka.localeCompare(kb as string, 'pt-BR')
}

function inFolder(page: PageMeta, from: string): boolean {
  return from === '' || page.path === from || page.path.startsWith(`${from}/`)
}

// A linha que o DQL avalia: o objeto do DataviewJS com o `file` do Dataview por cima (o nome
// do arquivo, o caminho com extensão, as tags com `#` e as tags-pai) e por último, para uma
// chave `file` no frontmatter não apagar a coluna File.
function dqlRow(p: PageMeta, vaultSlug: string): Record<string, unknown> {
  const etags = p.tags.map(t => t.trim().replace(/^#/, '')).filter(Boolean)
  const tags = new Set<string>()
  for (const t of etags) {
    const parts = t.split('/')
    for (let i = 1; i <= parts.length; i++) tags.add(`#${parts.slice(0, i).join('/')}`)
  }
  return {
    ...pageToProxy(p, vaultSlug),
    file: {
      ...proxyFile(p, vaultSlug),
      name: p.path.slice(p.path.lastIndexOf('/') + 1),
      path: `${p.path}.md`,
      tags: [...tags],
      etags: etags.map(t => `#${t}`),
    },
  }
}

// O placeholder entra no markdown antes do obsidian-compat, que reescreve `*`, `_` e `~`
// até dentro de atributo: nas colunas só sobram letra, número e `%`.
function encodeColumns(columns: string[]): string {
  return encodeURIComponent(JSON.stringify(columns)).replace(/[!'()*~_.-]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

const NOTICE_ENTITIES = new Map([['&', '&amp;'], ['<', '&lt;'], ['>', '&gt;'], ['"', '&quot;']])

// O texto do aviso, escapado, e com os sinais que os passos seguintes do pipeline reescrevem
// mesmo dentro de <code> (wikilink, legenda, ==destaque==, **ênfase**) em entidade numérica.
function noticeText(s: string): string {
  return s.replace(/[&<>"'[\]=*_~!|`$^#\\]/g, c => NOTICE_ENTITIES.get(c) ?? `&#${c.charCodeAt(0)};`)
}

function dqlUnsupported(parts: string[]): string {
  return '<div class="dataview-error"><span data-i18n="dv.unsupported">Dataview query not supported by the viewer:</span> '
    + `<code>${noticeText(parts.join(' · '))}</code></div>`
}

export function executeDQL(query: string, allPages: PageMeta[], vaultSlug: string): string {
  const parsed = parseDQL(query)
  if (parsed.type === 'TASK') {
    return `<div class="dataview-result" data-type="task" data-vault="${vaultSlug}"><p class="text-muted">TASK queries não implementadas</p></div>`
  }
  if (parsed.unsupported.length > 0) return dqlUnsupported(parsed.unsupported)

  const from = parsed.from
  let rows = (from === null ? allPages : allPages.filter(p => inFolder(p, from))).map(p => dqlRow(p, vaultSlug))
  const where = parsed.where
  if (where) rows = rows.filter(r => evaluateWhere(r, where))
  const sort = parsed.sort
  if (sort) {
    const dir = sort.direction === 'ASC' ? 1 : -1
    rows.sort((a, b) => dir * compareValues(resolveField(a, sort.field), resolveField(b, sort.field)))
  }
  if (parsed.limit !== null) rows = rows.slice(0, parsed.limit)

  const cell = (value: unknown) => sanitizeDataviewHtml(rewriteInternalLinks(renderCell(dqlCellValue(value)), vaultSlug))
  const fileLink = (r: Record<string, unknown>) => cell(resolveField(r, 'file.link'))

  if (parsed.type === 'TABLE') {
    const labels = parsed.columns.map(c => c.label)
    const columns = parsed.withoutId ? labels : [DQL_ID_COLUMN, ...labels]
    const data = rows.map(r => {
      const cells = parsed.columns.map(c => cell(resolveField(r, c.field)))
      return parsed.withoutId ? cells : [fileLink(r), ...cells]
    })
    const encoded = Buffer.from(JSON.stringify(data)).toString('base64')
    return `<div class="dataview-result" data-type="table" data-columns="${encodeColumns(columns)}" data-result="${encoded}" data-vault="${vaultSlug}"></div>`
  }

  const expr = parsed.columns[0]
  const items = rows.map(r => {
    if (!expr) return fileLink(r)
    const value = cell(resolveField(r, expr.field))
    return parsed.withoutId ? value : `${fileLink(r)}: ${value}`
  })
  const encoded = Buffer.from(JSON.stringify(items)).toString('base64')
  return `<div class="dataview-result" data-type="list" data-result="${encoded}" data-vault="${vaultSlug}"></div>`
}

// ─── DataviewJS ───────────────────────────────────────────────────────────────

type DvArray<T> = Omit<T[], 'sort' | 'values'> & {
  where(fn: (x: T) => boolean): DvArray<T>
  sort(keyFn: (x: T) => unknown, dir?: 'asc' | 'desc'): DvArray<T>
  limit(n: number): DvArray<T>
  array(): T[]
  values: T[]
}

function makeDvArray<T>(arr: T[]): DvArray<T> {
  const base = [...arr] as unknown as DvArray<T>
  base.where = function (fn: (x: T) => boolean): DvArray<T> {
    return makeDvArray(arr.filter(fn))
  }
  base.sort = function (keyFn: (x: T) => unknown, dir: 'asc' | 'desc' = 'asc'): DvArray<T> {
    return makeDvArray([...arr].sort((a, b) => {
      const av = String(keyFn(a) ?? '')
      const bv = String(keyFn(b) ?? '')
      return dir === 'asc' ? av.localeCompare(bv, 'pt-BR') : bv.localeCompare(av, 'pt-BR')
    }))
  }
  base.limit = function (n: number): DvArray<T> {
    return makeDvArray(arr.slice(0, n))
  }
  // Dataview's DataArray.array() returns a plain JS array copy (no DvArray methods).
  base.array = function (): T[] {
    return [...arr]
  }
  // `.values` is an alias for the underlying plain array.
  Object.defineProperty(base, 'values', {
    get() {
      return [...arr]
    },
    enumerable: false,
    configurable: true,
  })
  return base
}

function proxyFile(p: PageMeta, vaultSlug: string): Record<string, unknown> {
  const lastSlash = p.path.lastIndexOf('/')
  const folder = lastSlash === -1 ? '' : p.path.slice(0, lastSlash)
  return {
    name: p.title,
    path: p.path,
    folder,
    ext: 'md',
    link: `<a href="/vault/${vaultSlug}/${encodeURIComponent(p.path).replace(/%2F/gi, '/')}">${escapeHtml(p.title)}</a>`,
    tags: p.tags,
    // O frontmatter cru, como o file.frontmatter do Dataview (o resto do proxy
    // espalha allFields no topo).
    frontmatter: p.frontmatter,
  }
}

function pageToProxy(p: PageMeta, vaultSlug: string): Record<string, unknown> {
  return {
    file: proxyFile(p, vaultSlug),
    ...p.allFields,
    tags: p.tags,
  }
}

// Rewrites <a class="...internal-link...">'s href (a raw vault path emitted by
// dataviewjs card builders) into a real viewer URL. Hrefs already starting with
// '/' or 'http' are left untouched.
// Decodes the HTML entities the El serializer emits in attribute values, so the
// raw vault path is recovered before URL-encoding. `&amp;` is decoded LAST to
// avoid double-decoding (e.g. `&amp;lt;` must not become `<`).
function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

// Só nas células e itens de `dv.table`/`dv.list`/DQL, que vão em base64 e que a árvore do bloco não
// alcança. Roda antes do `sanitizeDataviewHtml`, que reparseia e filtra: um deslocamento de aspas
// aqui não solta handler. A saída do El não passa por aqui (ver `prepareDvBlock`).
function rewriteInternalLinks(html: string, vaultSlug: string): string {
  return html.replace(/<a\b[^>]*>/gi, (tag) => {
    const classMatch = /\bclass="([^"]*)"/i.exec(tag)
    if (!classMatch || !/\binternal-link\b/.test(classMatch[1])) return tag
    // Match a standalone `href` attribute (preceded by whitespace), not
    // `data-href` which also ends in "href".
    return tag.replace(/(\s)href="([^"]*)"/i, (full, ws: string, href: string) => {
      if (!href || href.startsWith('/') || /^https?:/i.test(href)) return full
      // The href arrives HTML-escaped (e.g. `&amp;` for `&`); decode entities
      // first so encodeURIComponent sees the real path characters.
      const decoded = decodeHtmlEntities(href)
      const encoded = decoded.split('/').map(encodeURIComponent).join('/')
      return `${ws}href="/vault/${vaultSlug}/${encoded}"`
    })
  })
}

// O texto de `dv.header`/`paragraph`/`span`: `undefined` e `null` saem vazios (um campo ausente não
// imprime "undefined"); `0` e `false` continuam aparecendo.
function dvText(text: unknown): string {
  return text == null ? '' : String(text)
}

// O nível de `dv.header`, que vira o nome da tag: inteiro de 1 a 6. Um valor que não é número
// finito vira 1. Sem isto, um nível vindo de propriedade (`"2 onmouseover=…"`) entrava cru na tag.
function headerLevel(level: unknown): number {
  const n = Math.trunc(Number(level))
  if (!Number.isFinite(n)) return 1
  return Math.min(6, Math.max(1, n))
}

function renderCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return value.map(renderCell).join(', ')
  return String(value)
}

// ─── Card filter-prop stamping ─────────────────────────────────────────────────

// Keys never useful for Notion-style filtering (cover art, ids, timestamps, etc.).
const EXCLUDED_PROP_KEYS = /^(cover|cover_y|banner_height|notion-id|ID|Created|cssclasses|Galeria|Ilustração|URL)$/i

// Strips wikilink syntax from a single scalar value and returns a trimmed string.
// `[[Path/To/X]]` -> `X` (last path segment); `[[X|Alias]]` -> `Alias`.
function normalizePropValue(value: string | number | boolean): string {
  let s = typeof value === 'string' ? value : String(value)
  const wiki = /^\[\[([\s\S]+?)\]\]$/.exec(s.trim())
  if (wiki) {
    const inner = wiki[1]
    const pipeIdx = inner.indexOf('|')
    if (pipeIdx !== -1) {
      s = inner.slice(pipeIdx + 1)
    } else {
      const target = inner.split('#')[0]
      const seg = target.split('/')
      s = seg[seg.length - 1]
    }
  }
  return s.trim()
}

function isScalar(v: unknown): v is string | number | boolean {
  const t = typeof v
  return t === 'string' || t === 'number' || t === 'boolean'
}

// Returns true when a scalar should be included (non-empty string ≤ 60 chars,
// any number, any boolean).
function scalarIncludable(v: string | number | boolean): boolean {
  if (typeof v === 'string') return v.length > 0 && v.length <= 60
  return true
}

// Builds the compact filterable-prop map for a page: each kept field becomes an
// array of normalized strings. Includes `Tags` from page.tags.
export function filterableProps(page: PageMeta): Record<string, string[]> {
  const source: Record<string, unknown> = { ...page.allFields, Tags: page.tags }
  const out: Record<string, string[]> = {}

  for (const [key, raw] of Object.entries(source)) {
    if (EXCLUDED_PROP_KEYS.test(key)) continue

    let values: string[] | null = null
    if (Array.isArray(raw)) {
      if (raw.length === 0 || raw.length > 10) continue
      const kept: string[] = []
      for (const item of raw) {
        if (!isScalar(item) || !scalarIncludable(item)) continue
        const norm = normalizePropValue(item)
        if (norm) kept.push(norm)
      }
      if (kept.length > 0) values = kept
    } else if (isScalar(raw)) {
      if (!scalarIncludable(raw)) continue
      const norm = normalizePropValue(raw)
      if (norm) values = [norm]
    }

    if (values && values.length > 0) out[key] = values
  }

  // Final safety cap: if the JSON is too large, drop the largest fields until
  // it fits under ~2000 chars.
  const CAP = 2000
  while (JSON.stringify(out).length > CAP) {
    let largestKey: string | null = null
    let largestLen = -1
    for (const [k, v] of Object.entries(out)) {
      const len = JSON.stringify(v).length
      if (len > largestLen) {
        largestLen = len
        largestKey = k
      }
    }
    if (!largestKey) break
    delete out[largestKey]
  }

  return out
}

// True when `className` contains `cls` as a whitespace-delimited token (so
// `dv-card` does NOT match `dv-card-name`).
function hasClass(className: string, cls: string): boolean {
  return className.split(/\s+/).includes(cls)
}

// Stamps `data-props` on a single .dv-card element (resolved via a descendant
// internal-link's raw vault path) and recurses into all of its descendants. Safe
// to call on any node — non-card nodes are simply walked through.
function stampCards(el: El, pagesByPath: Map<string, PageMeta>): void {
  if (hasClass(el.className, 'dv-card')) {
    const rawPath = findInternalLinkHref(el)
    if (rawPath) {
      const page = pagesByPath.get(rawPath)
      if (page) {
        const props = filterableProps(page)
        if (Object.keys(props).length > 0) {
          el.attrs['data-props'] = encodeURIComponent(JSON.stringify(props))
        }
      }
    }
  }
  for (const child of el.children) stampCards(child, pagesByPath)
}

// Finds the first descendant whose className includes `internal-link` and
// returns its raw vault path (data-href preferred, then href). Returns null when
// none is found.
function findInternalLinkHref(el: El): string | null {
  const stack: El[] = [...el.children]
  while (stack.length > 0) {
    const node = stack.shift()!
    if (hasClass(node.className, 'internal-link')) {
      const raw = node.attrs['data-href'] ?? node.attrs['href']
      if (raw) return decodeHtmlEntities(raw)
    }
    stack.push(...node.children)
  }
  return null
}

// ─── DOM-ish element shim ──────────────────────────────────────────────────────

const VOID_ELEMENTS = new Set(['img', 'br', 'hr', 'input'])

interface ElOpts {
  cls?: string
  text?: string
  attr?: Record<string, string | number | boolean>
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

// `<` e `>` também: a saída do bloco é parseada (`prepareDvBlock`), e um `</textarea>` cru no
// atributo de um elemento aninhado em `textarea`, `title`, `style`… fecharia o pai ali, soltando o
// resto do valor como markup. Na página não muda nada: o parse decodifica as entidades, e o
// `hast-util-to-html` grava o atributo de novo do jeito dele.
function escapeAttr(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Propriedades DOM que são espelho de um atributo (`a.href = x` grava `href`).
// Sem isso a atribuição fica numa propriedade solta que o toHTML não vê.
const REFLECTED_PROPS = ['href', 'src', 'title', 'target', 'rel', 'type', 'placeholder', 'value', 'loading', 'alt', 'name'] as const
// Atributos booleanos: presentes (vazios) quando true, ausentes quando false.
const BOOLEAN_PROPS = ['open', 'disabled', 'checked', 'selected', 'hidden'] as const

class El {
  tagName: string
  id = ''
  className = ''
  textContent = ''
  innerHTML = ''
  children: El[] = []
  attrs: Record<string, string> = {}

  // Accessors definidos no prototype logo abaixo da classe. `declare` não emite
  // campo, então não sombreia o accessor.
  declare href: string
  declare src: string
  declare title: string
  declare target: string
  declare rel: string
  declare type: string
  declare placeholder: string
  declare value: string
  declare loading: string
  declare alt: string
  declare name: string
  declare open: boolean
  declare disabled: boolean
  declare checked: boolean
  declare selected: boolean
  declare hidden: boolean

  constructor(tag: string) {
    this.tagName = tag
  }

  // classList mínimo sobre className (add/remove/toggle/contains).
  get classList() {
    const list = () => this.className.split(/\s+/).filter(Boolean)
    const set = (cls: string[]) => { this.className = cls.join(' ') }
    return {
      add: (...names: string[]) => set([...list(), ...names.filter(n => !list().includes(n))]),
      remove: (...names: string[]) => set(list().filter(c => !names.includes(c))),
      contains: (name: string) => list().includes(name),
      toggle: (name: string, force?: boolean) => {
        const on = force ?? !list().includes(name)
        if (on) { if (!list().includes(name)) set([...list(), name]) } else set(list().filter(c => c !== name))
        return on
      },
    }
  }

  getAttribute(name: string): string | null {
    return name in this.attrs ? this.attrs[name] : null
  }

  hasAttribute(name: string): boolean {
    return name in this.attrs
  }

  removeAttribute(name: string): void {
    delete this.attrs[name]
  }

  createEl(tag: string, opts?: ElOpts): El {
    const el = new El(tag)
    if (opts?.cls) el.className = opts.cls
    if (opts?.text) el.textContent = opts.text
    if (opts?.attr) {
      for (const [k, v] of Object.entries(opts.attr)) el.attrs[k] = String(v)
    }
    this.children.push(el)
    return el
  }

  createDiv(opts?: ElOpts): El {
    return this.createEl('div', opts)
  }

  createSpan(opts?: ElOpts): El {
    return this.createEl('span', opts)
  }

  appendChild(el: El): El {
    this.children.push(el)
    return el
  }

  setAttribute(name: string, value: string | number | boolean): void {
    this.attrs[name] = String(value)
  }

  // Obsidian HTMLElement helpers used by gallery scripts.
  empty(): void {
    this.children = []
    this.textContent = ''
    this.innerHTML = ''
  }

  setText(text: string): void {
    this.textContent = text
    this.children = []
    this.innerHTML = ''
  }

  // No-op DOM event API: build-time HTML has no runtime listeners, but many
  // gallery scripts call addEventListener on created cards. Swallow it.
  addEventListener(): void {}
  removeEventListener(): void {}

  toHTML(): string {
    const tag = this.tagName
    const attrParts: string[] = []
    if (this.id) attrParts.push(`id="${escapeAttr(this.id)}"`)
    if (this.className) attrParts.push(`class="${escapeAttr(this.className)}"`)
    for (const [k, v] of Object.entries(this.attrs)) {
      attrParts.push(`${k}="${escapeAttr(v)}"`)
    }
    const attrStr = attrParts.length ? ' ' + attrParts.join(' ') : ''

    if (VOID_ELEMENTS.has(tag)) {
      return `<${tag}${attrStr}>`
    }

    let content: string
    if (this.innerHTML) {
      content = this.innerHTML
    } else {
      content = (this.textContent ? escapeHtml(String(this.textContent)) : '') +
        this.children.map(c => c.toHTML()).join('')
    }
    return `<${tag}${attrStr}>${content}</${tag}>`
  }

  childrenHTML(): string {
    return this.children.map(c => c.toHTML()).join('')
  }
}

for (const prop of REFLECTED_PROPS) {
  Object.defineProperty(El.prototype, prop, {
    get(this: El) { return this.attrs[prop] ?? '' },
    set(this: El, v: unknown) { this.attrs[prop] = String(v) },
    configurable: true,
  })
}
for (const prop of BOOLEAN_PROPS) {
  Object.defineProperty(El.prototype, prop, {
    get(this: El) { return prop in this.attrs },
    set(this: El, v: unknown) {
      if (v) this.attrs[prop] = ''
      else delete this.attrs[prop]
    },
    configurable: true,
  })
}

// Lê um arquivo do vault pelo caminho relativo à raiz (como o Obsidian escreve:
// barras normais, sem `/` inicial). Arquivo inexistente devolve undefined, como
// o dv.io.load do Dataview, e o que resolve para fora do vault também: para o
// Obsidian, esse arquivo não existe.
async function readVaultFile(vaultRoot: string | undefined, rel: string, caller: string): Promise<string | undefined> {
  if (!vaultRoot) throw new Error(`${caller}: vault root unavailable`)
  const clean = String(rel).replace(/^\/+/, '')
  const full = path.resolve(vaultRoot, clean)
  const inside = path.relative(path.resolve(vaultRoot), full)
  if (!inside || inside === '..' || inside.startsWith('..' + path.sep) || path.isAbsolute(inside)) {
    return undefined
  }
  try {
    return await fs.promises.readFile(full, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

// Os campos de um TFile do Obsidian que os scripts costumam ler.
interface DvFile {
  path: string
  name: string
  basename: string
  extension: string
}

function makeDvFile(filePath: string): DvFile {
  const name = filePath.split('/').pop() as string
  const dot = name.lastIndexOf('.')
  return {
    path: filePath,
    name,
    basename: dot > 0 ? name.slice(0, dot) : name,
    extension: dot > 0 ? name.slice(dot + 1) : '',
  }
}

interface DvApp {
  metadataCache: {
    getFirstLinkpathDest(linkpath: string, sourcePath: string): DvFile | null
  }
  vault: {
    adapter: { getResourcePath(filePath: string): string }
    getResourcePath(file: { path: string }): string
    getFileByPath(filePath: string): DvFile | null
  }
  workspace: { openLinkText(linktext: string, sourcePath: string): void }
}

function createDvContext(
  allPages: PageMeta[],
  current: PageMeta,
  vaultSlug: string,
  resolveImage: (p: string) => string,
  vaultRoot?: string,
) {
  const capturedCss: string[] = []
  // Promises de dv.view/dv.io.load ainda em andamento. No Obsidian um
  // `dv.view(...)` sem await desenha depois, no container vivo; aqui a saída é
  // serializada uma vez, então o executeDataviewJS espera todas antes.
  const pending: Promise<unknown>[] = []
  const track = <T>(p: Promise<T>): Promise<T> => {
    pending.push(p)
    return p
  }

  // Single ordered output sink: every dv.* call appends to `container` in call
  // order, exactly like Obsidian (where dv.header/dv.el/container.createEl all
  // attach to the same block element). Using a separate buffer for dv.el/header
  // vs dv.container would scramble order when a script interleaves them — e.g.
  // `dv.el(sectionTitle)` then `dv.container.createEl(gallery)` would render all
  // titles first, then all galleries.
  const container = new El('div')
  const body = new El('body')

  const dv = {
    container,
    currentFilePath: current.path,
    io: {
      load(rel: string): Promise<string | undefined> {
        return track(readVaultFile(vaultRoot, rel, 'dv.io.load'))
      },
    },
    // Como o dv.view do Dataview: procura `<nome>.js` e depois `<nome>/view.js`;
    // a view recebe (dv, input) e vê os globais do bloco. O `<nome>/view.css`
    // vai para o CSS da página (no Obsidian ele vira um <style> no container),
    // mesmo se a view falhar, e uma vez só por página. Qualquer falha vira um
    // .dataview-error no container: a promise nunca rejeita, então um
    // `dv.view(...)` sem await não vira unhandled rejection no builder.
    view(viewName: string, input?: unknown): Promise<void> {
      return track((async () => {
        const name = String(viewName).replace(/\.js$/, '')
        const simple = `${name}.js`
        const complex = `${name}/view.js`
        let viewPath = simple
        try {
          let source = await readVaultFile(vaultRoot, simple, 'dv.view')
          if (source === undefined) {
            viewPath = complex
            source = await readVaultFile(vaultRoot, complex, 'dv.view')
          }
          if (source === undefined) {
            container.createEl('div', {
              cls: 'dataview-error',
              text: `DataviewJS error: custom view not found for '${simple}' or '${complex}'`,
            })
            return
          }
          try {
            const fn = vm.runInContext(`(async function (dv, input) {\n${source}\n})`, vmContext, { filename: viewPath })
            await fn(dv, input)
          } catch (err) {
            container.createEl('div', { cls: 'dataview-error', text: `DataviewJS error in view '${viewPath}': ${err}` })
          }
          if (viewPath === complex) {
            const css = await readVaultFile(vaultRoot, `${name}/view.css`, 'dv.view')
            if (css && !capturedCss.includes(css)) capturedCss.push(css)
          }
        } catch (err) {
          container.createEl('div', { cls: 'dataview-error', text: `DataviewJS error in view '${viewPath}': ${err}` })
        }
      })())
    },
    pages(query?: string) {
      let filtered = allPages
      if (query) {
        const q = query.trim()
        if (q.startsWith('"') && q.endsWith('"')) {
          const folder = q.slice(1, -1)
          filtered = allPages.filter(p => p.path.startsWith(folder))
        } else if (q.startsWith('#')) {
          const tag = q.slice(1)
          filtered = allPages.filter(p => p.tags.includes(tag))
        }
      }
      return makeDvArray(filtered.map(p => pageToProxy(p, vaultSlug)))
    },
    current() { return pageToProxy(current, vaultSlug) },
    table(cols: string[], rows: unknown[][]) {
      // Emite o MESMO placeholder que executeDQL usa, para o componente cliente
      // interativo (DataviewTable: filtro + ordenação) hidratar. Cada célula é
      // normalizada via renderCell e tem os internal-links reescritos ANTES do
      // base64 — o rewrite da árvore do bloco (prepareDvBlock) NÃO cobre o payload base64.
      const normRows = rows.map(r =>
        (Array.isArray(r) ? r : [r]).map(c => sanitizeDataviewHtml(rewriteInternalLinks(renderCell(c), vaultSlug))),
      )
      const encoded = Buffer.from(JSON.stringify(normRows)).toString('base64')
      const colsEncoded = encodeURIComponent(JSON.stringify(cols))
      const el = container.createEl('div', { cls: 'dataview-result' })
      el.attrs['data-type'] = 'table'
      el.attrs['data-columns'] = colsEncoded
      el.attrs['data-result'] = encoded
      el.attrs['data-vault'] = vaultSlug
    },
    list(items: unknown[]) {
      // Mesmo placeholder (data-type="list"). O componente cliente DataviewList
      // renderiza cada item via dangerouslySetInnerHTML, então emitimos strings
      // já renderizadas (com internal-links reescritos antes do base64).
      const normItems = items.map(i => sanitizeDataviewHtml(rewriteInternalLinks(renderCell(i), vaultSlug)))
      const encoded = Buffer.from(JSON.stringify(normItems)).toString('base64')
      const el = container.createEl('div', { cls: 'dataview-result' })
      el.attrs['data-type'] = 'list'
      el.attrs['data-result'] = encoded
      el.attrs['data-vault'] = vaultSlug
    },
    header(level: unknown, text: unknown) {
      const h = container.createEl(`h${headerLevel(level)}`, { cls: 'dataview-header' })
      h.innerHTML = sanitizeDataviewHtml(dvText(text))
    },
    paragraph(text: unknown) {
      const p = container.createEl('p')
      p.innerHTML = sanitizeDataviewHtml(dvText(text))
    },
    // Returns the created element (like Obsidian's dv.el) so scripts can keep
    // mutating it — e.g. `.empty()`, `.createEl(...)`, `.setText(...)`.
    el(tag: string, content: string, opts?: { cls?: string }): El {
      const el = container.createEl(tag, { cls: opts?.cls })
      if (content) el.textContent = content
      return el
    },
    span(text: unknown) {
      const s = container.createEl('span')
      s.innerHTML = sanitizeDataviewHtml(dvText(text))
    },
  }

  // Tracks elements that should be discoverable via getElementById:
  // head children + any element created with an id.
  const head = new El('head')
  const trackedById = new Map<string, El>()

  const document = {
    createElement(tag: string): El {
      return new El(tag)
    },
    // SVG: o El serializa a tag e os atributos como vieram (viewBox incluso); o
    // parser HTML põe o namespace ao ler <svg>, então o ns pode ser ignorado.
    createElementNS(_ns: string, tag: string): El {
      return new El(tag)
    },
    getElementById(id: string): El | null {
      return trackedById.get(id) ?? null
    },
    head: {
      appendChild(el: El): El {
        head.children.push(el)
        if (el.id) trackedById.set(el.id, el)
        if (el.tagName === 'style') {
          capturedCss.push(String(el.innerHTML || el.textContent || ''))
        }
        return el
      },
    },
    body,
  }

  const app: DvApp = {
    metadataCache: {
      getFirstLinkpathDest(linkpath: string, _sourcePath: string) {
        const cleaned = linkpath
          .replace(/^\[\[/, '')
          .replace(/\]\]$/, '')
          .split('|')[0]
          .split('#')[0]
          .trim()
        if (!cleaned) return null
        return makeDvFile(cleaned)
      },
    },
    vault: {
      adapter: {
        getResourcePath(filePath: string) {
          return resolveImage(filePath)
        },
      },
      getResourcePath(file: { path: string }) {
        return resolveImage(file.path)
      },
      getFileByPath(filePath: string) {
        const cleaned = String(filePath ?? '').trim()
        if (!cleaned) return null
        return makeDvFile(cleaned)
      },
    },
    workspace: {
      // No-op at build time: navigation happens client-side via rendered links.
      openLinkText() {},
    },
  }

  // Build a path→page lookup once per execution for card prop stamping.
  const pagesByPath = new Map<string, PageMeta>()
  for (const p of allPages) pagesByPath.set(p.path, p)

  // Globais do script. Date e URL vêm do realm do builder: o frontmatter (gray-
  // matter) chega com Date de fora, e `v instanceof Date` só casa com o mesmo
  // construtor. Não há `window`: quem precisar saber se há DOM vivo testa isso.
  // O dv.view (acima) compila a view neste mesmo contexto, para ela ver os
  // mesmos globais; ele só roda depois que o contexto existe.
  const vmContext = vm.createContext({
    dv,
    document,
    app,
    console,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Set,
    Map,
    RegExp,
    Date,
    URL,
  })

  return {
    vmContext,
    // Espera os dv.view/dv.io.load soltos, inclusive os que eles disparam.
    settle: async () => {
      while (pending.length > 0) await Promise.allSettled(pending.splice(0))
    },
    getOutput: () => {
      // Everything (dv.el/header/paragraph/span/table/list + container.createEl)
      // lives in `container` in call order, so serialize it directly. `body` is
      // appended after for the few scripts that touch document.body.
      stampCards(container, pagesByPath)
      stampCards(body, pagesByPath)
      const parts: string[] = []
      // O container só vira elemento quando o script mexeu nele (classe, id,
      // atributo): `.minha-view .x` no CSS de uma view depende da classe da raiz.
      const touched = container.className || container.id || Object.keys(container.attrs).length > 0
      const containerHtml = touched ? container.toHTML() : container.childrenHTML()
      if (containerHtml) parts.push(containerHtml)
      const bodyHtml = body.childrenHTML()
      if (bodyHtml) parts.push(bodyHtml)
      return parts.join('\n')
    },
    getCss: () => capturedCss.join('\n'),
  }
}

export interface DataviewJSOptions {
  // Caminho do vault no disco: habilita dv.io.load e dv.view (sem ele, falham).
  vaultRoot?: string
  // Prazo para o bloco e o que ele deixou pendente terminarem. Uma promise que
  // nunca resolve (ex.: esperar um evento, e o addEventListener daqui é no-op)
  // esvaziaria o event loop e o builder sairia com código 0 sem gravar nada.
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 30_000

export async function executeDataviewJS(
  code: string,
  allPages: PageMeta[],
  current: PageMeta,
  vaultSlug: string,
  resolveImage: (p: string) => string,
  { vaultRoot, timeoutMs = DEFAULT_TIMEOUT_MS }: DataviewJSOptions = {},
): Promise<{ html: string; css: string }> {
  const { vmContext, settle, getOutput, getCss } = createDvContext(
    allPages,
    current,
    vaultSlug,
    resolveImage,
    vaultRoot,
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // Como o Dataview: bloco com `await` roda dentro de uma função async. No
    // bloco síncrono, o valor de conclusão do script não é esperado.
    let run: unknown
    if (code.includes('await')) run = vm.runInContext(`(async () => {\n${code}\n})()`, vmContext)
    else vm.runInContext(code, vmContext)
    const done = (async () => {
      await run
      await settle()
    })()
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out after ${timeoutMs / 1000}s waiting for the script (a promise that never settles?)`)),
        timeoutMs,
      )
    })
    await Promise.race([done, expired])
  } catch (err) {
    return { html: `<div class="dataview-error">DataviewJS error: ${escapeHtml(String(err))}</div>`, css: '' }
  } finally {
    clearTimeout(timer)
  }
  // O `href` de `a.internal-link` é reescrito na árvore do bloco (`prepareDvBlock`), não aqui: regex
  // sobre o HTML serializado do El deslocava as aspas com um valor terminado em ` href=`.
  return { html: getOutput(), css: getCss().replace(/<\/style/gi, m => '<\\' + m.slice(1)) }
}
