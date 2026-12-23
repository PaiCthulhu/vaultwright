// Desfazer uma operação de estrutura inteira: a rodada que põe as notas e a configuração como eram,
// com o cálculo de `lib/undo-note.ts` e de `lib/undo-config.ts` e com a reserva, a pendência e o fim
// de rodada de `lib/property-ops.ts`.
//   - Só se desfaz a operação que terminou com tudo guardado, e só a mais nova por desfazer de cada
//     base. Uma que não se desfaz não trava as anteriores: o que ela mudou conta como edição.
//   - Cada nota é achada pelo número dela no histórico, depois de uma varredura: a renomeada é
//     seguida, a apagada é pulada. A que não está no disco sem o histórico saber por quê é falha,
//     nunca uma apagada.
//   - Nada que alguém editou se perde: a nota que não dá para voltar com certeza fica como está
//     (`kept`), e a que volta só é trocada com o estado de agora guardado. Sem o histórico, a rodada
//     para.
//   - A configuração vem depois das notas. Com notas que falharam ela volta mesmo assim, e o que
//     dependia delas fica para Continuar.
//   - A operação passa a `undone` só sem falhas, antes de a pendência sair. Abandonar não toca na
//     configuração nem no estado da operação.
//   - O desfazer não é uma operação: não entra em `operations`, e não há refazer. As versões que ele
//     grava têm origem `undo` e o id da pendência dele, que é também como uma rodada retomada
//     reconhece a nota que já voltou.
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { setTimeout as sleep } from 'timers/promises'
import { baseView } from '@/builder/vaultwright'
import { EMPTY_PROPERTY_CONFIG } from '@/builder/property-types'
import { noteTime } from '@/builder/scanner'
import { loadVaultIgnore, type VaultIgnore } from '@/builder/vault-ignore'
import { captured, flushCaptures, isGone, isHistoryNote, strictHistory } from '@/lib/history-capture'
import {
  DamagedContent, HistoryUnavailable, hashOf, isCorrupt, readHistory,
  type HistoryDb, type OperationFile, type OperationNote, type StoredOperation, type VersionMeta,
} from '@/lib/history-store'
import { SETTLE_MS, listNotes, pairRenames, sweepVault } from '@/lib/history-sweep'
import { foldKey } from '@/lib/nfc'
import { TYPES_CHANGED } from '@/lib/obsidian-types'
import { CONFIG_FILE, TYPES_FILE } from '@/lib/operation-history'
import { CONFIG_UNREADABLE, PropertyError } from '@/lib/property-messages'
import {
  BASE_CHANGED, OWNERSHIP_LOST, OperationRefused, analyze, busyRefusal, failureOf, finishRun, groupKeys, keyInUse, launch,
  newPending, noteFields, noteUsesKey, opHooks, otherBasesWith, parsePlan, persistQueue, prepared, readBases, readNoteBytes, slicer, state,
  statusOf, stillOwner, vaultNotes,
  type Failed, type FailureCode, type NoteBytes, type OpPlan, type OpPreview, type OpStatus, type PropertyOp, type RefusalCode,
  type Slot, type VaultNote,
} from '@/lib/property-ops'
import {
  STOPPED_STAMP, UNDO_PLAN, readPendingSync, removePending, writePending,
  type KeptNote, type KeptReason, type PendingFailure, type PendingOperation, type PendingUndo, type UndoneFile,
} from '@/lib/property-pending'
import { MAX_EDIT_ATTEMPTS } from '@/lib/property-store'
import { undoBaseFile, undoTypes, undoVaultwright, type FileSides, type FileUndo } from '@/lib/undo-config'
import { undoNote } from '@/lib/undo-note'
import { codeOf, readBytes, removeFileIfUnchanged, replaceFileIfUnchanged, writeNewFile } from '@/lib/vault-write'
import { CONFIG_CHANGED, parseSnapshot, recordWrite } from '@/lib/vaultwright-store'
import type { VaultConfig } from '@/types'

export interface UndoPreview {
  id: string
  base: string
  op: PropertyOp
  /** Quem fez a operação, e quando ela terminou. */
  username: string
  at: number
  /** Notas que voltam inteiras, e que voltam só nas chaves da operação. */
  whole: number
  keys: number
  /** Notas que ficam como estão, com o motivo em `keptNotes`. */
  kept: number
  keptNotes: KeptNote[]
  /** Notas apagadas depois da operação. */
  deleted: number
  /** Notas que já estão como antes. */
  done: number
  /** Notas que falhariam agora: ficam para Continuar. */
  failing: number
  files: UndoneFile[]
  refusal?: { code: RefusalCode }
}

/** Para os testes: roda logo antes de trocar um arquivo de configuração, para simular outro escritor. */
export const undoHooks: { beforeFile: (file: OperationFile) => void | Promise<void> } = { beforeFile: () => {} }

