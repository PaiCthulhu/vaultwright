import { CHIP_COLORS, isChipColor, type ChipColor } from '../lib/property-color'
import { findKey, foldKey, nfc } from '../lib/nfc'
import type { PropertyConfig } from './property-types'
import type { PropertyType } from './types'

// Configuração por base do `.vaultwright/properties.json` versão 2 (`bases`) e a visão efetiva
// de uma nota: a entrada da base dela por cima da configuração geral (`properties`, a v1).
// Puro e sem Node. Só importa tipos de `property-types.ts`, que importa este módulo.

export type PropertyFormat =
  | 'text' | 'number' | 'select' | 'multi-select' | 'date' | 'datetime' | 'checkbox'
  | 'url' | 'email' | 'phone' | 'relation'
export type Visibility = 'always' | 'hide-empty' | 'hide'

export interface OptionConfig {
  name: string
  color?: ChipColor
  /** Cor personalizada: hex `#rrggbb` e opacidade inteira de 0 a 100. Só junto de `color`. */
  custom?: { hex: string; opacity: number }
}

export interface BasePropertyConfig {
  format?: PropertyFormat
  options?: OptionConfig[]
  visibility?: Visibility
  protected?: true
  /** Alvo da relação nesta base, já normalizado: uma pasta do vault, ou um `.base` (`isBaseTarget`). */
  relation?: string
  /** Uma página só por relação. Só conta quando a chave é relação. */
  limit?: 1
}

export interface BaseConfig {
  order: string[]
  properties: Map<string, BasePropertyConfig>
}

/** O tipo que cada formato grava no disco (o do `.obsidian/types.json`). */
export const FORMAT_DISK_TYPE: Record<PropertyFormat, PropertyType> = {
  text: 'text',
  number: 'number',
  select: 'text',
  'multi-select': 'multitext',
  date: 'date',
  datetime: 'datetime',
  checkbox: 'checkbox',
  url: 'text',
  email: 'text',
  phone: 'text',
  relation: 'multitext',
}

const FORMATS = new Set<string>(Object.keys(FORMAT_DISK_TYPE))
const VISIBILITIES = new Set<string>(['always', 'hide-empty', 'hide'])

// Limites de uma opção: os mesmos do `select` da v1 (o texto que a API de propriedades grava).
const MAX_OPTION = 10_000
const LINE_BREAK_RE = /[\r\n\u0085\u2028\u2029]/
const HEX_RE = /^#[0-9a-fA-F]{6}$/

const FILE = '.vaultwright/properties.json'

type Warn = (msg: string) => void

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function warnAt(warn: Warn, base: string, key: string | null, reason: string): void {
  const where = key === null ? '' : ` ${JSON.stringify(key)}:`
  warn(`${FILE}: base ${JSON.stringify(base)}:${where} ${reason}; ignorado`)
}

// ─── Alvo de uma relação ──────────────────────────────────────────────────────

