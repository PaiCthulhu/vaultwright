import { parseDocument } from 'yaml'
import { foldKey } from '../lib/nfc'
import { evalBaseFilter, filterKeys, looseKeys, parseBaseFilter, type BaseNote, type ParsedFilter } from './base-filter'
import { compareText } from './plugins/properties'
import type { BaseSummary } from './types'

// Bases do Obsidian (`.base`): o grupo de cada uma são as notas que o filtro global aceita.
// Só lê; nada aqui grava no vault. As regras estão no contrato do build (docs/build-output.md, Bases).

export interface BaseGroup {
  /** Caminho do `.base` no vault, com a extensão. */
  path: string
  supported: boolean
  /** Só numa base não suportada: por quê, em pt-BR. */
  reason?: string
  /** Caminhos das notas do grupo (sem `.md`), em ordem pt-BR; vazio numa base não suportada. */
  notes: string[]
  filterKeys: string[]
  viewFilterKeys: string[]
  formulaKeys: string[]
}

export interface BaseSet {
  /** Todas as bases, em ordem pt-BR do caminho. */
  groups: BaseGroup[]
  /** Nota (sem `.md`) → a única base suportada a que ela pertence. */
  baseOf: Map<string, string>
  /** Nota (sem `.md`) → as bases suportadas, duas ou mais, a que ela pertence (em ordem pt-BR). */
  conflicts: Map<string, string[]>
}

export type { BaseSummary }

/** Um `.base` lido do disco; `text` null quando a leitura falhou. */
export interface BaseFile {
  path: string
  text: string | null
}

function isMap(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === 'object' && !Array.isArray(x)
}

function own(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined
}

type ReadBase =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; reason: string }

// Um alias que cita o próprio nó (`a: &a [*a]`) vira um objeto circular no `toJS`, e quem
// caminha pelo resultado (o filtro, as chaves frouxas, a comparação) não terminaria. Busca em
// profundidade iterativa, com cada objeto visitado uma vez: linear, e sem pilha de chamadas.
function hasCycle(root: unknown): boolean {
  const done = new Set<object>()
  const onPath = new Set<object>()
  const stack: { node: object; children: unknown[]; i: number }[] = []
  const enter = (x: unknown): boolean => {
    if (x === null || typeof x !== 'object' || done.has(x)) return false
    if (onPath.has(x)) return true
    onPath.add(x)
    stack.push({ node: x, children: Array.isArray(x) ? x : Object.values(x), i: 0 })
    return false
  }
  if (enter(root)) return true
  while (stack.length > 0) {
    const top = stack[stack.length - 1]
    if (top.i < top.children.length) {
      if (enter(top.children[top.i++])) return true
    } else {
      stack.pop()
      onPath.delete(top.node)
      done.add(top.node)
    }
  }
  return false
}

// Lê o YAML do `.base`. Nunca lança: um arquivo ilegível vira uma base não suportada.
// `text` null: o arquivo não pôde ser lido do disco.
function readBase(text: string | null): ReadBase {
  if (text === null) return { ok: false, reason: 'não consegui ler o arquivo' }
  const src = text.startsWith('﻿') ? text.slice(1) : text
  try {
    const doc = parseDocument(src)
    if (doc.errors.length > 0) {
      const line = doc.errors[0].linePos?.[0]?.line
      return { ok: false, reason: line === undefined ? 'YAML ilegível' : `YAML ilegível (linha ${line})` }
    }
    const data: unknown = doc.toJS()
    if (data === null || data === undefined) return { ok: true, data: {} }
    if (hasCycle(data)) return { ok: false, reason: 'YAML com alias recursivo' }
    if (!isMap(data)) return { ok: false, reason: 'o .base não é um mapa YAML' }
    return { ok: true, data }
  } catch {
    return { ok: false, reason: 'YAML ilegível' }
  }
}

function viewFilterKeysOf(data: Record<string, unknown>): string[] {
  const views = own(data, 'views')
  if (!Array.isArray(views)) return []
  // Uma lista só: o looseKeys já tira as repetidas entre as visões.
  return looseKeys(views.map(v => (isMap(v) ? own(v, 'filters') : undefined)))
}

