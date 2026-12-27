import { findKey, nfc } from '../lib/nfc'

// Filtro de um `.base` do Obsidian: só o subconjunto que o app entende (a tabela do contrato
// em docs/build-output.md, seção Bases). Leitor próprio, sem eval: o texto vem do vault. Tudo o mais é
// recusado com um motivo, e a base fica "não suportada".

/** Uma nota vista pelo filtro. `path` sem `.md`; `name` sem extensão; `folder` é `/` na raiz. */
export interface BaseNote {
  path: string
  name: string
  folder: string
  ext: string
  frontmatter: Record<string, unknown>
  /** A nota não pôde ser lida: o que o filtro pergunta sobre as propriedades dela é indefinido. */
  unread?: true
}

export type BaseFilter =
  | { kind: 'and' | 'or' | 'nor'; items: BaseFilter[] }
  | { kind: 'not'; item: BaseFilter }
  | { kind: 'in-folder'; folder: string }
  | { kind: 'file-eq'; field: 'ext' | 'name' | 'folder'; value: string; negate: boolean }
  | { kind: 'folder-method'; method: FolderMethod; value: string }
  | { kind: 'present'; key: string }
  | { kind: 'eq'; key: string; value: string | number | boolean; negate: boolean }
  | { kind: 'contains'; key: string; value: string }

type FolderMethod = 'startsWith' | 'endsWith' | 'contains'

export type ParsedFilter = { ok: true; filter: BaseFilter } | { ok: false; reason: string }

// ---------------------------------------------------------------------------
// Leitura do texto em tokens

type Token =
  | { t: 'str'; v: string }
  | { t: 'num'; v: number }
  | { t: 'id'; v: string }
  | { t: 'op'; v: string }

class FilterError extends Error {}

const IDENT_START = /[\p{L}_$]/u
const IDENT_PART = /[\p{L}\p{M}\p{N}_$]/u
const DIGIT = /[0-9]/
const ESCAPES = new Map([['\\', '\\'], ['"', '"'], ["'", "'"], ['n', '\n'], ['t', '\t'], ['r', '\r']])
// Pontuação que o filtro usa e operadores que ele reconhece só para recusar com o nome certo.
const OPS = ['==', '!=', '>=', '<=', '&&', '||', '(', ')', '[', ']', '.', ',', '!', '>', '<', '+', '-', '*', '/', '%', '=']

// Lê um texto entre aspas a partir de `i` (a aspa de abertura). Devolve o texto e o índice
// depois da aspa de fechamento; null quando a string não fecha ou tem escape desconhecido.
function readString(src: string, i: number): { value: string; end: number } | { error: string } {
  const quote = src[i]
  let out = ''
  let j = i + 1
  while (j < src.length) {
    const c = src[j]
    if (c === quote) return { value: out, end: j + 1 }
    if (c === '\\') {
      const e = src[j + 1]
      const mapped = e === undefined ? undefined : ESCAPES.get(e)
      if (mapped === undefined) return { error: `escape não entendido: \\${e ?? ''}` }
      out += mapped
      j += 2
      continue
    }
    out += c
    j++
  }
  return { error: 'texto entre aspas sem fechamento' }
}

function readNumber(src: string, i: number): { value: number; end: number } {
  let j = i
  while (j < src.length && DIGIT.test(src[j])) j++
  if (src[j] === '.' && j + 1 < src.length && DIGIT.test(src[j + 1])) {
    j++
    while (j < src.length && DIGIT.test(src[j])) j++
  }
  return { value: Number(src.slice(i, j)), end: j }
}

function readIdent(src: string, i: number): { value: string; end: number } {
  let j = i
  while (j < src.length) {
    const cp = src.codePointAt(j)!
    const ch = String.fromCodePoint(cp)
    if (!IDENT_PART.test(ch)) break
    j += ch.length
  }
  return { value: src.slice(i, j), end: j }
}

