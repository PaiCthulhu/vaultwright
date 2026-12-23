// O que as rotas do histórico (`app/api/vault/[slug]/history/**`) respondem, e a tradução dos erros.
// Nada aqui grava, nem no histórico: o que mudou no disco e ainda não foi guardado só se compara.
import { setImmediate as yieldLoop } from 'timers/promises'
import type { NextResponse } from 'next/server'
import type { VaultConfig } from '@/types'
import { loadVaultIgnore } from '@/builder/vault-ignore'
import { dbGetDisplayNames } from '@/lib/db'
import { yamlString } from '@/lib/frontmatter-edit'
import { NotHistoryNote, isGone } from '@/lib/history-capture'
import { HistoryError, isShownPath, noteNotFound, openNote, versionOf } from '@/lib/history-note'
import {
  HistoryUnavailable, hashOf, readHistory, type HistoryDb, type HistoryVersion, type VersionSource,
} from '@/lib/history-store'
import { renderVersion, versionChanges, versionTitle, type RenderedVersion, type VersionChange } from '@/lib/history-view'
import { runRebuild } from '@/lib/rebuild'
import { json } from '@/lib/vault-session'
import { codeOf } from '@/lib/vault-write'

export const PAGE_SIZE = 50
/** O texto de um valor, no resumo de uma versão, é cortado neste tamanho (e ganha `…`). */
export const CHANGE_TEXT_MAX = 300

// ─── Respostas ────────────────────────────────────────────────────────────────

export interface VersionItem {
  id: number
  at: number
  source: VersionSource
  username: string | null
  /** null = sem nome de exibição, sem usuário, ou de um usuário que não existe mais. */
  displayName: string | null
  operationId: string | null
  /** Em relação à versão anterior; [] = nada que se veja. */
  changes: VersionChange[]
}

export interface HistoryList {
  /** O disco está guardado como a última versão, tem algo ainda não guardado, ou não tem a nota. */
  current: 'saved' | 'unsaved' | 'deleted'
  versions: VersionItem[]
  /** O `before` da página seguinte; null = acabou. */
  next: number | null
}

export interface VersionView {
  version: VersionItem
  rendered: RenderedVersion
  /** O conteúdo é o que está no disco agora. */
  isCurrent: boolean
}

