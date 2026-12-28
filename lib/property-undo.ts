// Desfazer uma operação de estrutura inteira: a rodada que põe as notas e a configuração como eram,
// com o cálculo de `lib/undo-note.ts` e de `lib/undo-config.ts` e com a reserva, a pendência e o fim
// de rodada de `lib/property-ops.ts`.
//   - Só se desfaz a operação que terminou com tudo guardado, e só a mais nova por desfazer de cada
//     base. Uma mais nova de outra base que mudou alguma das mesmas notas também vem antes (o `.base`
//     pode ter mudado de lugar). Uma que não se desfaz não trava as anteriores: o que ela mudou conta
//     como edição.
//   - Cada nota é achada pelo número dela no histórico, depois de uma varredura: a renomeada é
//     seguida, a apagada é pulada. A que não está no disco sem o histórico saber por quê é falha,
//     nunca uma apagada.
//   - Nada que alguém editou se perde: a nota que não dá para voltar com certeza fica como está
//     (`kept`), e a que volta só é trocada com o estado de agora guardado. Sem o histórico, a rodada
//     para.
//   - A configuração vem depois das notas. Com notas que falharam ela volta mesmo assim, e o que
//     dependia delas fica para Continuar. A da propriedade criada fica enquanto alguém a usa.
//   - Cada troca se anuncia na pendência antes de acontecer (`writing`). Depois de uma queda, o que não
//     está nem como antes nem como depois da troca foi mudado por alguém, e fica como está.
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
import { isScannedPath, noteTime } from '@/builder/scanner'
import { loadVaultIgnore, type VaultIgnore } from '@/builder/vault-ignore'
import { captured, flushCaptures, isGone, isHistoryNote, strictHistory } from '@/lib/history-capture'
import {
  DamagedContent, HistoryUnavailable, hashOf, historyFile, isCorrupt, readHistory,
  type HistoryDb, type OperationFile, type OperationNote, type StoredOperation, type VersionMeta,
} from '@/lib/history-store'
import { SETTLE_MS, listNotes, pairRenames, sweepVault } from '@/lib/history-sweep'
import { foldKey } from '@/lib/nfc'
import { TYPES_CHANGED } from '@/lib/obsidian-types'
import { CONFIG_FILE, TYPES_FILE } from '@/lib/operation-history'
import { CONFIG_UNREADABLE, PropertyError } from '@/lib/property-messages'
import {
  BASE_CHANGED, OWNERSHIP_LOST, OperationRefused, authorOf, busyRefusal, failureOf, finishRun, launch,
  newPending, noteFields, noteUsesKey, opHooks, otherBasesWith, parsePlan, persistQueue, prepared, readBases, readNoteBytes, slicer, state,
  statusOf, stillOwner, vaultNotes,
  type Author, type BlockingOperation, type Failed, type FailureCode, type NoteBytes, type OpPlan, type OpPreview, type OpStatus, type PropertyOp, type RefusalCode,
  type Slot, type VaultNote,
} from '@/lib/property-ops'
import {
  STOPPED_STAMP, UNDO_PLAN, readPendingSync, removePending, writePending,
  type KeptNote, type KeptReason, type PendingFailure, type PendingOperation, type PendingUndo, type UndoWriting, type UndoneFile,
} from '@/lib/property-pending'
import { MAX_EDIT_ATTEMPTS } from '@/lib/property-store'
import { undoBaseFile, undoTypes, undoVaultwright, type FileSides, type FileUndo } from '@/lib/undo-config'
import { addsNothing, undoNote, type NoteUndo } from '@/lib/undo-note'
import { codeOf, readBytes, removeFileIfUnchanged, replaceFileIfUnchanged, writeNewFile } from '@/lib/vault-write'
import { CONFIG_CHANGED, parseSnapshot, recordWrite } from '@/lib/vaultwright-store'
import type { VaultConfig } from '@/types'

export interface UndoPreview {
  id: string
  base: string
  op: PropertyOp
  /** Quem fez a operação, e quando ela terminou. */
  username: string
  userUid: string | null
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
  /** `blockedBy` só em `not-latest`: a operação a desfazer antes. */
  refusal?: { code: RefusalCode; blockedBy?: BlockingOperation }
}

/**
 * O desfazer tiraria agora ajustes feitos depois da operação na propriedade que ela criou, e quem pediu
 * não os viu na prévia: leva a prévia nova (a do que falta, ao Continuar). Nada foi gravado.
 */
export class UndoSettingsChanged extends Error {
  constructor(readonly preview: UndoPreview | OpPreview) {
    super('Ajustes feitos depois nesta propriedade também sairiam; confira a prévia nova')
  }
}

/** Para os testes: roda logo antes de trocar um arquivo de configuração, para simular outro escritor. */
export const undoHooks: { beforeFile: (file: OperationFile) => void | Promise<void> } = { beforeFile: () => {} }

