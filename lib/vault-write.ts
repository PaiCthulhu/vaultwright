// Peças comuns de escrita no vault: troca atômica de arquivo com repetição sob trava do
// Windows, a fila de escritas por vault e o `LinkResolver` do build. Saíram do
// `comment-store` para servirem também a outras escritas no vault.
import fs, { type BigIntStats } from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { randomBytes } from 'crypto'
import { setTimeout as sleep } from 'timers/promises'
import { LinkResolver } from '@/builder/link-resolver'
import { isInCommentsFolder } from '@/builder/note-family'
import { scanCanvases, scanVault } from '@/builder/scanner'
import type { VaultIgnore } from '@/builder/vault-ignore'
import { foldKey } from '@/lib/nfc'

// ─── Trava do Windows e escrita atômica ───────────────────────────────────────

// Códigos com que o Windows recusa um arquivo que outro programa segura naquele instante
// (antivírus, indexador, o serviço de sincronização, o próprio build lendo).
const LOCKED = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RETRY_DELAYS_MS = [10, 20, 40, 80, 160]

export const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException | undefined)?.code ?? ''

/** O erro é de trava (arquivo preso por outro programa)? */
export const isLocked = (e: unknown): boolean => LOCKED.has(codeOf(e))

// Repete `op` enquanto a recusa for de trava; qualquer outro erro sai na hora.
export async function overLocks<T>(op: () => Promise<T>): Promise<T> {
  for (const delay of RETRY_DELAYS_MS) {
    try {
      return await op()
    } catch (e) {
      if (!isLocked(e)) throw e
    }
    await sleep(delay)
  }
  return op()
}

// Bytes de um arquivo; `null` se ele sumiu. Insiste enquanto o Windows o segura (antivírus,
// indexador, o Obsidian salvando), como a troca faz.
export async function readBytes(abs: string): Promise<Buffer | null> {
  try {
    return await overLocks(() => fsp.readFile(abs))
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return null
    throw e
  }
}

