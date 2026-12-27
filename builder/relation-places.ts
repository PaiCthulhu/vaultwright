import { isListType } from '../lib/property-edit'
import { findKey, foldKey, nfc } from '../lib/nfc'
import { evalBaseFilter, inFolder, lookup, type BaseFilter, type BaseNote } from './base-filter'
import { valueCitesImage } from './image-value'
import type { PropertyType, RelationProblem } from './types'
import { isValidRelationFolder } from './vaultwright'
import { isPortableFolderName } from '../lib/note-name'

// Lugares para criar: em que pastas uma nota nova pode nascer para entrar no alvo de uma relação,
// com que valores preenchidos e que chaves ficam por preencher. Puro e sem `node:fs`: o build
// calcula para o menu e o servidor refaz a partir do disco, com o nome da nota, antes de gravar.

export type FillValue = string | number | boolean | string[]

export interface RelationPlace {
  /** Pasta no vault; `/` na raiz, como em `BaseNote`. */
  folder: string
  fill: { key: string; value: FillValue }[]
  /** Chaves sem valor conhecido: enquanto faltarem, a nota fica fora da base. */
  ask: string[]
}

export type PlacesResult = { places: RelationPlace[] } | { places: []; problem: 'filter-too-big' | 'no-place' }

const MAX_ALTERNATIVES = 64

// Nome da nota simulada quando ele ainda não é conhecido: não é igual ao de nenhum filtro.
const UNKNOWN_NAME = '\0'

/** Cópia do `compareText` (`plugins/properties.ts`), que puxa `node:fs`; um teste mantém as duas iguais. */
export function comparePlaceText(a: string, b: string): number {
  return a.localeCompare(b, 'pt-BR') || (a < b ? -1 : a > b ? 1 : 0)
}

// ---------------------------------------------------------------------------
// O filtro em alternativas

type FilterLeaf = Exclude<BaseFilter, { kind: 'and' | 'or' | 'nor' | 'not' }>
type KeyLeaf = Extract<FilterLeaf, { key: string }>

/** Uma condição e o resultado que ela precisa dar. */
interface Want<L extends FilterLeaf = FilterLeaf> { leaf: L; want: boolean }

type Tree = { kind: 'and' | 'or'; items: Tree[] } | ({ kind: 'leaf' } & Want)

// Empurra as negações para as folhas (De Morgan). O `!=` vira a igualdade que precisa dar falso.
function pushDown(f: BaseFilter, want: boolean): Tree {
  switch (f.kind) {
    case 'and':
      return { kind: want ? 'and' : 'or', items: f.items.map(i => pushDown(i, want)) }
    case 'or':
      return { kind: want ? 'or' : 'and', items: f.items.map(i => pushDown(i, want)) }
    case 'nor':
      return pushDown({ kind: 'or', items: f.items }, !want)
    case 'not':
      return pushDown(f.item, !want)
    case 'eq':
    case 'file-eq':
      return f.negate ? { kind: 'leaf', leaf: { ...f, negate: false }, want: !want } : { kind: 'leaf', leaf: f, want }
    default:
      return { kind: 'leaf', leaf: f, want }
  }
}

function countAlternatives(t: Tree): number {
  if (t.kind === 'leaf') return 1
  const counts = t.items.map(countAlternatives)
  return t.kind === 'or' ? counts.reduce((a, b) => a + b, 0) : counts.reduce((a, b) => a * b, 1)
}

// Só depois da conta: aqui o total já é conhecido e pequeno.
function alternativesOf(t: Tree): Want[][] {
  if (t.kind === 'leaf') return [[{ leaf: t.leaf, want: t.want }]]
  if (t.kind === 'or') return t.items.flatMap(alternativesOf)
  let out: Want[][] = [[]]
  for (const item of t.items) {
    const next = alternativesOf(item)
    out = out.flatMap(a => next.map(b => [...a, ...b]))
  }
  return out
}

// ---------------------------------------------------------------------------
// Valores

type TypeOf = (key: string) => PropertyType | undefined

/** O valor é da forma que o tipo declarado guarda. Sem tipo declarado, qualquer um é. */
function fitsType(type: PropertyType | undefined, value: FillValue): boolean {
  if (type === undefined) return true
  if (isListType(type)) return Array.isArray(value)
  if (type === 'number') return typeof value === 'number'
  if (type === 'checkbox') return typeof value === 'boolean'
  return typeof value === 'string'
}