const HISTORY_FILE = '.vaultwright/history.db'
const REAPPEAR_MS = 250
/** Erros de leitura que passam sozinhos. */
const PASSING: ReadonlySet<string> = new Set(['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE', 'ETIMEDOUT'])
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

type NotesOf = (op: StoredOperation) => ReadonlySet<number>

// As notas de cada operação, lidas uma vez só.
function notesReader(h: HistoryDb): NotesOf {
  const notes = new Map<string, Set<number>>()
  return ({ id }) => {
    let ids = notes.get(id)
    if (!ids) notes.set(id, (ids = new Set(h.operationNotes(id).map(n => n.noteId))))
    return ids
  }
}

const shareNotes = (notesOf: NotesOf, a: StoredOperation, b: StoredOperation): boolean =>
  [...notesOf(a)].some(id => notesOf(b).has(id))

// As operações que se podem desfazer agora: a mais nova de cada base, se nenhuma mais nova de outra
// base mudou alguma das mesmas notas. `ops` traz as de todas as bases, da mais nova para a mais velha.
function undoableNow(h: HistoryDb, ops: readonly StoredOperation[], pending: string | null | undefined): Set<string> {
  const notesOf = notesReader(h)
  const now = new Set<string>()
  const bases = new Set<string>()
  const newer: StoredOperation[] = []
  for (const op of ops) {
    if (!isUndoable(op, pending)) continue
    if (!bases.has(op.base) && !newer.some(n => shareNotes(notesOf, op, n))) now.add(op.id)
    bases.add(op.base)
    newer.push(op)
  }
  return now
}

// Por onde começar para chegar à `op`: a mais nova que a trava ou, se essa também está travada, a que
// trava essa, e assim até uma que já se pode desfazer. null = nada a trava.
function firstToUndo(h: HistoryDb, op: StoredOperation, pending: string | null | undefined): StoredOperation | null {
  const notesOf = notesReader(h)
  const ops = h.operations().filter(o => isUndoable(o, pending))
  const blocker = (at: number) => ops.slice(0, at).findIndex(n => n.base === ops[at].base || shareNotes(notesOf, ops[at], n))
  let first: StoredOperation | null = null
  // Cada passo vai a uma mais nova: acaba.
  for (let at = blocker(ops.findIndex(o => o.id === op.id)); at >= 0; at = blocker(at)) first = ops[at]
  return first
}

/** As operações guardadas no histórico, da mais nova para a mais velha. Lança `HistoryUnavailable`. */
export function listOperations(vault: VaultConfig, base?: string): (StoredOperation & { undoable: boolean })[] {
  const pending = pendingId(vault.slug)
  return readHistory(vault.path, h => {
    const ops = h.operations()
    const now = undoableNow(h, ops, pending)
    return ops.filter(op => base === undefined || op.base === base).map(op => ({ ...op, undoable: now.has(op.id) }))
  }) ?? []
}

