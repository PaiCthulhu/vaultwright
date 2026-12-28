import type { ChipColor } from '../lib/property-color'
import type { RelationPlace } from './relation-places'

export type { FillValue, RelationPlace } from './relation-places'

export interface PageMeta {
  path: string                         // e.g. "Exemplares/Alfa" — forward slashes
  title: string                        // filename sem .md
  frontmatter: Record<string, unknown> // parsed YAML completo
  allFields: Record<string, unknown>   // idêntico a frontmatter (todos os campos)
  html: string                         // HTML final completo (banner + article)
  outlinks: string[]                   // paths de páginas linkadas (resolvidos)
  tags: string[]                       // de frontmatter.tags ou frontmatter.Tags
  css: string                          // CSS capturado de DataviewJS scripts
  // Barra de abas (nota-filha `note_type: tab`): só na mãe e nas abas dela, a
  // mesma lista nas duas, com a mãe primeiro. Ausente nas outras páginas.
  tabs?: PageTab[]
  // Presente (true) só em página que pode receber comentários.
  commentable?: boolean
  // Conversas anexadas à página; presente só quando há ao menos uma.
  comments?: CommentThread[]
  // Propriedades tipadas do frontmatter; presente só quando a página tem bloco Propriedades.
  properties?: PageProperty[]
  // Caminho do `.base` (com a extensão) da única base suportada que aceita esta nota.
  base?: string
  // As bases suportadas (duas ou mais) que aceitam esta nota, em ordem pt-BR.
  baseConflict?: string[]
}

/** Uma entrada de `data/<slug>/bases.json`. */
export interface BaseSummary {
  path: string                // caminho do `.base` no vault, com a extensão
  supported: boolean
  reason?: string             // só numa base não suportada: por quê, em pt-BR
  noteCount: number
  keys: string[]              // chaves das linhas de Propriedades do grupo, juntas em NFC sem caixa, em ordem pt-BR
  filterKeys: string[]        // chaves que o filtro global lê
  viewFilterKeys: string[]    // chaves que os filtros de visão parecem ler
  formulaKeys: string[]       // chaves que as fórmulas parecem ler
}

export type PropertyType = 'text' | 'multitext' | 'number' | 'checkbox' | 'date' | 'datetime' | 'tags' | 'aliases'
export type PropertyJson = string | number | boolean | null | PropertyJson[] | { [key: string]: PropertyJson }
// Valor normalizado: text/date/datetime → string|null; number → number|null; checkbox → boolean|null;
// multitext/tags/aliases → string[]; objeto travado → cópia JSON-safe.
export type PropertyValue = PropertyJson
export type PropertyLock = 'readonly' | 'image' | 'object'
export interface PageProperty {
  key: string
  type: PropertyType
  value: PropertyValue
  html: string
  locked?: PropertyLock
  mismatch?: true
  /** Seleção única (`select` no `.vaultwright`): o valor segue texto; o editor oferece as opções. */
  select?: true
  /** Cores escolhidas por valor (`colors` no `.vaultwright`), em linha select ou de lista. */
  colors?: Record<string, ChipColor>
  /** Lista que cita notas de uma pasta ou de uma base (`relation` no `.vaultwright`): o editor oferece as notas. */
  relation?: true
  /** Relação de uma página só (`limit` na entrada da base). */
  limit?: 1
  /** Formato que a base declara e que vale para o tipo de disco, quando o tipo sozinho não o diz. */
  format?: 'multi-select' | 'url' | 'email' | 'phone'
  /** Cor personalizada por opção (`custom` das opções da base), em linha select ou de lista. */
  custom?: Record<string, { hex: string; opacity: number }>
  /** Visibilidade que a base declara: `hide` sempre escondida, `hide-empty` escondida quando vazia. */
  visibility?: 'hide-empty' | 'hide'
  /** A base protege a chave (vale para as operações de estrutura). */
  protected?: true
  /** Chave gerida pela base que a nota não tem: a linha vem vazia, e preencher grava a chave. */
  missing?: true
}

/** Nota que uma lista de relação pode citar: o link que o editor grava e o nome que mostra. */
export interface RelationCandidate {
  link: string  // `[[título]]`, ou `[[caminho]]` quando o título não leva à nota
  label: string // o que a leitura mostra para o link
  path: string  // caminho da nota no vault, sem .md
}

/** Por que não se cria nota num alvo de relação. */
export type RelationProblem = 'missing-target' | 'unsupported-base' | 'filter-too-big' | 'no-place'

/** Nota num lugar da base que fica fora dela até preencher as chaves de `ask`. */
export interface OutsideNote {
  link: string
  label: string
  path: string
  ask: string[]
}

/** O que há num alvo de relação: uma pasta ou um `.base`. */
export interface RelationTarget {
  candidates: RelationCandidate[]
  outside: OutsideNote[]
  places: RelationPlace[] // onde uma nota nova pode nascer
  problem?: RelationProblem
}

/** `data/<slug>/relation-targets.json`: os alvos uma vez só, e quem aponta para cada um. */
export interface RelationTargets {
  targets: Record<string, RelationTarget>
  general: Record<string, string> // chave → alvo
  bases: Record<string, Record<string, { target: string; resolved: Record<string, string>; limit?: 1 }>>
}

/**
 * Índice de uma chave de relação: as notas do alvo e o que cada item usado resolve. O resto vem do
 * alvo e da base, na resposta da rota; `property-relations.json` não o traz.
 */
export interface RelationEntry {
  candidates: RelationCandidate[]
  resolved: Record<string, string> // item usado → caminho do candidato
  outside?: OutsideNote[]
  places?: RelationPlace[]
  problem?: RelationProblem
  limit?: 1
}

export interface PageComment {
  path: string             // caminho no vault, sem .md
  author: string           // `author` do frontmatter como texto ('' se ausente)
  authorId?: string        // `author_id`: a conta que o escreveu; só com um id válido
  createdAt: string | null // ISO UTC
  updatedAt: string | null // ISO UTC; null antes da primeira edição
  body: string             // markdown cru, sem frontmatter (para editar)
  html: string             // render restrito
}

export interface CommentThread {
  comment: PageComment
  replies: PageComment[]
}

export interface PageTab {
  path: string  // caminho da página (mãe ou aba)
  label: string // rótulo na barra
}

export interface VaultIndex {
  pageCount: number
  folderCount: number
  builtAt: string // ISO timestamp
  startedAt?: string // ISO timestamp de logo antes da varredura do vault
}

export interface PageSummary {
  path: string
  title: string // display title (resolved from titleProperty, or filename)
  file: string  // filename basename (no extension) — for filename-based lookups
  tags: string[]
}

export interface GraphNode {
  id: string    // page.path
  label: string // page.title
  tags: string[]
}

export interface GraphEdge {
  source: string // page.path
  target: string // page.path
}

export interface BuildGraph {
  nodes: GraphNode[]
  edges: GraphEdge[]
}