const HISTORY_FILE = '.vaultwright/history.db'
const FILES: readonly OperationFile[] = ['base', 'types', 'config']
const relOf = (file: OperationFile, op: StoredOperation): string =>
  file === 'base' ? op.base : file === 'types' ? TYPES_FILE : CONFIG_FILE

// ─── Quais operações se desfazem ──────────────────────────────────────────────

// O registro vem de um arquivo do vault: o plano que não se lê não se desfaz.
function planOf(op: StoredOperation): OpPlan | null {
  try {
    return parsePlan(op.plan)
  } catch {
    return null
  }
}

// O id da pendência do vault; null = não há. `undefined` = há uma que não se lê: pode ser de qualquer
// operação.
function pendingId(slug: string): string | null | undefined {
  const read = readPendingSync(slug)
  return read.kind === 'none' ? null : read.kind === 'ok' ? (read.pending.id ?? null) : undefined
}

// Uma queda entre o fim da operação e a saída da pendência dela deixa as duas coisas: ela ainda não acabou.
const isUndoable = (op: StoredOperation, pending: string | null | undefined): boolean =>
  (op.state === 'done' || op.state === 'abandoned') && op.complete && pending !== undefined && op.id !== pending && planOf(op) !== null

// Por base, a operação que se pode desfazer agora. `ops` vem da mais nova para a mais velha.
function latestOf(ops: readonly StoredOperation[], pending: string | null | undefined): Map<string, string> {
  const latest = new Map<string, string>()
  for (const op of ops) if (!latest.has(op.base) && isUndoable(op, pending)) latest.set(op.base, op.id)
  return latest
}

/** As operações guardadas no histórico, da mais nova para a mais velha. Lança `HistoryUnavailable`. */
export function listOperations(vault: VaultConfig, base?: string): (StoredOperation & { undoable: boolean })[] {
  const ops = readHistory(vault.path, h => h.operations(base === undefined ? {} : { base })) ?? []
  const latest = latestOf(ops, pendingId(vault.slug))
  return ops.map(op => ({ ...op, undoable: latest.get(op.base) === op.id }))
}

/** A operação da base (o caminho do `.base`) que se pode desfazer agora. Lança `HistoryUnavailable`. */
export function undoableOperation(vault: VaultConfig, base: string): StoredOperation | null {
  const ops = readHistory(vault.path, h => h.operations({ base })) ?? []
  const id = latestOf(ops, pendingId(vault.slug)).get(base)
  return ops.find(op => op.id === id) ?? null
}

/** A operação a desfazer, com o que o histórico guardou dela. */
export interface Undoing {
  op: StoredOperation
  plan: OpPlan
  notes: OperationNote[]
}

function unknown(): never {
  throw new PropertyError(404, 'Operação não encontrada', { code: 'no-operation' })
}

const find = (h: HistoryDb, id: string): StoredOperation => h.operation(id) ?? unknown()

function refusalOf(h: HistoryDb, op: StoredOperation, pending: string | null | undefined): RefusalCode | null {
  if (!isUndoable(op, pending)) return 'not-undoable'
  return latestOf(h.operations({ base: op.base }), pending).get(op.base) === op.id ? null : 'not-latest'
}

// A operação `id`, se é a vez dela. Confere também que o histórico aceita gravação.
const chosen = (vault: VaultConfig, id: string): Undoing =>
  strictHistory(vault.path, h => {
    const op = find(h, id)
    const code = refusalOf(h, op, pendingId(vault.slug))
    if (code) throw new OperationRefused(code)
    return { op, plan: planOf(op)!, notes: h.operationNotes(id) }
  })

/** A operação de um desfazer já começado (Continuar). Lança `HistoryUnavailable`, ou recusa. */
export function loadUndo(vault: VaultConfig, id: string): Undoing {
  return strictHistory(vault.path, h => {
    const op = h.operation(id)
    const plan = op && planOf(op)
    // `undone`: a rodada caiu com tudo pronto, e só falta a pendência sair.
    if (!op || !plan || (op.state !== 'undone' && !isUndoable(op, null))) throw new OperationRefused('not-undoable')
    return { op, plan, notes: h.operationNotes(id) }
  })
}

// ─── Erros ────────────────────────────────────────────────────────────────────

// O histórico parou de responder (e não é só um conteúdo estragado): nenhuma outra nota passaria.
const isDown = (e: unknown): boolean => e instanceof HistoryUnavailable && !(e instanceof DamagedContent) && !isCorrupt(e)

function undoFailure(e: unknown): Failed {
  if (!(e instanceof HistoryUnavailable)) return failureOf(e)
  return { reason: (isDown(e) ? 'history-unavailable' : 'history-damaged') satisfies FailureCode }
}

// O que `readHistory` leu; null = o banco saiu do lugar.
function stored<T>(vaultPath: string, fn: (h: HistoryDb) => T): T {
  const got = readHistory(vaultPath, h => ({ value: fn(h) }))
  if (!got) throw new HistoryUnavailable(undefined)
  return got.value
}

