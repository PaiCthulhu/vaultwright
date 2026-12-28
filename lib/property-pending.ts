// A pendência de uma operação de estrutura (`lib/property-ops.ts`): um arquivo por vault em
// `data/<slug>/pending-operation.json`, fora do vault e fora do que o build escreve ou poda. Ele
// existe do início da operação até a configuração ficar pronta sem falhas, ou até alguém
// abandonar. Serve a três coisas:
//   - exclusão entre processos (o servidor e o script): nasce com criação exclusiva, então só
//     uma operação por vault começa;
//   - retomada: guarda a operação, o plano decidido no início, a lista congelada de notas e as
//     que faltam, então Continuar refaz só as que faltam;
//   - identidade: o `id` (um UUID gravado no início) diz de qual operação é a pendência, para
//     Continuar e Abandonar recusarem a que não é a que a pessoa viu;
//   - vida: o dono renova o carimbo a cada `STAMP_EVERY_MS`; um carimbo mais velho que
//     `STALE_AFTER_MS` é de uma operação interrompida (processo morto, máquina desligada). Uma
//     rodada que termina e deixa a pendência grava `STOPPED_STAMP`, lido como velho na hora.
// Para assumir uma pendência parada (Continuar, Abandonar), o processo cria antes um
// `pending-operation.claim`, também com criação exclusiva, para dois processos não assumirem a
// mesma ao mesmo tempo.
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import type { PropertyValue } from '@/builder/types'
import type { OperationFile } from '@/lib/history-store'
import { codeOf, overLocks, replaceFile, writeNewFile } from '@/lib/vault-write'

export const STAMP_EVERY_MS = 5_000
export const STALE_AFTER_MS = 30_000
// Carimbo de uma rodada que terminou e deixou a pendência (com falhas, ou o Abandonar que a mantém
// por falha passageira): ela não tem mais dono vivo, e o `isStale` a lê como parada na hora, em
// qualquer processo.
export const STOPPED_STAMP = 0
// Espera antes de reler uma pendência que não se lê: o instante em que o plano B do
// `writeNewFile` (disco sem hard link) deixa o nome vazio.
const REREAD_MS = 100

export interface PendingFailure {
  path: string
  /** Um `FailureCode` (`lib/property-ops.ts`) ou, numa pendência antiga, o próprio texto. */
  reason: string
  /** Só o código de erro do sistema (`EIO`), mostrado como está; ausente quando não há. */
  detail?: string
}

/** Por que o desfazer deixou uma nota como está: `hidden` = o app não a vê mais (`.viewerignore`, link). */
export type KeptReason = 'key-edited' | 'unreadable' | 'unsafe' | 'hidden'

export interface KeptNote {
  path: string
  reason: KeptReason
}

/** O que o desfazer fez de um arquivo de configuração. */
export interface UndoneFile {
  file: OperationFile
  /** Voltou inteiro, voltaram só os campos da operação, ficou como está, ou não havia o que voltar. */
  result: 'back' | 'fields' | 'kept' | 'same'
  /** Algum campo ficou, porque foi editado depois. */
  partial?: true
  /** Por que ficou. `notes`: a propriedade criada continua em alguma nota. `missing`: o arquivo não está mais lá. */
  reason?: 'edited' | 'unreadable' | 'unsafe' | 'notes' | 'missing'
  /**
   * A configuração da propriedade criada, ou da cópia, sai do arquivo com algo que alguém mudou nela
   * depois da operação (opções, cores, visibilidade, tipo).
   */
  dropsSettings?: true
}

/** Uma troca anunciada: o hash do que estava no disco e o do que vai para lá (null = sem arquivo). */
export interface UndoWriting {
  from: string | null
  to: string | null
}