// `strict`: um caractere ou string inválidos lançam FilterError. Sem `strict` (extração frouxa
// de chaves), o caractere estranho é pulado e uma string quebrada encerra a leitura.
function tokenize(src: string, strict: boolean): Token[] {
  const out: Token[] = []
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      i++
      continue
    }
    if (c === '"' || c === "'") {
      const s = readString(src, i)
      if ('error' in s) {
        if (strict) throw new FilterError(s.error)
        return out
      }
      out.push({ t: 'str', v: s.value })
      i = s.end
      continue
    }
    if (DIGIT.test(c)) {
      const n = readNumber(src, i)
      out.push({ t: 'num', v: n.value })
      i = n.end
      continue
    }
    const cp = String.fromCodePoint(src.codePointAt(i)!)
    if (IDENT_START.test(cp)) {
      const id = readIdent(src, i)
      out.push({ t: 'id', v: id.value })
      i = id.end
      continue
    }
    const op = OPS.find(o => src.startsWith(o, i))
    if (op !== undefined) {
      out.push({ t: 'op', v: op })
      i += op.length
      continue
    }
    if (strict) throw new FilterError(`caractere não entendido: ${cp}`)
    i += cp.length
  }
  return out
}

// ---------------------------------------------------------------------------
// Leitura de uma expressão

const UNSUPPORTED_OPS = new Set(['>=', '<=', '&&', '||', '>', '<', '+', '-', '*', '/', '%', '=', ','])

// Aninhamento máximo (de `!`, parênteses e and/or/not): a leitura e a avaliação são
// recursivas, e um `.base` fundo demais não pode estourar a pilha do build.
export const MAX_FILTER_DEPTH = 64

function tooDeep(): never {
  throw new FilterError(`aninhamento maior que ${MAX_FILTER_DEPTH}`)
}

function tokenText(tok: Token | undefined): string {
  if (tok === undefined) return 'fim da expressão'
  if (tok.t === 'str') return JSON.stringify(tok.v)
  return String(tok.v)
}

class Parser {
  private i = 0
  constructor(private readonly toks: Token[]) {}

  private peek(offset = 0): Token | undefined {
    return this.toks[this.i + offset]
  }

  private isOp(v: string, offset = 0): boolean {
    const t = this.peek(offset)
    return t !== undefined && t.t === 'op' && t.v === v
  }

  private take(): Token | undefined {
    return this.toks[this.i++]
  }

  private fail(tok: Token | undefined): never {
    if (tok !== undefined && tok.t === 'op' && UNSUPPORTED_OPS.has(tok.v)) {
      throw new FilterError(`operador não entendido: ${tok.v}`)
    }
    throw new FilterError(`não entendido: ${tokenText(tok)}`)
  }

  private expectOp(v: string): void {
    const t = this.take()
    if (t === undefined || t.t !== 'op' || t.v !== v) this.fail(t)
  }

  private expectString(what: string): string {
    const t = this.take()
    if (t === undefined || t.t !== 'str') throw new FilterError(`${what} espera um texto entre aspas`)
    return t.v
  }

  // Um argumento de texto entre parênteses: `("X")`.
  private stringArg(what: string): string {
    this.expectOp('(')
    const v = this.expectString(what)
    this.expectOp(')')
    return v
  }

  parseAll(): BaseFilter {
    if (this.toks.length === 0) throw new FilterError('expressão vazia')
    const f = this.unary()
    if (this.i < this.toks.length) this.fail(this.peek())
    return f
  }

  private unary(depth = 0): BaseFilter {
    if (depth > MAX_FILTER_DEPTH) tooDeep()
    if (this.isOp('!')) {
      this.take()
      if (this.isOp('!') || this.isOp('(')) return { kind: 'not', item: this.unary(depth + 1) }
      // No Obsidian o `!` liga antes do `==`: `!status == "done"` é `(!status) == "done"`, que
      // não é a negação da comparação. Sem parênteses, não adivinha.
      const item = this.comparison()
      if (item.kind === 'eq' || item.kind === 'file-eq') {
        throw new FilterError('! antes de uma comparação sem parênteses não é entendido')
      }
      return { kind: 'not', item }
    }
    if (this.isOp('(')) {
      this.take()
      const inner = this.unary(depth + 1)
      this.expectOp(')')
      return inner
    }
    return this.comparison()
  }

