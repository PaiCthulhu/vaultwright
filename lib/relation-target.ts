// O alvo de uma relação e os links dos candidatos dele, para as operações de estrutura e para a
// configuração da base: conferir o alvo pedido, listar os que se oferecem e decidir que texto solto
// vira link ao trocar o tipo. Puro: quem chama traz as bases e as notas já lidas.
import type { LinkResolver } from '@/builder/link-resolver'
import { linkOf } from '@/builder/note-link'
import { resolveTitle } from '@/builder/page-html'
import { compareText, valueCitesImage } from '@/builder/plugins/properties'
import { isBaseTarget, matchBasePath, normalizeRelation } from '@/builder/vaultwright'
import { findKey, foldKey } from '@/lib/nfc'
import { isNoteItem } from '@/lib/wikilink-label'

/** O alvo de uma relação (uma pasta do vault, ou um `.base`) e o limite de uma página. */
export interface RelationSetting {
  target: string
  limit?: 1
}

/** O ajuste conferido campo a campo, com o alvo normalizado; null quando não tem a forma. */
export function parseRelationSetting(raw: unknown): RelationSetting | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (!Object.keys(r).every(k => k === 'target' || k === 'limit')) return null
  const { target } = normalizeRelation(r.target)
  if (target === undefined || (Object.hasOwn(r, 'limit') && r.limit !== 1)) return null
  return { target, ...(r.limit === 1 ? { limit: 1 as const } : {}) }
}

/** As pastas com nota (nela ou numa subpasta: a relação as inclui), em ordem pt-BR. */
export function noteFolders(notes: Iterable<string>): string[] {
  const out = new Set<string>()
  for (const p of notes) {
    for (let at = p.lastIndexOf('/'); at > 0; at = p.lastIndexOf('/', at - 1)) out.add(p.slice(0, at))
  }
  return [...out].sort(compareText)
}

/** O que há no vault para uma relação apontar. */
export interface TargetSpace {
  /** Todas as bases do vault, e as que o app entende. */
  bases: readonly string[]
  supported: ReadonlySet<string>
  /** As pastas com nota (`noteFolders`). */
  folders: readonly string[]
}

/** O alvo na grafia do disco, ou por que ele não serve (`detail`). */
export function resolveTarget(target: string, space: TargetSpace): { target: string } | { target?: undefined; detail: string } {
  if (isBaseTarget(target)) {
    const base = matchBasePath(target, space.bases)
    if (base === undefined) return { detail: 'a base não foi encontrada' }
    return space.supported.has(base) ? { target: base } : { detail: 'a base não é suportada' }
  }
  const folder = findKey(space.folders, target)
  return folder === undefined ? { detail: 'nenhuma nota nessa pasta' } : { target: folder }
}

/** As notas de uma pasta, subpastas incluídas, por `foldKey` (a regra do índice de relações). */
export function notesInFolder(notes: Iterable<string>, folder: string): string[] {
  const prefix = `${foldKey(folder)}/`
  return [...notes].filter(p => foldKey(p).startsWith(prefix))
}

type Resolver = Pick<LinkResolver, 'resolve'>
const fileTitle = (p: string): string => p.slice(p.lastIndexOf('/') + 1)

export { linkOf }

interface Candidate {
  path: string
  frontmatter: Record<string, unknown>
}

/**
 * Os nomes dos candidatos, em `foldKey`: o do arquivo e o título (`titleProperty`). O valor é o link,
 * ou null no nome de dois candidatos. `unread`: caminhos de candidatos que não se leram; só o nome do
 * arquivo se sabe, e ele conta para o nome ser de dois, mas não ganha link.
 */
export function candidateNames(
  candidates: readonly Candidate[],
  titleProperty: string | null | undefined,
  resolver: Resolver,
  unread: readonly string[] = [],
): Map<string, string | null> {
  const owners = new Map<string, Set<string>>()
  const add = (name: string, path: string) => {
    const key = foldKey(name.trim())
    owners.set(key, (owners.get(key) ?? new Set()).add(path))
  }
  for (const { path, frontmatter } of candidates) {
    const file = fileTitle(path)
    add(file, path)
    add(resolveTitle(frontmatter, file, titleProperty), path)
  }
  const read = new Set(candidates.map(c => c.path))
  for (const path of unread) add(fileTitle(path), path)
  return new Map([...owners].map(([key, paths]) => {
    const [only] = paths
    return [key, paths.size === 1 && read.has(only) ? linkOf(only, resolver) : null]
  }))
}

/** Os pares guardados num plano, conferidos: o texto em `foldKey` e um link inteiro; null = estragado. */
export function parseLinks(raw: unknown): [text: string, link: string][] | null {
  if (!Array.isArray(raw)) return null
  const ok = raw.every(p =>
    Array.isArray(p) && p.length === 2 && typeof p[0] === 'string' && typeof p[1] === 'string' &&
    p[0] !== '' && foldKey(p[0].trim()) === p[0] && isNoteItem(p[1]) && p[1].trim() === p[1] && !valueCitesImage(p[1]))
  return ok ? (raw as [string, string][]) : null
}

/** Os nomes com vírgula de um plano que não levam a uma nota só, conferidos; null = estragado. */
export function parseWhole(raw: unknown, links: readonly [text: string, link: string][]): string[] | null {
  if (!Array.isArray(raw)) return null
  const linked = new Set(links.map(([text]) => text))
  const ok = raw.every(t => typeof t === 'string' && t.includes(',') && foldKey(t.trim()) === t && !linked.has(t))
  return ok ? (raw as string[]) : null
}
