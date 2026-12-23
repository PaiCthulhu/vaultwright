// A nota de um pedido ao histórico: do caminho que veio de fora ao que há no disco e no banco. As
// rotas de ver e de restaurar passam por aqui, então a regra é uma só: o que o scanner não visita
// hoje (`.viewerignore`, `_comments/`, um link) e o que é comentário não existe para elas, mesmo que
// o banco ainda tenha a nota. Só lê.
import fs from 'fs'
import path from 'path'
import type { VaultConfig } from '@/types'
import { isInCommentsFolder } from '@/builder/note-family'
import { isScannedPath } from '@/builder/scanner'
import { loadVaultIgnore, type VaultIgnore } from '@/builder/vault-ignore'
import { isHistoryNote } from '@/lib/history-capture'
import { readHistory, type HistoryVersion } from '@/lib/history-store'
import { safePagePath, scannedVaultFile } from '@/lib/pending-page'
import { codeOf, readBytes } from '@/lib/vault-write'

export type HistoryErrorCode =
  | 'note' // a nota não existe, ou não se mostra
  | 'version' // a versão não é desta nota
  | 'no-content' // a versão é a marca de apagada
  | 'damaged' // o conteúdo guardado desta versão não se lê
  | 'exists' // recuperar uma apagada: já há algo no lugar dela
  | 'changed' // a nota não parou de mudar
  | 'running' | 'pending' // operação de estrutura noutro processo, ou parada
  | 'path' // caminho malformado

/** Recusa com o status e o código da resposta. */
export class HistoryError extends Error {
  constructor(readonly status: number, readonly code: HistoryErrorCode, message: string) {
    super(message)
  }
}

export const noteNotFound = (): HistoryError => new HistoryError(404, 'note', 'Nota não encontrada')

/** O scanner visitaria a nota deste caminho (sem `.md`), e fora de `_comments/`? Só olha o texto. */
export const isShownPath = (note: string, ig: VaultIgnore): boolean =>
  safePagePath(note) && !isInCommentsFolder(note) && isScannedPath(`${note}.md`, ig)

export interface OpenedNote {
  /** Caminho sem `.md`: o do disco ou, da nota que não está nele, o do histórico. */
  path: string
  /** O arquivo e os bytes dele; null = a nota não está no disco. */
  disk: { file: string; bytes: Buffer } | null
  /** A última versão guardada; null = nenhuma. */
  last: HistoryVersion | null
}

// Há algo neste caminho? Um erro que não seja o de ausência não prova que não.
function isAbsent(file: string): boolean {
  try {
    fs.statSync(file)
    return false
  } catch (e) {
    return codeOf(e) === 'ENOENT' || codeOf(e) === 'ENOTDIR'
  }
}

/** A página vem só de um `.canvas`, que não tem histórico? `note` é o caminho dela, sem extensão. */
export function isCanvasOnly(vaultPath: string, note: string): boolean {
  const abs = path.join(vaultPath, ...note.split('/'))
  return isAbsent(`${abs}.md`) && !isAbsent(`${abs}.canvas`)
}

/** A nota de `asked`, no disco ou só no histórico. Lança `HistoryError`, ou `HistoryUnavailable`. */
export async function openNote(vault: VaultConfig, asked: string): Promise<OpenedNote> {
  if (!safePagePath(asked)) throw new HistoryError(400, 'path', 'Caminho inválido')
  const ig = loadVaultIgnore(vault.path)
  if (!isShownPath(asked, ig)) throw noteNotFound()
  const lastOf = (note: string) => readHistory(vault.path, h => h.last(note))

  const file = scannedVaultFile(vault.path, `${asked}.md`, ig)
  if (!file && !isAbsent(path.join(vault.path, ...`${asked}.md`.split('/')))) throw noteNotFound()
  if (file) {
    if (!file.rel.endsWith('.md')) throw noteNotFound()
    const note = file.rel.slice(0, -3)
    // Num disco que não diferencia caixa, uma nota apagada pode ter o nome de uma viva em outra
    // grafia. Pedida pela grafia exata, é ela, não a viva.
    const other = note === asked ? null : lastOf(asked)
    if (!other || other.hash !== null) {
      const bytes = await readBytes(file.abs)
      if (bytes) {
        if (!isHistoryNote(note, bytes)) throw noteNotFound()
        return { path: note, disk: { file: file.abs, bytes }, last: lastOf(note) }
      }
    }
  }
  const last = lastOf(asked)
  if (!last) throw noteNotFound()
  return { path: asked, disk: null, last }
}

/** A versão `id`, se é da nota (a que mudou de caminho leva as suas) e tem conteúdo. */
export function versionOf(vault: VaultConfig, note: OpenedNote, id: number): HistoryVersion & { hash: string } {
  const v = readHistory(vault.path, h => h.version(id))
  if (!v || v.noteId !== note.last?.noteId) throw new HistoryError(404, 'version', 'Versão não encontrada')
  if (v.hash === null) throw new HistoryError(422, 'no-content', 'Esta versão só marca que a nota foi apagada')
  return { ...v, hash: v.hash }
}
