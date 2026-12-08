import { createHash } from 'node:crypto'

// Limite do login: espera por conta depois de erros seguidos, e um teto de conferências de senha
// no servidor inteiro. Conta por nome, sem IP: o cabeçalho que traria o IP pode ser forjado numa
// instalação sem proxy.
export const LOGIN_FREE_FAILURES = 5
export const LOGIN_WAIT_BASE_MS = 5_000
export const LOGIN_WAIT_MAX_MS = 300_000
export const LOGIN_FORGET_MS = 1_800_000
export const LOGIN_MAX_NAMES = 10_000
export const LOGIN_WINDOW_MS = 10_000
export const LOGIN_WINDOW_MAX = 20

// Espera devolvida quando a conta já tem conferências demais em andamento.
const BUSY_RETRY_MS = 1_000

export type LoginOutcome = 'success' | 'failure' | 'error'

interface Account {
  failures: number
  /** Último erro; enquanto não houve erro, a criação do registro. */
  last: number
  /** Fim da espera; 0 sem espera. */
  until: number
  inFlight: number
}

interface LoginState {
  /** Por `loginKey`; a ordem de inserção é a ordem do último toque (o primeiro sai antes). */
  accounts: Map<string, Account>
  /** Início de cada conferência dos últimos `LOGIN_WINDOW_MS`, em ordem. */
  window: number[]
  lastWindowLog: number
}

// Em `globalThis` pelo mesmo motivo do estado do build (`lib/rebuild.ts`).
const KEY = Symbol.for('vault-viewer.login-limit')
type GlobalWithLogin = typeof globalThis & { [KEY]?: LoginState }

function loginState(): LoginState {
  const g = globalThis as GlobalWithLogin
  return (g[KEY] ??= { accounts: new Map(), window: [], lastWindowLog: -Infinity })
}

/** SHA-256 em hexadecimal do nome em NFC e minúsculas: tamanho fixo, por maior que seja o nome. */
export function loginKey(username: string): string {
  return createHash('sha256').update(username.normalize('NFC').toLowerCase()).digest('hex')
}

// Põe a conta no fim da ordem; passando do teto, sai a tocada há mais tempo.
function touch(accounts: Map<string, Account>, key: string, account: Account): void {
  accounts.delete(key)
  accounts.set(key, account)
  while (accounts.size > LOGIN_MAX_NAMES) {
    const oldest = accounts.keys().next().value
    if (oldest === undefined) break
    accounts.delete(oldest)
  }
}

function waitFor(failures: number): number {
  return Math.min(LOGIN_WAIT_BASE_MS * 2 ** (failures - LOGIN_FREE_FAILURES), LOGIN_WAIT_MAX_MS)
}

type BeginResult =
  | { ok: true; end(outcome: LoginOutcome, now?: number): number }
  | { ok: false; retryAfterMs: number }

/**
 * Pede uma conferência de senha para `username`. Com `ok: true`, chame `end` uma vez quando ela
 * terminar; `end` devolve os ms da espera que começou (0 se nenhuma).
 */
export function beginLogin(username: string, now = Date.now()): BeginResult {
  const state = loginState()
  const { accounts } = state
  const key = loginKey(username)

  let account = accounts.get(key)
  if (account && now - account.last > LOGIN_FORGET_MS) {
    accounts.delete(key)
    account = undefined
  }

  if (account) {
    touch(accounts, key, account)
    // Em espera: recusa sem contar erro nem estender a espera.
    if (now < account.until) return { ok: false, retryAfterMs: account.until - now }
    const free = account.failures < LOGIN_FREE_FAILURES
      ? account.failures + account.inFlight < LOGIN_FREE_FAILURES
      : account.inFlight === 0
    if (!free) return { ok: false, retryAfterMs: BUSY_RETRY_MS }
  }

  const { window } = state
  while (window.length > 0 && now - window[0] >= LOGIN_WINDOW_MS) window.shift()
  if (window.length >= LOGIN_WINDOW_MAX) {
    if (now - state.lastWindowLog >= LOGIN_WINDOW_MS) {
      state.lastWindowLog = now
      console.warn('[login] muitas tentativas no servidor')
    }
    return { ok: false, retryAfterMs: window[0] + LOGIN_WINDOW_MS - now }
  }
  window.push(now)

  if (!account) {
    account = { failures: 0, last: now, until: 0, inFlight: 0 }
    touch(accounts, key, account)
  }
  account.inFlight += 1
  const started = account

  let done = false
  return {
    ok: true,
    end(outcome: LoginOutcome, endNow = Date.now()): number {
      if (done) return 0
      done = true
      const current = accounts.get(key)
      // Só a conta que contou esta conferência a solta: se o registro foi apagado (um sucesso,
      // o esquecimento, o teto de nomes), a conta nova não tem esta conferência para soltar.
      if (current === started) started.inFlight = Math.max(0, started.inFlight - 1)

      if (outcome === 'success') {
        accounts.delete(key)
        return 0
      }
      if (outcome === 'error') {
        if (current === started && started.failures === 0 && started.inFlight === 0) accounts.delete(key)
        return 0
      }

      const target = current ?? { failures: 0, last: endNow, until: 0, inFlight: 0 }
      target.failures += 1
      target.last = endNow
      touch(accounts, key, target)
      if (target.failures < LOGIN_FREE_FAILURES) return 0
      const wait = waitFor(target.failures)
      target.until = endNow + wait
      return wait
    },
  }
}

/** Esquece contas, janela e log (testes). */
export function resetLoginLimit(): void {
  const state = loginState()
  state.accounts.clear()
  state.window.length = 0
  state.lastWindowLog = -Infinity
}