/** Mesma regra do `safePagePath` (lib/pending-page.ts); um teste mantém as duas iguais. */
export function isValidRelationFolder(p: string): boolean {
  if (!p || p.includes('\\')) return false
  if (/[<>:"|?*\x00-\x1f]/.test(p)) return false
  return p.split('/').every((seg) => seg !== '' && !seg.startsWith('.'))
}

/**
 * O alvo de um `relation` (o geral e o da entrada da base): aparado e sem `/` no fim. Inválido vem
 * sem `target`, com o motivo do aviso.
 */
export function normalizeRelation(raw: unknown): { target: string } | { target?: undefined; reason: string } {
  if (typeof raw !== 'string') return { reason: 'relation deve ser um texto' }
  const target = raw.trim().replace(/\/+$/, '')
  if (target === '') return { reason: 'relation vazia' }
  if (!isValidRelationFolder(target)) return { reason: `caminho de relation inválido ${JSON.stringify(raw)}` }
  return { target }
}

/** O alvo é um `.base` (sem diferenciar caixa); senão, é uma pasta. */
export function isBaseTarget(target: string): boolean {
  return /\.base$/i.test(target)
}

function parseCustom(raw: unknown): OptionConfig['custom'] | undefined {
  if (!isRecord(raw)) return undefined
  const { hex, opacity } = raw
  if (typeof hex !== 'string' || !HEX_RE.test(hex)) return undefined
  if (typeof opacity !== 'number' || !Number.isInteger(opacity) || opacity < 0 || opacity > 100) return undefined
  return { hex, opacity }
}

// Uma opção: sem nome válido ela sai inteira; cor ou cor personalizada inválida sai sozinha.
function parseOption(
  raw: unknown, seen: Set<string>, warn: Warn, base: string, key: string,
): OptionConfig | undefined {
  if (!isRecord(raw)) {
    warnAt(warn, base, key, 'opção deve ser um objeto')
    return undefined
  }
  if (typeof raw.name !== 'string') {
    warnAt(warn, base, key, 'opção sem name')
    return undefined
  }
  const name = raw.name.trim()
  if (name === '') return void warnAt(warn, base, key, 'opção com name vazio')
  if (LINE_BREAK_RE.test(name)) return void warnAt(warn, base, key, `opção com quebra de linha ${JSON.stringify(name)}`)
  if (name.length > MAX_OPTION) return void warnAt(warn, base, key, `opção longa demais (${name.length} unidades)`)
  if (seen.has(nfc(name))) return void warnAt(warn, base, key, `opção repetida ${JSON.stringify(name)}`)
  seen.add(nfc(name))

  const out: OptionConfig = { name }
  if (Object.hasOwn(raw, 'color')) {
    if (isChipColor(raw.color)) out.color = raw.color
    else warnAt(warn, base, key, `cor ${JSON.stringify(raw.color)} fora de ${CHIP_COLORS.join(', ')} em ${JSON.stringify(name)}`)
  }
  if (Object.hasOwn(raw, 'custom')) {
    const custom = parseCustom(raw.custom)
    if (!custom) warnAt(warn, base, key, `custom inválido em ${JSON.stringify(name)}`)
    else if (!out.color) warnAt(warn, base, key, `custom sem color em ${JSON.stringify(name)}`)
    else out.custom = custom
  }
  return out
}

// A entrada de uma chave na base. Um campo inválido sai sozinho.
function parseBaseProperty(raw: unknown, warn: Warn, base: string, key: string): BasePropertyConfig | undefined {
  if (!isRecord(raw)) {
    warnAt(warn, base, key, 'a entrada da chave deve ser um objeto')
    return undefined
  }
  const out: BasePropertyConfig = {}
  if (Object.hasOwn(raw, 'format')) {
    if (typeof raw.format === 'string' && FORMATS.has(raw.format)) out.format = raw.format as PropertyFormat
    else warnAt(warn, base, key, `format desconhecido ${JSON.stringify(raw.format)}`)
  }
  if (Object.hasOwn(raw, 'options')) {
    if (Array.isArray(raw.options)) {
      const seen = new Set<string>()
      out.options = []
      for (const item of raw.options) {
        const option = parseOption(item, seen, warn, base, key)
        if (option) out.options.push(option)
      }
    } else warnAt(warn, base, key, 'options deve ser uma lista')
  }
  if (Object.hasOwn(raw, 'visibility')) {
    if (typeof raw.visibility === 'string' && VISIBILITIES.has(raw.visibility)) out.visibility = raw.visibility as Visibility
    else warnAt(warn, base, key, `visibility desconhecida ${JSON.stringify(raw.visibility)}`)
  }
  if (raw.protected === true) out.protected = true
  if (Object.hasOwn(raw, 'relation')) {
    const relation = normalizeRelation(raw.relation)
    if (relation.target !== undefined) out.relation = relation.target
    else warnAt(warn, base, key, relation.reason)
  }
  if (Object.hasOwn(raw, 'limit')) {
    if (raw.limit === 1) out.limit = 1
    else warnAt(warn, base, key, `limit deve ser 1, não ${JSON.stringify(raw.limit)}`)
  }
  return out
}

function parseOrder(raw: unknown, warn: Warn, base: string): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    warnAt(warn, base, null, 'order deve ser uma lista')
    return []
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') warnAt(warn, base, null, `item de order não é texto ${JSON.stringify(item)}`)
    else if (seen.has(nfc(item))) warnAt(warn, base, null, `item de order repetido ${JSON.stringify(item)}`)
    else {
      seen.add(nfc(item))
      out.push(item)
    }
  }
  return out
}