function formulaKeysOf(data: Record<string, unknown>): string[] {
  const formulas = own(data, 'formulas')
  return isMap(formulas) ? looseKeys(Object.values(formulas)) : []
}

function resolveOne(file: BaseFile, notes: BaseNote[]): BaseGroup {
  const read = readBase(file.text)
  if (!read.ok) {
    return { path: file.path, supported: false, reason: read.reason, notes: [], filterKeys: [], viewFilterKeys: [], formulaKeys: [] }
  }
  const raw = own(read.data, 'filters')
  const base = { path: file.path, viewFilterKeys: viewFilterKeysOf(read.data), formulaKeys: formulaKeysOf(read.data) }
  const parsed = parseBaseFilter(raw)
  if (!parsed.ok) return { ...base, supported: false, reason: parsed.reason, notes: [], filterKeys: looseKeys(raw) }
  const keys = filterKeys(parsed.filter)
  const accepted: string[] = []
  for (const n of notes) {
    const v = evalBaseFilter(parsed.filter, n)
    if (v === null) {
      return { ...base, supported: false, reason: `resultado indefinido na nota "${n.path}"`, notes: [], filterKeys: keys }
    }
    if (v) accepted.push(n.path)
  }
  return { ...base, supported: true, notes: accepted.sort(compareText), filterKeys: keys }
}

/** O filtro global de um `.base`, ou o motivo de o app não o entender. */
export function parsedFilterOf(text: string | null): ParsedFilter {
  const read = readBase(text)
  return read.ok ? parseBaseFilter(own(read.data, 'filters')) : read
}

/**
 * O filtro global de uma base sobre uma nota só: `null` = não dá para saber (uma nota não lida e um
 * filtro que lê propriedade). Base que o app não entende não aceita nota nenhuma.
 */
export function baseTester(text: string | null): (note: BaseNote) => boolean | null {
  const parsed = parsedFilterOf(text)
  return parsed.ok ? note => evalBaseFilter(parsed.filter, note) : () => false
}

/**
 * Resolve as bases do vault sobre as notas que o app mostra (as que viram página e são
 * listadas). Uma nota de duas ou mais bases suportadas vai para `conflicts`; base não
 * suportada não conta para isso.
 */
export function resolveBases(files: BaseFile[], notes: BaseNote[]): BaseSet {
  const groups = files.map(f => resolveOne(f, notes)).sort((a, b) => compareText(a.path, b.path))
  const owners = new Map<string, string[]>()
  for (const g of groups) {
    if (!g.supported) continue
    for (const n of g.notes) {
      const list = owners.get(n)
      if (list) list.push(g.path)
      else owners.set(n, [g.path])
    }
  }
  const baseOf = new Map<string, string>()
  const conflicts = new Map<string, string[]>()
  for (const n of [...owners.keys()].sort(compareText)) {
    const list = owners.get(n)!
    if (list.length === 1) baseOf.set(n, list[0])
    else conflicts.set(n, list)
  }
  return { groups, baseOf, conflicts }
}

/**
 * O conteúdo de `bases.json`. `rowsOf` dá as linhas de Propriedades de uma nota do grupo; as
 * chaves juntam em NFC sem caixa (fica a primeira grafia, na ordem das notas e das linhas).
 */
export function summarizeBases(
  set: BaseSet,
  rowsOf: (notePath: string) => readonly { key: string }[] | undefined,
): BaseSummary[] {
  return set.groups.map(g => {
    // Forma dobrada (NFC sem caixa) → a primeira grafia vista.
    const keys = new Map<string, string>()
    for (const n of g.notes) {
      for (const row of rowsOf(n) ?? []) {
        const folded = foldKey(row.key)
        if (!keys.has(folded)) keys.set(folded, row.key)
      }
    }
    return {
      path: g.path,
      supported: g.supported,
      ...(g.reason === undefined ? {} : { reason: g.reason }),
      noteCount: g.notes.length,
      keys: [...keys.values()].sort(compareText),
      filterKeys: g.filterKeys,
      viewFilterKeys: g.viewFilterKeys,
      formulaKeys: g.formulaKeys,
    }
  })
}
