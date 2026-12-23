// O que entra no histórico de versões, e a captura das escritas do app: a nota de antes e a de
// depois, em dois tempos. A intenção é gravada antes da escrita: se o processo cair no meio, ou
// se a varredura de outro processo vir a nota primeiro, a versão sai com a origem certa.
import fs from 'fs'
import nodePath from 'path'
import { extractFrontmatter, frontmatterTooHeavy } from '@/builder/frontmatter'
import { isCommentNote, isInCommentsFolder } from '@/builder/note-family'
import { HistoryUnavailable, isCorrupt, isLocked, withHistory, type HistoryDb, type VersionMeta } from '@/lib/history-store'
import { sameKey } from '@/lib/nfc'
import { codeOf, readBytes } from '@/lib/vault-write'

/**
 * A nota (`path` sem `.md`) entra no histórico? Fica fora tudo o que está em `_comments/` e o
 * que o build classifica como comentário pelo próprio frontmatter. Frontmatter ilegível é nota
 * comum, como no build; o que é pesado demais para o parser também, sem chegar a ele.
 */
export function isHistoryNote(path: string, bytes: Buffer): boolean {
  if (isInCommentsFolder(path)) return false
  // Lê como o build lê: CRLF → LF, só YAML.
  const text = bytes.toString('utf8').replace(/\r\n/g, '\n')
  return frontmatterTooHeavy(text) || !isCommentNote(extractFrontmatter(text, '').frontmatter)
}

/** `capturedStrict` recusou: a nota é um comentário, e o histórico não os guarda. */
export class NotHistoryNote extends Error {
  constructor() {
    super('a nota é um comentário e não entra no histórico')
    this.name = 'NotHistoryNote'
  }
}

// ─── Estado por vault ─────────────────────────────────────────────────────────

// Abrir um banco preso espera segundos, de forma síncrona: depois de uma falha, `captured` deixa
// de tentar naquele vault por este tempo.
export const PAUSE_MS = 30_000

interface VaultState {
  /** No relógio de `performance.now()`, que não volta. */
  pausedUntil: number
  /** Até quando não se avisa de novo de uma página corrompida, no mesmo relógio. */
  corruptQuietUntil: number
  /** Escritas já terminadas cuja intenção ainda não se fechou no banco, na ordem. */
  unclosed: { intent: number; wrote: boolean }[]
}

// Em `globalThis` pelo mesmo motivo do estado do build (`lib/rebuild.ts`): as rotas podem ter
// cópias diferentes deste módulo.
const STATE_KEY = Symbol.for('vault-viewer.history-capture')
type GlobalWithState = typeof globalThis & { [STATE_KEY]?: Map<string, VaultState> }

function stateOf(vaultPath: string): VaultState {
  const vaults = ((globalThis as GlobalWithState)[STATE_KEY] ??= new Map<string, VaultState>())
  const key = nodePath.resolve(vaultPath)
  let state = vaults.get(key)
  if (!state) {
    state = { pausedUntil: 0, corruptQuietUntil: 0, unclosed: [] }
    vaults.set(key, state)
  }
  return state
}

const isPaused = (state: VaultState): boolean => performance.now() < state.pausedUntil

/** O histórico do vault falhou há pouco: quem pode passar sem ele não deve esperar por ele de novo. */
export const isHistoryPaused = (vaultPath: string): boolean => isPaused(stateOf(vaultPath))

// Um aviso por pausa. Uma página corrompida não pausa: falha na hora, sem espera, e as outras notas
// seguem boas; só o aviso se repete no máximo uma vez por `PAUSE_MS`. Do erro sai só a mensagem do
// `HistoryUnavailable` ou o código: a causa, e a mensagem de um erro do sistema, trazem caminho da
// máquina.
function failed(state: VaultState, e: unknown): void {
  if (!(e instanceof HistoryUnavailable)) {
    console.warn(`[history] ${codeOf(e) || 'erro inesperado'}`)
    return
  }
  if (isCorrupt(e)) {
    if (performance.now() < state.corruptQuietUntil) return
    state.corruptQuietUntil = performance.now() + PAUSE_MS
    console.warn(`[history] ${e.message}; uma versão não foi guardada`)
    return
  }
  const warned = isPaused(state)
  state.pausedUntil = performance.now() + PAUSE_MS
  if (!warned) console.warn(`[history] ${e.message}; nova tentativa só daqui a ${PAUSE_MS / 1000} s`)
}

