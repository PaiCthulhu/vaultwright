import type { NextResponse } from 'next/server'
import { operationRunning } from '@/lib/property-ops'
import { tooMany } from '@/lib/too-many'
import { waitingWrites } from '@/lib/vault-write'

// Limite das rotas de escrita: um balde de fichas por usuário, mais a recusa quando o vault já
// tem escritas demais na fila ou uma operação de estrutura rodando.
export const WRITE_BURST = 30
export const WRITE_REFILL_MS = 1_000
export const VAULT_QUEUE_MAX = 10

const LOG_WINDOW_MS = 60_000

interface Bucket { tokens: number; at: number }
interface LogState { last: number; silent: number }
interface LimitState { buckets: Map<number, Bucket>; logs: Map<number, LogState> }

// Em `globalThis` pelo mesmo motivo do estado do build (`lib/rebuild.ts`).
const KEY = Symbol.for('vault-viewer.write-limit')
type GlobalWithLimit = typeof globalThis & { [KEY]?: LimitState }

function limitState(): LimitState {
  const g = globalThis as GlobalWithLimit
  return (g[KEY] ??= { buckets: new Map(), logs: new Map() })
}

/** Consome uma ficha e devolve 0; sem ficha, não consome e devolve os ms até a próxima. */
export function takeWrite(userId: number, now = Date.now()): number {
  const { buckets } = limitState()
  const b = buckets.get(userId) ?? { tokens: WRITE_BURST, at: now }
  const elapsed = Math.max(0, now - b.at)
  const tokens = Math.min(WRITE_BURST, b.tokens + elapsed / WRITE_REFILL_MS)
  // O instante guardado nunca anda para trás: um relógio que recua não pode render fichas a mais.
  const at = Math.max(b.at, now)
  if (tokens >= 1) {
    buckets.set(userId, { tokens: tokens - 1, at })
    return 0
  }
  buckets.set(userId, { tokens, at })
  return Math.ceil((1 - tokens) * WRITE_REFILL_MS)
}

// No máximo uma linha por usuário por minuto; `n` conta as recusas desde a última linha, a atual incluída.
function logRefusal(userId: number, username: string, now: number): void {
  const { logs } = limitState()
  const s = logs.get(userId) ?? { last: -Infinity, silent: 0 }
  if (now - s.last < LOG_WINDOW_MS) {
    s.silent += 1
    logs.set(userId, s)
    return
  }
  const n = s.silent + 1
  logs.set(userId, { last: now, silent: 0 })
  console.warn('[limit] ' + JSON.stringify(username) + ' acima do limite de escrita (' + n + (n === 1 ? ' recusa' : ' recusas') + ' desde o último aviso)')
}

export interface GateVault { slug: string; operation: boolean }

/** `null` deixa a requisição passar; senão a resposta 429. Chame antes de ler o corpo. */
export function writeGate(user: { userId: number; username: string }, vault?: GateVault): NextResponse | null {
  if (vault) {
    if (waitingWrites(vault.slug) >= VAULT_QUEUE_MAX) return tooMany(1000)
    if (vault.operation && operationRunning(vault.slug)) return tooMany(1000)
  }
  const wait = takeWrite(user.userId)
  if (wait > 0) {
    logRefusal(user.userId, user.username, Date.now())
    return tooMany(wait)
  }
  return null
}

/** Zera baldes e contagem de log (testes). */
export function resetWriteLimit(): void {
  const s = limitState()
  s.buckets.clear()
  s.logs.clear()
}