/**
 * O `bases` da v2, já validado como objeto. Entrada de base ou de chave que não é objeto sai
 * com aviso; dentro dela, só o campo inválido sai. Nunca lança; tudo em `Map`, então
 * `__proto__` é uma chave como outra.
 */
export function parseBases(raw: Record<string, unknown>, warn: Warn = () => {}): Map<string, BaseConfig> {
  const out = new Map<string, BaseConfig>()
  for (const [path, entry] of Object.entries(raw)) {
    if (!isRecord(entry)) {
      warnAt(warn, path, null, 'a entrada da base deve ser um objeto')
      continue
    }
    const properties = new Map<string, BasePropertyConfig>()
    if (Object.hasOwn(entry, 'properties')) {
      if (isRecord(entry.properties)) {
        for (const [key, settings] of Object.entries(entry.properties)) {
          const parsed = parseBaseProperty(settings, warn, path, key)
          if (parsed) properties.set(key, parsed)
        }
      } else warnAt(warn, path, null, 'properties da base deve ser um objeto')
    }
    out.set(path, { order: parseOrder(Object.hasOwn(entry, 'order') ? entry.order : undefined, warn, path), properties })
  }
  return out
}

// ─── Casamento entrada ↔ base ─────────────────────────────────────────────────

const fileName = (p: string): string => p.slice(p.lastIndexOf('/') + 1)

// Atribuição global das entradas às bases que existem: exato; depois NFC sem caixa; depois o
// mesmo nome de arquivo, só entre entradas que sobraram e bases sem entrada própria. Em cada
// etapa só casa par único dos dois lados: ambíguo fica sem par.
function assignEntries(entries: Iterable<string>, allBases: readonly string[]): Map<string, string> {
  const freeEntries = new Set(entries)
  const freeBases = new Set(allBases)
  const pairs = new Map<string, string>() // base → entrada

  for (const base of [...freeBases]) {
    if (freeEntries.has(base)) {
      pairs.set(base, base)
      freeEntries.delete(base)
      freeBases.delete(base)
    }
  }

  const byStage = (keyOf: (p: string) => string) => {
    const entryGroups = new Map<string, string[]>()
    for (const e of freeEntries) {
      const k = keyOf(e)
      entryGroups.set(k, [...(entryGroups.get(k) ?? []), e])
    }
    const baseGroups = new Map<string, string[]>()
    for (const b of freeBases) {
      const k = keyOf(b)
      baseGroups.set(k, [...(baseGroups.get(k) ?? []), b])
    }
    for (const [k, bases] of baseGroups) {
      const found = entryGroups.get(k)
      if (bases.length !== 1 || !found || found.length !== 1) continue
      pairs.set(bases[0], found[0])
      freeEntries.delete(found[0])
      freeBases.delete(bases[0])
    }
  }
  byStage(foldKey)
  byStage(p => foldKey(fileName(p)))
  return pairs
}

/** A entrada de `bases` que vale para `basePath`, ou undefined (sem entrada, ou ambígua). */
export function matchBaseEntry(
  entries: Iterable<string>, basePath: string, allBases: readonly string[],
): string | undefined {
  return assignEntries(entries, allBases).get(basePath)
}

/**
 * A base de `allBases` que o alvo `target` cita, pela regra de `matchBaseEntry` para um caminho só:
 * exato; NFC sem caixa; nome de arquivo. Sem par, ou ambíguo, é undefined.
 */
export function matchBasePath(target: string, allBases: readonly string[]): string | undefined {
  return assignEntries([target], allBases).keys().next().value
}

/** As entradas que não casam com nenhuma base de `allBases`, na ordem em que vêm. */
export function orphanEntries(entries: Iterable<string>, allBases: readonly string[]): string[] {
  const list = [...entries]
  const used = new Set(assignEntries(list, allBases).values())
  return list.filter(e => !used.has(e))
}

// ─── Visão efetiva ────────────────────────────────────────────────────────────

