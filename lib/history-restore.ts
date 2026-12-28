// Restaurar uma versão: a nota volta com os bytes exatos dela, na fila de escritas do vault.
//   - O estado de antes é guardado primeiro (`capturedStrict`). Sem poder guardá-lo, nada se grava.
//   - A nota que está no disco só é trocada se não mudou desde a leitura (`replaceFileIfUnchanged`).
//   - A que não está volta para o caminho dela, com a pasta, e nunca por cima de outro arquivo nem
//     por dentro de um link.
import fs, { type BigIntStats } from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import type { VaultConfig } from '@/types'
import { capturedStrict } from '@/lib/history-capture'
import { HistoryError, noteNotFound, openNote, versionOf } from '@/lib/history-note'
import { HistoryUnavailable, readHistory, type VersionMeta } from '@/lib/history-store'
import { REFUSAL_MESSAGES, pendingRefusal } from '@/lib/property-ops'
import { codeOf, replaceFileIfUnchanged, withVaultLock, writeNewFile } from '@/lib/vault-write'

/** A primeira tentativa mais 3 refeitas, quando a nota muda entre a leitura e a troca. */
export const RESTORE_ATTEMPTS = 4

/** Para os testes: roda logo antes de gravar, para simular outro escritor. */
export const restoreHooks: { beforeCommit: (file: string) => void | Promise<void> } = { beforeCommit: () => {} }

const occupied = (): HistoryError => new HistoryError(409, 'exists', 'Já existe um arquivo no lugar desta nota')

interface Folder {
  abs: string
  /** Relativo ao vault, com `/`; a parte que existe, na caixa do disco. '' = a raiz. */
  rel: string
}

// A pasta `rel` do vault, exista ela inteira ou só o começo. O caminho canônico do que existe tem de
// ser o próprio caminho (sem diferenciar caixa), como no `scannedVaultFile`: um link, para fora ou
// para dentro do vault, recusa.
function vaultFolder(vaultPath: string, rel: string): Folder {
  const root = fs.realpathSync.native(vaultPath)
  const parts = rel === '' ? [] : rel.split('/')
  let abs = root
  let canon = ''
  for (const [i, part] of parts.entries()) {
    const next = path.join(abs, part)
    let real: string
    try {
      fs.lstatSync(next)
    } catch (e) {
      if (codeOf(e) !== 'ENOENT') throw e
      const missing = parts.slice(i)
      return { abs: path.join(abs, ...missing), rel: [...(canon ? [canon] : []), ...missing].join('/') }
    }
    try {
      real = fs.realpathSync.native(next)
    } catch {
      throw noteNotFound() // link quebrado
    }
    canon = path.relative(root, real).split(path.sep).join('/')
    if (canon.toLowerCase() !== parts.slice(0, i + 1).join('/').toLowerCase()) throw noteNotFound()
    if (!fs.statSync(real).isDirectory()) throw occupied()
    abs = real
  }
  return { abs, rel: canon }
}

// O arquivo recém-criado está mesmo onde devia? Uma pasta trocada por um link entre a conferência e a
// gravação o leva para outro lugar: aí ele sai de lá, e só ele (o mesmo `dev` e `ino`), porque no
// mesmo nome pode haver um que não é nosso. Conferir e apagar são um passo só, sem nova tentativa: na
// espera, outro arquivo poderia tomar o nome. Na dúvida, ou se não sair, fica lá, com um aviso.
function landed(file: string, made: BigIntStats | undefined): boolean {
  let left = 'não se sabe se é o nosso'
  try {
    const real = fs.realpathSync.native(file)
    if (real.toLowerCase() === file.toLowerCase()) return true
    const st = fs.statSync(real, { bigint: true })
    if (made && made.ino !== BigInt(0) && st.ino === made.ino && st.dev === made.dev) {
      fs.unlinkSync(real)
      return false
    }
  } catch (e) {
    left = codeOf(e) || 'erro inesperado'
  }
  console.warn(`[history] a nota recuperada foi criada fora do lugar, e o arquivo ficou lá: ${left}`)
  return false
}

// Cria a nota que não está no disco. Devolve o caminho dela, na caixa das pastas que já existem.
async function recreate(vaultPath: string, note: string, content: Buffer, meta: VersionMeta): Promise<string> {
  const slash = note.lastIndexOf('/')
  const dir = slash === -1 ? '' : note.slice(0, slash)
  const name = note.slice(slash + 1)
  vaultFolder(vaultPath, dir) // recusa antes de guardar qualquer coisa
  let folder: Folder | undefined
  const created = await capturedStrict(vaultPath, note, null, content, meta, async () => {
    await fsp.mkdir(vaultFolder(vaultPath, dir).abs, { recursive: true })
    await restoreHooks.beforeCommit(path.join(vaultFolder(vaultPath, dir).abs, `${name}.md`))
    // De novo, com a pasta pronta e logo antes de gravar: é este o lugar.
    folder = vaultFolder(vaultPath, dir)
    const file = path.join(folder.abs, `${name}.md`)
    let made: BigIntStats | undefined
    if (!(await writeNewFile(file, content, st => { made = st }))) return false
    if (!landed(file, made)) throw noteNotFound()
    return true
  })
  if (!created || !folder) throw occupied()
  return folder.rel === '' ? name : `${folder.rel}/${name}`
}

/**
 * Faz da versão `version` o conteúdo de hoje da nota `path`. `wrote` false = o disco já era igual antes.
 * Lança `HistoryError`, `HistoryUnavailable` (o estado atual não pôde ser guardado) ou
 * `NotHistoryNote`, sempre com a nota como estava.
 */
export function restoreVersion(
  vault: VaultConfig, input: { path: string; version: number; username: string; userUid?: string },
): Promise<{ path: string; wrote: boolean }> {
  return withVaultLock(vault.slug, async () => {
    const busy = await pendingRefusal(vault.slug)
    if (busy) throw new HistoryError(409, busy, REFUSAL_MESSAGES[busy])
    const meta: VersionMeta = { source: 'restore', username: input.username, userUid: input.userUid }

    for (let attempt = 0; attempt < RESTORE_ATTEMPTS; attempt++) {
      const note = await openNote(vault, input.path)
      const { hash } = versionOf(vault, note, input.version)
      const content = readHistory(vault.path, h => h.content(hash))
      if (!content) throw new HistoryUnavailable(undefined) // o banco saiu do lugar agora
      if (!note.disk) return { path: await recreate(vault.path, note.path, content, meta), wrote: true }

      const { file, bytes } = note.disk
      // Numa repetição, a troca anterior pode ter valido e devolvido erro: conta como gravada.
      if (bytes.equals(content)) return { path: note.path, wrote: attempt > 0 }
      // O histórico a tem como apagada: o arquivo no lugar dela é outro, que ninguém viu ainda.
      if (note.last?.hash === null) throw occupied()
      const replaced = await capturedStrict(vault.path, note.path, bytes, content, meta, () =>
        replaceFileIfUnchanged(file, content, bytes, () => restoreHooks.beforeCommit(file)),
      )
      if (replaced) return { path: note.path, wrote: true }
    }
    throw new HistoryError(409, 'changed', 'A nota mudou enquanto era restaurada')
  })
}
