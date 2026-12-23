// As operações guardadas no histórico, com o que a lista de versões e o script mostram de cada uma.
import { readHistory, type StoredOperation } from '@/lib/history-store'
import { listOperations } from '@/lib/property-undo'
import type { VaultConfig } from '@/types'

export interface OperationRecord extends StoredOperation {
  /** Quantas notas ela mudou. */
  notes: number
  /** É a vez dela de ser desfeita, e o vault tem `manageProperties`: sem a flag o pedido seria recusado. */
  undoable: boolean
}

/** As operações do vault, ou só as de `ids`, da mais nova para a mais velha. Lança `HistoryUnavailable`. */
export function operationRecords(vault: VaultConfig, ids?: ReadonlySet<string>): OperationRecord[] {
  const ops = listOperations(vault).filter(op => ids === undefined || ids.has(op.id))
  return readHistory(vault.path, h => ops.map(op => ({
    ...op,
    notes: h.operationNotes(op.id).length,
    undoable: op.undoable && vault.manageProperties === true,
  }))) ?? []
}
