// O que as rotas do histórico (`app/api/vault/[slug]/history/**`) respondem, e a tradução dos erros.
// Nada aqui grava, nem no histórico: o que mudou no disco e ainda não foi guardado só se compara.
import { setImmediate as yieldLoop } from 'timers/promises'
import type { NextResponse } from 'next/server'
import type { VaultConfig } from '@/types'
import { loadVaultIgnore } from '@/builder/vault-ignore'
import { dbGetPeople } from '@/lib/db'
import { lostComments } from '@/lib/comment-move'
import { reasonOf } from '@/lib/error-reason'
import { yamlString } from '@/lib/frontmatter-edit'
import { NotHistoryNote, isGone } from '@/lib/history-capture'
import { HistoryError, isShownPath, noteNotFound, openNote, versionOf } from '@/lib/history-note'
import {
  DamagedContent, HistoryUnavailable, hashOf, readHistory, withPatience, type HistoryDb, type HistoryVersion, type VersionSource,
} from '@/lib/history-store'
import { renderVersion, valueMarks, versionChanges, versionTitle, type RenderedVersion, type VersionChange } from '@/lib/history-view'
import { operationRecords } from '@/lib/operation-list'
import { personOf } from '@/lib/person-label'
import type { PropertyOp } from '@/lib/property-ops'
import { parseOp } from '@/lib/property-ops-api'
import { runRebuild } from '@/lib/rebuild'
import { json } from '@/lib/vault-session'

export const PAGE_SIZE = 50
/** Quanto um pedido de leitura espera, ao todo, por um banco preso: a espera para o servidor inteiro. */
export const READ_PATIENCE_MS = 500
/** O texto de um valor, no resumo de uma versão, é cortado neste tamanho (e ganha `…`). */
export const CHANGE_TEXT_MAX = 300
/** Quantas mudanças uma versão traz; as outras só se contam (`moreChanges`). */
export const CHANGES_MAX = 50

// ─── Respostas ────────────────────────────────────────────────────────────────

/** A operação em massa de que uma versão veio. */
export interface VersionOperation {
  id: string
  /** null = o pedido guardado não se lê. */
  op: PropertyOp | null
  /** Quantas notas ela mudou. */
  notes: number
  /** Pode ser desfeita agora, e o vault deixa (`manageProperties`). */
  undoable: boolean
}

export interface VersionItem {
  id: number
  at: number
  source: VersionSource
  /** O de agora, se a conta que gravou existe; senão, o gravado. */
  username: string | null
  /** null = sem nome de exibição, sem usuário, ou sem conta conhecida. */
  displayName: string | null
  operationId: string | null
  /** Só na versão de origem `operation` que tem registro (a do desfazer não tem). */
  operation?: VersionOperation
  /** Em relação à versão anterior; [] = nada que se veja. Primeiro o que não é propriedade. */
  changes: VersionChange[]
  /** Quantas mudanças ficaram de fora de `changes`. */
  moreChanges?: number
  /** O conteúdo guardado não se lê: `changes` é [], e a versão não se vê nem se restaura. */
  damaged?: true
}

export interface HistoryList {
  /** O disco está guardado como a última versão, tem algo ainda não guardado, ou não tem a nota. */
  current: 'saved' | 'unsaved' | 'deleted'
  versions: VersionItem[]
  /** O `before` da página seguinte; null = acabou. */
  next: number | null
}

export interface VersionView {
  /** null = o estado atual (`id=current`), que pode não estar guardado como versão. */
  version: VersionItem | null
  rendered: RenderedVersion
  /** Uma marca por chave, para comparar com outra versão (`valueMarks`); null = a nota não se lê. */
  marks: [key: string, mark: string][] | null
  /** O conteúdo é o que está no disco agora. */
  isCurrent: boolean
}

export interface DeletedNote {
  path: string
  title: string
  at: number
  /** A última versão com conteúdo: a que se vê e se recupera. */
  versionId: number
  /** Quantos comentários ficaram sem ela; ausente = nenhum, ou comentários desligados no vault. */
  comments?: number
}

/** Uma nota que não está no vault nem entre as apagadas, mas tem comentários. */
export interface LostNote {
  path: string
  title: string
  comments: number
}