/** Mesmo valor: textos em NFC, listas como conjunto. */
function sameValue(a: FillValue, b: FillValue): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    const [x, y] = [new Set(a.map(nfc)), new Set(b.map(nfc))]
    return x.size === y.size && [...x].every(i => y.has(i))
  }
  return typeof a === 'string' && typeof b === 'string' ? nfc(a) === nfc(b) : a === b
}

/** O valor é vazio para um lugar: falso e zero são valor. */
export function isEmptyValue(v: unknown): boolean {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)
}

/** O valor de uma nota como `fill`, ou undefined quando é vazio, composto ou não cabe no tipo. */
function noteValue(raw: unknown, type: PropertyType | undefined): FillValue | undefined {
  if (isEmptyValue(raw)) return undefined
  if (Array.isArray(raw)) {
    return raw.every(i => typeof i === 'string') && fitsType(type, raw) ? [...raw] : undefined
  }
  if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') return undefined
  if (typeof raw === 'string' && type !== undefined && isListType(type)) return [raw]
  return fitsType(type, raw) ? raw : undefined
}

/** O que uma alternativa quer de uma chave: um valor, `ask`, nada, ou `impossible`. */
type Demand = { value: FillValue } | 'ask' | 'none' | 'impossible'

function demandOf(wants: Want<KeyLeaf>[], type: PropertyType | undefined): Demand {
  const positive = wants.filter(w => w.want).map(w => w.leaf)
  if (positive.length === 0) return 'none'

  // A chave vai ter valor. Uma condição que não se aplica ao tipo dela (mesmo negada) daria
  // indefinido, e uma nota assim deixaria a base inteira sem suporte.
  for (const { leaf } of wants) {
    if (leaf.kind === 'eq' && !fitsType(type, leaf.value)) return 'impossible'
    if (leaf.kind === 'contains' && (type === 'number' || type === 'checkbox')) return 'impossible'
  }

  const holds = (value: FillValue, list: Want[]) =>
    list.every(w => evalBaseFilter(w.leaf, simulated('/', UNKNOWN_NAME, [{ key: wants[0].leaf.key, value }])) === w.want)

  const equal = positive.find(l => l.kind === 'eq')
  if (equal !== undefined) return holds(equal.value, wants) ? { value: equal.value } : 'impossible'

  const parts = positive.filter(l => l.kind === 'contains').map(l => l.value)
  if (parts.length > 0) {
    if (type !== undefined && isListType(type)) {
      const value = parts.filter((p, i) => parts.findIndex(o => nfc(o) === nfc(p)) === i)
      return holds(value, wants) ? { value } : 'impossible'
    }
    // Num texto, o pedaço mais longo serve quando traz os outros. Senão quem cria escolhe, menos
    // quando um pedaço exigido já traz um proibido (ou a chave não pode ter valor): completar o
    // texto não resolve. Contra um `!=`, resolve. Um pedaço de data não é uma data.
    const lasting = wants.filter(w => !w.want && w.leaf.kind !== 'eq')
    if (!parts.every(p => holds(p, lasting))) return 'impossible'
    const longest = parts.reduce((a, b) => (nfc(b).length > nfc(a).length ? b : a))
    return type !== 'date' && type !== 'datetime' && holds(longest, wants) ? { value: longest } : 'ask'
  }

  // Só "tem valor". Num checkbox, falso conta como vazio: só `true` serve.
  if (type === 'checkbox') return holds(true, wants) ? { value: true } : 'impossible'
  // O contrário na mesma alternativa nunca se cumpre.
  return wants.some(w => w.leaf.kind === 'present' && !w.want) ? 'impossible' : 'ask'
}

function simulated(folder: string, name: string, fill: RelationPlace['fill']): BaseNote {
  return {
    path: folder === '/' ? name : `${folder}/${name}`,
    name,
    folder,
    ext: 'md',
    frontmatter: Object.fromEntries(fill.map(f => [f.key, f.value])),
  }
}

// ---------------------------------------------------------------------------
// Pastas

/** A pasta e as de cima, da mais funda para a mais rasa, com a raiz no fim. */
export function folderChain(folder: string): string[] {
  const out: string[] = []
  for (let f = folder; f !== '/' && f !== ''; f = f.slice(0, Math.max(0, f.lastIndexOf('/')))) out.push(f)
  out.push('/')
  return out
}

interface Folders {
  /** As pastas com notas do grupo. */
  group: string[]
  /** Elas e as de cima: a grafia do disco. */
  known: string[]
  /** A do próprio `.base`. */
  own: string
  /** A grafia do disco de uma pasta sem nota do grupo. */
  spell: (folder: string) => string
}

