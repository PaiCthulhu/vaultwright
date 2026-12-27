// Índice das listas de relação (`relation` geral do `.vaultwright`): para cada chave usada, as
// notas do alvo que o editor oferece e o que cada item já usado resolve.
import type { LinkResolver } from './link-resolver'
import { linkOf } from './note-link'
import { compareText } from './plugins/properties'
import { lookupRelationTarget, type PropertyConfig } from './property-types'
import type { PageMeta, RelationCandidate, RelationEntry } from './types'
import { wikilinkLabel, wikilinkTarget } from '../lib/wikilink-label'
import { foldKey, nfc } from '../lib/nfc'

type NoteRef = { path: string; title: string }
type Resolver = Pick<LinkResolver, 'resolve'>

/** O link de cada nota, em ordem pt-BR do nome mostrado; a que nenhum link alcança sai, com aviso. */
export function candidatesOfNotes(
  notes: readonly NoteRef[],
  resolver: Resolver,
  warn: (msg: string) => void,
): RelationCandidate[] {
  const out: RelationCandidate[] = []
  for (const note of notes) {
    const link = linkOf(note.path, resolver)
    if (!link) {
      warn(`.vaultwright/properties.json: nenhum link leva à nota "${note.path}"; fora da relation`)
      continue
    }
    out.push({ link, label: wikilinkLabel(link) ?? note.title, path: note.path })
  }
  return out.sort((a, b) => compareText(a.label, b.label) || compareText(a.path, b.path))
}

/** Notas listadas da pasta (subpastas incluídas), sem diferenciar a caixa nem a forma Unicode. */
export function relationCandidates(
  notes: readonly NoteRef[],
  folder: string,
  resolver: Resolver,
  warn: (msg: string) => void,
): RelationCandidate[] {
  const prefix = foldKey(folder) + '/'
  return candidatesOfNotes(notes.filter(n => foldKey(n.path).startsWith(prefix)), resolver, warn)
}

/** Os itens cujo link leva a um candidato, e o caminho dele. */
export function resolvedItems(
  items: Iterable<string>, candidates: readonly RelationCandidate[], resolver: Resolver,
): Record<string, string> {
  const paths = new Set(candidates.map(c => c.path))
  const pairs: [string, string][] = []
  for (const item of [...items].sort(compareText)) {
    const target = wikilinkTarget(item)
    const resolved = target === null ? undefined : resolver.resolve(target)
    if (resolved !== undefined && paths.has(resolved)) pairs.push([item, resolved])
  }
  // `fromEntries`: `__proto__` é chave comum.
  return Object.fromEntries(pairs)
}

/** `candidatesOf` dá os candidatos de um alvo: o índice por alvo (`relation-targets.ts`) os guarda. */
export function collectPropertyRelations(
  pages: Pick<PageMeta, 'properties'>[],
  config: PropertyConfig,
  resolver: Resolver,
  candidatesOf: (target: string) => RelationCandidate[],
): Record<string, RelationEntry> {
  // Por chave em NFC: as grafias vistas e os itens usados. Uma grafia só fica como está; duas
  // ou mais viram a NFC (a caixa continua distinguindo).
  const byNfc = new Map<string, { spellings: Set<string>; items: Set<string> }>()
  for (const page of pages) {
    for (const row of page.properties ?? []) {
      if (!row.relation || row.locked) continue
      let e = byNfc.get(nfc(row.key))
      if (!e) byNfc.set(nfc(row.key), (e = { spellings: new Set(), items: new Set() }))
      e.spellings.add(row.key)
      if (Array.isArray(row.value)) for (const item of row.value) if (typeof item === 'string') e.items.add(item)
    }
  }
  const used = new Map([...byNfc].map(([norm, e]) => [e.spellings.size === 1 ? [...e.spellings][0] : norm, e.items]))

  const out: [string, RelationEntry][] = []
  for (const key of [...used.keys()].sort(compareText)) {
    const target = lookupRelationTarget(config, key)
    if (target === undefined) continue
    const candidates = candidatesOf(target)
    out.push([key, { candidates, resolved: resolvedItems(used.get(key)!, candidates, resolver) }])
  }
  return Object.fromEntries(out)
}