export interface DeletedList {
  notes: DeletedNote[]
  /** Ausente = nenhuma. */
  lost?: LostNote[]
}

/** Número de versão num parâmetro da URL; null = inválido. */
export function idParam(v: string | null): number | null {
  const n = v !== null && /^\d+$/.test(v) ? Number(v) : 0
  return isVersionId(n) ? n : null
}

export const isVersionId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0

// ─── Resumos em memória ───────────────────────────────────────────────────────

// Comparar duas versões, ou achar o título de uma, pode levar décimos de segundo com um frontmatter
// feito para isso. O resultado só depende do que está na chave (hashes e caminhos, não números de
// versão): ela não confunde vaults nem um banco que foi trocado. Os mais velhos saem primeiro.
export const SUMMARIES_MAX_CHARS = 4_000_000
/** O limite em uso: os testes o baixam. */
export const summaryLimit = { maxChars: SUMMARIES_MAX_CHARS }
const summaries = new Map<string, string>()
let summariesChars = 0

/** Esvazia os resumos guardados (testes). */
export function forgetSummaries(): void {
  summaries.clear()
  summariesChars = 0
}

/** Quanto está guardado (testes). */
export const summariesSize = () => ({ entries: summaries.size, chars: summariesChars })

function dropSummary(key: string): void {
  const text = summaries.get(key)
  if (text !== undefined && summaries.delete(key)) summariesChars -= key.length + text.length
}

// Guarda o JSON, que tem tamanho conhecido e ninguém altera por fora.
async function summarized<T>(key: string, compute: () => T): Promise<T> {
  let text = summaries.get(key)
  if (text === undefined) {
    // Uma conta por volta do event loop: a lista faz até 50.
    await yieldLoop()
    text = JSON.stringify(compute())
  }
  dropSummary(key)
  const size = key.length + text.length
  // Um resumo enorme tiraria os outros todos.
  if (size <= summaryLimit.maxChars / 10) {
    summaries.set(key, text)
    summariesChars += size
  }
  for (const oldest of summaries.keys()) {
    if (summariesChars <= summaryLimit.maxChars) break
    dropSummary(oldest)
  }
  return JSON.parse(text) as T
}

// ─── Leitura ──────────────────────────────────────────────────────────────────

// Lê do banco que acabou de responder. Se ele sumiu no meio, é erro, não "sem histórico".
function inHistory<T>(vault: VaultConfig, fn: (h: HistoryDb) => T): T {
  const found = readHistory(vault.path, h => ({ value: fn(h) }))
  if (!found) throw new HistoryUnavailable(undefined)
  return found.value
}

const contentOf = (vault: VaultConfig, hash: string | null): Buffer | null =>
  hash === null ? null : inHistory(vault, h => h.content(hash))

function cut(text: string | null): string | null {
  if (text === null || text.length <= CHANGE_TEXT_MAX) return text
  // Sem deixar meio caractere no fim.
  return `${text.slice(0, CHANGE_TEXT_MAX).replace(/[\uD800-\uDBFF]$/, '')}…`
}

type Summary = Pick<VersionItem, 'changes' | 'moreChanges' | 'damaged'>

// `prev.bytes` undefined = a anterior tem conteúdo, mas ele não se lê: só se sabe que mudou, como em
// `versionChanges` com uma nota ilegível.
function summaryOf(
  prev: { path: string; bytes: Buffer | null | undefined } | null, cur: { path: string; bytes: Buffer | null },
): Summary {
  const all = versionChanges(prev && { path: prev.path, bytes: prev.bytes === undefined ? NOT_UTF8 : prev.bytes }, cur)
  // Na ordem de `versionChanges`, com o texto por último. O limite só corta propriedades.
  const isProperty = (c: VersionChange) => c.kind === 'property'
  let room = CHANGES_MAX - all.filter(c => !isProperty(c)).length
  const changes = all
    .filter(c => !isProperty(c) || room-- > 0)
    .map(c => (c.kind === 'property' ? { ...c, before: cut(c.before), after: cut(c.after) } : c))
  return { changes, ...(all.length > changes.length && { moreChanges: all.length - changes.length }) }
}

