import { HistoryUnavailable } from '@/lib/history-store'
import { codeOf } from '@/lib/vault-write'

/**
 * O que se diz de um erro num log ou no terminal. A mensagem de um erro do sistema, e a pilha, trazem
 * caminho da máquina: vão só o código ou o tipo. A do histórico é nossa, sem caminho.
 */
export const reasonOf = (e: unknown): string =>
  e instanceof HistoryUnavailable ? e.message
    : codeOf(e) || (e instanceof Error ? `erro inesperado (${e.name})` : 'erro inesperado')