// ─── Uma nota ─────────────────────────────────────────────────────────────────

type NotePlan =
  | { kind: 'write'; note: NoteBytes; bytes: Buffer; whole: boolean }
  | { kind: 'same' }
  | { kind: 'kept'; reason: KeptReason }
  /** Não está no disco com o nome que o histórico conhece. */
  | { kind: 'missing' }

type Sides = Record<'before' | 'after', Buffer>
const sidesOf = (vaultPath: string, pair: OperationNote): Sides =>
  stored(vaultPath, h => ({ before: h.content(pair.before), after: h.content(pair.after) }))

// O mesmo cálculo para a rodada e para a prévia.
async function planNote(
  vaultPath: string, ig: VaultIgnore, plan: OpPlan, pair: OperationNote, sides: Sides, note: string,
): Promise<NotePlan> {
  const disk = await readNoteBytes(vaultPath, note, ig)
  if (!disk) return isGone(vaultPath, note) ? { kind: 'missing' } : { kind: 'kept', reason: 'hidden' }
  const r = undoNote(sides.before, sides.after, disk.bytes, plan, pair.mixed)
  if (r.kind === 'same' || r.kind === 'kept') return r
  // O histórico não guarda comentários: trocar um seria perder o estado de agora.
  if (!isHistoryNote(disk.path, disk.bytes) || !isHistoryNote(disk.path, r.bytes)) return { kind: 'kept', reason: 'unsafe' }
  return { kind: 'write', note: disk, bytes: r.bytes, whole: r.kind === 'whole' }
}

// ─── Configuração ─────────────────────────────────────────────────────────────

type StoredSides = Omit<FileSides, 'current'>

const sameBytes = (a: Buffer | null, b: Buffer | null): boolean => (a === null || b === null ? a === b : a.equals(b))

const lazy = <T>(fn: () => Promise<T>): (() => Promise<T>) => {
  let value: Promise<T> | undefined
  return () => (value ??= fn())
}

interface FilePlan {
  undo: FileUndo
  /** O resultado seria outro se nenhuma nota ainda usasse o nome que some. */
  waits: boolean
  /** Fica porque a propriedade criada continua em alguma nota. */
  inNotes?: true
}

interface ConfigInput {
  vault: VaultConfig
  op: StoredOperation
  plan: OpPlan
  allBases: string[]
  /** Alguma nota da operação ficou como está, ou falhou. */
  noteLeft: boolean
  /** Só na prévia: as notas que voltariam, e que por isso não contam como uso. */
  returning?: ReadonlySet<string>
  /** O que uma rodada deste desfazer já deixou em cada arquivo. */
  left?: ReadonlyMap<OperationFile, string | null>
}

// O cálculo dos três arquivos, com as notas como estão agora: só se chama depois delas.
function configPlanner({ vault, op, plan, allBases, noteLeft, returning, left }: ConfigInput) {
  const created = plan.kind === 'create' ? plan.key : plan.kind === 'duplicate' ? plan.copy! : undefined
  const renamed = plan.kind === 'rename' && foldKey(plan.to!) !== foldKey(plan.key) ? plan.to! : undefined
  // O nome que deixa de existir na base.
  const name = created ?? renamed

  // A propriedade criada continua em alguma nota da base: numa que ficou como está, ou numa posta
  // nela depois. A configuração dela é o que mostra e formata o valor que alguém escreveu ali.
  const stays = lazy(async () => {
    if (created === undefined) return false
    if (noteLeft) return true
    try {
      return groupKeys(await analyze(vault, op.base), created).some(k => !returning?.has(k.path))
    } catch (e) {
      if (e instanceof PropertyError && e.status === 404) return false // a base saiu do lugar
      throw e
    }
  })

  const context = { vault, config: null, base: op.base, allBases }
  const inUse = lazy(() => keyInUse(context, name!, returning))

  // Alguém passou a usar o nome depois de a operação começar?
  const newUse = lazy(async () => {
    for await (const n of vaultNotes(vault.path)) {
      if (returning?.has(n.path)) continue
      if (n.unread !== undefined || (noteUsesKey(n, name!) && !usedBefore(vault.path, n, name!, op.startedAt))) return true
    }
    const { before } = fileSides(vault, op, 'config')
    const then = { ...EMPTY_PROPERTY_CONFIG, ...(before && parseSnapshot(before)?.config) }
    return (await otherBasesWith(context, name!)).some(b => baseView(then, b, allBases).declared(name!) === undefined)
  })

  // O nome continua em uso no vault: a declaração e a configuração geral dele ficam. O arquivo que
  // ninguém tocou volta inteiro mesmo assim, se quem usa o nome já usava antes da operação: era
  // assim que o arquivo servia a ele.
  const isShared = async (file: OperationFile, current: Buffer | null, after: Buffer | null) => {
    if (name === undefined || !(await inUse())) return false
    const mine = left?.get(file)
    const untouched = sameBytes(current, after) || (mine !== undefined && mine === (current && hashOf(current)))
    return !untouched || (await newUse())
  }

  const calc = (file: OperationFile, s: FileSides, shared = false): FileUndo =>
    file === 'base' ? undoBaseFile(s, plan)
      : file === 'types' ? undoTypes(s, plan, shared)
        : undoVaultwright(s, plan, op.base, allBases, shared)

  return async (file: OperationFile, side: StoredSides, current: Buffer | null): Promise<FilePlan> => {
    const s: FileSides = { ...side, current }
    if (file === 'base') return { undo: calc(file, s), waits: false }
    if (await stays()) {
      const undo = calc(file, s)
      return undo.kind === 'same' ? { undo, waits: false } : { undo: { kind: 'kept', reason: 'edited' }, waits: true, inNotes: true }
    }
    const shared = await isShared(file, current, side.after)
    return { undo: calc(file, s, shared), waits: shared }
  }
}

