// Leitura conferida das partes de um índice de relação (`RelationEntry`): no servidor, do JSON do
// build; no cliente, da resposta da rota. O que não tem a forma certa sai sozinho. Só tipos de
// `builder/`: os módulos de valor de lá puxam `node:fs`.
import type { FillValue, OutsideNote, RelationCandidate, RelationEntry, RelationPlace, RelationProblem } from '@/builder/types'

const PROBLEMS: ReadonlySet<unknown> = new Set<RelationProblem>(['missing-target', 'unsupported-base', 'filter-too-big', 'no-place'])

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

const isTexts = (x: unknown): x is string[] => Array.isArray(x) && x.every(i => typeof i === 'string')

const list = (x: unknown): Record<string, unknown>[] => (Array.isArray(x) ? x.filter(isRecord) : [])

export function parseCandidates(raw: unknown): RelationCandidate[] {
  return list(raw).flatMap(({ link, label, path }) =>
    typeof link === 'string' && typeof label === 'string' && typeof path === 'string' ? [{ link, label, path }] : [])
}

/** `fromEntries`: `__proto__` é só uma chave. */
export function parseResolved(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {}
  return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string'))
}

function parseOutside(raw: unknown): OutsideNote[] {
  return list(raw).flatMap(note => {
    const [candidate] = parseCandidates([note])
    return candidate && isTexts(note.ask) ? [{ ...candidate, ask: note.ask }] : []
  })
}

const isFillValue = (x: unknown): x is FillValue =>
  typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean' || isTexts(x)

// Um lugar vale inteiro ou não vale: sem um dos valores, ele prometeria outra nota.
function parsePlaces(raw: unknown): RelationPlace[] {
  return list(raw).flatMap(({ folder, fill, ask }) => {
    if (typeof folder !== 'string' || !Array.isArray(fill) || !isTexts(ask)) return []
    const values = list(fill).flatMap(({ key, value }) => (typeof key === 'string' && isFillValue(value) ? [{ key, value }] : []))
    return values.length === fill.length ? [{ folder, fill: values, ask }] : []
  })
}

/** O que o alvo e a base acrescentam à relação; um build antigo não traz nada disto. */
export function parseRelationExtras(raw: unknown): Pick<RelationEntry, 'outside' | 'places' | 'problem' | 'limit'> {
  if (!isRecord(raw)) return {}
  return {
    ...(Array.isArray(raw.outside) ? { outside: parseOutside(raw.outside) } : {}),
    ...(Array.isArray(raw.places) ? { places: parsePlaces(raw.places) } : {}),
    ...(PROBLEMS.has(raw.problem) ? { problem: raw.problem as RelationProblem } : {}),
    ...(raw.limit === 1 ? { limit: 1 as const } : {}),
  }
}