/** O andamento de um desfazer (`lib/property-undo.ts`). */
export interface PendingUndo {
  /** As notas de `PendingOperation.notes` com o número delas no histórico, que segue a renomeada. */
  notes: { id: number; path: string }[]
  kept: KeptNote[]
  /** As que foram apagadas depois da operação. */
  deleted: string[]
  /**
   * `left`: o hash do que o desfazer gravou (null = apagou o arquivo). `final`: nada mais a fazer
   * nele; sem isso, o resultado dependia de uma nota que falhou, e Continuar o refaz.
   */
  files: (UndoneFile & { left?: string | null; final?: true })[]
  /**
   * As trocas anunciadas antes de acontecer e ainda sem desfecho. Depois de uma queda, o que não é
   * nem `from` nem `to` foi mudado por alguém, e não se sabe se antes ou depois da troca.
   */
  writing: { notes: (UndoWriting & { id: number })[]; files: (UndoWriting & { done: UndoneFile })[] }
}

export interface PendingOperation {
  version: 1
  /** A identidade da operação (UUID do início); ausente numa pendência gravada antes do campo. */
  id?: string
  /** Caminho do `.base`, com a extensão. */
  base: string
  /** A operação como foi pedida (`PropertyOp`); o motor confere a forma ao ler. */
  op: Record<string, unknown>
  /** O que o início decidiu e Continuar tem de repetir igual (nome da cópia, tipos, opções). */
  plan: Record<string, unknown>
  username: string
  /** O id da conta de `username`; ausente quando quem começou não o informou (o script) ou numa pendência de antes do campo. */
  userUid?: string
  /** O grupo congelado no início (caminhos sem `.md`). */
  notes: string[]
  /** As que ainda não foram tratadas, ou que falharam. */
  remaining: string[]
  failures: PendingFailure[]
  /** As notas gravadas até aqui (para pôr na frente do build). */
  written: string[]
  /** A configuração (`.base`, `types.json`, `.vaultwright`) já foi gravada. */
  configDone: boolean
  /**
   * Gravada logo antes de a configuração começar a ser gravada, e tirada quando se sabe que o
   * `.vaultwright` não mudou. Sem ela (ou numa pendência de antes do campo), nada na configuração é
   * desta operação.
   */
  configStarted?: true
  /**
   * Trocar o formato: a nota em curso, registrada antes de ser escrita, com o valor que ela passa
   * a ter no tipo de destino. Depois de uma queda, a nota que tem esse valor já foi convertida.
   */
  writing?: { path: string; value: PropertyValue }[]
  /** As de `remaining` que não se leram na análise: talvez nem sejam do grupo. Continuar as confere antes. */
  unread?: string[]
  /**
   * O que o histórico precisa saber de todas as rodadas (`lib/operation-history.ts`): os caminhos do
   * disco das notas gravadas, sem `.md`, e se alguma gravação pode ter passado sem ele. Ausente numa
   * pendência gravada antes do campo.
   */
  history?: { written: string[]; lost?: true }
  /**
   * A pendência é de um desfazer: o id da operação desfeita, e o andamento. O `plan` é
   * `UNDO_PLAN`, que nenhuma versão do motor lê como operação: uma que não conhece estes campos
   * recusa Continuar, e o Abandonar dela solta a pendência sem tocar em nota nem em configuração.
   */
  undoOf?: string
  undo?: PendingUndo
  /** O início ainda confere as notas: nada foi gravado no vault, e o plano está vazio. */
  preparing?: true
  /** Instância de processo dona da operação. */
  owner: string
  /** Último carimbo de vida, em ms desde a época. */
  stamp: number
  startedAt: number
}

/** O `plan` da pendência de um desfazer; o da operação desfeita se lê no histórico. */
export const UNDO_PLAN = { kind: 'undo' } as const

export type PendingRead = { kind: 'none' } | { kind: 'ok'; pending: PendingOperation } | { kind: 'malformed' }

const SLUG_RE = /^[a-zA-Z0-9_-]+$/

function slugDir(slug: string): string {
  if (!SLUG_RE.test(slug)) throw new Error('Slug inválido')
  return path.join(process.cwd(), 'data', slug)
}