// A nota já usava a chave antes de `at`? Pelo arquivo, que não muda desde então, ou pela versão que
// ela tinha.
function usedBefore(vaultPath: string, note: VaultNote, key: string, at: number): boolean {
  try {
    const time = noteTime(fs.statSync(path.join(vaultPath, ...`${note.path}.md`.split('/'))))
    if (time !== -Infinity && time < at) return true
  } catch {
    return false
  }
  try {
    const then = stored(vaultPath, h => {
      for (let before: number | undefined; ; ) {
        const page = h.versions(note.path, { limit: 100, before })
        const v = page.versions.find(x => x.at <= at)
        if (v || page.next === null) return v?.hash ? h.content(v.hash) : null
        before = page.next
      }
    })
    return then !== null && noteUsesKey(noteFields(then, note.title), key)
  } catch (e) {
    if (isDown(e)) throw e
    return false
  }
}

function fileResult(file: OperationFile, { undo, inNotes }: FilePlan, side: StoredSides, current: Buffer | null): UndoneFile {
  switch (undo.kind) {
    case 'same':
      return { file, result: 'same' }
    case 'remove':
      return { file, result: 'back' }
    case 'write':
      return sameBytes(undo.bytes, side.before) ? { file, result: 'back' } : { file, result: 'fields', ...(undo.partial && { partial: true }) }
    case 'kept':
      return { file, result: 'kept', reason: inNotes ? 'notes' : current === null ? 'missing' : undo.reason }
  }
}

// ─── Prévia ───────────────────────────────────────────────────────────────────

// Onde está cada nota que sumiu do lugar sem a varredura ter visto: a prévia não grava no histórico,
// então faz só a conta dela. Devolve o caminho novo; a que não está em lugar nenhum fica de fora.
async function movedNotes(vault: VaultConfig, pairs: readonly OperationNote[]): Promise<{ gone: Set<string>; moved: Map<string, string> }> {
  const gone = new Set(pairs.filter(n => !n.deleted && isGone(vault.path, n.path)).map(n => n.path))
  const moved = new Map<string, string>()
  if (gone.size === 0) return { gone, moved }
  const live = stored(vault.path, h => h.live())
  const known = new Set(live.map(n => n.path))
  const appeared: { path: string; hash: string }[] = []
  for (const f of listNotes(vault.path)) {
    if (known.has(f.relativePath)) continue
    const bytes = await readBytes(f.absolutePath)
    if (bytes) appeared.push({ path: f.relativePath, hash: hashOf(bytes) })
  }
  const missing = live.filter(n => gone.has(n.path) || isGone(vault.path, n.path))
  for (const [to, from] of pairRenames(missing, appeared)) moved.set(from.path, to.path)
  return { gone, moved }
}

interface NoteCounts {
  whole: number
  keys: number
  done: number
  deleted: number
  failing: number
  keptNotes: KeptNote[]
  /** As que voltariam, com o caminho no disco. */
  returning: Set<string>
}

async function countNotes(vault: VaultConfig, plan: OpPlan, pairs: readonly OperationNote[]): Promise<NoteCounts> {
  const c: NoteCounts = { whole: 0, keys: 0, done: 0, deleted: 0, failing: 0, keptNotes: [], returning: new Set() }
  const ig = loadVaultIgnore(vault.path)
  const { gone, moved } = await movedNotes(vault, pairs)
  const pause = slicer()
  for (const pair of pairs) {
    await pause()
    const note = moved.get(pair.path) ?? pair.path
    if (pair.deleted || (gone.has(pair.path) && note === pair.path)) {
      c.deleted++
      continue
    }
    try {
      const r = await planNote(vault.path, ig, plan, pair, sidesOf(vault.path, pair), note)
      if (r.kind === 'same') c.done++
      else if (r.kind === 'kept') c.keptNotes.push({ path: note, reason: r.reason })
      else if (r.kind === 'missing') c.failing++
      else {
        c[r.whole ? 'whole' : 'keys']++
        c.returning.add(r.note.path)
      }
    } catch (e) {
      if (isDown(e)) throw e
      c.failing++
    }
  }
  return c
}

