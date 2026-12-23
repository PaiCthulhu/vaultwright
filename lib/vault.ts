import fs from 'fs'
import path from 'path'
import type { PageMeta, BuildGraph, PageSummary, RelationCandidate, RelationEntry, BaseSummary } from '@/builder/types'
import type { TreeNode } from '@/lib/vault-tree'
import { findKey } from '@/lib/nfc'

// Calculado na chamada (e não no carregamento do módulo) para que testes possam trocar o cwd.
function dataRoot(): string {
  return path.join(process.cwd(), 'data')
}

function sanitizeSlug(slug: string): string | null {
  // Slug must only contain alphanumeric, hyphens, underscores
  if (!/^[a-zA-Z0-9_-]+$/.test(slug)) return null
  return slug
}

const ILLEGAL_CHARS = /[<>:"|?*\\]/g

function toFilePath(pagePath: string): string {
  return pagePath
    .split('/')
    .map(s => s.replace(ILLEGAL_CHARS, '_'))
    .join(path.sep)
}

// Caminho do JSON de uma página, saneado e contido em pages/ (null se o slug ou o caminho forem inválidos).
export function pageFilePath(slug: string, pagePath: string): string | null {
  const safe = sanitizeSlug(slug)
  if (!safe) return null
  if (!pagePath) return null
  const pagesRoot = path.join(dataRoot(), safe, 'pages')
  const filePath = path.join(pagesRoot, toFilePath(pagePath) + '.json')
  if (!filePath.startsWith(pagesRoot + path.sep) && filePath !== pagesRoot) return null
  return filePath
}

export function pageJsonMtimeMs(slug: string, pagePath: string): number | null {
  const filePath = pageFilePath(slug, pagePath)
  if (!filePath) return null
  try {
    return fs.statSync(filePath).mtimeMs
  } catch {
    return null
  }
}

// A página de uma nota no último build, pelo caminho já decodificado; null se não há ou se o JSON
// não se lê (lido no meio da gravação, por exemplo).
export function builtPage(slug: string, pagePath: string): PageMeta | null {
  const filePath = pageFilePath(slug, pagePath)
  if (!filePath) return null
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as PageMeta
  } catch {
    return null
  }
}

export function getPageData(slug: string, pathSegments: string[]): PageMeta | null {
  if (pathSegments.length === 0) return null
  return builtPage(slug, pathSegments.map(s => decodeURIComponent(s)).join('/'))
}

export function getPagesIndex(slug: string): PageSummary[] {
  const safe = sanitizeSlug(slug)
  if (!safe) return []
  const filePath = path.join(dataRoot(), safe, 'pages-index.json')
  if (!fs.existsSync(filePath)) return []
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as PageSummary[]
  } catch {
    return []
  }
}

export function getVaultTree(slug: string): TreeNode[] {
  const safe = sanitizeSlug(slug)
  if (!safe) return []
  const filePath = path.join(dataRoot(), safe, 'tree.json')
  if (!fs.existsSync(filePath)) return []
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as TreeNode[]
  } catch {
    return []
  }
}

export function getGraphData(slug: string): BuildGraph | null {
  const safe = sanitizeSlug(slug)
  if (!safe) return null
  const filePath = path.join(dataRoot(), safe, 'graph.json')
  if (!fs.existsSync(filePath)) return null
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as BuildGraph
  } catch {
    return null
  }
}

export function getVaultIndex(slug: string): { pageCount: number; folderCount: number; builtAt: string; startedAt?: string } | null {
  const safe = sanitizeSlug(slug)
  if (!safe) return null
  const filePath = path.join(dataRoot(), safe, 'index.json')
  if (!fs.existsSync(filePath)) return null
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'))
  } catch {
    return null
  }
}

export function findHomePage(slug: string, homePageTitle: string): PageMeta | null {
  const pages = getPagesIndex(slug)
  // Match by filename (homePage is usually a filename) or display title.
  const found = pages.find(p => p.file === homePageTitle || p.title === homePageTitle)
  if (found) return getPageData(slug, found.path.split('/'))
  if (pages.length > 0) return getPageData(slug, pages[0].path.split('/'))
  return null
}

// A chave de um índice que casa com `key`: exata, depois `findKey` (NFC, depois sem caixa).
// `Object.hasOwn`, porque uma chave pode se chamar `__proto__`.
export function indexKey(index: object, key: string): string | undefined {
  return Object.hasOwn(index, key) ? key : findKey(Object.keys(index), key)
}

