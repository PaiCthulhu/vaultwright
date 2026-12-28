import { isLocked, withHistory, type HistoryDb } from '../../lib/history-store'

const ATTEMPTS = 5

// `withHistory` que insiste quando a trava não vem a tempo. Com o disco ocupado, um de dois processos
// que gravam sem parar pode esperar mais que o limite do banco: o SQLite não garante a vez de ninguém.
// Repetir é seguro, porque a transação que não pegou a trava não gravou nada. Outro erro sai na hora.
export function patientHistory<T>(vault: string, fn: (h: HistoryDb) => T): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return withHistory(vault, fn)
    } catch (e) {
      if (!isLocked(e) || attempt === ATTEMPTS) throw e
    }
  }
}
