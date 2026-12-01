import {
  isAlias,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
  visit,
  type Alias,
  type Document,
  type Node,
  type Pair,
  type Scalar,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml'
import { filterKeys, looseKeys, parseBaseFilter } from '@/builder/base-filter'
import { foldKey, nfc } from '@/lib/nfc'

// Edição de um `.base` do Obsidian quando uma propriedade de nota muda de nome ou sai: as
// citações dela nas colunas, na ordenação, no agrupamento, na imagem e nos tamanhos e resumos
// das visões. Filtros e fórmulas nunca mudam (o app só os lê). Puro: recebe e devolve o texto.
//
// Uma citação de X é um escalar de texto que é, inteiro, `X` (nome solto), `note.X`,
// `note["X"]` ou `note['X']`, comparado com `foldKey` (NFC, sem caixa). Só nos lugares de
// `collectHits`; nunca em `filters`, `formulas`, `name` nem outros campos.
//
// O texto devolvido muda só onde precisa: os escalares trocados (renomear) ou as linhas dos
// itens que saem (remover), por remendo sobre os `range` do `parseDocument`. Quando a remoção
// não dá por linhas (flow, item que divide linha, coleção que ficaria vazia), o arquivo é
// escrito de novo pela API de Document do `yaml`. Toda saída é relida e conferida antes de
// voltar; o que não confere vira `{ ok: false }`.

export interface BaseKeyUses {
  filter: boolean
  viewFilter: boolean
  formula: boolean
  view: boolean
}

export type BaseEditResult = { ok: true; text: string } | { ok: false }

const BOM = '\uFEFF'
const IDENT = /^[\p{L}_][\p{L}\p{N}_]*$/u
// Prefixos que tiram um texto do nome solto: são outra coisa (ou `note.X`, lido à parte).
const NOT_BARE = ['file.', 'formula.', 'this.', 'note.']
// Caracteres que nenhum escalar simples nem entre aspas simples representa numa linha só.
const NON_PRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]/

const FAIL: BaseEditResult = { ok: false }

// ─── Leitura ──────────────────────────────────────────────────────────────────

type Read =
  | { kind: 'bad' }
  | { kind: 'empty' }
  | { kind: 'map'; bom: string; src: string; doc: Document.Parsed; top: YAMLMap; data: unknown }

// Como o build lê um `.base` (`builder/bases.ts`): sem BOM, `parseDocument`, nenhum erro, e um
// `toJS` que não lança (alias demais lança). Os `range` dos nós ficam relativos ao texto sem
// BOM. Um alias recursivo (`&r [*r, *r]`) também conta como ilegível: o conteúdo vira cíclico,
// e o `looseKeys` e o `parseBaseFilter` descem nele sem fim.
function readText(text: string): Read {
  const bom = text.startsWith(BOM) ? BOM : ''
  const src = text.slice(bom.length)
  try {
    const doc = parseDocument(src)
    if (doc.errors.length > 0) return { kind: 'bad' }
    const top = doc.contents
    if (top === null || (isScalar(top) && top.value === null)) return { kind: 'empty' }
    if (!isMap(top)) return { kind: 'bad' }
    const data = toData(doc)
    if (hasCycle(data)) return { kind: 'bad' }
    return { kind: 'map', bom, src, doc, top, data }
  } catch {
    return { kind: 'bad' }
  }
}

// Algum objeto do conteúdo contém a si mesmo. Cada objeto é percorrido uma vez só, então um
// conteúdo com muitos alias (compartilhado, sem ciclo) não fica exponencial.
function hasCycle(root: unknown): boolean {
  const open = new Set<object>()
  const done = new Set<object>()
  const walk = (x: unknown): boolean => {
    if (x === null || typeof x !== 'object') return false
    if (open.has(x)) return true
    if (done.has(x)) return false
    open.add(x)
    const children: unknown[] =
      x instanceof Map ? [...x.keys(), ...x.values()] : x instanceof Set ? [...x] : Array.isArray(x) ? x : Object.values(x)
    for (const c of children) if (walk(c)) return true
    open.delete(x)
    done.add(x)
    return false
  }
  return walk(root)
}

// ─── Citações ─────────────────────────────────────────────────────────────────

type Form = 'bare' | 'dot' | 'dq' | 'sq'

interface Ref {
  form: Form
  /** O nome citado, como está no arquivo. */
  name: string
}

