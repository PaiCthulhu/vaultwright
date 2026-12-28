// Varredura do histórico: guarda o que mudou no vault por fora do app (Obsidian, serviço
// externo, git, agente). Roda no servidor ao subir, a cada 10 minutos e quando um build é pedido.
//   - Só lê o arquivo cujo stat mudou desde a última versão, e não lê o que mudou há menos de
//     2 s: pode ser uma gravação pela metade.
//   - Entre ler e gravar no banco há `await`, e nesse meio o app, outra varredura ou outro
//     processo pode ter mexido na nota. Por isso cada decisão confere o disco e o histórico de
//     novo dentro da transação, de forma síncrona. Duas varreduras do mesmo vault não duplicam.
//   - Na dúvida não decide: a nota fica como está e a próxima varredura resolve.
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { setImmediate as yieldLoop } from 'timers/promises'
import { isInCommentsFolder } from '@/builder/note-family'
import { noteTime, scanVault, type ScannedFile } from '@/builder/scanner'
import { loadVaultIgnore } from '@/builder/vault-ignore'
import { followMovedNotes } from '@/lib/comment-move'
import { reasonOf } from '@/lib/error-reason'
import { isGone, isHistoryNote } from '@/lib/history-capture'
import {
  hashOf, historyFile, isCorrupt, withHistory, type HistoryDb, type LiveNote, type NoteStat,
} from '@/lib/history-store'
import { foldKey } from '@/lib/nfc'
import { onRebuildRequested, runRebuild } from '@/lib/rebuild'
import { getAllVaultSlugs, getVaultBySlug } from '@/lib/vault-config'
import { codeOf, overLocks } from '@/lib/vault-write'
import type { VaultConfig } from '@/types'

export const SWEEP_EVERY_MS = 600_000
export const SETTLE_MS = 2_000
// Depois de uma varredura que falhou: tempo para uma trava do banco ou do disco passar.
export const RETRY_MS = 30_000

// Notas por transação e por volta do event loop. Uma transação por nota custa 10 vezes mais.
const BATCH = 20
// Uma escrita anunciada ao histórico ainda pode estar em andamento durante este tempo.
const INTENT_MS = 60_000

export interface SweepResult {
  recorded: number
  deleted: number
  renamed: number
  /** Notas que mudaram há pouco, ou durante a varredura: ficam para outra, logo depois. */
  unsettled: number
}

// ─── Avisos ───────────────────────────────────────────────────────────────────

function warn(slug: string, text: string): void {
  console.warn(`[history] ${JSON.stringify(slug)}: ${text}`)
}

// ─── Disco ────────────────────────────────────────────────────────────────────

const isGoneError = (e: unknown): boolean => codeOf(e) === 'ENOENT' || codeOf(e) === 'ENOTDIR'

const statOf = ({ mtimeMs, ctimeMs, size }: fs.Stats): NoteStat => ({ mtimeMs, ctimeMs, size })

const sameStat = (a: NoteStat, b: NoteStat | null | undefined): boolean =>
  !!b && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size

const noteFile = (root: string, note: string): string => path.join(root, ...`${note}.md`.split('/'))

// O arquivo ainda é o que foi lido?
function isUntouched(note: ReadNote): boolean {
  try {
    return sameStat(statOf(fs.statSync(note.file)), note.stat)
  } catch {
    return false
  }
}

// ─── Comentários já vistos ────────────────────────────────────────────────────

// Um comentário fora de `_comments/` só se reconhece lendo, e não vai para o banco: sem lembrar
// o stat dele, toda varredura o leria de novo. Por pasta do vault; em `globalThis` como o resto.
const COMMENTS_KEY = Symbol.for('vault-viewer.history-comments')
type GlobalWithComments = typeof globalThis & { [COMMENTS_KEY]?: Map<string, Map<string, NoteStat>> }
const seenComments = (): Map<string, Map<string, NoteStat>> =>
  ((globalThis as GlobalWithComments)[COMMENTS_KEY] ??= new Map())

// ─── Varredura ────────────────────────────────────────────────────────────────

interface ChangedNote {
  path: string
  file: string
  stat: NoteStat
}

interface ReadNote extends ChangedNote {
  bytes: Buffer
  hash: string
}

function groupBy<T>(items: Iterable<T>, keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  return groups
}

type NamedNote = Pick<LiveNote, 'path' | 'hash'>