// Temporário na mesma pasta: começa com ponto e não termina em `.md`, então nem o scanner
// nem o Obsidian o tomam por nota.
export const tempPath = (file: string): string =>
  path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`)

// Apaga o temporário, insistindo sob trava (um antivírus costuma segurar o arquivo recém
// escrito). Se não sair, fica: começa com ponto e ninguém o lê.
export const dropTemp = (temp: string): Promise<void> =>
  overLocks(() => fsp.unlink(temp)).catch(() => undefined)

// Troca o conteúdo de `file` de uma vez: ou fica o antigo inteiro, ou o novo inteiro.
export async function replaceFile(file: string, content: string | Buffer): Promise<void> {
  const temp = tempPath(file)
  try {
    await fsp.writeFile(temp, content, typeof content === 'string' ? { encoding: 'utf8', flag: 'wx' } : { flag: 'wx' })
    await overLocks(() => fsp.rename(temp, file))
  } catch (e) {
    await dropTemp(temp)
    throw e
  }
}

// `file` ainda tem os bytes de `original`? `false` também quando ele sumiu.
async function stillOriginal(file: string, original: Buffer): Promise<boolean> {
  try {
    return (await overLocks(() => fsp.readFile(file))).equals(original)
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return false
    throw e
  }
}

// Como `replaceFile`, mas só troca se `file` ainda tem os bytes de `original` (o que quem
// chama leu). O temporário é gravado, `beforeCheck` roda uma vez (gancho de teste para
// simular outro escritor) e `file` é relido logo antes de **cada** tentativa de `rename`: um
// `rename` preso pelo Windows espera o próximo atraso e volta a reler, então uma mudança
// feita durante a espera não é sobrescrita, e a janela entre conferir e trocar fica mínima.
// As tentativas e os atrasos são os do `overLocks`. `false` = o arquivo mudou ou sumiu (nada
// é gravado nem recriado, o temporário sai). Qualquer outro erro, ou a trava na última
// tentativa, apaga o temporário e é relançado.
export async function replaceFileIfUnchanged(
  file: string,
  content: Buffer,
  original: Buffer,
  beforeCheck?: () => void | Promise<void>,
): Promise<boolean> {
  const temp = tempPath(file)
  try {
    await fsp.writeFile(temp, content, { flag: 'wx' })
    if (beforeCheck) await beforeCheck()
    for (let attempt = 0; ; attempt++) {
      if (!(await stillOriginal(file, original))) {
        await dropTemp(temp)
        return false
      }
      try {
        await fsp.rename(temp, file)
        return true
      } catch (e) {
        if (!LOCKED.has(codeOf(e)) || attempt >= RETRY_DELAYS_MS.length) throw e
      }
      await sleep(RETRY_DELAYS_MS[attempt])
    }
  } catch (e) {
    await dropTemp(temp)
    throw e
  }
}

// Apaga `file` se ele ainda tem os bytes de `original`, com as regras do `replaceFileIfUnchanged`.
export async function removeFileIfUnchanged(file: string, original: Buffer): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    if (!(await stillOriginal(file, original))) return false
    try {
      await fsp.unlink(file)
      return true
    } catch (e) {
      if (!LOCKED.has(codeOf(e)) || attempt >= RETRY_DELAYS_MS.length) throw e
    }
    await sleep(RETRY_DELAYS_MS[attempt])
  }
}

// ─── Erro depois de o disco mudar ─────────────────────────────────────────────

// Erro que aconteceu depois de o disco já ter mudado: leva a nota a pôr na frente do build
// (a mãe, no caso dos comentários), para a rota pedir o build mesmo respondendo erro (senão
// a página ficaria velha até a próxima escrita). `created` são as notas criadas na mesma escrita; um
// erro já marcado que se marca de novo guarda as dele.
const WROTE = Symbol('vault-wrote')
type Wrote = { [WROTE]?: { first: string | null; created: string[] } }

export function markWrote(e: unknown, first: string | null, created: string[] = wroteCreated(e)): unknown {
  if (typeof e === 'object' && e !== null) (e as Wrote)[WROTE] = { first, created }
  return e
}

// `undefined` se o erro não veio depois de uma escrita; senão a nota (ou `null`).
export function wroteFirst(e: unknown): string | null | undefined {
  return typeof e === 'object' && e !== null ? (e as Wrote)[WROTE]?.first : undefined
}

// As notas criadas que ficaram no disco (`[]` se nenhuma).
export function wroteCreated(e: unknown): string[] {
  return (typeof e === 'object' && e !== null ? (e as Wrote)[WROTE]?.created : undefined) ?? []
}

// ─── Fila por vault ───────────────────────────────────────────────────────────

// Em `globalThis` pelo mesmo motivo do estado do build (`lib/rebuild.ts`): uma variável de
// módulo pode existir em mais de uma cópia no mesmo processo.
const LOCK_KEY = Symbol.for('vault-viewer.comment-locks')
type GlobalWithLocks = typeof globalThis & { [LOCK_KEY]?: Map<string, Promise<void>> }

// Quantas chamadas de `withVaultLock` de cada vault ainda não começaram a rodar.
const WAIT_KEY = Symbol.for('vault-viewer.write-waiting')
type GlobalWithWaiting = typeof globalThis & { [WAIT_KEY]?: Map<string, number> }

export function waitingWrites(slug: string): number {
  return (globalThis as GlobalWithWaiting)[WAIT_KEY]?.get(slug) ?? 0
}

function countWaiting(slug: string, delta: 1 | -1): void {
  const g = globalThis as GlobalWithWaiting
  const waiting = (g[WAIT_KEY] ??= new Map<string, number>())
  const n = (waiting.get(slug) ?? 0) + delta
  if (n > 0) waiting.set(slug, n)
  else waiting.delete(slug)
}

export function withVaultLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  const g = globalThis as GlobalWithLocks
  const locks = (g[LOCK_KEY] ??= new Map<string, Promise<void>>())
  countWaiting(slug, 1)
  const start = () => {
    countWaiting(slug, -1)
    return fn()
  }
  const run = (locks.get(slug) ?? Promise.resolve()).then(start, start)
  const tail = run.then(
    () => undefined,
    () => undefined,
  )
  locks.set(slug, tail)
  void tail.then(() => {
    if (locks.get(slug) === tail) locks.delete(slug)
  })
  return run
}

// ─── Pasta de destino ─────────────────────────────────────────────────────────

/** Um segmento do caminho existe e não é pasta comum do vault: arquivo, link, junção ou apelido. */
export class NotPlainDir extends Error {
  constructor() {
    super('a pasta de destino não é uma pasta comum do vault')
    this.name = 'NotPlainDir'
  }
}

/**
 * Cria `<vault>/<relDir>` segmento a segmento (`''` é a raiz) e devolve o caminho absoluto canônico.
 * Um segmento que já existe tem de ser pasta comum: link ou junção levaria a escrita para fora do
 * vault. Cada um é conferido antes de se criar algo dentro dele. Lança `NotPlainDir`.
 */
export function ensureVaultDir(vaultPath: string, relDir: string): string {
  const realRoot = fs.realpathSync.native(vaultPath)
  let cur = realRoot
  let rel = ''
  for (const seg of relDir === '' ? [] : relDir.split('/')) {
    const next = path.join(cur, seg)
    rel = rel === '' ? seg : `${rel}/${seg}`
    // Só cria a que falta: o `mkdir` de uma pasta que existe pode dar erro de permissão, e não EEXIST.
    if (fs.lstatSync(next, { throwIfNoEntry: false }) === undefined) {
      try {
        fs.mkdirSync(next)
      } catch (e) {
        if (codeOf(e) !== 'EEXIST') throw e
      }
    }
    if (!fs.lstatSync(next).isDirectory()) throw new NotPlainDir()
    // O caminho canônico na grafia do disco: um nome curto do Windows seria outro.
    cur = fs.realpathSync.native(next)
    if (foldKey(path.relative(realRoot, cur).split(path.sep).join('/')) !== foldKey(rel)) throw new NotPlainDir()
  }
  return cur
}

// ─── Escrita de arquivo novo ──────────────────────────────────────────────────

// Cria `file` já inteiro e sem sobrescrever. `false` = o nome já existe (sorteie outro).
// O conteúdo vai para um temporário e o nome final nasce com `link`, que é atômico e falha
// se o destino existe. Num disco sem hard link (exFAT, alguns compartilhamentos) o plano B
// reserva o nome com `wx` e renomeia o temporário por cima: o nome final fica vazio por um
// instante, e arquivo vazio em `_comments/` o builder ignora (um `.vaultwright` vazio o build
// lê como malformado e ignora com aviso, e a API relê antes de recusar).
// `onTemp` recebe o stat do temporário: o arquivo final é o mesmo (`dev` e `ino`), pelos dois meios.
export async function writeNewFile(
  file: string, content: string | Buffer, onTemp?: (st: BigIntStats) => void,
): Promise<boolean> {
  const temp = tempPath(file)
  await fsp.writeFile(temp, content, { encoding: 'utf8', flag: 'wx' })
  try {
    if (onTemp) onTemp(await fsp.stat(temp, { bigint: true }))
    try {
      await fsp.link(temp, file)
      return true
    } catch (e) {
      if (codeOf(e) === 'EEXIST') return false
    }
    try {
      await (await fsp.open(file, 'wx')).close()
    } catch (e) {
      if (codeOf(e) === 'EEXIST') return false
      throw e
    }
    try {
      await overLocks(() => fsp.rename(temp, file))
      return true
    } catch (e) {
      await fsp.unlink(file).catch(() => undefined)
      throw e
    }
  } finally {
    await dropTemp(temp)
  }
}

// ─── Resolução de links ───────────────────────────────────────────────────────

// O mesmo `LinkResolver` do build (`builder/pipeline.ts`): as notas e os canvases que o
// scanner visita, sem os canvases de `_comments/`. Com outro conjunto, o HTML devolvido
// pela API sairia diferente do que o build grava logo depois.
export function vaultLinkResolver(vaultPath: string, ig: VaultIgnore): LinkResolver {
  return new LinkResolver([
    ...scanVault(vaultPath, ig),
    ...scanCanvases(vaultPath, ig).filter(c => !isInCommentsFolder(c.relativePath)),
  ])
}