const QUOTE_ESCAPES = new Map([
  ['"', '"'],
  ["'", "'"],
  ['\\', '\\'],
  ['/', '/'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
])

// Texto entre aspas a partir de `i` (a aspa de abertura), com os escapes do JSON e `\'`.
// Devolve o texto e o índice depois da aspa de fechamento; null quando não fecha ou tem
// escape desconhecido.
function readQuoted(src: string, i: number): { value: string; end: number } | null {
  const quote = src[i]
  let out = ''
  let j = i + 1
  while (j < src.length) {
    const c = src[j]
    if (c === quote) return { value: out, end: j + 1 }
    if (c === '\\') {
      const e = src[j + 1]
      if (e === 'u') {
        const hex = src.slice(j + 2, j + 6)
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null
        out += String.fromCharCode(parseInt(hex, 16))
        j += 6
        continue
      }
      const mapped = e === undefined ? undefined : QUOTE_ESCAPES.get(e)
      if (mapped === undefined) return null
      out += mapped
      j += 2
      continue
    }
    out += c
    j++
  }
  return null
}

function readRef(value: unknown): Ref | null {
  if (typeof value !== 'string' || value === '') return null
  if (value.startsWith('note.')) {
    const name = value.slice(5)
    return name === '' ? null : { form: 'dot', name }
  }
  if (value.startsWith('note[') && value.endsWith(']') && (value[5] === '"' || value[5] === "'")) {
    const q = readQuoted(value, 5)
    if (q !== null && q.end === value.length - 1) {
      return q.value === '' ? null : { form: value[5] === '"' ? 'dq' : 'sq', name: q.value }
    }
  }
  if (NOT_BARE.some(p => value.startsWith(p))) return null
  return { form: 'bare', name: value }
}

const citesKey = (ref: Ref, key: string) => foldKey(ref.name) === foldKey(key)

// O texto da citação de `to` na mesma forma da original, quando a forma comporta o nome.
function refText(form: Form, to: string): string {
  const dq = `note[${JSON.stringify(to)}]`
  switch (form) {
    case 'bare':
      return IDENT.test(to) ? to : dq
    case 'dot':
      return IDENT.test(to) ? `note.${to}` : dq
    case 'dq':
      return dq
    case 'sq':
      return /['\\]/.test(to) || NON_PRINTABLE.test(to) ? dq : `note['${to}']`
  }
}

// ─── Os lugares ───────────────────────────────────────────────────────────────

type Place = 'properties' | 'order' | 'sort' | 'groupBy' | 'image' | 'columnSize' | 'summaries'

interface Hit {
  place: Place
  ref: Ref
  /** O escalar com o texto da citação (o próprio nó, ou o alvo do alias). */
  scalar: Scalar
  /** O escalar está no lugar, sem alias no caminho: dá para remendá-lo ali. */
  direct: boolean
  /** O escalar é chave de mapa. */
  key: boolean
  /** A coleção imediata do escalar é flow. */
  flow: boolean
  /** O que sai na remoção: o item (par ou nó) e a coleção dele. */
  coll: YAMLMap | YAMLSeq
  item: Pair | Node
  /** A coleção foi alcançada sem alias no caminho. */
  collDirect: boolean
  /** Só em `properties`: o valor do par (para o `displayName`). */
  value?: unknown
}

// O nó atrás de um alias. `alias` diz se passou por um.
function deref(doc: Document.Parsed, node: unknown): { node: unknown; alias: boolean } {
  if (isAlias(node)) {
    try {
      return { node: (node as Alias).resolve(doc), alias: true }
    } catch {
      return { node: undefined, alias: true }
    }
  }
  return { node, alias: false }
}

// O par de `map` cuja chave é o escalar `name`. Sem índice em objeto: `__proto__` é chave.
function pairOf(map: YAMLMap, name: string): Pair | undefined {
  return map.items.find(p => isScalar(p.key) && p.key.value === name)
}

// Todas as citações de propriedade de nota nos lugares, com alias resolvido. O mesmo escalar
// alcançado por dois caminhos aparece duas vezes; quem usa deduplica.
function collectHits(doc: Document.Parsed, top: YAMLMap): Hit[] {
  const hits: Hit[] = []
  const add = (
    place: Place,
    coll: YAMLMap | YAMLSeq,
    collDirect: boolean,
    item: Pair | Node,
    textNode: unknown,
    opts: { key: boolean; flow: boolean; pathDirect: boolean; value?: unknown },
  ) => {
    const r = deref(doc, textNode)
    if (!isScalar(r.node)) return
    const ref = readRef(r.node.value)
    if (ref === null) return
    hits.push({
      place,
      ref,
      scalar: r.node,
      direct: opts.pathDirect && !r.alias,
      key: opts.key,
      flow: opts.flow,
      coll,
      item,
      collDirect,
      ...(opts.value === undefined ? {} : { value: opts.value }),
    })
  }

  const propsPair = pairOf(top, 'properties')
  if (propsPair) {
    const props = deref(doc, propsPair.value)
    if (isMap(props.node)) {
      const map = props.node
      const direct = !props.alias
      for (const p of map.items) {
        add('properties', map, direct, p, p.key, { key: true, flow: !!map.flow, pathDirect: direct, value: p.value })
      }
    }
  }

  const viewsPair = pairOf(top, 'views')
  if (!viewsPair) return hits
  const views = deref(doc, viewsPair.value)
  if (!isSeq(views.node)) return hits
  for (const v of views.node.items) {
    const view = deref(doc, v)
    if (!isMap(view.node)) continue
    const vm = view.node
    const vDirect = !views.alias && !view.alias

    const order = pairOf(vm, 'order')
    if (order) {
      const seq = deref(doc, order.value)
      if (isSeq(seq.node)) {
        const d = vDirect && !seq.alias
        for (const n of seq.node.items) {
          if (isNode(n)) add('order', seq.node, d, n, n, { key: false, flow: !!seq.node.flow, pathDirect: d })
        }
      }
    }

    const sort = pairOf(vm, 'sort')
    if (sort) {
      const seq = deref(doc, sort.value)
      if (isSeq(seq.node)) {
        const d = vDirect && !seq.alias
        for (const n of seq.node.items) {
          if (!isNode(n)) continue
          const m = deref(doc, n)
          if (!isMap(m.node)) continue
          const prop = pairOf(m.node, 'property')
          if (prop) add('sort', seq.node, d, n, prop.value, { key: false, flow: !!m.node.flow, pathDirect: d && !m.alias })
        }
      }
    }

    const groupBy = pairOf(vm, 'groupBy')
    if (groupBy) {
      const g = deref(doc, groupBy.value)
      if (isScalar(g.node)) {
        add('groupBy', vm, vDirect, groupBy, groupBy.value, { key: false, flow: !!vm.flow, pathDirect: vDirect })
      } else if (isMap(g.node)) {
        const prop = pairOf(g.node, 'property')
        if (prop) {
          add('groupBy', vm, vDirect, groupBy, prop.value, { key: false, flow: !!g.node.flow, pathDirect: vDirect && !g.alias })
        }
      }
    }

    const image = pairOf(vm, 'image')
    if (image) add('image', vm, vDirect, image, image.value, { key: false, flow: !!vm.flow, pathDirect: vDirect })

    for (const place of ['columnSize', 'summaries'] as const) {
      const pair = pairOf(vm, place)
      if (!pair) continue
      const m = deref(doc, pair.value)
      if (!isMap(m.node)) continue
      const d = vDirect && !m.alias
      for (const p of m.node.items) add(place, m.node, d, p, p.key, { key: true, flow: !!m.node.flow, pathDirect: d })
    }
  }
  return hits
}

// ─── Conferência ──────────────────────────────────────────────────────────────

const isPlainObject = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && Object.getPrototypeOf(x) === Object.prototype

// Igualdade profunda com ordem: Map e objeto comparam as chaves na ordem em que estão. Um par
// já em comparação conta como igual, então estruturas cíclicas (alias recursivo) terminam.
function deepEqual(a: unknown, b: unknown, seen = new Map<object, Set<object>>()): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  const pairs = seen.get(a)
  if (pairs?.has(b)) return true
  if (pairs) pairs.add(b)
  else seen.set(a, new Set([b]))
  if (a instanceof Map || a instanceof Set) {
    if (a.constructor !== b.constructor) return false
    const ea = [...(a as Map<unknown, unknown>).entries()]
    const eb = [...(b as Map<unknown, unknown>).entries()]
    return ea.length === eb.length && ea.every(([k, v], i) => deepEqual(k, eb[i][0], seen) && deepEqual(v, eb[i][1], seen))
  }
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i], seen))
  }
  if (a instanceof Date) return b instanceof Date && a.getTime() === b.getTime()
  if (a instanceof Uint8Array) {
    return b instanceof Uint8Array && a.length === b.length && a.every((x, i) => x === b[i])
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && deepEqual(a[k], b[k], seen))
  }
  return false
}