  private comparison(): BaseFilter {
    const t = this.take()
    if (t === undefined || t.t !== 'id') {
      if (t !== undefined && (t.t === 'str' || t.t === 'num')) {
        throw new FilterError(`o lado esquerdo não pode ser um valor: ${tokenText(t)}`)
      }
      this.fail(t)
    }
    switch (t.v) {
      case 'file':
        return this.fileExpr()
      case 'note':
        return this.keyExpr(this.noteKey())
      case 'formula':
      case 'this':
        throw new FilterError(`${t.v} não é entendido`)
      case 'true':
      case 'false':
      case 'null':
        throw new FilterError(`o lado esquerdo não pode ser um valor: ${t.v}`)
      default:
        if (this.isOp('(')) throw new FilterError(`função não entendida: ${t.v}`)
        return this.keyExpr(t.v)
    }
  }

  // Depois de `note`: `.chave` ou `["chave"]`.
  private noteKey(): string {
    const t = this.take()
    if (t !== undefined && t.t === 'op' && t.v === '.') {
      const id = this.take()
      if (id === undefined || id.t !== 'id') this.fail(id)
      return id.v
    }
    if (t !== undefined && t.t === 'op' && t.v === '[') {
      const key = this.expectString('note[...]')
      this.expectOp(']')
      return key
    }
    throw new FilterError('note sozinho não é entendido')
  }

  private fileExpr(): BaseFilter {
    if (!this.isOp('.')) throw new FilterError('file sozinho não é entendido')
    this.take()
    const prop = this.take()
    if (prop === undefined || prop.t !== 'id') this.fail(prop)
    const name = prop.v
    if (name === 'inFolder' && this.isOp('(')) {
      return { kind: 'in-folder', folder: this.stringArg('file.inFolder') }
    }
    if (name === 'ext' || name === 'name' || name === 'folder') {
      if (name === 'folder' && this.isOp('.')) {
        this.take()
        const m = this.take()
        if (m === undefined || m.t !== 'id') this.fail(m)
        if (m.v !== 'startsWith' && m.v !== 'endsWith' && m.v !== 'contains') {
          throw new FilterError(`método não entendido: file.folder.${m.v}`)
        }
        return { kind: 'folder-method', method: m.v, value: this.stringArg(`file.folder.${m.v}`) }
      }
      const negate = this.eqOperator(`file.${name}`)
      return { kind: 'file-eq', field: name, value: this.expectString(`file.${name}`), negate }
    }
    throw new FilterError(`método não entendido: file.${name}`)
  }

  // `==` ou `!=` logo adiante; devolve se é negação.
  private eqOperator(what: string): boolean {
    const op = this.take()
    if (op !== undefined && op.t === 'op' && (op.v === '==' || op.v === '!=')) return op.v === '!='
    if (op === undefined) throw new FilterError(`${what} sozinho não é entendido`)
    this.fail(op)
  }

  private keyExpr(key: string): BaseFilter {
    if (this.isOp('.')) {
      this.take()
      const m = this.take()
      if (m === undefined || m.t !== 'id') this.fail(m)
      if (m.v !== 'contains' || !this.isOp('(')) throw new FilterError(`método não entendido: ${key}.${m.v}`)
      this.take()
      const arg = this.take()
      if (arg === undefined || arg.t !== 'str') throw new FilterError(`${key}.contains espera um texto entre aspas`)
      this.expectOp(')')
      return { kind: 'contains', key, value: arg.v }
    }
    if (this.isOp('==') || this.isOp('!=')) {
      const negate = this.take()!.v === '!='
      return { kind: 'eq', key, value: this.literal(), negate }
    }
    return { kind: 'present', key }
  }

  private literal(): string | number | boolean {
    const t = this.take()
    if (t === undefined) throw new FilterError('falta o valor da comparação')
    if (t.t === 'str' || t.t === 'num') return t.v
    if (t.t === 'id' && (t.v === 'true' || t.v === 'false')) return t.v === 'true'
    if (t.t === 'op' && t.v === '-') {
      const n = this.take()
      if (n !== undefined && n.t === 'num') return -n.v
    }
    if (t.t === 'id' && t.v === 'null') throw new FilterError('comparação com null não é entendida')
    throw new FilterError(`valor não entendido: ${tokenText(t)}`)
  }
}

function parseExpression(src: string): BaseFilter {
  return new Parser(tokenize(src, true)).parseAll()
}

const LOGIC_KEYS = new Map<string, 'and' | 'or' | 'nor'>([['and', 'and'], ['or', 'or'], ['not', 'nor']])

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === 'object' && !Array.isArray(x) && !(x instanceof Date)
}