export const pendingFile = (slug: string): string => path.join(slugDir(slug), 'pending-operation.json')
const claimFile = (slug: string): string => path.join(slugDir(slug), 'pending-operation.claim')

const isStringList = (x: unknown): x is string[] => Array.isArray(x) && x.every(s => typeof s === 'string')
const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

const isKeptReason = (x: unknown): boolean => x === 'key-edited' || x === 'unreadable' || x === 'unsafe' || x === 'hidden'
const FILE_REASONS: readonly unknown[] = [undefined, 'edited', 'unreadable', 'unsafe', 'notes', 'missing']
const flag = (x: unknown): boolean => x === undefined || x === true

const isHash = (x: unknown): boolean => x === null || typeof x === 'string'
const isWriting = (x: unknown): x is Record<string, unknown> => isRecord(x) && isHash(x.from) && isHash(x.to)

const isUndoneFile = (x: unknown): x is Record<string, unknown> =>
  isRecord(x) && ['base', 'types', 'config'].includes(x.file as string) &&
  ['back', 'fields', 'kept', 'same'].includes(x.result as string) && FILE_REASONS.includes(x.reason) &&
  flag(x.partial) && flag(x.dropsSettings)

function isUndo(x: unknown): boolean {
  return (
    isRecord(x) &&
    Array.isArray(x.notes) && x.notes.every(n => isRecord(n) && Number.isSafeInteger(n.id) && typeof n.path === 'string') &&
    Array.isArray(x.kept) && x.kept.every(k => isRecord(k) && typeof k.path === 'string' && isKeptReason(k.reason)) &&
    isStringList(x.deleted) &&
    Array.isArray(x.files) &&
    x.files.every(f => isUndoneFile(f) && (f.left === undefined || isHash(f.left)) && flag(f.final)) &&
    isRecord(x.writing) &&
    Array.isArray(x.writing.notes) && x.writing.notes.every(w => isWriting(w) && Number.isSafeInteger(w.id)) &&
    Array.isArray(x.writing.files) && x.writing.files.every(w => isWriting(w) && isUndoneFile(w.done))
  )
}

function parsePending(text: string): PendingOperation | null {
  let x: unknown
  try {
    x = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(x) || x.version !== 1) return null
  const ok =
    (x.id === undefined || typeof x.id === 'string') &&
    typeof x.base === 'string' &&
    isRecord(x.op) &&
    isRecord(x.plan) &&
    typeof x.username === 'string' &&
    (x.userUid === undefined || typeof x.userUid === 'string') &&
    isStringList(x.notes) &&
    isStringList(x.remaining) &&
    Array.isArray(x.failures) &&
    x.failures.every(f => isRecord(f) && typeof f.path === 'string' && typeof f.reason === 'string' && (f.detail === undefined || typeof f.detail === 'string')) &&
    isStringList(x.written) &&
    typeof x.configDone === 'boolean' &&
    flag(x.configStarted) &&
    (x.writing === undefined ||
      (Array.isArray(x.writing) && x.writing.every(w => isRecord(w) && typeof w.path === 'string' && isPropertyValue(w.value)))) &&
    (x.unread === undefined || isStringList(x.unread)) &&
    (x.history === undefined ||
      (isRecord(x.history) && isStringList(x.history.written) && (x.history.lost === undefined || x.history.lost === true))) &&
    (x.preparing === undefined || x.preparing === true) &&
    (x.undoOf === undefined ? x.undo === undefined : typeof x.undoOf === 'string' && isUndo(x.undo)) &&
    typeof x.owner === 'string' &&
    typeof x.stamp === 'number' &&
    Number.isFinite(x.stamp) &&
    typeof x.startedAt === 'number'
  return ok ? (x as unknown as PendingOperation) : null
}

const isPropertyValue = (x: unknown): boolean =>
  x === null || typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean' || isStringList(x)

const serializePending = (p: PendingOperation): string => `${JSON.stringify(p, null, 2)}\n`