// Tudo em `Map` (chaves com o tipo do YAML, na ordem do arquivo). Lança em alias demais.
const toData = (doc: Document.Parsed): unknown => doc.toJS({ mapAsMap: true })

const getIn = (m: unknown, k: string): unknown => (m instanceof Map ? m.get(k) : undefined)

// O que nunca pode mudar: o filtro global, o filtro de cada visão e as fórmulas.
function protectedParts(data: unknown): unknown {
  const views = getIn(data, 'views')
  return [getIn(data, 'filters'), Array.isArray(views) ? views.map(v => getIn(v, 'filters')) : null, getIn(data, 'formulas')]
}

interface Expect {
  /** O conteúdo inteiro que a saída tem de dar (a operação aplicada no Document). */
  data: unknown
  /** `protectedParts` do original. */
  guard: unknown
  /** Recebe as citações de propriedade da saída; false recusa. */
  refsOk: (hits: Hit[]) => boolean
}

// Relê a saída e confere: YAML sem erro, topo mapa, conteúdo igual ao esperado, filtros e
// fórmulas iguais aos do original, e as citações que sobraram.
function verify(out: string, want: Expect): Read | null {
  const read = readText(out)
  if (read.kind !== 'map') return null
  try {
    const data = toData(read.doc)
    if (!deepEqual(data, want.data)) return null
    if (!deepEqual(protectedParts(data), want.guard)) return null
    if (!want.refsOk(collectHits(read.doc, read.top))) return null
    return read
  } catch {
    return null
  }
}