/** A operação da base (o caminho do `.base`) que se pode desfazer agora. Lança `HistoryUnavailable`. */
export function undoableOperation(vault: VaultConfig, base: string): StoredOperation | null {
  return listOperations(vault, base).find(op => op.undoable) ?? null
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

const endOf = (op: StoredOperation): number => op.finishedAt ?? op.startedAt

function refusalOf(h: HistoryDb, op: StoredOperation, pending: string | null | undefined): UndoPreview['refusal'] | null {
  if (!isUndoable(op, pending)) return { code: 'not-undoable' }
  const first = firstToUndo(h, op, pending)
  if (!first) return null
  const { id, base, op: asked, username, userUid } = first
  return { code: 'not-latest', blockedBy: { id, base, op: asked, username, userUid, at: endOf(first) } }
}

// O histórico se abre para gravar, e isso criaria o banco que falta: um vazio não serve a um desfazer.
const hasHistory = (vault: VaultConfig): boolean => fs.existsSync(historyFile(vault.path))
function needHistory(vault: VaultConfig): void {
  if (!hasHistory(vault)) throw new HistoryUnavailable(undefined)
}

// A operação `id`, se é a vez dela. Confere também que o histórico aceita gravação.
function chosen(vault: VaultConfig, id: string): Undoing {
  needHistory(vault)
  return strictHistory(vault.path, h => {
    const op = find(h, id)
    const refusal = refusalOf(h, op, pendingId(vault.slug))
    if (refusal) throw new OperationRefused(refusal.code, undefined, undefined, undefined, refusal.blockedBy)
    return { op, plan: planOf(op)!, notes: h.operationNotes(id) }
  })
}

/** A operação de um desfazer já começado (Continuar). Lança `HistoryUnavailable`, ou recusa. */
export function loadUndo(vault: VaultConfig, id: string): Undoing {
  needHistory(vault)
  return strictHistory(vault.path, h => {
    const op = h.operation(id)
    const plan = op && planOf(op)
    // `undone`: a rodada caiu com tudo pronto, e só falta a pendência sair.
    if (!op || !plan || (op.state !== 'undone' && !isUndoable(op, null))) throw new OperationRefused('not-undoable')
    return { op, plan, notes: h.operationNotes(id) }
  })
}

// ─── Erros ────────────────────────────────────────────────────────────────────

// Um conteúdo guardado está estragado: tentar de novo não adianta, e o que dependia dele fica como está.
const isDamaged = (e: unknown): boolean => e instanceof DamagedContent || (e instanceof HistoryUnavailable && isCorrupt(e))
// O histórico parou de responder: nenhuma outra nota passaria.
const isDown = (e: unknown): boolean => e instanceof HistoryUnavailable && !isDamaged(e)

// Uma nota do vault não se leu agora, e sem ela não se sabe se alguém usa o nome que sairia.
class UnreadNote extends Error {
  constructor(readonly detail: string) {
    super('uma nota do vault não pôde ser lida')
  }
}

function undoFailure(e: unknown): Failed {
  if (e instanceof UnreadNote) return { reason: 'note-unreadable' satisfies FailureCode, detail: e.detail }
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
  /** Não está no disco com o nome que o histórico conhece, ou não se sabe por que não se lê. */
  | { kind: 'fail'; reason: FailureCode }

/** O que o cálculo de uma nota precisa saber da operação e da rodada. */
interface NoteContext {
  vaultPath: string
  ig: VaultIgnore
  plan: OpPlan
  /** As notas da operação pelo conteúdo que ela deixou. */
  byAfter: ReadonlyMap<string, OperationNote[]>
  /** Só na prévia: o caminho novo das que mudaram de lugar sem o histórico saber. */
  moved?: ReadonlyMap<string, string>
  /** As trocas que uma rodada anterior anunciou, pelo número da nota. */
  writing: ReadonlyMap<number, UndoWriting>
}

function noteContext(vaultPath: string, plan: OpPlan, notes: readonly OperationNote[], pending?: PendingOperation): NoteContext {
  const byAfter = new Map<string, OperationNote[]>()
  for (const n of notes) {
    const same = byAfter.get(n.after)
    if (same) same.push(n)
    else byAfter.set(n.after, [n])
  }
  const writing = new Map((pending?.undo?.writing.notes ?? []).map(w => [w.id, w]))
  return { vaultPath, ig: loadVaultIgnore(vaultPath), plan, byAfter, writing }
}

// O app com certeza não vê esta nota: o `.viewerignore` a esconde, ou o caminho passa por um link. Um
// erro de leitura não diz isso.
function isHidden({ vaultPath, ig }: NoteContext, note: string): boolean {
  const rel = `${note}.md`
  if (!isScannedPath(rel, ig)) return true
  try {
    const real = fs.realpathSync.native(path.join(vaultPath, ...rel.split('/')))
    const canon = path.relative(fs.realpathSync.native(vaultPath), real).split(path.sep).join('/')
    return canon.toLowerCase() !== rel.toLowerCase()
  } catch {
    return false
  }
}

// A nota saiu do lugar dela? O caminho não existe mais, ou o que está nele não é nem o que a operação
// deixou nem o de antes.
async function isDisplaced({ vaultPath, moved }: NoteContext, { path: old, before, after }: OperationNote): Promise<boolean> {
  const note = moved?.get(old) ?? old
  if (isGone(vaultPath, note)) return true
  const bytes = await readBytes(path.join(vaultPath, ...`${note}.md`.split('/')))
  if (!bytes) throw new UnreadNote(note)
  const hash = hashOf(bytes)
  return hash !== after && hash !== before
}

// O que a nota passa a ser quando ela pode ser qualquer uma de `pairs` (o dela vem primeiro). Só se grava
// o que serve a todas: o mesmo resultado, ou o de uma só, se ele não traz um valor que a nota já não
// mostra. Na dúvida, ela fica como está.
function undoAny(vaultPath: string, pairs: readonly OperationNote[], bytes: Buffer, hash: string, plan: OpPlan): NoteUndo {
  // O lado que a nota tem agora não precisa do banco, onde pode estar danificado.
  const side = (h: HistoryDb, want: string) => (want === hash ? bytes : h.content(want))
  const sides = stored(vaultPath, h => pairs.map(p => ({ before: side(h, p.before), after: side(h, p.after), mixed: p.mixed })))
  const all = sides.map(s => undoNote(s.before, s.after, bytes, plan, s.mixed))
  if (all.length === 1) return all[0]
  const writes = all.filter(r => r.kind === 'whole' || r.kind === 'keys')
  if (writes.length === 0) return all.find(r => r.kind === 'kept') ?? all[0]
  const [first] = writes
  const agreed = writes.every(r => r.bytes.equals(first.bytes))
  if (!agreed || (writes.length < all.length && !addsNothing(bytes, first.bytes, plan))) return { kind: 'kept', reason: 'unsafe' }
  return writes.find(r => r.kind === 'whole') ?? first
}

// O mesmo cálculo para a rodada e para a prévia. `retry`: esta rodada já viu a nota, e a troca
// anunciada antes dela não conta mais.
async function planNote(ctx: NoteContext, pair: OperationNote, note: string, retry = false): Promise<NotePlan> {
  const { vaultPath } = ctx
  const disk = await readNoteBytes(vaultPath, note, ctx.ig)
  if (!disk) {
    if (isGone(vaultPath, note)) return { kind: 'fail', reason: 'note-missing' }
    return isHidden(ctx, note) ? { kind: 'kept', reason: 'hidden' } : { kind: 'fail', reason: 'note-unreadable' }
  }
  const hash = hashOf(disk.bytes)
  const writing = retry ? undefined : ctx.writing.get(pair.noteId)
  if (writing?.to === hash) return { kind: 'same' }

  // Com o conteúdo de outra nota da operação, ou as duas trocaram de nome entre duas varreduras, ou esta
  // foi editada até ficar igual à outra: o conteúdo não diz qual dos dois. Só conta a que saiu do lugar;
  // a que segue no dela é outra nota.
  const pairs = [pair]
  if (hash !== pair.after && hash !== pair.before) {
    for (const n of ctx.byAfter.get(hash) ?? []) if (await isDisplaced(ctx, n)) pairs.push(n)
  }
  const r = undoAny(vaultPath, pairs, disk.bytes, hash, ctx.plan)
  if (r.kind === 'same' || r.kind === 'kept') return r
  // Mudada por alguém depois do anúncio: pode já ter voltado, e o que se desfaria seria o dessa pessoa.
  if (writing && writing.from !== hash) return { kind: 'kept', reason: 'unsafe' }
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

  // Quem usa o nome nas notas do vault, as escondidas e as de YAML quebrado inclusive. `recent`: alguém
  // passou a usar depois de a operação começar. A que não se lê conta como uso, para o desfazer acabar;
  // só a que falhou por um motivo que passa (`unread`) não prova nada, e fica para Continuar.
  const noteUse = lazy(async () => {
    const use: { any: boolean; recent: boolean; unread?: string } = { any: false, recent: false }
    for await (const n of vaultNotes(vault.path)) {
      if (returning?.has(n.path)) continue
      if (n.unread) {
        const { detail } = n.unread
        if (detail === undefined || !PASSING.has(detail)) return { any: true, recent: true }
        use.unread ??= `${n.path}: ${detail}`
      } else if (noteUsesKey(n, name!)) {
        use.any = true
        if (!usedBefore(vault.path, n, name!, op.startedAt)) return { any: true, recent: true }
      }
    }
    return use
  })
  const inNotes = async (when: 'any' | 'recent'): Promise<boolean> => {
    const use = await noteUse()
    if (!use[when] && use.unread !== undefined) throw new UnreadNote(use.unread)
    return use[when]
  }

  // As outras bases que gerem o nome; `recent`, só as que não o geriam antes da operação.
  const inBases = async (when: 'any' | 'recent'): Promise<boolean> => {
    const now = await otherBasesWith({ vault, config: null, base: op.base, allBases }, name!)
    if (when === 'any' || now.length === 0) return now.length > 0
    let before: Buffer | null
    try {
      before = fileSides(vault, op, 'config').before
    } catch (e) {
      if (isDamaged(e)) return true // não se sabe se já geriam
      throw e
    }
    const then = { ...EMPTY_PROPERTY_CONFIG, ...(before && parseSnapshot(before)?.config) }
    return now.some(b => baseView(then, b, allBases).declared(name!) === undefined)
  }

  // A propriedade criada continua em alguma nota: numa que ficou como está, ou numa em que alguém a
  // pôs depois, em qualquer pasta (não se confere se é da base, que pode ter mudado de lugar). A
  // configuração dela é o que mostra e formata o valor que alguém escreveu ali.
  const stays = async () => created !== undefined && (noteLeft || (await inNotes('recent')))

  // O nome continua em uso no vault: a declaração e a configuração geral dele ficam. O arquivo que
  // ninguém tocou volta inteiro mesmo assim, se quem usa o nome já usava antes da operação: era
  // assim que o arquivo servia a ele.
  const isShared = async (file: OperationFile, current: Buffer | null, after: Buffer | null) => {
    if (name === undefined) return false
    const mine = left?.get(file)
    const untouched = sameBytes(current, after) || (mine !== undefined && mine === (current && hashOf(current)))
    const when = untouched ? 'recent' : 'any'
    return (await inNotes(when)) || (await inBases(when))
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
      if (sameBytes(undo.bytes, side.before)) return { file, result: 'back', ...(undo.dropsSettings && { dropsSettings: true }) }
      return {
        file, result: 'fields', ...(undo.partial && { partial: true }), ...(undo.dropsSettings && { dropsSettings: true }),
      }
    case 'kept':
      return { file, result: 'kept', reason: inNotes ? 'notes' : current === null ? 'missing' : undo.reason }
  }
}

// ─── Prévia ───────────────────────────────────────────────────────────────────

// As que não estão mais no lugar, uma pergunta ao disco por nota: podem ser milhares.
async function goneNotes<T extends { path: string }>(vaultPath: string, notes: Iterable<T>): Promise<T[]> {
  const pause = slicer()
  const gone: T[] = []
  for (const n of notes) {
    await pause()
    if (isGone(vaultPath, n.path)) gone.push(n)
  }
  return gone
}

// Onde está cada nota que sumiu do lugar sem a varredura ter visto: a prévia não grava no histórico,
// então faz só a conta dela. Devolve o caminho novo; a que não está em lugar nenhum fica de fora.
async function movedNotes(vault: VaultConfig, pairs: readonly OperationNote[]): Promise<{ gone: Set<string>; moved: Map<string, string> }> {
  const gone = new Set((await goneNotes(vault.path, pairs.filter(n => !n.deleted))).map(n => n.path))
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
  const left = new Set((await goneNotes(vault.path, live.filter(n => !gone.has(n.path)))).map(n => n.path))
  const missing = live.filter(n => gone.has(n.path) || left.has(n.path))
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

// `all`: todas as notas da operação; contam-se as de `ids`, ou todas.
async function countNotes(vault: VaultConfig, base: NoteContext, all: readonly OperationNote[], ids?: ReadonlySet<number>): Promise<NoteCounts> {
  const c: NoteCounts = { whole: 0, keys: 0, done: 0, deleted: 0, failing: 0, keptNotes: [], returning: new Set() }
  const { gone, moved } = await movedNotes(vault, all)
  const ctx: NoteContext = { ...base, moved }
  const pairs = ids ? all.filter(n => ids.has(n.noteId)) : all
  const pause = slicer()
  for (const pair of pairs) {
    await pause()
    const note = moved.get(pair.path) ?? pair.path
    if (pair.deleted || (gone.has(pair.path) && note === pair.path)) {
      c.deleted++
      continue
    }
    try {
      const r = await planNote(ctx, pair, note)
      if (r.kind === 'same') c.done++
      else if (r.kind === 'kept') c.keptNotes.push({ path: note, reason: r.reason })
      else if (r.kind === 'fail') c.failing++
      else {
        c[r.whole ? 'whole' : 'keys']++
        c.returning.add(r.note.path)
      }
    } catch (e) {
      if (isDown(e)) throw e
      if (isDamaged(e)) c.keptNotes.push({ path: note, reason: 'unreadable' })
      else c.failing++
    }
  }
  return c
}

const emptyPreview = (op: StoredOperation): UndoPreview => ({
  id: op.id,
  base: op.base,
  op: op.op as unknown as PropertyOp,
  username: op.username,
  userUid: op.userUid,
  at: endOf(op),
  whole: 0, keys: 0, kept: 0, keptNotes: [], deleted: 0, done: 0, failing: 0, files: [],
})

// As operações que, desfeitas, podem levar embora um ajuste feito depois: a propriedade que a operação
// criou sai com o que houver nela, e o formato que volta leva o alvo e o limite de uma relação.
const canDrop = ({ kind }: OpPlan): boolean => kind === 'create' || kind === 'duplicate' || kind === 'retype'

/**
 * O que o desfazer faria agora, sem gravar nada, nem no histórico. A recusa vem em `refusal`; com
 * `not-undoable` nada se conta. Lança `HistoryUnavailable`, ou 404 se a operação não existe.
 */
export async function previewUndo(vault: VaultConfig, id: string): Promise<UndoPreview> {
  const busy = await busyRefusal(vault.slug)
  const { op, notes, refused } = readHistory(vault.path, h => {
    const found = find(h, id)
    return { op: found, notes: h.operationNotes(id), refused: refusalOf(h, found, pendingId(vault.slug)) }
  }) ?? unknown()
  const refusal = busy ?? refused
  const preview: UndoPreview = { ...emptyPreview(op), ...(refusal && { refusal }) }
  if (refused?.code === 'not-undoable') return preview
  return count(vault, preview, { op, plan: planOf(op)!, notes })
}

// Preenche as contas e os arquivos de `preview`.
async function count(vault: VaultConfig, preview: UndoPreview, { op, plan, notes }: Undoing): Promise<UndoPreview> {
  const { returning, ...counts } = await countNotes(vault, noteContext(vault.path, plan, notes), notes)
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
  const c = await countNotes(vault, noteContext(vault.path, plan, notes, pending), notes, ids)
  const changed = c.whole + c.keys
  const drops = op.state !== 'undone' && canDrop(plan) && (await stillDrops(vault, { op, plan, notes }, pending, c))
  return {
    total: ids.size, changed, lost: 0, failing: c.failing, kept: c.keptNotes.length,
    left: changed + c.failing + c.keptNotes.length, outside: 0, skipped: [], warnings: [],
    ...(drops && { dropsSettings: true as const }),
  }
}

// O que falta de um desfazer parado ainda tiraria ajustes feitos depois da operação? As contas são as de
// `undoFiles`: o arquivo já tratado não conta, nem o que alguém mudou depois da troca anunciada nele.
async function stillDrops(vault: VaultConfig, { op, plan }: Undoing, { undo }: PendingOperation, c: NoteCounts): Promise<boolean> {
  const { files, kept, writing } = undo!
  const allBases = readBases(vault.path, loadVaultIgnore(vault.path)).all
  const left = leftIn(files)
  const planFile = configPlanner({
    vault, op, plan, allBases, noteLeft: kept.length + c.keptNotes.length + c.failing > 0, returning: c.returning, left,
  })
  for (const file of FILES) {
    if (files.some(f => f.file === file && f.final)) continue
    try {
      const side = fileSides(vault, op, file)
      const current = await currentFile(vault, op, allBases, file)
      const from = current && hashOf(current)
      const told = writing.files.find(w => w.done.file === file)
      if (told && from !== told.from) {
        if (from !== told.to) continue
        left.set(file, from)
      }
      const { undo: next } = await planFile(file, side, current)
      if (next.kind === 'write' && next.dropsSettings) return true
    } catch (e) {
      // O arquivo que não se lê agora falha na rodada, ou fica como está.
      if (isDown(e)) throw e
    }
  }
  return false
}

// O que as rodadas anteriores deixaram em cada arquivo.
const leftIn = (files: PendingUndo['files']): Map<OperationFile, string | null> =>
  new Map(files.flatMap(f => (f.left === undefined ? [] : [[f.file, f.left] as const])))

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
  // A varredura também criaria o banco.
  needHistory(vault)
  await sweepVault(vault)
  const notes = load()
  if ((await goneNotes(vault.path, notes.filter(n => !n.deleted))).length === 0) return notes
  await sleep(SETTLE_MS + 500)
  await sweepVault(vault)
  return load()
}

/**
 * Começa a desfazer a operação `id`. Como `startOperation`, devolve o status com a recusa decidida e a
 * pendência no disco, e o resto segue em segundo plano (`operationDone`). Lança `OperationRefused`,
 * `HistoryUnavailable` ou 404, sempre com o vault como estava. `confirmedDrops`: a pessoa viu na prévia
 * que saem também os ajustes feitos depois na propriedade; sem isso, se eles saíssem agora, recusa com
 * a prévia nova (`UndoSettingsChanged`).
 */
export function startUndo(vault: VaultConfig, id: string, opts: { username: string; userUid?: string; confirmedDrops?: boolean }): Promise<OpStatus> {
  return launch(vault, async (slot, started) => {
    const busy = await busyRefusal(vault.slug, slot)
    if (busy) throw new OperationRefused(busy.code)
    if (!hasHistory(vault)) unknown()
    const { op } = chosen(vault, id)
    await opHooks.beforePending(op.base)
    const undo: PendingUndo = { notes: [], kept: [], deleted: [], files: [], writing: { notes: [], files: [] } }
    const pending = newPending({ base: op.base, op: op.op, plan: { ...UNDO_PLAN }, username: opts.username, userUid: opts.userUid, undoOf: id, undo })
    const undoing = await prepared(vault, slot, pending, async () => {
      await sweptNotes(vault, () => chosen(vault, id).notes)
      const ready = chosen(vault, id)
      if (opts.confirmedDrops !== true && canDrop(ready.plan)) {
        const preview = await count(vault, emptyPreview(ready.op), ready)
        if (preview.files.some(f => f.dropsSettings)) throw new UndoSettingsChanged(preview)
      }
      return ready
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
  by?: Author
  resumed: boolean
}

// Outro processo assumiu a pendência: nada mais se grava.
const isLost = (e: unknown): boolean => e instanceof PropertyError && e.message === OWNERSHIP_LOST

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

// O mesmo, só para a conta das gravadas: sem o histórico, a nota fica fora dela.
function wroteBack(vaultPath: string, note: string, undoId: string | undefined): boolean {
  try {
    return alreadyBack(vaultPath, note, undoId)
  } catch {
    return false
  }
}

// `save` grava a pendência, e lança se não gravou. `ctx` leva os anúncios das rodadas anteriores.
async function undoOne(
  r: UndoRound, ctx: NoteContext, pair: OperationNote | undefined, p: string, save: () => Promise<void>,
): Promise<NoteOutcome> {
  const { vault, pending, resumed } = r
  const { writing } = pending.undo!
  // O anúncio sai quando se sabe o que houve; fica se a troca lançou no meio.
  const settle = () => {
    writing.notes = writing.notes.filter(w => w.id !== pair?.noteId)
  }
  let announced = false
  let unsure = false
  const meta: VersionMeta = { source: 'undo', ...authorOf(pending, r.by), operationId: pending.id }
  const onMissed = async (e?: unknown) => {
    throw e instanceof HistoryUnavailable ? e : new HistoryUnavailable(e)
  }
  try {
    if (!pair) throw new DamagedContent()
    if (pair.deleted) return { kind: 'deleted' }
    if (resumed && alreadyBack(vault.path, p, pending.id)) return { kind: 'written', path: p }
    for (let attempt = 0; attempt < MAX_EDIT_ATTEMPTS; attempt++) {
      const plan = await planNote(ctx, pair, p, attempt > 0)
      // Uma rodada anterior anunciou a troca, e ela aconteceu.
      if (plan.kind === 'same' && ctx.writing.has(pair.noteId)) return { kind: 'written', path: p }
      if (plan.kind !== 'write') return plan
      const { note, bytes } = plan
      settle()
      writing.notes.push({ id: pair.noteId, from: hashOf(note.bytes), to: hashOf(bytes) })
      announced = true
      await save()
      const write = async () => {
        unsure = true
        const wrote = await replaceFileIfUnchanged(note.abs, bytes, note.bytes, () => opHooks.beforeCommit(p))
        unsure = false
        return wrote
      }
      if (await captured(vault.path, note.path, note.bytes, bytes, meta, write, 'later', onMissed)) {
        state().noteWrites.set(path.resolve(vault.path), Date.now())
        return { kind: 'written', path: note.path }
      }
    }
    return { kind: 'fail', reason: 'note-changed' satisfies FailureCode }
  } catch (e) {
    if (isLost(e)) throw e
    if (isDamaged(e)) return { kind: 'kept', reason: 'unreadable' }
    return { kind: 'fail', ...undoFailure(e), ...(isDown(e) && { down: true }) }
  } finally {
    if (announced && !unsure) settle()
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
  // Antes de uma troca: sem o anúncio no disco, ela não acontece.
  const save = async () => {
    const saved = await persist()
    stopIfLost()
    if (!saved) throw new Error('pendência não gravada')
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
    if (finished) {
      pending.written.push(...pending.remaining.filter(p => wroteBack(vault.path, p, pending.id)))
      pending.remaining = []
    } else if (r.resumed) await followNotes(r).catch(historyFailed)

    const ctx = noteContext(vault.path, undoing.plan, undoing.notes, pending)
    const pairs = new Map(undoing.notes.map(n => [n.noteId, n]))
    const todo = remainingIds(pending)
    try {
      for (const { id, path: p } of undo.notes) {
        if (down) break
        if (!todo.has(id)) continue
        stopIfLost()
        await opHooks.beforeNote(p)
        const outcome = await undoOne(r, ctx, pairs.get(id), p, save)
        if (outcome.kind !== 'written') flushCaptures(vault.path)
        await opHooks.afterNote(p)
        if (outcome.kind === 'fail') {
          pending.failures.push({ path: p, reason: outcome.reason, ...(outcome.detail !== undefined && { detail: outcome.detail }) })
          down = outcome.down === true
        } else {
          if (outcome.kind === 'written') pending.written.push(outcome.path)
          if (outcome.kind === 'kept') undo.kept.push({ path: p, reason: outcome.reason })
          if (outcome.kind === 'deleted') undo.deleted.push(p)
          undo.writing.notes = undo.writing.notes.filter(w => w.id !== id)
          drop(p)
        }
        // A pendência se grava antes de cada troca, já com o desfecho das notas anteriores.
        slot.status = statusOf(pending, 'running')
      }
    } finally {
      flushCaptures(vault.path)
    }
    if (!finished && !down) {
      await persist()
      stopIfLost()
      pending.failures.push(...(await undoFiles(r, save)))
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

// Os três arquivos, depois das notas. `save` é o de `undoOne`.
async function undoFiles({ vault, pending, undoing: { op, plan } }: UndoRound, save: () => Promise<void>): Promise<PendingFailure[]> {
  const undo = pending.undo!
  const failures: PendingFailure[] = []
  const allBases = readBases(vault.path, loadVaultIgnore(vault.path)).all
  const left = leftIn(undo.files)
  const failed = pending.remaining.length > 0
  const planFile = configPlanner({ vault, op, plan, allBases, noteLeft: failed || undo.kept.length > 0, left })

  for (const file of FILES) {
    let before: UndoneFile | undefined = undo.files.find(f => f.file === file)
    if (undo.files.some(f => f.file === file && f.final)) continue
    const rel = relOf(file, op)
    // A troca que uma rodada anterior anunciou, sem se saber se aconteceu.
    const told = undo.writing.files.find(w => w.done.file === file)
    const settle = () => {
      undo.writing.files = undo.writing.files.filter(w => w.done.file !== file)
    }
    let announced = false
    let unsure = false
    try {
      const side = fileSides(vault, op, file)
      let finished = false
      for (let attempt = 0; attempt < MAX_EDIT_ATTEMPTS && !finished; attempt++) {
        const current = await settledFile(vault, op, file, side)
        const from = current && hashOf(current)
        const pendingTold = attempt === 0 ? told : undefined
        if (pendingTold?.to === from) {
          before = told!.done
          left.set(file, from)
        }
        let made = await planFile(file, side, current)
        const writes = () => made.undo.kind === 'write' || made.undo.kind === 'remove'
        // Mudado por alguém depois do anúncio: o que se desfaria pode ser o dessa pessoa.
        if (pendingTold && from !== pendingTold.from && from !== pendingTold.to && writes()) {
          made = { undo: { kind: 'kept', reason: 'edited' }, waits: false }
        }
        const { undo: next } = made
        const done = merged(before, fileResult(file, made, side, current))
        const to = next.kind === 'write' ? hashOf(next.bytes) : null
        if (writes()) {
          settle()
          undo.writing.files.push({ from, to, done })
          announced = true
        }
        await save()
        unsure = true
        finished = await storeFile(vault, file, path.join(vault.path, ...rel.split('/')), next, current)
        unsure = false
        if (!finished) continue
        settle()
        if (writes()) left.set(file, to)
        const mark = left.get(file)
        const entry = { ...done, ...(mark !== undefined && { left: mark }), ...(!(failed && made.waits) && { final: true as const }) }
        undo.files = [...undo.files.filter(f => f.file !== file), entry]
      }
      if (!finished) throw new PropertyError(409, changedMessage(file))
    } catch (e) {
      if (isLost(e)) throw e
      if (announced && !unsure) settle()
      if (isDamaged(e)) {
        undo.files = [...undo.files.filter(f => f.file !== file), { ...merged(before, { file, result: 'kept', reason: 'unreadable' }), final: true }]
        continue
      }
      failures.push({ path: rel, ...undoFailure(e) })
    }
  }
  return failures
}

// O arquivo de agora. O que sumiu pode estar no meio de uma gravação que apaga e recria: só depois de
// uma segunda olhada ele conta como apagado.
async function settledFile(vault: VaultConfig, op: StoredOperation, file: OperationFile, side: StoredSides): Promise<Buffer | null> {
  const look = () => currentFile(vault, op, readBases(vault.path, loadVaultIgnore(vault.path)).all, file)
  const current = await look()
  if (current !== null || side.after === null) return current
  await sleep(REAPPEAR_MS)
  return look()
}

// Refeito ao Continuar, um arquivo que já tinha voltado não passa a "ficou como está".
function merged(before: UndoneFile | undefined, now: UndoneFile): UndoneFile {
  if (before?.result !== 'back' && before?.result !== 'fields') return now
  const { file, result, partial, dropsSettings } = before
  const settings = dropsSettings && { dropsSettings }
  if (now.result === 'same') return { file, result, ...(partial && { partial }), ...settings }
  return now.result === 'kept' ? { file, result: 'fields', partial: true, ...settings } : { ...now, ...settings }
}

// ─── Abandonar ────────────────────────────────────────────────────────────────

/**
 * Solta a pendência de um desfazer: não grava nota nem configuração, e a operação continua como
 * estava, podendo ser desfeita de novo. `back` diz quantas notas já voltaram, e `failures`, as que
 * ficaram por voltar, com os arquivos que tinham falhado. Não precisa do histórico: sem ele, toda nota
 * que falta conta como por voltar. `abandoned` só falta quando a operação já estava desfeita, e a
 * pendência era tudo o que restava.
 */
export async function abandonUndo(vault: VaultConfig, slot: Slot, pending: PendingOperation, by?: Author): Promise<OpStatus> {
  const persist = persistQueue(vault.slug, pending)
  try {
    let undoing: Undoing | null = null
    try {
      undoing = loadUndo(vault, pending.undoOf!)
    } catch {
      // Segue sem saber o que já voltou.
    }
    const ctx = undoing && noteContext(vault.path, undoing.plan, undoing.notes, pending)
    const pairs = new Map(undoing?.notes.map(n => [n.noteId, n]))
    const ids = new Map(pending.undo!.notes.map(n => [n.path, n.id]))
    const finished = undoing?.op.state === 'undone'
    const left: PendingFailure[] = []
    for (const p of pending.remaining) {
      if (persist.lost) break
      const pair = pairs.get(ids.get(p) ?? NaN)
      try {
        // A nota gravada logo antes de uma queda ainda está em `remaining`.
        const wrote = undoing && pair && alreadyBack(vault.path, pair.path, pending.id)
        const isSame = undoing && ctx && pair && !pair.deleted && !wrote && !finished &&
          (await planNote(ctx, pair, pair.path)).kind === 'same'
        if (wrote || (isSame && ctx.writing.has(pair.noteId))) pending.written.push(pair.path)
        if (wrote || isSame || finished) continue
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
    return { ...statusOf(pending, 'done'), ...(!finished && { abandoned: true as const }) }
  } finally {
    await persist.close()
  }
}