/** Uma falha de quem usou o histórico por fora daqui: com o banco preso, começa a pausa, e `true`. */
export function pauseIfLocked(vaultPath: string, e: unknown): boolean {
  if (!isLocked(e)) return false
  failed(stateOf(vaultPath), e)
  return true
}

type Unclosed = VaultState['unclosed'][number]

function closeIntent(h: HistoryDb, { intent, wrote }: Unclosed): void {
  if (wrote) h.confirmIntent(intent)
  else h.cancelIntent(intent)
}

// Uma por transação: a que cai numa página corrompida nunca se fecharia, e sai da lista. A linha dela
// segue aberta no banco, para a varredura decidir. Outra falha lança, e as que faltam ficam na lista.
function closeEach(vaultPath: string, state: VaultState): void {
  while (state.unclosed.length > 0) {
    try {
      withHistory(vaultPath, h => closeIntent(h, state.unclosed[0]))
    } catch (e) {
      if (!isCorrupt(e)) throw e
      failed(state, e)
    }
    state.unclosed = state.unclosed.slice(1)
  }
}

// Uma transação que antes de tudo fecha o que ficou aberto. Se ela falha, a lista fica como
// estava, menos numa página corrompida: aí a lista se fecha à parte, e `fn` roda de novo, sozinha.
// Fechar uma intenção que a varredura já fechou não faz nada.
function settled<T>(vaultPath: string, state: VaultState, fn: (h: HistoryDb) => T): T {
  const attempt = () =>
    withHistory(vaultPath, h => {
      for (const u of state.unclosed) closeIntent(h, u)
      return fn(h)
    })
  let result: T
  try {
    result = attempt()
  } catch (e) {
    if (!isCorrupt(e) || state.unclosed.length === 0) throw e
    closeEach(vaultPath, state)
    result = attempt()
  }
  state.unclosed = []
  state.pausedUntil = 0
  return result
}

function closeAll(vaultPath: string, state: VaultState): void {
  if (state.unclosed.length === 0) return
  try {
    settled(vaultPath, state, () => undefined)
  } catch (e) {
    failed(state, e)
  }
}

/**
 * Roda `fn` no histórico com as regras de `captured`: na pausa nem tenta, e a falha é um aviso.
 * `false` = nada de `fn` foi guardado.
 */
export function tryHistory(vaultPath: string, fn: (h: HistoryDb) => void): boolean {
  const state = stateOf(vaultPath)
  if (isPaused(state)) return false
  try {
    settled(vaultPath, state, fn)
    return true
  } catch (e) {
    failed(state, e)
    return false
  }
}

/**
 * Como `tryHistory`, para quem não segue sem o histórico: tenta mesmo na pausa, lança
 * `HistoryUnavailable`, e se der certo a pausa acaba.
 */
export function strictHistory<T>(vaultPath: string, fn: (h: HistoryDb) => T): T {
  return settled(vaultPath, stateOf(vaultPath), fn)
}

/** Fecha no banco o que `captured(..., 'later')` deixou aberto. Nunca lança; na pausa, espera. */
export function flushCaptures(vaultPath: string): void {
  const state = stateOf(vaultPath)
  if (!isPaused(state)) closeAll(vaultPath, state)
}

// ─── Captura ──────────────────────────────────────────────────────────────────

// A nota não existe mais com este nome? Num disco que não diferencia caixa, o nome antigo ainda
// abre o arquivo que só mudou de grafia. Um arquivo que existe e a varredura não vê (escondido
// pelo `.viewerignore`) não sumiu, e um erro que não seja o de ausência não prova nada.
export function isGone(root: string, note: string): boolean {
  try {
    const real = fs.realpathSync.native(nodePath.join(root, ...`${note}.md`.split('/')))
    const canon = nodePath.relative(fs.realpathSync.native(root), real).split(nodePath.sep).join('/')
    return canon !== `${note}.md` && sameKey(canon, `${note}.md`)
  } catch (e) {
    return codeOf(e) === 'ENOENT' || codeOf(e) === 'ENOTDIR'
  }
}

// A nota que só mudou de caixa ou de acento, e que a varredura ainda não viu com o nome novo,
// leva o histórico junto. Depois da escrita seria tarde: o caminho novo já teria o seu. Como na
// varredura, só vale uma candidata única.
export function followSpelling(h: HistoryDb, vaultPath: string, note: string): void {
  if (h.last(note)) return
  const old = h.live().filter(n => sameKey(n.path, note) && isGone(vaultPath, n.path))
  if (old.length === 1) h.rename(old[0].path, note)
}