/** Cria a pendência; `false` = já existe uma (de outra operação, deste ou de outro processo). */
export async function createPending(slug: string, p: PendingOperation): Promise<boolean> {
  await fsp.mkdir(slugDir(slug), { recursive: true })
  return writeNewFile(pendingFile(slug), serializePending(p))
}

/** Regrava a pendência inteira (troca atômica). */
export async function writePending(slug: string, p: PendingOperation): Promise<void> {
  await replaceFile(pendingFile(slug), serializePending(p))
}

/** Apaga a pendência; ausente não é erro. */
export async function removePending(slug: string): Promise<void> {
  try {
    await overLocks(() => fsp.unlink(pendingFile(slug)))
  } catch (e) {
    if (codeOf(e) !== 'ENOENT') throw e
  }
}

async function readOnce(slug: string): Promise<PendingRead> {
  let text: string
  try {
    text = await overLocks(() => fsp.readFile(pendingFile(slug), 'utf8'))
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return { kind: 'none' }
    throw e
  }
  const pending = parsePending(text)
  return pending ? { kind: 'ok', pending } : { kind: 'malformed' }
}

/** Lê a pendência. Uma que não se lê é relida uma vez depois de um instante. */
export async function readPending(slug: string): Promise<PendingRead> {
  const first = await readOnce(slug)
  if (first.kind !== 'malformed') return first
  await new Promise(resolve => setTimeout(resolve, REREAD_MS))
  return readOnce(slug)
}

/**
 * Leitura síncrona, para o estado (`getOperation`). Só o arquivo ausente conta como ausente; outro
 * erro de leitura (Windows segurando o arquivo, uma permissão) conta como pendência que não se lê.
 */
export function readPendingSync(slug: string): PendingRead {
  let text: string
  try {
    text = fs.readFileSync(pendingFile(slug), 'utf8')
  } catch (e) {
    return codeOf(e) === 'ENOENT' ? { kind: 'none' } : { kind: 'malformed' }
  }
  const pending = parsePending(text)
  return pending ? { kind: 'ok', pending } : { kind: 'malformed' }
}

// Velho: mais de `STALE_AFTER_MS` no passado, ou no futuro além da mesma tolerância. Um carimbo
// do futuro não vem de um dono vivo (o relógio voltou, ou alguém escreveu o arquivo à mão), e
// sem isso a operação ficaria "em andamento" até a data chegar.
const isOld = (stamp: number, now: number): boolean => Math.abs(now - stamp) > STALE_AFTER_MS

/** O carimbo é de uma operação parada? */
export const isStale = (p: PendingOperation, now = Date.now()): boolean => isOld(p.stamp, now)

/**
 * Reivindica a pendência para assumi-la (Continuar, Abandonar). Devolve a função que solta a
 * reivindicação, ou `null` quando outro processo a segura. Uma reivindicação mais velha que
 * `STALE_AFTER_MS` (ou do futuro além dela) é de um processo que morreu no meio: sai, e a
 * tentativa se repete uma vez.
 */
export async function claimPending(slug: string, owner: string): Promise<(() => Promise<void>) | null> {
  const file = claimFile(slug)
  await fsp.mkdir(slugDir(slug), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await writeNewFile(file, JSON.stringify({ owner, at: Date.now() }))) {
      return async () => {
        await overLocks(() => fsp.unlink(file)).catch(() => undefined)
      }
    }
    let at = Number.NaN
    try {
      const x: unknown = JSON.parse(await fsp.readFile(file, 'utf8'))
      if (isRecord(x) && typeof x.at === 'number') at = x.at
    } catch {
      // Ilegível: vale a data do arquivo.
    }
    if (!Number.isFinite(at)) {
      try {
        at = (await fsp.stat(file)).mtimeMs
      } catch {
        continue
      }
    }
    if (!isOld(at, Date.now())) return null
    await overLocks(() => fsp.unlink(file)).catch(() => undefined)
  }
  return null
}