// Candidatos e itens resolvidos de uma chave de relação (casada por `indexKey`); null sem
// índice para a chave.
export function getPropertyRelation(slug: string, key: string): RelationEntry | null {
  const safe = sanitizeSlug(slug)
  if (!safe) return null
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(dataRoot(), safe, 'property-relations.json'), 'utf-8'))
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
    const found = indexKey(raw, key)
    if (found === undefined) return null
    const entry = (raw as Record<string, unknown>)[found]
    if (typeof entry !== 'object' || entry === null) return null
    const { candidates, resolved } = entry as { candidates?: unknown; resolved?: unknown }
    if (!Array.isArray(candidates) || typeof resolved !== 'object' || resolved === null || Array.isArray(resolved)) return null
    return {
      candidates: candidates.filter(
        (c): c is RelationCandidate =>
          typeof c === 'object' && c !== null &&
          typeof c.link === 'string' && typeof c.label === 'string' && typeof c.path === 'string',
      ).map(c => ({ link: c.link, label: c.label, path: c.path })),
      resolved: Object.fromEntries(Object.entries(resolved).filter(([, v]) => typeof v === 'string')) as Record<string, string>,
    }
  } catch {
    return null
  }
}

// Bases do vault (bases.json). Ausente, ilegível ou de forma errada dá []; uma entrada de
// forma errada sai, e das listas de chaves só ficam os itens texto.
export function getBases(slug: string): BaseSummary[] {
  const safe = sanitizeSlug(slug)
  if (!safe) return []
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dataRoot(), safe, 'bases.json'), 'utf-8'))
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  const texts = (x: unknown): string[] | null =>
    Array.isArray(x) ? x.filter((i): i is string => typeof i === 'string') : null
  const out: BaseSummary[] = []
  for (const e of raw) {
    if (typeof e !== 'object' || e === null || Array.isArray(e)) continue
    const b = e as Record<string, unknown>
    const keys = texts(b.keys)
    const filterKeys = texts(b.filterKeys)
    const viewFilterKeys = texts(b.viewFilterKeys)
    const formulaKeys = texts(b.formulaKeys)
    if (
      typeof b.path !== 'string' || typeof b.supported !== 'boolean' || typeof b.noteCount !== 'number' ||
      (b.reason !== undefined && typeof b.reason !== 'string') ||
      !keys || !filterKeys || !viewFilterKeys || !formulaKeys
    ) continue
    out.push({
      path: b.path,
      supported: b.supported,
      ...(typeof b.reason === 'string' ? { reason: b.reason } : {}),
      noteCount: b.noteCount,
      keys,
      filterKeys,
      viewFilterKeys,
      formulaKeys,
    })
  }
  return out
}

// Índice de valores das propriedades de lista (property-values.json). Ausente, ilegível ou
// de forma errada dá {}; só ficam as chaves cujo valor é lista, e dela só os itens texto.
// Object.fromEntries porque uma chave pode se chamar __proto__ e tem de ser própria.
export function getPropertyValues(slug: string): Record<string, string[]> {
  const safe = sanitizeSlug(slug)
  if (!safe) return {}
  try {
    return valuesIndex(JSON.parse(fs.readFileSync(path.join(dataRoot(), safe, 'property-values.json'), 'utf-8')))
  } catch {
    return {}
  }
}

// Um índice de valores (`Record<chave, string[]>`) lido de JSON: só as chaves cujo valor é
// lista, e dela só os itens texto.
function valuesIndex(raw: unknown): Record<string, string[]> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  return Object.fromEntries(
    Object.entries(raw)
      .filter(([, v]) => Array.isArray(v))
      .map(([k, v]) => [k, (v as unknown[]).filter((i): i is string => typeof i === 'string')]),
  )
}

// Índice de valores de uma base (`base-values.json`): as opções da base, depois os valores
// usados nas notas dela. `null` quando o arquivo falta, não parseia ou não tem a base.
export function getBaseValues(slug: string, base: string): Record<string, string[]> | null {
  const safe = sanitizeSlug(slug)
  if (!safe) return null
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(dataRoot(), safe, 'base-values.json'), 'utf-8'))
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || !Object.hasOwn(raw, base)) return null
    const entry = (raw as Record<string, unknown>)[base]
    return typeof entry === 'object' && entry !== null && !Array.isArray(entry) ? valuesIndex(entry) : null
  } catch {
    return null
  }
}