function parseNode(raw: unknown, depth: number): BaseFilter {
  if (depth > MAX_FILTER_DEPTH) tooDeep()
  if (typeof raw === 'string') return parseExpression(raw)
  if (isPlainObject(raw)) {
    const keys = Object.keys(raw)
    if (keys.length !== 1) {
      throw new FilterError(`o filtro deve ter uma chave só (and, or ou not), tem ${keys.length}: ${keys.join(', ')}`)
    }
    const [name] = keys
    const kind = LOGIC_KEYS.get(name)
    if (kind === undefined) throw new FilterError(`chave de filtro não entendida: ${name}`)
    const list = Object.getOwnPropertyDescriptor(raw, name)?.value
    if (!Array.isArray(list) || list.length === 0) throw new FilterError(`${name} espera uma lista não vazia`)
    return { kind, items: list.map(item => parseNode(item, depth + 1)) }
  }
  throw new FilterError('filtro de forma não entendida')
}

/** Lê o filtro global de um `.base` (o valor de `filters`, já lido do YAML). */
export function parseBaseFilter(raw: unknown): ParsedFilter {
  if (raw === undefined || raw === null) return { ok: false, reason: 'sem filtro global' }
  try {
    return { ok: true, filter: parseNode(raw, 0) }
  } catch (e) {
    if (e instanceof FilterError) return { ok: false, reason: e.message }
    throw e
  }
}

// ---------------------------------------------------------------------------
// Avaliação, em três valores: true, false e null (indefinido)

/** O valor de uma chave na nota, pela regra do `findKey`. */
export function lookup(note: BaseNote, key: string): unknown {
  // Atalho da chave exata, com a mesma regra do `Object.keys` (própria e enumerável): o
  // `length` de um frontmatter que não é mapa não vira chave.
  if (Object.prototype.propertyIsEnumerable.call(note.frontmatter, key)) return note.frontmatter[key]
  const found = findKey(Object.keys(note.frontmatter), key)
  return found === undefined ? undefined : note.frontmatter[found]
}

// Valor "vazio" para a presença: ausente, null, "", [], false e 0.
function isPresent(v: unknown): boolean {
  if (v === undefined || v === null || v === false || v === '' || v === 0) return false
  if (Array.isArray(v)) return v.length > 0
  return true
}

function trimSlashes(s: string): string {
  let a = 0
  let b = s.length
  while (a < b && s[a] === '/') a++
  while (b > a && s[b - 1] === '/') b--
  return s.slice(a, b)
}

function fold(s: string): string {
  return nfc(nfc(s).toLowerCase())
}

/** A nota está na pasta ou numa subpasta, sem caixa; vazio ou `/` é o vault inteiro. */
export function inFolder(note: BaseNote, folder: string): boolean {
  const want = fold(trimSlashes(folder))
  if (want === '') return true
  if (note.folder === '/') return false
  const have = fold(note.folder)
  return have === want || have.startsWith(want + '/')
}

function eqValue(actual: unknown, want: string | number | boolean): boolean | null {
  if (actual === undefined || actual === null) return false
  if (typeof want === 'string') return typeof actual === 'string' ? nfc(actual) === nfc(want) : null
  if (typeof actual !== typeof want) return null
  return actual === want
}

function containsValue(actual: unknown, want: string): boolean | null {
  if (actual === undefined || actual === null) return false
  if (typeof actual === 'string') return nfc(actual).includes(nfc(want))
  if (Array.isArray(actual)) return actual.some(item => typeof item === 'string' && nfc(item) === nfc(want))
  return null
}

function not3(v: boolean | null): boolean | null {
  return v === null ? null : !v
}