// ─── Remendo de texto ─────────────────────────────────────────────────────────

interface Patch {
  start: number
  end: number
  text: string
}

// Aplica remendos que não se sobrepõem; null quando se sobrepõem.
function applyPatches(src: string, patches: Patch[]): string | null {
  const sorted = [...patches].sort((a, b) => a.start - b.start)
  let out = ''
  let at = 0
  for (const p of sorted) {
    if (p.start < at) return null
    out += src.slice(at, p.start) + p.text
    at = p.end
  }
  return out + src.slice(at)
}

// O mesmo critério do `yamlString` de `lib/frontmatter-edit.ts`: texto JSON, que o YAML lê
// entre aspas duplas, com DEL, C1, U+2028, U+2029 e U+FEFF também escapados.
function doubleQuoted(s: string): string {
  let out = ''
  for (const ch of JSON.stringify(s)) {
    const code = ch.charCodeAt(0)
    const escape = (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || code === 0xfeff
    out += escape ? `\\u${code.toString(16).padStart(4, '0')}` : ch
  }
  return out
}

// `v` serve de escalar simples ali: começa sem indicador, não tem `: ` nem ` #`, em flow não
// tem pontuação de flow, e sozinho o YAML o lê como o mesmo texto (não `true`, `12`, `null`).
function plainOk(v: string, flow: boolean, key: boolean): boolean {
  if (v === '' || v !== v.trim() || NON_PRINTABLE.test(v)) return false
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(v)) return false
  if (v.includes(': ') || v.includes(' #') || v.endsWith(':')) return false
  if (flow && /[,[\]{}:]/.test(v)) return false
  if (key && (v === '<<' || v.length > 1000)) return false
  try {
    const d = parseDocument(v)
    return d.errors.length === 0 && isScalar(d.contents) && d.contents.type === 'PLAIN' && d.contents.value === v
  } catch {
    return false
  }
}

// O texto YAML do escalar novo, no estilo do original quando dá. null num escalar em bloco.
function scalarSource(orig: Scalar, v: string, flow: boolean, key: boolean, allowPlain: boolean): string | null {
  switch (orig.type) {
    case 'PLAIN':
      return allowPlain && plainOk(v, flow, key) ? v : doubleQuoted(v)
    case 'QUOTE_SINGLE':
      return NON_PRINTABLE.test(v) ? doubleQuoted(v) : `'${v.replace(/'/g, "''")}'`
    case 'QUOTE_DOUBLE':
      return doubleQuoted(v)
    default:
      return null
  }
}

