// Reenvio automático quando o servidor responde 429 (limite de requisições). A recusa vem sempre
// antes de qualquer escrita, então reenviar a mesma requisição é seguro. Roda no navegador: sem
// import de `node:` nem de `builder/`.
export const RETRY_MIN_MS = 500
export const RETRY_MAX_MS = 5_000
export const RETRY_DEFAULT_MS = 1_500

export interface Attempt { status: number; data: Record<string, unknown> | null }
export interface BusyOptions {
  /** `true` na primeira espera, `false` quando a chamada termina (se chegou a esperar). */
  onWait?: (waiting: boolean) => void
  signal?: AbortSignal
}

/** A espera pedida pelo servidor (`retryAfterMs`), entre os dois extremos; o padrão se não for válida. */
export function retryDelay(data: Record<string, unknown> | null): number {
  const v = data?.retryAfterMs
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return RETRY_DEFAULT_MS
  return Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, v))
}

// Espera `ms`; devolve false se o `signal` abortar antes.
function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve(false)
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Chama `attempt` e, enquanto a resposta for 429, espera o que o servidor pediu e tenta de novo,
 * até `budgetMs` desde o início. O prazo só decide se uma tentativa nova começa: a que está em
 * curso corre o tempo limite dela inteiro.
 */
export async function withBusyRetry(
  attempt: () => Promise<Attempt>, budgetMs: number, opts: BusyOptions = {},
): Promise<Attempt> {
  const start = Date.now()
  let waiting = false
  try {
    for (;;) {
      const res = await attempt()
      if (res.status !== 429) return res
      const delay = retryDelay(res.data)
      if (Date.now() - start + delay >= budgetMs) return res
      if (!waiting) {
        waiting = true
        opts.onWait?.(true)
      }
      if (!(await sleep(delay, opts.signal))) return { status: 0, data: null }
      // O timer pode disparar atrasado (aba em segundo plano): reconfere o prazo antes de tentar.
      if (Date.now() - start >= budgetMs) return res
    }
  } finally {
    if (waiting) opts.onWait?.(false)
  }
}