// A quem cada nota que apareceu dá continuidade: a que sumiu com o mesmo nome em outra grafia
// ou, sem ela, a que sumiu com o mesmo conteúdo. Só vale o par único dos dois lados.
export function pairRenames<Old extends NamedNote, New extends NamedNote>(missing: Old[], appeared: New[]): Map<New, Old> {
  const pairs = new Map<New, Old>()
  const taken = new Set<Old>()
  const match = (keyOf: (n: NamedNote) => string) => {
    const from = groupBy(missing.filter(n => !taken.has(n)), keyOf)
    const to = groupBy(appeared.filter(n => !pairs.has(n)), keyOf)
    for (const [key, news] of to) {
      const olds = from.get(key)
      if (news.length !== 1 || olds?.length !== 1) continue
      pairs.set(news[0], olds[0])
      taken.add(olds[0])
    }
  }
  match(n => foldKey(n.path))
  match(n => n.hash)
  return pairs
}

function* chunks<T>(items: T[]): Generator<T[]> {
  for (let i = 0; i < items.length; i += BATCH) yield items.slice(i, i + BATCH)
}

// As notas que a varredura vê: as do scanner, sem a pasta de comentários.
export const listNotes = (root: string): ScannedFile[] =>
  scanVault(root, loadVaultIgnore(root)).filter(f => !isInCommentsFolder(f.relativePath))

/**
 * Compara o vault com o histórico e guarda a diferença. A primeira vez, sem banco, é a linha de
 * base. `now` existe para os testes. Lança se a pasta ou o histórico não puderem ser lidos.
 */
export async function sweepVault(vault: VaultConfig, now: () => number = Date.now): Promise<SweepResult> {
  return (await sweep(vault, now)).result
}