// Uma troca que faz da nota um comentário, ou o contrário, fica toda fora: metade do par não
// diria o que foi trocado.
const isCaptured = (note: string, before: Buffer | null, after: Buffer): boolean =>
  (before === null || isHistoryNote(note, before)) && isHistoryNote(note, after)

function open(
  vaultPath: string, state: VaultState, note: string, before: Buffer | null, after: Buffer, meta: VersionMeta,
): number {
  return settled(vaultPath, state, h => {
    if (before) followSpelling(h, vaultPath, note)
    return h.openIntent(note, before, after, meta)
  })
}

// A nota tem no disco os bytes `after`? `null` = não se sabe (não se lê). A que sumiu, ou que se
// alcança por um link (a pasta trocada no meio da escrita), não tem.
async function hasOnDisk(vaultPath: string, note: string, after: Buffer): Promise<boolean | null> {
  try {
    const root = fs.realpathSync.native(vaultPath)
    const file = nodePath.join(root, ...`${note}.md`.split('/'))
    const bytes = await readBytes(file)
    if (!bytes?.equals(after)) return false
    const real = fs.realpathSync.native(file)
    return sameKey(nodePath.relative(root, real).split(nodePath.sep).join('/'), `${note}.md`)
  } catch {
    return null
  }
}

// Escreve e anota o resultado para fechar a intenção. Se fechar falhar, a escrita vale como foi.
// Uma escrita que falha pode ter chegado ao disco (a rede cai depois da troca): quem diz é o disco.
// Sem conseguir lê-lo, a intenção fica aberta no banco, para a varredura decidir.
async function writeNoted(
  vaultPath: string, state: VaultState, note: string, after: Buffer, intent: number, write: () => Promise<boolean>,
): Promise<boolean> {
  let wrote = false
  try {
    wrote = await write()
    return wrote
  } finally {
    const landed = wrote || (await hasOnDisk(vaultPath, note, after))
    if (landed !== null) state.unclosed.push({ intent, wrote: landed })
  }
}

/**
 * Envolve a troca de uma nota: guarda `before` (null = o arquivo não existe) e `after` como
 * versões. `path` é o caminho canônico no disco, sem `.md`; `write` só faz a troca e devolve se
 * trocou (com `false`, ou um erro, a versão só vale se o conteúdo chegou ao disco). O histórico nunca
 * impede a escrita nem muda o resultado: a falha dele é um aviso no log, e por `PAUSE_MS` as escritas
 * do vault passam sem ele (menos numa página corrompida do banco, que só atinge a nota).
 *
 * `close: 'later'` deixa a versão por confirmar até a captura seguinte do vault, na mesma
 * transação: numa operação em massa são metade dos commits. Quem usa chama `flushCaptures` no fim.
 *
 * `onMissed` roda antes de uma escrita que vai passar sem o histórico (pausa, falha, comentário), com
 * o erro quando foi uma falha de agora. Se ele lança, nada se escreve.
 */
export async function captured(
  vaultPath: string,
  path: string,
  before: Buffer | null,
  after: Buffer,
  meta: VersionMeta,
  write: () => Promise<boolean>,
  close: 'now' | 'later' = 'now',
  onMissed?: (e?: unknown) => Promise<void>,
): Promise<boolean> {
  const state = stateOf(vaultPath)
  let intent: number | null = null
  let missed: unknown
  if (!isPaused(state)) {
    try {
      if (isCaptured(path, before, after)) intent = open(vaultPath, state, path, before, after, meta)
    } catch (e) {
      failed(state, e)
      missed = e
    }
  }
  if (intent === null) {
    await onMissed?.(missed)
    return write()
  }
  try {
    return await writeNoted(vaultPath, state, path, after, intent, write)
  } finally {
    if (close === 'now') flushCaptures(vaultPath)
  }
}

/**
 * Como `captured`, mas lança antes de escrever se não puder guardar o estado atual:
 * `HistoryUnavailable`, ou `NotHistoryNote` para um comentário. Tenta mesmo na pausa. Depois da
 * escrita, uma falha é só aviso: o disco já mudou, e a confirmação fica para a próxima captura.
 */
export async function capturedStrict(
  vaultPath: string,
  path: string,
  before: Buffer | null,
  after: Buffer,
  meta: VersionMeta,
  write: () => Promise<boolean>,
): Promise<boolean> {
  if (!isCaptured(path, before, after)) throw new NotHistoryNote()
  const state = stateOf(vaultPath)
  const intent = open(vaultPath, state, path, before, after, meta)
  try {
    return await writeNoted(vaultPath, state, path, after, intent, write)
  } finally {
    closeAll(vaultPath, state)
  }
}