export interface DeletedNote {
  path: string
  title: string
  at: number
  /** A última versão com conteúdo: a que se vê e se recupera. */
  versionId: number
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
const SUMMARIES_MAX_CHARS = 4_000_000
const summaries = new Map<string, string>()
let summariesChars = 0

/** Esvazia os resumos guardados (testes). */
export function forgetSummaries(): void {
  summaries.clear()
  summariesChars = 0
}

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
  summaries.set(key, text)
  summariesChars += key.length + text.length
  for (const oldest of summaries.keys()) {
    if (summariesChars <= SUMMARIES_MAX_CHARS) break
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

function changesOf(vault: VaultConfig, v: HistoryVersion, prev: HistoryVersion | null): Promise<VersionChange[]> {
  const key = JSON.stringify(['changes', prev && [prev.path, prev.hash], v.path, v.hash])
  return summarized(key, () =>
    versionChanges(
      prev && { path: prev.path, bytes: contentOf(vault, prev.hash) },
      { path: v.path, bytes: contentOf(vault, v.hash) },
    ).map(c => (c.kind === 'property' ? { ...c, before: cut(c.before), after: cut(c.after) } : c)),
  )
}

async function itemsOf(vault: VaultConfig, versions: HistoryVersion[]): Promise<VersionItem[]> {
  const names = dbGetDisplayNames(versions.flatMap(v => v.username ?? []))
  const items: VersionItem[] = []
  for (const v of versions) {
    const { id, at, source, username, operationId } = v
    const displayName = username !== null && Object.hasOwn(names, username) ? names[username] : null
    const changes = await changesOf(vault, v, inHistory(vault, h => h.previous(v)))
    items.push({ id, at, source, username, displayName, operationId, changes })
  }
  return items
}

/** Uma página das versões da nota, da mais nova para a mais velha, a partir de `before` (fora ela). */
export async function listVersions(vault: VaultConfig, path: string, before?: number): Promise<HistoryList> {
  const note = await openNote(vault, path)
  const { versions, next } = note.last
    ? inHistory(vault, h => h.versions(note.path, { limit: PAGE_SIZE, before }))
    : { versions: [], next: null }
  const current = !note.disk ? 'deleted' : note.last?.hash === hashOf(note.disk.bytes) ? 'saved' : 'unsaved'
  return { current, versions: await itemsOf(vault, versions), next }
}

/** Uma versão renderizada no caminho de hoje da nota, que é onde ela voltaria. */
export async function showVersion(vault: VaultConfig, path: string, id: number): Promise<VersionView> {
  const note = await openNote(vault, path)
  const v = versionOf(vault, note, id)
  const prev = inHistory(vault, h => h.previous(v))
  const bytes = inHistory(vault, h => h.content(v.hash))
  const [version] = await itemsOf(vault, [v])
  return {
    version,
    rendered: await renderVersion(vault, note.path, bytes, contentOf(vault, prev?.hash ?? null)),
    isCurrent: note.disk !== null && hashOf(note.disk.bytes) === v.hash,
  }
}

/** As notas apagadas, a mais recente primeiro: as que o scanner veria e que não voltaram ao disco. */
export async function listDeleted(vault: VaultConfig): Promise<DeletedNote[]> {
  const ig = loadVaultIgnore(vault.path)
  const notes: DeletedNote[] = []
  for (const [i, { path, at, versionId }] of (readHistory(vault.path, h => h.deleted()) ?? []).entries()) {
    if (i > 0 && i % 50 === 0) await yieldLoop()
    if (!isShownPath(path, ig) || !isGone(vault.path, path)) continue
    notes.push({ path, title: await titleOf(vault, path, versionId), at, versionId })
  }
  return notes
}

// O conteúdo só decide o título com `titleProperty`.
async function titleOf(vault: VaultConfig, path: string, versionId: number): Promise<string> {
  const property = vault.titleProperty?.trim() ? vault.titleProperty : null
  if (property === null) return path.slice(path.lastIndexOf('/') + 1)
  const hash = inHistory(vault, h => h.version(versionId)?.hash ?? null)
  if (hash === null) throw new HistoryUnavailable(undefined) // o banco foi trocado no meio
  return summarized(JSON.stringify(['title', property, path, hash]), () =>
    versionTitle(vault, path, inHistory(vault, h => h.content(hash))),
  )
}

// ─── Em volta das rotas ───────────────────────────────────────────────────────

/** Depois de uma restauração que gravou: o log e o build com a nota na frente, sem esperar. */
export function afterRestore(who: { slug: string; username: string }, notePath: string, version: number): void {
  console.log(`[history] ${yamlString(who.username)} ${yamlString(who.slug)} ${yamlString(notePath)} restore ${version}`)
  void runRebuild(who.slug, { first: [notePath] }).catch(err =>
    console.error(`[history] erro ao pedir o build de ${JSON.stringify(who.slug)}:`, err),
  )
}

/** O erro como resposta: `{ error, code }`, menos no 500. */
export function historyErrorResponse(err: unknown, slug: string): NextResponse {
  const refused = err instanceof NotHistoryNote ? noteNotFound() : err
  if (refused instanceof HistoryError) return json({ error: refused.message, code: refused.code }, refused.status)
  if (err instanceof HistoryUnavailable) {
    // Só a mensagem: a causa pode trazer caminho da máquina.
    console.warn(`[history] ${JSON.stringify(slug)}: ${err.message}`)
    return json({ error: 'O histórico deste vault não está disponível agora', code: 'unavailable' }, 503)
  }
  // Um erro do sistema também traz caminho: dele, só o código.
  console.error(`[history] erro na rota do histórico de ${JSON.stringify(slug)}:`, codeOf(err) || err)
  return json({ error: 'Erro no histórico' }, 500)
}
