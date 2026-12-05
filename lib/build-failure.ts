import { FAILURE_PREFIX } from '@/builder/cli'

// O motivo de um build que falhou, lido da saída que a rota de rebuild devolve. O builder termina a
// saída de erro com uma linha de resumo (`failureLine` em `builder/cli.ts`), cujo prefixo está em
// português; o admin mostra só o motivo, com um rótulo seu, traduzido.

// A última linha não vazia da saída; vazio quando não há nenhuma.
export function lastOutputLine(output: unknown): string {
  if (!output) return ''
  return String(output).trim().split('\n').pop() ?? ''
}

// O motivo, como veio, quando a última linha não vazia é a linha de resumo; null quando não é (a
// saída de um builder antigo, ou um erro que não passou por ali).
export function summaryReason(output: unknown): string | null {
  const line = lastOutputLine(output).trim()
  return line.startsWith(FAILURE_PREFIX) ? line.slice(FAILURE_PREFIX.length).trim() : null
}
