// Índice por alvo de relação (`relation-targets.json`): para cada pasta ou `.base` que uma relação
// cita, as notas que ela oferece, as que só esperam uma chave para entrar e os lugares onde uma nota
// nova pode nascer. O contrato está em docs/build-output.md. Puro: o disco entra pelas funções de
// `TargetSources`.
import {
  diskPlaces, folderChain, isEmptyValue, isWaitingNote, type FolderState, type PlaceFolders, type RelationPlace,
} from './relation-places'
import { lookup, type BaseFilter, type BaseNote } from './base-filter'
import { parsedFilterOf, type BaseFile, type BaseGroup } from './bases'
import type { LinkResolver } from './link-resolver'
import { compareText } from './plugins/properties'
import { candidatesOfNotes, relationCandidates, resolvedItems } from './property-relations'
import { lookupPropertyType, resolvePropertyType, type PropertyConfig } from './property-types'
import type { OutsideNote, PageMeta, RelationTarget, RelationTargets } from './types'
import { isBaseTarget, matchBasePath, type BaseView } from './vaultwright'
import { findKey, foldKey } from '../lib/nfc'

const FILE = '.vaultwright/properties.json'

type Resolver = Pick<LinkResolver, 'resolve'>

export interface TargetSources {
  /** As notas listadas, as mesmas que as bases olham. */
  notes: readonly BaseNote[]
  /** Os `.base` do vault e o grupo de cada um. */
  files: readonly BaseFile[]
  groups: readonly BaseGroup[]
  config: PropertyConfig
  resolver: Resolver
  /** O app varreria uma nota nova nesta pasta. */
  isShownFolder(folder: string): boolean
  /** O estado no disco de uma pasta sem nota listada. */
  folderState(folder: string): FolderState
  warn(msg: string): void
}

export interface TargetIndex {
  /** O alvo na grafia do disco: a chave dele em `targets`. O que não existe fica como veio. */
  canonical(target: string): string
  /** As notas e os lugares do alvo, calculados uma vez só, por mais chaves que o citem. */
  get(target: string): RelationTarget
}

export function createTargetIndex(src: TargetSources): TargetIndex {
  const allBases = src.files.map(f => f.path)
  const names = new Map<string, string>()
  const built = new Map<string, RelationTarget>()

  // As pastas com nota listada e as de cima, na grafia do disco: por ela mesma e por `foldKey` (a
  // regra dos candidatos de uma pasta). Só montada quando há alvo.
  let folders: Map<string, string> | undefined
  const folderWithNotes = (folder: string): string | undefined => {
    if (!folders) {
      folders = new Map()
      const all = new Set([...new Set(src.notes.map(n => n.folder))].flatMap(folderChain))
      for (const f of all) if (!folders.has(foldKey(f))) folders.set(foldKey(f), f)
      for (const f of all) folders.set(f, f)
    }
    return folders.get(folder) ?? folders.get(foldKey(folder))
  }

  // Uma pasta com nota listada é comum: o disco só responde pelas outras.
  const placeFolders: PlaceFolders = {
    isShownFolder: folder => src.isShownFolder(folder),
    folderState(folder) {
      const known = folderWithNotes(folder)
      return known === undefined ? src.folderState(folder) : { kind: 'folder', folder: known }
    },
  }

  const spelled = (target: string): string => {
    if (isBaseTarget(target)) return matchBasePath(target, allBases) ?? target
    const state = placeFolders.folderState(target)
    return state.kind === 'folder' ? state.folder : target
  }

  const canonical = (target: string): string => {
    let name = names.get(target)
    if (name === undefined) names.set(target, (name = spelled(target)))
    return name
  }

  // As notas que entram na base ao preencher o que falta, cada uma pelo lugar mais fundo que a serve.
  const outsideOf = (filter: BaseFilter, places: readonly RelationPlace[], group: ReadonlySet<string>): OutsideNote[] => {
    const asking = new Map(places.filter(p => p.ask.length > 0).map(p => [foldKey(p.folder), p]))
    if (asking.size === 0) return []
    // Pasta de nota → os lugares nela e acima dela, do mais fundo ao mais raso.
    const above = new Map<string, RelationPlace[]>()
    const placesAbove = (folder: string): RelationPlace[] => {
      let list = above.get(folder)
      if (!list) above.set(folder, (list = folderChain(folder).flatMap(f => asking.get(foldKey(f)) ?? [])))
      return list
    }
    const asks = new Map<string, string[]>()
    const waiting = src.notes.filter(note => {
      if (group.has(note.path)) return false
      const place = placesAbove(note.folder).find(p => isWaitingNote(filter, p, note))
      if (place) asks.set(note.path, place.ask.filter(key => isEmptyValue(lookup(note, key))))
      return place !== undefined
    })
    return candidatesOfNotes(waiting.map(refOf), src.resolver, src.warn).map(c => ({ ...c, ask: asks.get(c.path) ?? [] }))
  }

  const buildBase = (path: string): RelationTarget => {
    const group = src.groups.find(g => g.path === path)
    if (!group) return { candidates: [], outside: [], places: [], problem: 'missing-target' }
    const parsed = parsedFilterOf(src.files.find(f => f.path === path)?.text ?? null)
    if (!group.supported || !parsed.ok) return { candidates: [], outside: [], places: [], problem: 'unsupported-base' }
    const members = new Set(group.notes)
    const notes = src.notes.filter(n => members.has(n.path))
    const typeOf = (key: string) => lookupPropertyType(src.config, key)
    const { places, problem } = diskPlaces({ filter: parsed.filter, basePath: path, group: notes, typeOf }, placeFolders)
    return {
      candidates: candidatesOfNotes(notes.map(refOf), src.resolver, src.warn),
      outside: outsideOf(parsed.filter, places, members),
      places,
      ...(problem ? { problem } : {}),
    }
  }

  const buildFolder = (folder: string): RelationTarget => ({
    candidates: relationCandidates(src.notes.map(refOf), folder, src.resolver, src.warn),
    outside: [],
    ...diskPlaces({ folder }, placeFolders),
  })

  return {
    canonical,
    get(target) {
      const name = canonical(target)
      let entry = built.get(name)
      if (!entry) built.set(name, (entry = isBaseTarget(name) ? buildBase(name) : buildFolder(name)))
      return entry
    },
  }
}