/**
 * O que o desfazer faria agora, sem gravar nada, nem no histórico. A recusa vem em `refusal`; com
 * `not-undoable` nada se conta. Lança `HistoryUnavailable`, ou 404 se a operação não existe.
 */
export async function previewUndo(vault: VaultConfig, id: string): Promise<UndoPreview> {
  const busy = await busyRefusal(vault.slug)
  const { op, notes, code } = readHistory(vault.path, h => {
    const found = find(h, id)
    return { op: found, notes: h.operationNotes(id), code: refusalOf(h, found, pendingId(vault.slug)) }
  }) ?? unknown()
  const refusal = busy ?? (code && { code })
  const preview: UndoPreview = {
    id: op.id,
    base: op.base,
    op: op.op as unknown as PropertyOp,
    username: op.username,
    at: op.finishedAt ?? op.startedAt,
    whole: 0, keys: 0, kept: 0, keptNotes: [], deleted: 0, done: 0, failing: 0, files: [],
    ...(refusal && { refusal }),
  }
  if (code === 'not-undoable') return preview
  const plan = planOf(op)!
  const { returning, ...counts } = await countNotes(vault, plan, notes)
  Object.assign(preview, counts, { kept: counts.keptNotes.length })

  const allBases = readBases(vault.path, loadVaultIgnore(vault.path)).all
  const noteLeft = preview.kept + preview.failing > 0
  const planFile = configPlanner({ vault, op, plan, allBases, noteLeft, returning })
  for (const file of FILES) {
    try {
      const side = fileSides(vault, op, file)
      const current = await currentFile(vault, op, allBases, file)
      preview.files.push(fileResult(file, await planFile(file, side, current), side, current))
    } catch (e) {
      if (isDown(e)) throw e
      preview.files.push({ file, result: 'kept', reason: 'unreadable' })
    }
  }
  return preview
}

/** A prévia do que falta num desfazer parado, na forma da das operações (`previewContinue`). */
export async function previewContinueUndo(vault: VaultConfig, pending: PendingOperation): Promise<OpPreview> {
  const { op, plan, notes } = stored(vault.path, h => {
    const found = h.operation(pending.undoOf!)
    return { op: found, plan: found && planOf(found), notes: h.operationNotes(pending.undoOf!) }
  })
  if (!op || !plan) throw new OperationRefused('not-undoable')
  const ids = op.state === 'undone' ? new Set<number>() : remainingIds(pending)
  const c = await countNotes(vault, plan, notes.filter(n => ids.has(n.noteId)))
  const changed = c.whole + c.keys
  return {
    total: ids.size, changed, lost: 0, failing: c.failing, kept: c.keptNotes.length,
    left: changed + c.failing + c.keptNotes.length, outside: 0, skipped: [], warnings: [],
  }
}

function remainingIds({ undo, remaining }: PendingOperation): Set<number> {
  const left = new Set(remaining)
  return new Set(undo!.notes.filter(n => left.has(n.path)).map(n => n.id))
}

// ─── Arquivos de configuração no disco ────────────────────────────────────────

function fileSides(vault: VaultConfig, op: StoredOperation, file: OperationFile): StoredSides {
  return stored(vault.path, h => {
    const kept = h.operationFile(op.id, file)
    if (!kept) throw new DamagedContent()
    const content = (hash: string | null) => (hash === null ? null : h.content(hash))
    return { before: content(kept.before), after: content(kept.after) }
  })
}

// Os bytes de agora; null = não está mais lá. O caminho do `.base` vem do banco: só vale o de uma base
// que o scanner acha. Cada pasta e o arquivo têm de ser comuns: um link levaria a gravação para fora.
async function currentFile(vault: VaultConfig, op: StoredOperation, allBases: readonly string[], file: OperationFile): Promise<Buffer | null> {
  if (file === 'base' && !allBases.includes(op.base)) return null
  const parts = relOf(file, op).split('/')
  for (let i = 1; i <= parts.length; i++) {
    let st: fs.Stats
    try {
      st = await fsp.lstat(path.join(vault.path, ...parts.slice(0, i)))
    } catch (e) {
      if (codeOf(e) === 'ENOENT') return null
      throw e
    }
    if (st.isSymbolicLink() || !(i < parts.length ? st.isDirectory() : st.isFile())) throw new PropertyError(503, CONFIG_UNREADABLE)
  }
  return readBytes(path.join(vault.path, ...parts))
}

// Função, e não um mapa: o `BASE_CHANGED` vem de um módulo que importa este, e ao carregar pode não existir.
const changedMessage = (file: OperationFile): string =>
  file === 'base' ? BASE_CHANGED : file === 'types' ? TYPES_CHANGED : CONFIG_CHANGED