const NOT_UTF8 = Buffer.from([0xff])

// O que muda com um conteúdo danificado não se guarda: o banco pode ser trocado por um inteiro.
async function changesOf(vault: VaultConfig, v: HistoryVersion, prev: HistoryVersion | null): Promise<Summary> {
  const cur = () => ({ path: v.path, bytes: contentOf(vault, v.hash) })
  const key = JSON.stringify(['changes', prev && [prev.path, prev.hash], v.path, v.hash])
  try {
    return await summarized(key, () => summaryOf(prev && { path: prev.path, bytes: contentOf(vault, prev.hash) }, cur()))
  } catch (e) {
    if (!(e instanceof DamagedContent)) throw e
  }
  try {
    return summaryOf(prev && { path: prev.path, bytes: undefined }, cur())
  } catch (e) {
    if (!(e instanceof DamagedContent)) throw e
    return { changes: [], damaged: true }
  }
}

// As operações das versões dadas, lidas uma vez só. Sem elas as versões seguem úteis: uma falha aqui
// não derruba a lista.
function operationsOf(vault: VaultConfig, versions: HistoryVersion[]): Map<string, VersionOperation> {
  const ids = new Set(versions.flatMap(v => (v.source === 'operation' ? (v.operationId ?? []) : [])))
  if (ids.size === 0) return new Map()
  try {
    return new Map(operationRecords(vault, ids).map(({ id, op, notes, undoable }) => [id, { id, op: parseOp(op), notes, undoable }]))
  } catch (e) {
    console.warn(`[history] ${JSON.stringify(vault.slug)}: ${reasonOf(e)}`)
    return new Map()
  }
}

async function itemsOf(vault: VaultConfig, versions: HistoryVersion[]): Promise<VersionItem[]> {
  const people = dbGetPeople(versions.flatMap(v => v.userUid ?? []))
  const operations = operationsOf(vault, versions)
  const items: VersionItem[] = []
  for (const v of versions) {
    const { id, at, source, operationId } = v
    const { username, displayName } = personOf(people, v)
    const summary = await changesOf(vault, v, inHistory(vault, h => h.previous(v)))
    const operation = source === 'operation' && operationId !== null ? operations.get(operationId) : undefined
    items.push({ id, at, source, username, displayName, operationId, ...(operation && { operation }), ...summary })
  }
  return items
}

/** Uma página das versões da nota, da mais nova para a mais velha, a partir de `before` (fora ela). */
export const listVersions = (vault: VaultConfig, path: string, before?: number): Promise<HistoryList> =>
  withPatience(READ_PATIENCE_MS, () => readVersions(vault, path, before))

async function readVersions(vault: VaultConfig, path: string, before?: number): Promise<HistoryList> {
  const note = await openNote(vault, path)
  const { versions, next } = note.last
    ? inHistory(vault, h => h.versions(note.path, { limit: PAGE_SIZE, before }))
    : { versions: [], next: null }
  const current = !note.disk ? 'deleted' : note.last?.hash === hashOf(note.disk.bytes) ? 'saved' : 'unsaved'
  return { current, versions: await itemsOf(vault, versions), next }
}

/** Uma versão renderizada no caminho de hoje da nota, que é onde ela voltaria. */
export const showVersion = (vault: VaultConfig, path: string, id: number): Promise<VersionView> =>
  withPatience(READ_PATIENCE_MS, () => readVersion(vault, path, id))

async function readVersion(vault: VaultConfig, path: string, id: number): Promise<VersionView> {
  const note = await openNote(vault, path)
  const v = versionOf(vault, note, id)
  const bytes = inHistory(vault, h => h.content(v.hash))
  const [version] = await itemsOf(vault, [v])
  return {
    version,
    rendered: await renderVersion(vault, note.path, bytes),
    marks: valueMarks(bytes),
    isCurrent: note.disk !== null && hashOf(note.disk.bytes) === v.hash,
  }
}

/** O estado atual, do disco, renderizado como uma versão. Não o guarda: só lê. */
export const showCurrent = (vault: VaultConfig, path: string): Promise<VersionView> =>
  withPatience(READ_PATIENCE_MS, () => readCurrent(vault, path))