const refOf = (note: BaseNote) => ({ path: note.path, title: note.name })

/** O aviso de um alvo que não serve, ou de uma pasta sem nota; null quando não há o que avisar. */
function targetWarning(target: string, entry: RelationTarget): string | null {
  if (!isBaseTarget(target)) return entry.candidates.length === 0 ? `nenhuma nota na pasta "${target}"` : null
  if (entry.problem === 'missing-target') return `a base "${target}" não foi encontrada`
  if (entry.problem === 'unsupported-base') return `a base "${target}" não é suportada`
  return null
}

/**
 * O conteúdo de `relation-targets.json`, ou null num vault sem relação. Em `bases` entram as chaves
 * que a base declara e que são relação: em alguma linha das notas dela, ou pelo formato declarado,
 * mesmo que nenhuma nota a tenha. A que a base não declara fica com a geral.
 */
export function collectRelationTargets(
  pages: readonly Pick<PageMeta, 'base' | 'properties'>[],
  groups: readonly BaseGroup[],
  config: PropertyConfig,
  viewOf: (basePath: string) => BaseView,
  index: TargetIndex,
  resolver: Resolver,
  warn: (msg: string) => void = console.warn,
): RelationTargets | null {
  const used = new Set<string>()
  const register = (raw: string, where: string | null): string => {
    const problem = where === null ? null : targetWarning(raw, index.get(raw))
    if (problem !== null) warn(`${FILE}: ${where}: ${problem}`)
    const target = index.canonical(raw)
    used.add(target)
    return target
  }

  const general: [string, string][] = [...config.relation].map(([key, raw]) => [key, register(raw, `"${key}"`)])

  const pagesOf = new Map<string, Pick<PageMeta, 'properties'>[]>()
  for (const page of pages) {
    if (page.base === undefined) continue
    const list = pagesOf.get(page.base)
    if (list) list.push(page)
    else pagesOf.set(page.base, [page])
  }

  const bases: [string, RelationTargets['bases'][string]][] = []
  for (const group of groups) {
    if (!group.supported) continue
    const view = viewOf(group.path)
    const declared = view.managedKeys()
    if (declared.length === 0) continue

    // Chave declarada → os itens usados nas linhas dela.
    const items = new Map<string, Set<string>>()
    for (const key of declared) {
      const isRelation = view.declared(key)?.format === 'relation' &&
        view.format(key, resolvePropertyType(key, [], config)) === 'relation'
      if (isRelation) items.set(key, new Set())
    }
    for (const page of pagesOf.get(group.path) ?? []) {
      for (const row of page.properties ?? []) {
        if (!row.relation || row.locked) continue
        const key = findKey(declared, row.key)
        if (key === undefined) continue
        let list = items.get(key)
        if (!list) items.set(key, (list = new Set()))
        if (Array.isArray(row.value)) for (const item of row.value) if (typeof item === 'string') list.add(item)
      }
    }

    const entries: [string, RelationTargets['bases'][string][string]][] = []
    for (const key of [...items.keys()].sort(compareText)) {
      const raw = view.relationTarget(key)
      if (raw === undefined) continue
      // O alvo herdado do geral já foi avisado lá.
      const own = view.declared(key)?.relation !== undefined
      const target = register(raw, own ? `base "${group.path}": "${key}"` : null)
      entries.push([key, {
        target,
        resolved: resolvedItems(items.get(key)!, index.get(target).candidates, resolver),
        ...(view.relationLimit(key) === 1 ? { limit: 1 as const } : {}),
      }])
    }
    if (entries.length > 0) bases.push([group.path, Object.fromEntries(entries)])
  }

  if (general.length === 0 && bases.length === 0) return null
  // `fromEntries`: `__proto__` é chave comum.
  return {
    targets: Object.fromEntries([...used].sort(compareText).map(t => [t, index.get(t)])),
    general: Object.fromEntries(general),
    bases: Object.fromEntries(bases),
  }
}