// Põe o resultado no disco se o arquivo ainda tem os bytes lidos. `false` = mudou: recomeça.
async function storeFile(vault: VaultConfig, file: OperationFile, abs: string, undo: FileUndo, current: Buffer | null): Promise<boolean> {
  await undoHooks.beforeFile(file)
  if (undo.kind === 'remove') return current === null || removeFileIfUnchanged(abs, current)
  if (undo.kind !== 'write') return true
  if (current === null) {
    await fsp.mkdir(path.dirname(abs), { recursive: true })
    if (!(await writeNewFile(abs, undo.bytes))) return false
  } else if (!(await replaceFileIfUnchanged(abs, undo.bytes, current))) return false
  if (file === 'config') recordWrite(vault.path, abs, undo.bytes)
  return true
}

// ─── Rodada ───────────────────────────────────────────────────────────────────

// As notas da operação com o caminho de hoje: só a varredura sabe o que foi renomeado ou apagado por
// fora. A que sumiu sem ela saber para onde pode ter mudado há pouco: vale esperar a nota assentar.
async function sweptNotes(vault: VaultConfig, load: () => OperationNote[]): Promise<OperationNote[]> {
  await sweepVault(vault)
  const notes = load()
  if (!notes.some(n => !n.deleted && isGone(vault.path, n.path))) return notes
  await sleep(SETTLE_MS + 500)
  await sweepVault(vault)
  return load()
}

/**
 * Começa a desfazer a operação `id`. Como `startOperation`, devolve o status com a recusa decidida e a
 * pendência no disco, e o resto segue em segundo plano (`operationDone`). Lança `OperationRefused`,
 * `HistoryUnavailable` ou 404, sempre com o vault como estava.
 */
export function startUndo(vault: VaultConfig, id: string, opts: { username: string }): Promise<OpStatus> {
  return launch(vault, async (slot, started) => {
    const busy = await busyRefusal(vault.slug, slot)
    if (busy) throw new OperationRefused(busy.code)
    const { op } = chosen(vault, id)
    await opHooks.beforePending(op.base)
    const undo: PendingUndo = { notes: [], kept: [], deleted: [], files: [] }
    const pending = newPending({ base: op.base, op: op.op, plan: { ...UNDO_PLAN }, username: opts.username, undoOf: id, undo })
    const undoing = await prepared(vault, slot, pending, async () => {
      await sweptNotes(vault, () => chosen(vault, id).notes)
      return chosen(vault, id)
    }, ready => {
      undo.notes = ready.notes.map(n => ({ id: n.noteId, path: n.path }))
      pending.notes = ready.notes.map(n => n.path)
      pending.remaining = [...pending.notes]
    })
    started(statusOf(pending, 'running'))
    return runUndo({ vault, slot, pending, undoing, resumed: false })
  })
}

interface UndoRound {
  vault: VaultConfig
  slot: Slot
  pending: PendingOperation
  undoing: Undoing
  /** Quem pediu a rodada; ausente = quem começou o desfazer. */
  by?: string
  resumed: boolean
}

type NoteOutcome =
  | { kind: 'written'; path: string }
  | { kind: 'same' }
  | { kind: 'deleted' }
  | { kind: 'kept'; reason: KeptReason }
  | ({ kind: 'fail'; down?: true } & Failed)

// Uma rodada deste desfazer já gravou a nota, e caiu antes de anotar isso na pendência. O que ela tem
// agora é de depois: não se desfaz de novo.
function alreadyBack(vaultPath: string, note: string, undoId: string | undefined): boolean {
  return stored(vaultPath, h => h.versions(note, { limit: 100 }).versions.some(v => v.source === 'undo' && v.operationId === undoId))
}

async function undoOne(r: UndoRound, ig: VaultIgnore, pair: OperationNote | undefined, p: string): Promise<NoteOutcome> {
  const { vault, pending, undoing, resumed } = r
  const meta: VersionMeta = { source: 'undo', username: r.by ?? pending.username, operationId: pending.id }
  const onMissed = async (e?: unknown) => {
    throw e instanceof HistoryUnavailable ? e : new HistoryUnavailable(e)
  }
  try {
    if (!pair) throw new DamagedContent()
    if (pair.deleted) return { kind: 'deleted' }
    if (resumed && alreadyBack(vault.path, p, pending.id)) return { kind: 'written', path: p }
    const sides = sidesOf(vault.path, pair)
    for (let attempt = 0; attempt < MAX_EDIT_ATTEMPTS; attempt++) {
      const plan = await planNote(vault.path, ig, undoing.plan, pair, sides, p)
      if (plan.kind === 'missing') return { kind: 'fail', reason: 'note-missing' satisfies FailureCode }
      if (plan.kind !== 'write') return plan
      const { note, bytes } = plan
      const write = () => replaceFileIfUnchanged(note.abs, bytes, note.bytes, () => opHooks.beforeCommit(p))
      if (await captured(vault.path, note.path, note.bytes, bytes, meta, write, 'later', onMissed)) {
        state().noteWrites.set(path.resolve(vault.path), Date.now())
        return { kind: 'written', path: note.path }
      }
    }
    return { kind: 'fail', reason: 'note-changed' satisfies FailureCode }
  } catch (e) {
    return { kind: 'fail', ...undoFailure(e), ...(isDown(e) && { down: true }) }
  }
}