function restore(read: Extract<Read, { kind: 'map' }>, out: string): string {
  return read.bom + out
}

// ─── renameBaseKey ────────────────────────────────────────────────────────────

interface RenamePatch {
  scalar: Scalar
  value: string
  flow: boolean
  key: boolean
}

/**
 * Troca as citações da propriedade de nota `from` por `to` nos lugares das visões e em
 * `properties`, mantendo a forma de cada citação (`X`, `note.X`, `note["X"]`, `note['X']`).
 * Um `displayName` igual (NFC) ao nome velho passa a `to`. Só os escalares trocados mudam no
 * texto; `{ ok: false }` quando o arquivo é ilegível ou a saída não confere.
 */
export function renameBaseKey(text: string, from: string, to: string): BaseEditResult {
  const read = readText(text)
  if (read.kind === 'bad') return FAIL
  if (read.kind === 'empty' || from === to) return { ok: true, text }
  const { doc, top, src } = read
  try {
    const all = collectHits(doc, top)
    const hits = all.filter(h => citesKey(h.ref, from))
    if (hits.length === 0) return { ok: true, text }
    if (to === '') return FAIL

    // Colisão: numa coleção que tem a chave renomeada (os itens de `order` e `sort`, as entradas
    // de `properties`, `columnSize` e `summaries`), a citação que já havia do nome novo sai: ficou
    // órfã (nenhuma nota a tem) e a renomeada ganha. Sem isso sobraria item repetido, ou chave
    // repetida, que o YAML recusa. Duas citações da própria renomeada já estavam ali e ficam.
    const removals = new Map<YAMLMap | YAMLSeq, Set<Pair | Node>>()
    const withFrom = new Set(hits.filter(h => h.collDirect && h.place !== 'groupBy' && h.place !== 'image').map(h => h.coll))
    for (const h of all) {
      if (!withFrom.has(h.coll) || !h.collDirect || citesKey(h.ref, from) || !citesKey(h.ref, to)) continue
      const set = removals.get(h.coll)
      if (set) set.add(h.item)
      else removals.set(h.coll, new Set([h.item]))
    }
    const removed = (h: Hit) => removals.get(h.coll)?.has(h.item) === true

    const patches = new Map<Scalar, RenamePatch>()
    const put = (p: RenamePatch) => {
      if (p.value !== p.scalar.value && !patches.has(p.scalar)) patches.set(p.scalar, p)
    }
    for (const h of hits) {
      if (!h.direct || removed(h)) continue // por alias: só a conferência das sobras decide
      put({ scalar: h.scalar, value: refText(h.ref.form, to), flow: h.flow, key: h.key })
      if (h.place !== 'properties' || !isMap(h.value)) continue
      const dn = pairOf(h.value, 'displayName')
      if (!dn || !isScalar(dn.value) || typeof dn.value.value !== 'string') continue
      const shown = nfc(dn.value.value)
      if (shown === nfc(from) || shown === nfc(h.ref.name)) {
        put({ scalar: dn.value, value: to, flow: !!h.value.flow, key: false })
      }
    }

    const guard = protectedParts(read.data)
    const lines = removals.size === 0 ? [] : lineRemovals(src, removals)
    for (const [coll, items] of removals) removeFromDocument(coll, items)
    for (const p of patches.values()) p.scalar.value = p.value
    const want: Expect = {
      data: toData(doc),
      guard,
      // Sobra nenhuma: toda citação do nome velho já é exatamente o novo (só caixa).
      refsOk: hs => hs.every(h => !citesKey(h.ref, from) || h.ref.name === to),
    }

    // Primeiro com escalar simples onde o original era simples; se não conferir, tudo o que
    // muda vai entre aspas. Um item que sai e não está sozinho nas suas linhas (lista em flow):
    // o Document inteiro é escrito de novo, como na remoção.
    if (lines !== null) {
      for (const allowPlain of [true, false]) {
        const list: (Patch & { value?: string })[] = [...lines]
        for (const p of patches.values()) {
          const range = p.scalar.range
          if (!range) return FAIL
          const source = scalarSource(p.scalar, p.value, p.flow, p.key, allowPlain)
          if (source === null) return FAIL
          list.push({ start: range[0], end: range[1], text: source, value: p.value })
        }
        const out = applyPatches(src, list)
        if (out === null) return FAIL
        const again = verify(out, want)
        if (again !== null && patchedInPlace(again, list)) return { ok: true, text: restore(read, out) }
      }
    }
    if (removals.size === 0) return FAIL
    const out = rewritten(doc, src)
    return verify(out, want) !== null ? { ok: true, text: restore(read, out) } : FAIL
  } catch {
    return FAIL
  }
}