async function readCurrent(vault: VaultConfig, path: string): Promise<VersionView> {
  const note = await openNote(vault, path)
  if (!note.disk) throw noteNotFound()
  const { bytes } = note.disk
  return {
    version: null, rendered: await renderVersion(vault, note.path, bytes), marks: valueMarks(bytes), isCurrent: true,
  }
}

const fileNameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

/**
 * As notas apagadas, a mais recente primeiro: as que o scanner veria e que não voltaram ao disco. Com
 * os comentários ligados, quantos cada uma tem, e os caminhos que só eles lembram.
 */
export async function listDeleted(vault: VaultConfig): Promise<DeletedList> {
  const notes = await withPatience(READ_PATIENCE_MS, () => readDeleted(vault))
  if (vault.comments !== true) return { notes }
  const groups = await lostComments(vault)
  const counted = notes.map(n => {
    const key = n.path.toLowerCase()
    const group = groups.get(key)
    groups.delete(key)
    return group ? { ...n, comments: group.count } : n
  })
  const lost = Array.from(groups.values(), g => ({ path: g.path, title: fileNameOf(g.path), comments: g.count }))
    .sort((a, b) => a.path.localeCompare(b.path))
  return lost.length > 0 ? { notes: counted, lost } : { notes: counted }
}

async function readDeleted(vault: VaultConfig): Promise<DeletedNote[]> {
  const ig = loadVaultIgnore(vault.path)
  const notes: DeletedNote[] = []
  for (const [i, { path, at, versionId }] of (readHistory(vault.path, h => h.deleted()) ?? []).entries()) {
    if (i > 0 && i % 50 === 0) await yieldLoop()
    if (!isShownPath(path, ig) || !isGone(vault.path, path)) continue
    notes.push({ path, title: await titleOf(vault, path, versionId), at, versionId })
  }
  return notes
}

// O conteúdo só decide o título com `titleProperty`; se ele não se lê, vale o nome do arquivo.
async function titleOf(vault: VaultConfig, path: string, versionId: number): Promise<string> {
  const property = vault.titleProperty?.trim() ? vault.titleProperty : null
  const fileName = fileNameOf(path)
  if (property === null) return fileName
  const hash = inHistory(vault, h => h.version(versionId)?.hash ?? null)
  if (hash === null) throw new HistoryUnavailable(undefined) // o banco foi trocado no meio
  try {
    return await summarized(JSON.stringify(['title', property, path, hash]), () =>
      versionTitle(vault, path, inHistory(vault, h => h.content(hash))),
    )
  } catch (e) {
    if (e instanceof DamagedContent) return fileName
    throw e
  }
}

// ─── Em volta das rotas ───────────────────────────────────────────────────────

/** Depois de uma restauração que gravou: o log e o build com a nota na frente, sem esperar. */
export function afterRestore(who: { slug: string; username: string }, notePath: string, version: number): void {
  console.log(`[history] ${yamlString(who.username)} ${yamlString(who.slug)} ${yamlString(notePath)} restore ${version}`)
  void runRebuild(who.slug, { first: [notePath] }).catch(err =>
    console.error(`[history] erro ao pedir o build de ${JSON.stringify(who.slug)}: ${reasonOf(err)}`),
  )
}

/** O erro como resposta: `{ error, code }`, menos no 500. */
export function historyErrorResponse(err: unknown, slug: string): NextResponse {
  const refused = err instanceof NotHistoryNote ? noteNotFound() : err
  if (refused instanceof HistoryError) return json({ error: refused.message, code: refused.code }, refused.status)
  if (err instanceof DamagedContent) {
    return json({ error: 'O conteúdo guardado desta versão está danificado', code: 'damaged' }, 422)
  }
  if (err instanceof HistoryUnavailable) {
    // Só a mensagem: a causa pode trazer caminho da máquina.
    console.warn(`[history] ${JSON.stringify(slug)}: ${err.message}`)
    return json({ error: 'O histórico deste vault não está disponível agora', code: 'unavailable' }, 503)
  }
  console.error(`[history] erro na rota do histórico de ${JSON.stringify(slug)}: ${reasonOf(err)}`)
  return json({ error: 'Erro no histórico' }, 500)
}