/** As pastas em que uma nota cumpre as condições de pasta da alternativa. */
function foldersOf(wants: Want[], folders: Folders): string[] {
  const candidates: string[] = []
  let byMethod = false
  for (const { leaf, want } of wants) {
    if (!want) continue
    if (leaf.kind === 'in-folder') {
      const folder = leaf.folder.replace(/^\/+|\/+$/g, '') || '/'
      candidates.push(findKey(folders.known, folder) ?? folders.spell(folder))
    } else if (leaf.kind === 'file-eq' && leaf.field === 'folder') {
      // Aqui a caixa conta: do disco só vale a outra forma Unicode do mesmo texto. Se a pasta existe em
      // outra caixa, a alternativa não tem lugar, e não entra na junção por pasta dobrada.
      const onDisk = [findKey(folders.known, leaf.value), folders.spell(leaf.value)]
        .find(f => f !== undefined && nfc(f) === nfc(leaf.value))
      if (onDisk !== undefined) candidates.push(onDisk)
    } else if (leaf.kind === 'folder-method') byMethod = true
  }
  if (byMethod) candidates.push(...folders.group)
  else if (candidates.length === 0) candidates.push(folders.own)

  const conditions = wants.filter(w =>
    w.leaf.kind === 'in-folder' || w.leaf.kind === 'folder-method' || (w.leaf.kind === 'file-eq' && w.leaf.field === 'folder'))
  return [...new Set(candidates)].filter(folder =>
    (folder === '/' || isValidRelationFolder(folder)) &&
    conditions.every(w => evalBaseFilter(w.leaf, simulated(folder, UNKNOWN_NAME, [])) === w.want))
}

// ---------------------------------------------------------------------------
// Lugares

/** O que uma alternativa pede, por chave dobrada. null = nenhuma nota nova a cumpre. */
type Demands = Map<string, { key: string; value?: FillValue }>

function demandsOf(wants: Want[], typeOf: TypeOf, name: string | undefined): Demands | null {
  const byKey = new Map<string, Want<KeyLeaf>[]>()
  for (const { leaf, want } of wants) {
    if (leaf.kind === 'file-eq' && leaf.field !== 'folder') {
      if (evalBaseFilter(leaf, simulated('/', name ?? UNKNOWN_NAME, [])) !== want) return null
    } else if ('key' in leaf) {
      const folded = foldKey(leaf.key)
      const list = byKey.get(folded)
      if (list) list.push({ leaf, want })
      else byKey.set(folded, [{ leaf, want }])
    }
  }
  const out: Demands = new Map()
  for (const [folded, list] of byKey) {
    const demand = demandOf(list, typeOf(folded))
    if (demand === 'impossible') return null
    if (demand === 'none') continue
    // O app não grava um valor que cita imagem do vault: a alternativa que o pede não serve para criar.
    if (demand !== 'ask' && valueCitesImage(demand.value)) return null
    const { key } = list[0].leaf
    out.set(folded, demand === 'ask' ? { key } : { key, value: demand.value })
  }
  return out
}

/** Junta as alternativas de uma pasta: valor igual em todas fica; o que varia perde o valor. */
function joinDemands(all: Demands[]): Demands {
  const out: Demands = new Map()
  for (const demands of all) {
    for (const [folded, { key, value }] of demands) {
      if (out.has(folded)) continue
      const same = value !== undefined && all.every(d => {
        const other = d.get(folded)?.value
        return other !== undefined && sameValue(other, value)
      })
      out.set(folded, same ? { key, value } : { key })
    }
  }
  return out
}

/** O valor que todas as notas (duas ou mais) têm na chave, menos um que cita imagem do vault. */
function sharedValue(notes: readonly BaseNote[], key: string, type: PropertyType | undefined): FillValue | undefined {
  if (notes.length < 2) return undefined
  const first = noteValue(lookup(notes[0], key), type)
  if (first === undefined || valueCitesImage(first)) return undefined
  const same = notes.every(n => {
    const v = noteValue(lookup(n, key), type)
    return v !== undefined && sameValue(v, first)
  })
  return same ? first : undefined
}

/** A grafia da chave mais comum nas notas (no empate, a primeira em ordem de texto), ou a do filtro. */
function spellingOf(group: readonly BaseNote[], key: string): string {
  const counts = new Map<string, number>()
  for (const n of group) {
    const used = findKey(Object.keys(n.frontmatter), key)
    if (used !== undefined) counts.set(used, (counts.get(used) ?? 0) + 1)
  }
  const [best] = [...counts].sort((a, b) => b[1] - a[1] || comparePlaceText(a[0], b[0]))
  return best?.[0] ?? key
}

