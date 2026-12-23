// O Next chama `register` uma vez, quando o servidor sobe (nunca no `next build`), e em cada
// ambiente. O import é dinâmico porque o histórico usa módulos do Node.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    try {
      const { startHistorySweeps } = await import('./lib/history-sweep')
      startHistorySweeps()
    } catch (e) {
      // Um erro aqui impediria o servidor de subir, e o app funciona sem o histórico.
      console.warn(`[history] as varreduras não começaram: ${(e as { code?: string } | null)?.code ?? 'erro inesperado'}`)
    }
  }
}