// `failed` = um lote não entrou no banco, e o que faltou espera outra varredura.
async function sweep(vault: VaultConfig, now: () => number): Promise<{ result: SweepResult; failed: boolean }> {
  const root = vault.path
  const result: SweepResult = { recorded: 0, deleted: 0, renamed: 0, unsettled: 0 }
  const nothing = { result, failed: false }
  try {
    if (!(await fsp.stat(root)).isDirectory()) return nothing
  } catch (e) {
    if (isGoneError(e)) return nothing
    throw e
  }

  const startedAt = now()
  const files = listNotes(root)
  // Nenhuma nota é disco desmontado, não um vault inteiro apagado: a mesma regra da poda do build.
  if (files.length === 0) return nothing

  // `baseline` só quando esta varredura acha o vault sem banco. Se o app ou o script o criou
  // antes, ou se a nota era recente demais na hora, a primeira versão dela sai como `external` (ou
  // com a origem do app): quem mostra o histórico não deduz da origem que a nota foi criada ali.
  const hasHistory = fs.existsSync(historyFile(root))
  const source = hasHistory ? 'external' : 'baseline'
  const known = new Map((hasHistory ? withHistory(root, h => h.live()) : []).map(n => [n.path, n]))

  // Algum lote não entrou no banco.
  let failed = false
  // Alguma nota listada sumiu antes do stat: o que ela virou, esta varredura não viu.
  let vanished = false
  // Notas novas que esta varredura não pôde comparar: uma delas pode ser a que sumiu, renomeada.
  const undecidedFolds = new Set<string>()
  const undecidedSizes = new Set<number>()
  const undecidedHashes = new Set<string>()
  const undecide = (note: string, size: number) => {
    if (known.has(note)) return
    undecidedFolds.add(foldKey(note))
    undecidedSizes.add(size)
  }
  const unsettle = (note: string, size: number) => {
    result.unsettled++
    undecide(note, size)
  }
  const unreadable: { path: string; reason: string }[] = []
  // Notas que o banco não guarda porque a página com o conteúdo delas está estragada.
  const corrupt: string[] = []

  // Uma transação com um lote. O que ela contou só vale se ela entrou inteira, e um erro do banco
  // nunca é pego lá dentro: alguns desfazem a transação toda. Um lote que falha é um aviso; dois
  // seguidos encerram a varredura, porque cada tentativa pode esperar segundos por uma trava.
  let lastFailed = false
  const transact = (fn: (h: HistoryDb, done: SweepResult) => void) => {
    const done: SweepResult = { recorded: 0, deleted: 0, renamed: 0, unsettled: 0 }
    withHistory(root, h => fn(h, done))
    lastFailed = false
    result.recorded += done.recorded
    result.deleted += done.deleted
    result.renamed += done.renamed
  }
  const lost = (e: unknown) => {
    if (lastFailed) throw e
    lastFailed = failed = true
    warn(vault.slug, `um lote de notas não foi guardado: ${reasonOf(e)}`)
  }
  const commit = async (fn: (h: HistoryDb, done: SweepResult) => void): Promise<void> => {
    try {
      transact(fn)
    } catch (e) {
      return lost(e)
    }
    await yieldLoop()
  }
  // O mesmo, nota a nota. Devolve o que `one` disse de cada uma que entrou. Se o banco tem uma página
  // estragada, o lote se refaz com uma transação por nota, e só fica de fora a que passa por ela. Em
  // outro erro (uma trava) não: cada tentativa pode esperar segundos.
  const commitNotes = async <T>(
    notes: ReadNote[], one: (h: HistoryDb, note: ReadNote, done: SweepResult) => T,
  ): Promise<Map<ReadNote, T>> => {
    const entered = new Map<ReadNote, T>()
    const run = (group: ReadNote[]) => {
      const said: [ReadNote, T][] = []
      transact((h, done) => {
        for (const note of group) said.push([note, one(h, note, done)])
      })
      for (const [note, what] of said) entered.set(note, what)
    }
    try {
      try {
        run(notes)
      } catch (e) {
        if (!isCorrupt(e)) throw e
        for (const note of notes) {
          await yieldLoop()
          try {
            run([note])
          } catch (own) {
            if (!isCorrupt(own)) throw own
            corrupt.push(note.path)
          }
        }
      }
    } catch (e) {
      lost(e)
      return entered
    }
    await yieldLoop()
    return entered
  }
  // Guarda uma nota cujo arquivo acabou de ser conferido, na mesma volta síncrona.
  const keep = (h: HistoryDb, note: ReadNote, done: SweepResult) => {
    if (h.record(note.path, note.bytes, { source }, now())) done.recorded++
    h.setStat(note.path, note.stat)
  }

  // 1. O que mudou, só pelo stat.
  const present = new Set<string>()
  const changed: ChangedNote[] = []
  const oldComments = seenComments().get(path.resolve(root))
  const comments = new Map<string, NoteStat>()
  for (const [i, { relativePath: note, absolutePath: file }] of files.entries()) {
    if (i > 0 && i % BATCH === 0) await yieldLoop()
    let st: fs.Stats
    try {
      st = await fsp.stat(file)
    } catch (e) {
      if (isGoneError(e)) {
        // Um link quebrado também dá ausente, mas continua lá: não é nota que sumiu agora.
        vanished ||= !(await fsp.lstat(file).then(() => true, () => false))
        continue
      }
      present.add(note)
      unreadable.push({ path: note, reason: reasonOf(e) })
      continue
    }
    if (!st.isFile()) continue
    present.add(note)
    const stat = statOf(st)
    if (sameStat(stat, known.get(note)?.stat)) continue
    if (sameStat(stat, oldComments?.get(note))) comments.set(note, stat)
    else if (now() - noteTime(st, now()) < SETTLE_MS) unsettle(note, st.size)
    else changed.push({ path: note, file, stat })
  }
  // Uma nota que a varredura não vê mas existe (escondida pelo `.viewerignore`) não sumiu, e não
  // pode disputar o par de uma renomeada.
  const missing: LiveNote[] = []
  let checks = 0
  for (const n of known.values()) {
    if (present.has(n.path)) continue
    if (++checks % BATCH === 0) await yieldLoop()
    if (isGone(root, n.path)) missing.push(n)
  }
  const missingFolds = new Set(missing.map(n => foldKey(n.path)))
  const missingHashes = new Set(missing.map(n => n.hash))

  // 2. Lê e guarda. Uma nota nova que pode ser a continuação de uma que sumiu espera o fim da
  // leitura, porque só vale o par único.
  const appeared: ReadNote[] = []
  let batch: ReadNote[] = []
  const flush = async () => {
    const notes = batch
    batch = []
    if (notes.length === 0) return
    const entered = await commitNotes(notes, (h, note, done) => {
      if (!isUntouched(note)) return 'moved'
      keep(h, note, done)
      return 'kept'
    })
    for (const [note, what] of entered) if (what === 'moved') unsettle(note.path, note.stat.size)
  }
  for (const [i, note] of changed.entries()) {
    if (i > 0 && i % BATCH === 0) await yieldLoop()
    let bytes: Buffer
    let after: NoteStat
    try {
      bytes = await overLocks(() => fsp.readFile(note.file))
      after = statOf(await fsp.stat(note.file))
    } catch (e) {
      if (isGoneError(e)) {
        unsettle(note.path, note.stat.size)
      } else {
        unreadable.push({ path: note.path, reason: reasonOf(e) })
        undecide(note.path, note.stat.size)
      }
      continue
    }
    if (!sameStat(after, note.stat)) {
      unsettle(note.path, after.size)
      continue
    }
    if (!isHistoryNote(note.path, bytes)) {
      comments.set(note.path, note.stat)
      continue
    }
    const read: ReadNote = { ...note, bytes, hash: hashOf(bytes) }
    if (!known.has(note.path) && (missingFolds.has(foldKey(note.path)) || missingHashes.has(read.hash))) {
      appeared.push(read)
      continue
    }
    batch.push(read)
    if (batch.length === BATCH) await flush()
  }
  await flush()

  // 3. As renomeadas, e as que pareciam ser. Quem tem uma grafia nova ainda por ler espera por ela.
  const waitsSpelling = (n: LiveNote) => undecidedFolds.has(foldKey(n.path))
  const pairs = pairRenames(missing.filter(n => !waitsSpelling(n)), appeared)
  const renamed = new Set<LiveNote>()
  for (const notes of chunks(appeared)) {
    const entered = await commitNotes(notes, (h, note, done) => {
      if (!isUntouched(note)) return 'moved'
      const old = pairs.get(note)
      const follows =
        old && isGone(root, old.path) && h.last(old.path)?.hash === old.hash &&
        h.rename(old.path, note.path, now())
      if (follows) done.renamed++
      // O mesmo conteúdo já é a última versão: não há o que guardar, e o rename não depende de ele
      // estar inteiro no banco.
      if (follows && old.hash === note.hash) h.setStat(note.path, note.stat)
      else keep(h, note, done)
      return follows ? 'followed' : 'kept'
    })
    for (const note of notes) {
      const what = entered.get(note)
      // A que esbarrou na página corrompida foi lida: só pode ser a que sumiu com o mesmo conteúdo.
      if (what === undefined && corrupt.includes(note.path)) {
        undecidedFolds.add(foldKey(note.path))
        undecidedHashes.add(note.hash)
      } else if (what === undefined) undecide(note.path, note.stat.size)
      else if (what === 'moved') unsettle(note.path, note.stat.size)
      else if (what === 'followed') renamed.add(pairs.get(note)!)
    }
  }

  // 4. As que sumiram. Uma que pode ter virado uma nota ainda por ler espera a próxima varredura:
  // marcada agora, o histórico dela se separaria do da nota renomeada.
  const waits = (n: LiveNote) =>
    waitsSpelling(n) || undecidedHashes.has(n.hash) || (n.stat === null ? undecidedSizes.size > 0 : undecidedSizes.has(n.stat.size))
  let gone = missing.filter(n => !renamed.has(n) && !waits(n))
  // Uma nota renomeada entre a listagem e o stat dela sumiu com o nome antigo, e o novo não estava
  // na lista. Se apareceu algum nome, ninguém é marcado agora, e a varredura seguinte decide.
  if (gone.length > 0) {
    const listed = new Set(files.map(f => f.relativePath))
    const newNames = listNotes(root).filter(f => !listed.has(f.relativePath)).length
    if (newNames > 0) {
      result.unsettled += newNames
      gone = []
    }
  }
  for (const notes of chunks(gone)) {
    await commit((h, done) => {
      // Se nada do que foi visto está mais lá, quem saiu foi o disco.
      if (![...present].some(note => fs.existsSync(noteFile(root, note)))) return
      for (const { path: note, hash } of notes) {
        if (!isGone(root, note) || h.last(note)?.hash !== hash) continue
        h.markDeleted(note, now())
        done.deleted++
      }
    })
  }

  seenComments().set(path.resolve(root), comments)
  if (unreadable.length > 0) {
    const [{ path: first, reason }] = unreadable
    warn(vault.slug, `${unreadable.length} nota(s) sem ler, a primeira ${JSON.stringify(first)}: ${reason}`)
  }

  if (corrupt.length > 0) {
    warn(
      vault.slug,
      `${corrupt.length} nota(s) sem guardar, a primeira ${JSON.stringify(corrupt[0])}: ` +
        'o conteúdo dela está numa página corrompida do banco',
    )
  }

  // Uma escrita anunciada antes de `INTENT_MS` já teria aparecido nesta varredura, se ela viu tudo.
  if (hasHistory && !failed && !vanished && unreadable.length === 0 && corrupt.length === 0 && result.unsettled === 0) {
    await commit(h => h.dropStaleIntents(startedAt - INTENT_MS))
  }
  return { result, failed }
}