/**
 * Os lugares de uma base. `group` são as notas que o filtro aceita; `typeOf`, o tipo declarado de
 * uma chave. `name` é o da nota nova, que só o servidor conhece: sem ele, a alternativa que exige um
 * nome sai e a que recusa um nome vale. `spell` dá a grafia do disco da pasta que o filtro cita e em
 * que o grupo não tem nota. Não olha se a pasta serve: quem vai criar a nota chama `diskPlaces`.
 */
export function basePlaces(
  filter: BaseFilter,
  basePath: string,
  group: readonly BaseNote[],
  typeOf: (key: string) => PropertyType | undefined,
  name?: string,
  spell: (folder: string) => string = folder => folder,
): PlacesResult {
  const tree = pushDown(filter, true)
  if (countAlternatives(tree) > MAX_ALTERNATIVES) return { places: [], problem: 'filter-too-big' }
  const alternatives = alternativesOf(tree)

  // Sem tipo declarado, é lista a chave que o Obsidian trata assim ou que alguma nota já guarda
  // assim. Uma vez por chave, com a primeira grafia do filtro.
  const types = new Map<string, PropertyType | undefined>()
  const spellings = new Map<string, string>()
  for (const { leaf } of alternatives.flat()) {
    if (!('key' in leaf) || types.has(foldKey(leaf.key))) continue
    const folded = foldKey(leaf.key)
    const byName = folded === 'tags' || folded === 'aliases' ? folded : undefined
    types.set(folded, typeOf(leaf.key) ?? byName ??
      (group.some(n => Array.isArray(lookup(n, leaf.key))) ? 'multitext' : undefined))
    spellings.set(folded, spellingOf(group, leaf.key))
  }
  const typeOfFolded: TypeOf = folded => types.get(folded)

  const groupFolders = [...new Set(group.map(n => n.folder))].sort(comparePlaceText)
  const folders: Folders = {
    group: groupFolders,
    known: [...new Set(groupFolders.flatMap(folderChain))].sort(comparePlaceText),
    own: folderChain(basePath)[1],
    spell,
  }

  // Pasta dobrada → a grafia e o que cada alternativa pede nela.
  const byFolder = new Map<string, { folder: string; demands: Demands[] }>()
  for (const wants of alternatives) {
    const demands = demandsOf(wants, typeOfFolded, name)
    if (demands === null) continue
    for (const folder of foldersOf(wants, folders)) {
      const entry = byFolder.get(foldKey(folder))
      if (entry) entry.demands.push(demands)
      else byFolder.set(foldKey(folder), { folder, demands: [demands] })
    }
  }

  // Cada nota do grupo conta só no lugar mais fundo que a contém: a de uma subpasta que é ela
  // mesma um lugar não fala pela pasta de cima.
  const notesIn = new Map<string, BaseNote[]>()
  for (const n of group) {
    const owner = folderChain(n.folder).map(foldKey).find(f => byFolder.has(f))
    if (owner === undefined) continue
    const list = notesIn.get(owner)
    if (list) list.push(n)
    else notesIn.set(owner, [n])
  }

  const places: RelationPlace[] = []
  for (const [foldedFolder, { folder, demands }] of byFolder) {
    const place: RelationPlace = { folder, fill: [], ask: [] }
    for (const [folded, { key: filterKey, value }] of joinDemands(demands)) {
      const key = spellings.get(folded) ?? filterKey
      const known = value ?? sharedValue(notesIn.get(foldedFolder) ?? [], key, types.get(folded))
      if (known === undefined) place.ask.push(key)
      else place.fill.push({ key, value: known })
    }
    const accepted = evalBaseFilter(filter, simulated(folder, name ?? UNKNOWN_NAME, place.fill))
    // Um `null` que só apareceria com a chave de `ask` preenchida passa daqui: acontece num filtro que
    // compara a mesma chave com tipos diferentes em alternativas diferentes. O servidor confere a nota.
    if (accepted === null || (!accepted && place.ask.length === 0)) continue
    // Já entra na base só com o `fill`: o que uma alternativa pedia a mais não falta.
    places.push(accepted ? { ...place, ask: [] } : place)
  }
  if (places.length === 0) return { places: [], problem: 'no-place' }
  return { places: places.sort((a, b) => comparePlaceText(a.folder, b.folder)) }
}

/** O lugar de um alvo pasta: ela mesma, sem nada a preencher. */
export function folderPlaces(folder: string): PlacesResult {
  return { places: [{ folder, fill: [], ask: [] }] }
}

