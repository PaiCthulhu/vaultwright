// O registro de uma operação de estrutura (`lib/property-ops.ts`) no histórico do vault, para ela
// poder ser desfeita: a operação, o antes e o depois dos três arquivos de configuração, e o fim. O
// par de cada nota vem de `captured`.
//   - Na dúvida, perda: se algo que a operação gravou pode não ter o antes e o depois exatos, a
//     operação nunca sai completa. A marca fica na pendência (`PendingOperation.history`), porque a
//     rodada pode cair ou parar e outra continuar.
//   - Nada aqui lança nem muda o resultado da operação: a falha do histórico é um aviso, com a pausa
//     de `tryHistory`.
import path from 'path'
import { followSpelling, isHistoryNote, tryHistory } from '@/lib/history-capture'
import { hashOf, type OperationFile } from '@/lib/history-store'
import type { PendingOperation } from '@/lib/property-pending'
import { readBytes } from '@/lib/vault-write'

export const TYPES_FILE = '.obsidian/types.json'
export const CONFIG_FILE = '.vaultwright/properties.json'

/** Recebe os bytes que uma gravação trocou (`before` null = o arquivo não existia) e os que pôs. */
export type OnReplace = (before: Buffer | null, after: Buffer) => void

export interface OperationHistory {
  /** Em toda rodada, com a pendência já gravada e antes da primeira nota. */
  begin(): Promise<void>
  /** Algo da operação passa, ou passou, sem o histórico. Grava a marca na pendência. */
  lose(): Promise<void>
  /** A nota entregue ao `captured` foi gravada. `note` é o caminho do disco, sem `.md`. */
  wrote(note: string): void
  /**
   * Numa rodada retomada, a nota que já está no estado final: pode ter sido gravada antes de uma
   * queda. Vê-la fecha a intenção que ficou aberta, com o par certo.
   */
  seen(note: string, bytes: Buffer): Promise<void>
  /** Logo antes e logo depois dos passos da configuração. */
  files(side: 'before' | 'after'): Promise<void>
  /** Quem grava um dos arquivos conta aqui o que trocou (`OnReplace`). */
  replaced(file: OperationFile): OnReplace
  /** Antes de a pendência ser apagada. */
  finish(state: 'done' | 'abandoned'): void
}

// Uma pendência antiga, sem `id`, não tem como ser registrada.
const NONE: OperationHistory = {
  begin: async () => {},
  lose: async () => {},
  wrote: () => {},
  seen: async () => {},
  files: async () => {},
  replaced: () => () => {},
  finish: () => {},
}

/** O campo `history` de uma operação que começa agora. */
export const newRecord = (): NonNullable<PendingOperation['history']> => ({ written: [] })

/** `persist` grava a pendência; `resumed` = a rodada é um Continuar ou um Abandonar. */
export function operationHistory(
  vaultPath: string,
  pending: PendingOperation,
  persist: () => Promise<unknown>,
  resumed: boolean,
): OperationHistory {
  const { id, base, op, plan, username, startedAt } = pending
  if (id === undefined) return NONE
  const paths: [OperationFile, string][] = [
    ['base', base],
    ['types', TYPES_FILE],
    ['config', CONFIG_FILE],
  ]
  // Como cada arquivo deve estar, pelo que a rodada viu e gravou. Sem isto, a mudança de outro
  // programa durante os passos entraria no depois da operação, e desfazer a apagaria.
  const expected = new Map<OperationFile, string | null>()
  const stateOf = (bytes: Buffer | null) => bytes && hashOf(bytes)
  let disturbed = false

  const lose = async () => {
    if (pending.history?.lost) return
    pending.history = { ...(pending.history ?? newRecord()), lost: true }
    await persist()
  }

  return {
    lose,

    async begin() {
      let known = false
      const ok = tryHistory(vaultPath, h => {
        known = h.operation(id) !== null
        h.beginOperation({ id, base, op, plan, username, startedAt })
      })
      // Retomada sem registro: o que as outras rodadas gravaram não foi todo anotado.
      if (!ok || (resumed && (!known || !pending.history))) await lose()
    },

    wrote(note) {
      ;(pending.history ??= newRecord()).written.push(note)
    },

    async seen(note, bytes) {
      if (!resumed) return
      let sure = false
      tryHistory(vaultPath, h => {
        // Um comentário não entra no grupo: ela virou um depois, e não há o que conferir.
        if (!isHistoryNote(note, bytes)) return
        followSpelling(h, vaultPath, note)
        const version = h.record(note, bytes, { source: 'external' })
        sure = version === null || version.operationId === id
      })
      if (!sure) await lose()
    },

    async files(side) {
      const read: [OperationFile, string, Buffer | null][] = []
      try {
        for (const [file, rel] of paths) read.push([file, rel, await readBytes(path.join(vaultPath, ...rel.split('/')))])
      } catch {
        // Só a ausência é `null`: um arquivo que não se lê não tem este lado.
        return lose()
      }
      for (const [file, , bytes] of read) {
        if (side === 'before') expected.set(file, stateOf(bytes))
        else if (expected.get(file) !== stateOf(bytes)) disturbed = true
      }
      const ok = tryHistory(vaultPath, h => {
        for (const [file, rel, bytes] of read) h.putOperationFile(id, file, side, rel, bytes)
      })
      if (!ok || disturbed) await lose()
    },

    replaced: file => (before, after) => {
      if (expected.get(file) !== stateOf(before)) disturbed = true
      expected.set(file, stateOf(after))
    },

    finish(state) {
      const { written, lost } = pending.history ?? { ...newRecord(), lost: true }
      tryHistory(vaultPath, h => {
        // O registro do começo pode ter falhado: a operação aparece mesmo assim, incompleta.
        h.beginOperation({ id, base, op, plan, username, startedAt })
        h.finishOperation(id, state, { written, lost })
      })
    },
  }
}