// ─── Pedidos ──────────────────────────────────────────────────────────────────

interface Requested {
  /** `waiting`: vai começar. `idle`: só espera `timer`. */
  phase: 'idle' | 'waiting' | 'sweeping'
  /** Pediram outra durante a varredura. */
  again: boolean
  /** A nova tentativa depois de uma falha já foi gasta. */
  retried: boolean
  timer?: NodeJS.Timeout
}

interface SweepState {
  /** Só os vaults com varredura pedida, em andamento ou marcada. */
  vaults: Map<string, Requested>
  stop?: () => void
}

// Em `globalThis` pelo mesmo motivo do estado do build (`lib/rebuild.ts`): a rota que pede o build
// e o `instrumentation.ts` têm cada um a sua cópia deste módulo.
const STATE_KEY = Symbol.for('vault-viewer.history-sweep')
type GlobalWithState = typeof globalThis & { [STATE_KEY]?: SweepState }
const state = (): SweepState => ((globalThis as GlobalWithState)[STATE_KEY] ??= { vaults: new Map() })

/**
 * Pede uma varredura do vault e volta na hora. Pedidos juntos viram uma só; um que chega durante
 * a varredura faz mais uma, no fim dela. Nunca lança.
 */
export function requestSweep(slug: string): void {
  const { vaults } = state()
  const req: Requested = vaults.get(slug) ?? { phase: 'idle', again: false, retried: false }
  if (req.phase === 'waiting') return
  if (req.phase === 'sweeping') {
    req.again = true
    return
  }
  clearTimeout(req.timer)
  req.timer = undefined
  req.phase = 'waiting'
  vaults.set(slug, req)
  // Fora da volta atual: quem pede é o `runRebuild`, e listar o vault é síncrono.
  setImmediate(() => void run(slug, req))
}