// Cada escalar remendado está na saída na posição nova, inteiro (do começo ao fim do texto
// novo) e com o valor pretendido: o texto novo, relido naquela posição, é aquele escalar.
function patchedInPlace(read: Read, list: (Patch & { value?: string })[]): boolean {
  if (read.kind !== 'map') return false
  const byStart = new Map<number, Scalar>()
  visit(read.doc, {
    Scalar(_, n) {
      if (n.range) byStart.set(n.range[0], n)
    },
  })
  let delta = 0
  for (const p of [...list].sort((a, b) => a.start - b.start)) {
    const start = p.start + delta
    delta += p.text.length - (p.end - p.start)
    if (p.value === undefined) continue // linhas apagadas: só deslocam
    const n = byStart.get(start)
    if (!n || !n.range || n.range[1] !== start + p.text.length || n.value !== p.value) return false
  }
  return true
}

// ─── removeBaseKey ────────────────────────────────────────────────────────────

// Fim do conteúdo de um item: o maior fim de valor entre os nós dele.
function contentEnd(item: unknown, depth = 0): number {
  if (depth > 200) return -1
  if (isPair(item)) return Math.max(contentEnd(item.key, depth + 1), contentEnd(item.value, depth + 1))
  if (!isNode(item)) return -1
  let end = item.range ? item.range[1] : -1
  if (isMap(item) || isSeq(item)) {
    for (const child of item.items as unknown[]) end = Math.max(end, contentEnd(child, depth + 1))
  }
  return end
}