/** Uma pasta do vault no disco; `folder` na grafia dele, até onde ela existe. */
export type FolderState =
  | { kind: 'folder'; folder: string }
  | { kind: 'missing'; folder: string }
  // Ela ou uma acima dela é link, junção ou arquivo: nada criado ali seria varrido.
  | { kind: 'blocked' }

/** O que `diskPlaces` pergunta às pastas do vault (`vaultFolders` responde pelo disco). */
export interface PlaceFolders {
  folderState(folder: string): FolderState
  /** O app varreria uma nota nova nesta pasta. */
  isShownFolder(folder: string): boolean
}

export type PlaceTarget =
  | { folder: string }
  | {
      filter: BaseFilter
      basePath: string
      group: readonly BaseNote[]
      typeOf: (key: string) => PropertyType | undefined
    }

/**
 * A pasta recebe uma nota nova: existe, ou tudo o que falta dela tem um nome que o Windows guarda como
 * está. Um nome estranho que já existe no disco vale.
 */
export function canHoldNewNote(folder: string, folders: PlaceFolders): boolean {
  if (folders.folderState(folder).kind === 'folder') return true
  const segments = folder.split('/')
  return segments.every((seg, i) =>
    isPortableFolderName(seg) || folders.folderState(segments.slice(0, i + 1).join('/')).kind === 'folder')
}

/**
 * Os lugares de um alvo onde o app pode mesmo criar uma nota, na grafia do disco: o ponto único do
 * menu (build) e da gravação (servidor). Sai o que o app não varre e o que está atrás de um link; a
 * pasta que um filtro cita e ainda não existe vale, se der para criá-la (`canHoldNewNote`). Um alvo
 * pasta tem de existir.
 */
export function diskPlaces(
  target: PlaceTarget, folders: PlaceFolders, name?: string,
): { places: RelationPlace[]; problem?: RelationProblem } {
  let result: PlacesResult
  if ('folder' in target) {
    // Conferido antes de se tocar no disco: um `..` olharia fora do vault.
    const state = isValidRelationFolder(target.folder) ? folders.folderState(target.folder) : null
    if (state?.kind !== 'folder') return { places: [], problem: 'missing-target' }
    result = folderPlaces(state.folder)
  } else {
    result = basePlaces(target.filter, target.basePath, target.group, target.typeOf, name, folder => {
      const state = folder === '/' || !isValidRelationFolder(folder) ? null : folders.folderState(folder)
      return state === null || state.kind === 'blocked' ? folder : state.folder
    })
  }
  if ('problem' in result) return result
  const places = result.places.filter(({ folder }) => {
    const state = folders.folderState(folder)
    // Um `file.folder ==` em outra caixa que a do disco não aceitaria a nota, que fica na pasta do disco.
    return state.kind !== 'blocked' && state.folder === folder && folders.isShownFolder(folder) && canHoldNewNote(folder, folders)
  })
  return places.length > 0 ? { places } : { places, problem: 'no-place' }
}

type Outcome = 'yes' | 'no' | 'unknown'

// Sem negação fora das folhas (`pushDown`), basta o `and` e o `or` de três valores.
function outcomeOf(t: Tree, note: BaseNote, isMissing: (key: string) => boolean): Outcome {
  if (t.kind === 'leaf') {
    if ('key' in t.leaf && isMissing(t.leaf.key)) return 'unknown'
    // Indefinido por si só não cumpre a condição, nem negada: preencher outra chave não o resolve.
    return evalBaseFilter(t.leaf, note) === t.want ? 'yes' : 'no'
  }
  const items = t.items.map(i => outcomeOf(i, note, isMissing))
  const decisive: Outcome = t.kind === 'and' ? 'no' : 'yes'
  if (items.includes(decisive)) return decisive
  if (items.includes('unknown')) return 'unknown'
  return t.kind === 'and' ? 'yes' : 'no'
}

/**
 * A nota só espera por chaves de `ask`: está na pasta do lugar ou numa subpasta, o filtro não a aceita
 * hoje e, com as que ela tem vazias tratadas como desconhecidas, nada mais a exclui. Falso e zero
 * são valor.
 */
export function isWaitingNote(filter: BaseFilter, place: RelationPlace, note: BaseNote): boolean {
  if (note.unread || place.ask.length === 0 || !inFolder(note, place.folder)) return false
  if (evalBaseFilter(filter, note) === true) return false
  const missing = new Set(place.ask.filter(key => isEmptyValue(lookup(note, key))).map(foldKey))
  return outcomeOf(pushDown(filter, true), note, key => missing.has(foldKey(key))) === 'unknown'
}