// Os comentários de uma nota que mudou de caminho vão atrás dela. Uma falha espera a próxima varredura.
async function followComments(vault: VaultConfig): Promise<void> {
  try {
    const targets = await followMovedNotes(vault)
    if (targets.length > 0) await runRebuild(vault.slug, { first: targets })
  } catch (e) {
    warn(vault.slug, `os comentários de uma nota que mudou de lugar não a seguiram: ${reasonOf(e)}`)
  }
}

async function run(slug: string, req: Requested): Promise<void> {
  // `stop` troca o estado: o que sobrou do anterior não continua.
  const isCurrent = () => state().vaults.get(slug) === req
  if (!isCurrent()) return
  req.phase = 'sweeping'
  let unsettled = 0
  let failed = false
  try {
    const vault = getVaultBySlug(slug)
    if (vault) {
      ;({ result: { unsettled }, failed } = await sweep(vault, Date.now))
      // Sem esperar: o build que ele pede acaba bem depois da varredura.
      void followComments(vault)
    }
  } catch (e) {
    failed = true
    warn(slug, `a varredura parou: ${reasonOf(e)}`)
  }
  if (!isCurrent()) return
  req.phase = 'idle'
  const inMs = (ms: number) => {
    req.timer = setTimeout(() => requestSweep(slug), ms)
    req.timer.unref()
  }
  // Uma tentativa só: um banco que nunca abre espera o próximo pedido, ou o próximo intervalo.
  const retry = failed && !req.retried
  if (!failed) req.retried = false
  if (req.again) {
    req.again = false
    requestSweep(slug)
  } else if (retry) {
    req.retried = true
    inMs(RETRY_MS)
  } else if (unsettled > 0 && !failed) {
    inMs(SETTLE_MS + 500)
  } else {
    state().vaults.delete(slug)
  }
}

function sweepAll(): void {
  try {
    for (const slug of getAllVaultSlugs()) requestSweep(slug)
  } catch (e) {
    console.warn(`[history] a lista de vaults não pôde ser lida: ${reasonOf(e)}`)
  }
}

/**
 * Liga as varreduras do processo: agora, a cada `SWEEP_EVERY_MS` e a cada pedido de build. Já
 * ligadas, não liga de novo. Devolve quem as desliga.
 */
export function startHistorySweeps(): () => void {
  const current = state()
  if (current.stop) return current.stop
  const every = setInterval(sweepAll, SWEEP_EVERY_MS)
  every.unref()
  onRebuildRequested(requestSweep)
  const stop = () => {
    if (state() !== current) return
    clearInterval(every)
    onRebuildRequested(null)
    for (const req of current.vaults.values()) clearTimeout(req.timer)
    delete (globalThis as GlobalWithState)[STATE_KEY]
  }
  current.stop = stop
  sweepAll()
  return stop
}