// Remendos que apagam as linhas inteiras de cada item; null quando algum não está sozinho
// nas suas linhas em estilo bloco, ou quando a coleção ficaria vazia.
function lineRemovals(src: string, groups: Map<YAMLMap | YAMLSeq, Set<Pair | Node>>): Patch[] | null {
  const out: Patch[] = []
  for (const [coll, items] of groups) {
    if (coll.flow || items.size >= coll.items.length) return null
    for (const item of items) {
      const first = isPair(item) ? item.key : item
      if (!isNode(first) || !first.range) return null
      const start = first.range[0]
      const lineStart = src.lastIndexOf('\n', start - 1) + 1
      const prefix = src.slice(lineStart, start)
      if (!(isPair(item) ? /^ *$/ : /^ *-[ \t]+$/).test(prefix)) return null
      const end = contentEnd(item)
      if (end < start) return null
      let cut: number
      if (src[end - 1] === '\n') cut = end
      else {
        const nl = src.indexOf('\n', end)
        const rest = src.slice(end, nl === -1 ? src.length : nl)
        if (!/^[ \t]*(#.*)?\r?$/.test(rest)) return null
        cut = nl === -1 ? src.length : nl + 1
      }
      out.push({ start: lineStart, end: cut, text: '' })
    }
  }
  return out
}

const joinComments = (...cs: (string | null | undefined)[]) => {
  const list = cs.filter((c): c is string => typeof c === 'string' && c !== '')
  return list.length === 0 ? undefined : list.join('\n')
}

// Os comentários de um item que não são das linhas de dentro dele: o de cima e o do fim.
function itemComments(item: Pair | Node): string | undefined {
  if (isPair(item)) {
    const k = isNode(item.key) ? item.key : null
    const v = isNode(item.value) ? item.value : null
    return joinComments(k?.commentBefore, k?.comment, v?.comment)
  }
  return joinComments(item.commentBefore, item.comment)
}

// Tira os itens da coleção no Document. Os comentários deles passam ao item seguinte (acima
// dele), ou ao anterior, ou à própria coleção quando ela fica vazia.
function removeFromDocument(coll: YAMLMap | YAMLSeq, remove: Set<Pair | Node>): void {
  const kept: (Pair | Node)[] = []
  let pending: string | undefined
  for (const it of coll.items as (Pair | Node)[]) {
    if (remove.has(it)) {
      pending = joinComments(pending, itemComments(it))
      continue
    }
    if (pending !== undefined) {
      const target = isPair(it) ? it.key : it
      if (isNode(target)) target.commentBefore = joinComments(pending, target.commentBefore)
      else coll.comment = joinComments(coll.comment, pending)
      pending = undefined
    }
    kept.push(it)
  }
  if (pending !== undefined) {
    const last = kept.at(-1)
    const target = last === undefined ? coll : isPair(last) ? (isNode(last.value) ? last.value : last.key) : last
    if (isNode(target)) target.comment = joinComments(target.comment, pending)
    else coll.comment = joinComments(coll.comment, pending)
  }
  ;(coll.items as (Pair | Node)[]).splice(0, coll.items.length, ...kept)
}

// O Document inteiro escrito de novo, com a quebra de linha e o fim do original.
function rewritten(doc: Document.Parsed, src: string): string {
  let out = doc.toString({ lineWidth: 0 })
  if (src.includes('\r\n')) out = out.replace(/\n/g, '\r\n')
  if (!src.endsWith('\n') && out.endsWith('\n')) out = out.slice(0, out.endsWith('\r\n') ? -2 : -1)
  return out
}

/**
 * Tira da base as citações da propriedade de nota `key`: as entradas de `properties`, os
 * itens de `order`, os itens de `sort` dela, o `groupBy` e a `image` dela, e as entradas de
 * `columnSize` e `summaries`. Filtros e fórmulas ficam. `{ ok: false }` quando o arquivo é
 * ilegível ou a saída não confere.
 */
export function removeBaseKey(text: string, key: string): BaseEditResult {
  const read = readText(text)
  if (read.kind === 'bad') return FAIL
  if (read.kind === 'empty') return { ok: true, text }
  const { doc, top, src } = read
  try {
    const hits = collectHits(doc, top).filter(h => citesKey(h.ref, key))
    if (hits.length === 0) return { ok: true, text }

    // Coleção → itens que saem. Item alcançado só por alias: a coleção é de outro lugar.
    const groups = new Map<YAMLMap | YAMLSeq, Set<Pair | Node>>()
    for (const h of hits) {
      if (!h.collDirect) continue
      const set = groups.get(h.coll)
      if (set) set.add(h.item)
      else groups.set(h.coll, new Set([h.item]))
    }

    const guard = protectedParts(read.data)
    const lines = lineRemovals(src, groups)
    for (const [coll, items] of groups) removeFromDocument(coll, items)
    const want: Expect = { data: toData(doc), guard, refsOk: hs => !hs.some(h => citesKey(h.ref, key)) }

    if (lines !== null) {
      const out = applyPatches(src, lines)
      if (out !== null && verify(out, want) !== null) return { ok: true, text: restore(read, out) }
    }

    const out = rewritten(doc, src)
    if (verify(out, want) !== null) return { ok: true, text: restore(read, out) }
    return FAIL
  } catch {
    return FAIL
  }
}

// ─── baseKeyUses ──────────────────────────────────────────────────────────────

function own(obj: unknown, key: string): unknown {
  return isPlainObject(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined
}

/**
 * Onde a base usa a propriedade de nota `key` (comparada com `foldKey`): no filtro global, nos
 * filtros das visões, nas fórmulas, e nos lugares das visões e de `properties`. Arquivo
 * ilegível: tudo false.
 */
export function baseKeyUses(text: string, key: string): BaseKeyUses {
  const none: BaseKeyUses = { filter: false, viewFilter: false, formula: false, view: false }
  const read = readText(text)
  if (read.kind !== 'map') return none
  try {
    const data: unknown = read.doc.toJS()
    if (!isPlainObject(data)) return none
    const folded = foldKey(key)
    const has = (keys: string[]) => keys.some(k => foldKey(k) === folded)

    const raw = own(data, 'filters')
    const parsed = parseBaseFilter(raw)
    const views = own(data, 'views')
    const formulas = own(data, 'formulas')
    return {
      filter: has(parsed.ok ? filterKeys(parsed.filter) : looseKeys(raw)),
      viewFilter: Array.isArray(views) && has(looseKeys(views.map(v => own(v, 'filters')))),
      formula: isPlainObject(formulas) && has(looseKeys(Object.values(formulas))),
      view: collectHits(read.doc, read.top).some(h => citesKey(h.ref, key)),
    }
  } catch {
    return none
  }
}