// O que mudou por fora desde a rodada anterior: as notas que faltam passam ao caminho de hoje.
async function followNotes({ vault, pending, undoing }: UndoRound): Promise<void> {
  undoing.notes = await sweptNotes(vault, () => strictHistory(vault.path, h => h.operationNotes(undoing.op.id)))
  const today = new Map(undoing.notes.map(n => [n.noteId, n.path]))
  const left = remainingIds(pending)
  const names = new Map<string, string>()
  for (const n of pending.undo!.notes) {
    const now = today.get(n.id)
    if (!left.has(n.id) || now === undefined || now === n.path) continue
    names.set(n.path, now)
    n.path = now
  }
  const renamed = (p: string) => names.get(p) ?? p
  pending.notes = pending.notes.map(renamed)
  pending.remaining = pending.remaining.map(renamed)
}

/** A rodada, com a pendência já desta rodada (`startUndo` e Continuar). */
export async function runUndo(r: UndoRound): Promise<OpStatus> {
  const { vault, slot, pending, undoing } = r
  const undo = pending.undo!
  const persist = persistQueue(vault.slug, pending)
  const stopIfLost = () => {
    if (!persist.lost) return
    slot.status = statusOf(pending, 'incomplete')
    throw new PropertyError(409, OWNERSHIP_LOST)
  }
  // O histórico parou: o que falta fica para Continuar.
  let down = false
  const historyFailed = (e: unknown) => {
    down = true
    pending.failures.push({ path: HISTORY_FILE, ...undoFailure(e) })
  }
  const drop = (p: string) => {
    const at = pending.remaining.indexOf(p)
    if (at >= 0) pending.remaining.splice(at, 1)
  }
  try {
    await persist()
    // Desfeita, só faltava a pendência sair: uma anotação dela que tenha se perdido não vale mais.
    const finished = undoing.op.state === 'undone'
    if (finished) pending.remaining = []
    else if (r.resumed) await followNotes(r).catch(historyFailed)

    const ig = loadVaultIgnore(vault.path)
    const pairs = new Map(undoing.notes.map(n => [n.noteId, n]))
    const todo = remainingIds(pending)
    try {
      for (const { id, path: p } of undo.notes) {
        if (down) break
        if (!todo.has(id)) continue
        stopIfLost()
        await opHooks.beforeNote(p)
        const outcome = await undoOne(r, ig, pairs.get(id), p)
        if (outcome.kind !== 'written') flushCaptures(vault.path)
        await opHooks.afterNote(p)
        if (outcome.kind === 'fail') {
          pending.failures.push({ path: p, reason: outcome.reason, ...(outcome.detail !== undefined && { detail: outcome.detail }) })
          down = outcome.down === true
        } else {
          if (outcome.kind === 'written') pending.written.push(outcome.path)
          if (outcome.kind === 'kept') undo.kept.push({ path: p, reason: outcome.reason })
          if (outcome.kind === 'deleted') undo.deleted.push(p)
          drop(p)
        }
        slot.status = statusOf(pending, 'running')
        await persist()
      }
    } finally {
      flushCaptures(vault.path)
    }
    if (!finished && !down) {
      pending.failures.push(...(await undoFiles(r, async () => {
        await persist()
        stopIfLost()
      })))
    }
    await persist()
    stopIfLost()
    if (!finished && pending.failures.length === 0) {
      try {
        strictHistory(vault.path, h => h.finishOperation(undoing.op.id, 'undone'))
      } catch (e) {
        historyFailed(e)
      }
    }
    await persist.close()
    const ok = pending.failures.length === 0
    if (ok) await removePending(vault.slug)
    else {
      pending.stamp = STOPPED_STAMP
      await writePending(vault.slug, pending)
    }
    finishRun(vault, slot, pending, undoing.plan, r.resumed ? 'undo-continue' : 'undo', pending.failures.length, r.by)
    return statusOf(pending, ok ? 'done' : 'incomplete')
  } finally {
    await persist.close()
  }
}