export interface BaseView {
  /** Caminho do `.base` da nota; null = nota sem base (vale só a configuração geral). */
  path: string | null
  /** O formato efetivo da chave, dado o tipo de disco dela. */
  format(key: string, type: PropertyType): PropertyFormat
  /** As opções: as da base quando declaradas (mesmo vazias), senão o `select` geral com as cores dele. */
  options(key: string): OptionConfig[] | undefined
  /** As cores por valor: das opções da base quando declaradas, senão o `colors` geral. */
  colors(key: string): Map<string, ChipColor> | undefined
  visibility(key: string): Visibility
  isProtected(key: string): boolean
  /** O alvo da relação (pasta ou `.base`): o da entrada da base, senão o geral. Não olha o formato. */
  relationTarget(key: string): string | undefined
  /** O limite que a entrada da base declara. Não olha se a chave é relação. */
  relationLimit(key: string): 1 | undefined
  /** As chaves com entrada na base: na ordem de `order`, depois o resto na ordem do arquivo. */
  managedKeys(): string[]
  order: string[]
  /** A entrada da chave na base (exata, depois em NFC, depois sem caixa), ou undefined. */
  declared(key: string): BasePropertyConfig | undefined
}

function lookup<T>(map: Map<string, T> | undefined, key: string): T | undefined {
  if (!map) return undefined
  if (map.has(key)) return map.get(key)
  const found = findKey(map.keys(), key)
  return found === undefined ? undefined : map.get(found)
}

/** A visão de uma nota da base `basePath` (null = nota sem base). */
export function baseView(config: PropertyConfig, basePath: string | null, allBases: readonly string[]): BaseView {
  const entryName = basePath === null || !config.bases ? undefined : matchBaseEntry(config.bases.keys(), basePath, allBases)
  const base = entryName === undefined ? undefined : config.bases?.get(entryName)
  const declared = (key: string) => lookup(base?.properties, key)
  const relationTarget = (key: string) => declared(key)?.relation ?? lookup(config.relation, key)

  const options = (key: string): OptionConfig[] | undefined => {
    const own = declared(key)?.options
    if (own) return own
    const select = lookup(config.select, key)
    if (!select) return undefined
    const colors = lookup(config.colors, key)
    return select.map(name => {
      // A mesma regra do `chipColor`: o nome exato, depois em NFC.
      const color = colors && (colors.get(name) ?? [...colors].find(([v]) => nfc(v) === nfc(name))?.[1])
      return color ? { name, color } : { name }
    })
  }

  const compatible = (key: string, format: PropertyFormat, type: PropertyType) =>
    FORMAT_DISK_TYPE[format] === type && (format !== 'relation' || relationTarget(key) !== undefined)

  return {
    path: basePath,
    format(key, type) {
      const f = declared(key)?.format
      if (f && compatible(key, f, type)) return f
      switch (type) {
        case 'text': return options(key) !== undefined ? 'select' : 'text'
        case 'multitext': return relationTarget(key) !== undefined ? 'relation' : 'multi-select'
        case 'tags':
        case 'aliases': return 'multi-select'
        default: return type
      }
    },
    options,
    colors(key) {
      const own = declared(key)?.options
      if (!own) return lookup(config.colors, key)
      const out = new Map<string, ChipColor>()
      for (const o of own) if (o.color) out.set(o.name, o.color)
      return out.size > 0 ? out : undefined
    },
    visibility: key => declared(key)?.visibility ?? 'always',
    isProtected: key => declared(key)?.protected === true,
    relationTarget,
    relationLimit: key => declared(key)?.limit,
    managedKeys() {
      if (!base) return []
      const keys = [...base.properties.keys()]
      const first: string[] = []
      for (const name of base.order) {
        const k = findKey(keys, name)
        if (k !== undefined && !first.includes(k)) first.push(k)
      }
      return [...first, ...keys.filter(k => !first.includes(k))]
    },
    order: base?.order ?? [],
    declared,
  }
}

/** Nome de opção que a v2 aceita, já aparado: não vazio, sem quebra de linha, até 10.000 unidades. */
export function isValidOptionName(name: string): boolean {
  return name !== '' && !LINE_BREAK_RE.test(name) && name.length <= MAX_OPTION
}