/** Resultado do filtro para uma nota: true, false, ou null quando indefinido. */
export function evalBaseFilter(filter: BaseFilter, note: BaseNote): boolean | null {
  switch (filter.kind) {
    case 'and': {
      let unknown = false
      for (const f of filter.items) {
        const v = evalBaseFilter(f, note)
        if (v === false) return false
        if (v === null) unknown = true
      }
      return unknown ? null : true
    }
    case 'or':
    case 'nor': {
      let unknown = false
      let any = false
      for (const f of filter.items) {
        const v = evalBaseFilter(f, note)
        if (v === true) any = true
        if (v === null) unknown = true
      }
      const or = any ? true : unknown ? null : false
      return filter.kind === 'or' ? or : not3(or)
    }
    case 'not':
      return not3(evalBaseFilter(filter.item, note))
    case 'in-folder':
      return inFolder(note, filter.folder)
    case 'file-eq': {
      const want = nfc(filter.value)
      let hit: boolean
      if (filter.field === 'name') hit = want === nfc(note.name) || want === nfc(`${note.name}.${note.ext}`)
      else hit = want === nfc(filter.field === 'ext' ? note.ext : note.folder)
      return filter.negate ? !hit : hit
    }
    case 'folder-method': {
      const folder = nfc(note.folder)
      const want = nfc(filter.value)
      if (filter.method === 'startsWith') return folder.startsWith(want)
      if (filter.method === 'endsWith') return folder.endsWith(want)
      return folder.includes(want)
    }
    case 'present':
      return note.unread ? null : isPresent(lookup(note, filter.key))
    case 'eq': {
      if (note.unread) return null
      const v = eqValue(lookup(note, filter.key), filter.value)
      return filter.negate ? not3(v) : v
    }
    case 'contains':
      return note.unread ? null : containsValue(lookup(note, filter.key), filter.value)
  }
}

/** As chaves de propriedade que o filtro lê, uma vez cada, na ordem em que aparecem. */
export function filterKeys(filter: BaseFilter): string[] {
  const out = new Set<string>()
  const walk = (f: BaseFilter) => {
    switch (f.kind) {
      case 'and':
      case 'or':
      case 'nor':
        f.items.forEach(walk)
        return
      case 'not':
        walk(f.item)
        return
      case 'present':
      case 'eq':
      case 'contains':
        out.add(f.key)
        return
      default:
        return
    }
  }
  walk(filter)
  return [...out]
}

// ---------------------------------------------------------------------------
// Extração frouxa de chaves (fórmulas e filtros de visão, que o app não avalia)

const NOT_KEYS = new Set(['file', 'formula', 'this', 'note', 'true', 'false', 'null'])

// `out` é um Set (ordem de inserção): um texto grande com muitos nomes não fica quadrático.
function keysOfText(src: string, out: Set<string>): void {
  const toks = tokenize(src, false)
  const add = (k: string) => out.add(k)
  const isOp = (t: Token | undefined, v: string) => t !== undefined && t.t === 'op' && t.v === v
  const isId = (t: Token | undefined, v: string) => t !== undefined && t.t === 'id' && t.v === v
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]
    if (t.t !== 'id') continue
    if (t.v === 'note' && isOp(toks[i + 1], '[')) {
      const s = toks[i + 2]
      if (s !== undefined && s.t === 'str' && isOp(toks[i + 3], ']')) add(s.v)
      continue
    }
    if (isOp(toks[i - 1], '.')) {
      if (isId(toks[i - 2], 'note')) add(t.v)
      continue
    }
    if (isOp(toks[i + 1], '(')) continue
    if (NOT_KEYS.has(t.v)) continue
    add(t.v)
  }
}

/**
 * As chaves que um texto de fórmula ou de filtro parece ler: `note.X`, `note["X"]` e nomes
 * soltos que não são membro (depois de `.`) nem função (antes de `(`). Percorre listas e
 * objetos. É uma aproximação para proteger chaves; nunca lança.
 */
export function looseKeys(raw: unknown): string[] {
  const out = new Set<string>()
  // Um alias do YAML dá o mesmo objeto em vários lugares (e, recursivo, um objeto circular).
  // Cada objeto é visitado uma vez só: sem isso, `x: &x [*x, *x]` dobrava a caminhada a cada nível.
  const seen = new Set<object>()
  const walk = (x: unknown, depth: number) => {
    if (depth > 100) return
    if (typeof x === 'string') { keysOfText(x, out); return }
    if (x === null || typeof x !== 'object' || seen.has(x)) return
    seen.add(x)
    if (Array.isArray(x)) x.forEach(y => walk(y, depth + 1))
    else if (isPlainObject(x)) Object.values(x).forEach(y => walk(y, depth + 1))
  }
  walk(raw, 0)
  return [...out]
}