// Os três arquivos, depois das notas. `checkpoint` grava a pendência e confere que ela ainda é nossa.
async function undoFiles({ vault, pending, undoing: { op, plan } }: UndoRound, checkpoint: () => Promise<void>): Promise<PendingFailure[]> {
  const undo = pending.undo!
  const failures: PendingFailure[] = []
  const allBases = readBases(vault.path, loadVaultIgnore(vault.path)).all
  const left = new Map(undo.files.flatMap(f => (f.left === undefined ? [] : [[f.file, f.left] as const])))
  const failed = pending.remaining.length > 0
  const planFile = configPlanner({ vault, op, plan, allBases, noteLeft: failed || undo.kept.length > 0, left })

  for (const file of FILES) {
    const before = undo.files.find(f => f.file === file)
    if (before?.final) continue
    await checkpoint()
    const rel = relOf(file, op)
    try {
      const side = fileSides(vault, op, file)
      const done = await undoFile(vault, file, path.join(vault.path, ...rel.split('/')), async () => {
        const current = await currentFile(vault, op, allBases, file)
        return { current, plan: await planFile(file, side, current) }
      }, checkpoint)
      const result = merged(before, fileResult(file, done.plan, side, done.current))
      const { undo: wrote } = done.plan
      const mark = wrote.kind === 'write' ? hashOf(wrote.bytes) : wrote.kind === 'remove' ? null : before?.left
      const entry = { ...result, ...(mark !== undefined && { left: mark }), ...(!(failed && done.plan.waits) && { final: true as const }) }
      undo.files = [...undo.files.filter(f => f !== before), entry]
    } catch (e) {
      if (e instanceof PropertyError && e.message === OWNERSHIP_LOST) throw e
      failures.push({ path: rel, ...undoFailure(e) })
    }
  }
  return failures
}

async function undoFile(
  vault: VaultConfig, file: OperationFile, abs: string,
  look: () => Promise<{ current: Buffer | null; plan: FilePlan }>, checkpoint: () => Promise<void>,
): Promise<{ current: Buffer | null; plan: FilePlan }> {
  for (let attempt = 0; attempt < MAX_EDIT_ATTEMPTS; attempt++) {
    const seen = await look()
    // O cálculo pode ter relido o vault inteiro: a pendência ainda é nossa?
    await checkpoint()
    if (await storeFile(vault, file, abs, seen.plan.undo, seen.current)) return seen
  }
  throw new PropertyError(409, changedMessage(file))
}

// Refeito ao Continuar, um arquivo que já tinha voltado não passa a "ficou como está".
function merged(before: UndoneFile | undefined, now: UndoneFile): UndoneFile {
  if (before?.result !== 'back' && before?.result !== 'fields') return now
  const { file, result, partial } = before
  if (now.result === 'same') return { file, result, ...(partial && { partial }) }
  return now.result === 'kept' ? { file, result: 'fields', partial: true } : now
}

// ─── Abandonar ────────────────────────────────────────────────────────────────

/**
 * Solta a pendência de um desfazer: não grava nota nem configuração, e a operação continua como
 * estava, podendo ser desfeita de novo. `back` diz quantas notas já voltaram, e `failures`, as que
 * ficaram por voltar, com os arquivos que tinham falhado. Não precisa do histórico: sem ele, toda nota que falta conta como por voltar.
 */
export async function abandonUndo(vault: VaultConfig, slot: Slot, pending: PendingOperation, by?: string): Promise<OpStatus> {
  const persist = persistQueue(vault.slug, pending)
  try {
    let undoing: Undoing | null = null
    try {
      undoing = loadUndo(vault, pending.undoOf!)
      if (undoing.op.state === 'undone') pending.remaining = []
    } catch {
      // Segue sem saber o que já voltou.
    }
    const ig = loadVaultIgnore(vault.path)
    const pairs = new Map(undoing?.notes.map(n => [n.noteId, n]))
    const ids = new Map(pending.undo!.notes.map(n => [n.path, n.id]))
    const left: PendingFailure[] = []
    for (const p of pending.remaining) {
      if (persist.lost) break
      const pair = pairs.get(ids.get(p) ?? NaN)
      try {
        // A nota gravada logo antes de uma queda ainda está em `remaining`.
        const isBack = undoing && pair && !pair.deleted &&
          (alreadyBack(vault.path, pair.path, pending.id) ||
            (await planNote(vault.path, ig, undoing.plan, pair, sidesOf(vault.path, pair), pair.path)).kind === 'same')
        if (isBack) continue
      } catch (e) {
        if (isDown(e)) undoing = null
      }
      left.push(pending.failures.find(f => f.path === p) ?? { path: p, reason: 'untreated' satisfies FailureCode })
    }
    await persist.close()
    if (persist.lost || !(await stillOwner(vault.slug, pending.owner))) throw new PropertyError(409, OWNERSHIP_LOST)
    const files = new Set([pending.base, TYPES_FILE, CONFIG_FILE])
    pending.failures = [...left, ...pending.failures.filter(f => files.has(f.path))]
    pending.remaining = left.map(f => f.path)
    await removePending(vault.slug)
    finishRun(vault, slot, pending, undoing?.plan ?? null, 'undo-abandon', pending.failures.length, by)
    return statusOf(pending, 'done')
  } finally {
    await persist.close()
  }
}
