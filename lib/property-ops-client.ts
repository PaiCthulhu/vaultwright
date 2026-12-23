// Chamadas do navegador às rotas das operações de estrutura (`/api/vault/<slug>/property-ops/**`)
// e da configuração da base (`/property-config`), e o acompanhamento de uma operação em andamento.
// Cada chamada devolve o dado ou a chave i18n de um erro curto. Só tipos dos módulos do servidor:
// eles puxam `node:fs`.
import type { OpPreview, OpStatus, PropertyOp } from '@/lib/property-ops'
import type { BaseConfigJson, BaseConfigState, ConfigChange, OptionItem } from '@/lib/property-config'
import { isChipColor } from '@/lib/property-color'
import { withBusyRetry, type BusyOptions } from '@/lib/retry-busy'

const STATE_TIMEOUT_MS = 10_000
const CONFIG_TIMEOUT_MS = 30_000
// A prévia, o início e a retomada leem o vault inteiro antes de responder.
const ANALYSIS_TIMEOUT_MS = 60_000

/** Acompanhamento: a cada 1 s nos primeiros 30 s, depois a cada 5 s. */
export const POLL_FAST_MS = 1000
export const POLL_FAST_FOR_MS = 30_000
export const POLL_SLOW_MS = 5000

const KEY_PREFIX = 'propertyOps.error.'

/** Toda chave de erro que as chamadas podem devolver. */
export const OPS_ERROR_KEYS: readonly string[] = [
  'network', 'session', 'forbidden', 'gone', 'no-pending', 'conflict', 'options', 'lost', 'operation', 'running',
  'pending', 'other-operation', 'not-started', 'not-started-undo', 'refused', 'invalid', 'unavailable', 'busy', 'generic',
].map(k => KEY_PREFIX + k)

export interface OpsFailure {
  ok: false
  status: number // 0 = rede ou tempo esgotado; 401 também cobre o redirecionamento para o login
  errorKey: string
  /** O código da recusa (`exists`, `filter`…, `lost`, `operation`, `running`, `pending`, `other-operation`, `not-started`, `no-pending`). */
  code?: string
  /** O detalhe da recusa, como o servidor o escreveu (texto, nunca HTML). */
  detail?: string
  /** No 409 de perda maior: a prévia nova. */
  preview?: OpPreview
  /** No 409 da configuração: a versão e a base atuais (e as opções, quando vêm). */
  version?: string
  base?: BaseConfigJson
  options?: Record<string, OptionItem[]>
}
export type OpsResult<T> = { ok: true; data: T } | OpsFailure

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

const STATES = new Set(['idle', 'running', 'incomplete', 'done'])
const optionalCount = (v: unknown): boolean => v === undefined || isCount(v)

// Os validadores aceitam a resposta de um servidor de antes destes campos (`written`, `failing`,
// `left`, `options`); quem preenche o que falta é a normalização, depois de validar.
export function isOpStatus(v: unknown): v is OpStatus {
  return isObject(v) && typeof v.state === 'string' && STATES.has(v.state) && isCount(v.done) &&
    optionalCount(v.written) && isCount(v.total) && (v.base === undefined || typeof v.base === 'string') && (v.id === undefined || typeof v.id === 'string') &&
    (v.op === undefined || (isObject(v.op) && typeof v.op.kind === 'string' && typeof v.op.key === 'string')) &&
    Array.isArray(v.failures) &&
    v.failures.every(f => isObject(f) && typeof f.path === 'string' && typeof f.reason === 'string' &&
      (f.detail === undefined || typeof f.detail === 'string'))
}

export function isOpPreview(v: unknown): v is OpPreview {
  return isObject(v) && isCount(v.total) && isCount(v.changed) && isCount(v.lost) && isCount(v.outside) &&
    optionalCount(v.failing) && optionalCount(v.left) &&
    Array.isArray(v.skipped) && v.skipped.every(s => isObject(s) && typeof s.reason === 'string' && isCount(s.count)) &&
    Array.isArray(v.warnings) && v.warnings.every(w => typeof w === 'string') &&
    (v.refusal === undefined || (isObject(v.refusal) && typeof v.refusal.code === 'string'))
}

const isBaseJson = (v: unknown): v is BaseConfigJson =>
  isObject(v) && Array.isArray(v.order) && v.order.every(k => typeof k === 'string') && isObject(v.properties)

const isOptionItem = (v: unknown): v is OptionItem =>
  isObject(v) && typeof v.name === 'string' && typeof v.declared === 'boolean' &&
  (v.color === undefined || isChipColor(v.color)) &&
  (v.custom === undefined || (isObject(v.custom) && typeof v.custom.hex === 'string' && isCount(v.custom.opacity)))

/** As opções de cada chave: um objeto cujos valores são listas de `OptionItem`. */
const isOptionLists = (v: unknown): v is Record<string, OptionItem[]> =>
  isObject(v) && Object.values(v).every(list => Array.isArray(list) && list.every(isOptionItem))

export function isBaseConfigState(v: unknown): v is BaseConfigState {
  return isObject(v) && typeof v.version === 'string' && isBaseJson(v.base) && isObject(v.uses) &&
    isObject(v.locks) && isObject(v.otherBase) && typeof v.orphan === 'boolean' &&
    (v.options === undefined || isOptionLists(v.options)) &&
    (v.optionLocks === undefined || (isObject(v.optionLocks) && Object.values(v.optionLocks).every(c => typeof c === 'string')))
}

// O que um servidor de antes não manda: `written` é o `done` (o progresso era o das gravadas),
// `failing` é 0, e sem `options` nenhuma chave tem lista.
const statusOf = (s: OpStatus): OpStatus => (isCount(s.written) ? s : { ...s, written: s.done })
const previewOf = (p: OpPreview): OpPreview => (isCount(p.failing) ? p : { ...p, failing: 0 })
const configOf = (c: BaseConfigState): BaseConfigState => (c.options === undefined ? { ...c, options: {} } : c)

// `undo`: a resposta fala de um desfazer (traz `undoOf`).
function errorKey(status: number, code: string | undefined, undo: boolean): string {
  switch (status) {
    case 0: return KEY_PREFIX + 'network'
    case 401: return KEY_PREFIX + 'session'
    case 403: return KEY_PREFIX + 'forbidden'
    // `no-pending`: a operação parada sumiu (outra aba ou o script a encerrou); outro 404 é o vault.
    case 404: return KEY_PREFIX + (code === 'no-pending' ? 'no-pending' : 'gone')
    case 409:
      if (code === 'lost' || code === 'operation' || code === 'running' || code === 'pending' || code === 'options' ||
          code === 'other-operation') {
        return KEY_PREFIX + code
      }
      if (code === 'not-started') return KEY_PREFIX + (undo ? 'not-started-undo' : code)
      return KEY_PREFIX + 'conflict'
    case 422: return KEY_PREFIX + 'refused'
    case 429: return KEY_PREFIX + 'busy'
    case 400: case 413: case 415: return KEY_PREFIX + 'invalid'
    case 503: return KEY_PREFIX + 'unavailable'
    default: return KEY_PREFIX + 'generic'
  }
}

// O fetch com tempo limite, sem cache e sem seguir o redirecionamento para o login.
async function request(
  url: string, init: RequestInit, timeoutMs: number,
): Promise<{ status: number; data: Record<string, unknown> | null }> {
  // AbortController + setTimeout (e não AbortSignal.timeout) para o relógio falso dos testes valer.
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { ...init, cache: 'no-store', redirect: 'manual', signal: ctrl.signal })
    if (res.type === 'opaqueredirect') return { status: 401, data: null }
    let data: unknown = null
    try {
      data = await res.json()
    } catch {
      data = null
    }
    return { status: res.status, data: isObject(data) ? data : null }
  } catch {
    return { status: 0, data: null }
  } finally {
    clearTimeout(timer)
  }
}

async function call<T>(
  url: string, init: RequestInit, timeoutMs: number, okStatus: number[], valid: (v: unknown) => v is T,
  normalize: (v: T) => T,
  // Obrigatório: `false` nas leituras (não reenviam num 429); as opções de quem chama nas escritas.
  retry: BusyOptions | false,
): Promise<OpsResult<T>> {
  const { status, data } = retry
    ? await withBusyRetry(() => request(url, init, timeoutMs), timeoutMs, retry)
    : await request(url, init, timeoutMs)
  if (okStatus.includes(status)) {
    return valid(data) ? { ok: true, data: normalize(data) } : { ok: false, status, errorKey: KEY_PREFIX + 'generic' }
  }
  const code = data && typeof data.code === 'string' ? data.code : undefined
  const fail: OpsFailure = { ok: false, status, errorKey: errorKey(status, code, typeof data?.undoOf === 'string') }
  if (code !== undefined) fail.code = code
  if (data && typeof data.detail === 'string') fail.detail = data.detail
  if (data && isOpPreview(data.preview)) fail.preview = previewOf(data.preview)
  if (data && typeof data.version === 'string') fail.version = data.version
  if (data && isBaseJson(data.base)) fail.base = data.base
  if (data && isOptionLists(data.options)) fail.options = data.options
  return fail
}

const root = (slug: string) => '/api/vault/' + encodeURIComponent(slug)
const post = (body: unknown): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})

export const fetchOperation = (slug: string): Promise<OpsResult<OpStatus>> =>
  call(root(slug) + '/property-ops', {}, STATE_TIMEOUT_MS, [200], isOpStatus, statusOf, false)

export const previewOp = (slug: string, base: string, op: PropertyOp, busy?: BusyOptions): Promise<OpsResult<OpPreview>> =>
  call(root(slug) + '/property-ops/preview', post({ base, op }), ANALYSIS_TIMEOUT_MS, [200], isOpPreview, previewOf, busy ?? {})

export const previewResume = (slug: string, busy?: BusyOptions): Promise<OpsResult<OpPreview>> =>
  call(root(slug) + '/property-ops/preview', post({ resume: true }), ANALYSIS_TIMEOUT_MS, [200], isOpPreview, previewOf, busy ?? {})

export const startOp = (
  slug: string, base: string, op: PropertyOp, confirmedLost: number, busy?: BusyOptions,
): Promise<OpsResult<OpStatus>> =>
  call(root(slug) + '/property-ops', post({ base, op, confirmedLost }), ANALYSIS_TIMEOUT_MS, [202], isOpStatus, statusOf, busy ?? {})

/**
 * Continuar leva a perda confirmada na prévia do que falta; Abandonar, só a ação. Os dois levam o
 * `id` da operação que a tela leu (`null` para a pendência sem identidade): se a pendência atual é
 * outra, o servidor recusa com 409 `other-operation`.
 */
export function resumeOp(slug: string, action: 'continue', confirmedLost: number, id: string | null, busy?: BusyOptions): Promise<OpsResult<OpStatus>>
export function resumeOp(slug: string, action: 'abandon', id: string | null, busy?: BusyOptions): Promise<OpsResult<OpStatus>>
export function resumeOp(
  slug: string, action: 'continue' | 'abandon', a: number | string | null, b?: string | null | BusyOptions,
  c?: BusyOptions,
): Promise<OpsResult<OpStatus>> {
  const isContinue = action === 'continue'
  const body = isContinue ? { action, confirmedLost: a, id: b } : { action, id: a }
  const busy = isContinue ? c : (typeof b === 'object' && b !== null ? b : undefined)
  return call(root(slug) + '/property-ops/resume', post(body), ANALYSIS_TIMEOUT_MS, [200, 202], isOpStatus, statusOf, busy ?? {})
}

export const fetchBaseConfig = (slug: string, base: string): Promise<OpsResult<BaseConfigState>> =>
  call(root(slug) + '/property-config?base=' + encodeURIComponent(base), {}, CONFIG_TIMEOUT_MS, [200], isBaseConfigState, configOf, false)

export const patchBaseConfig = (
  slug: string, base: string, version: string, change: ConfigChange, busy?: BusyOptions,
): Promise<OpsResult<BaseConfigState>> =>
  call(root(slug) + '/property-config', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ base, version, change }),
  }, CONFIG_TIMEOUT_MS, [200], isBaseConfigState, configOf, busy ?? {})

/**
 * Acompanha a operação do vault: pergunta o estado a cada `POLL_FAST_MS` nos primeiros
 * `POLL_FAST_FOR_MS`, depois a cada `POLL_SLOW_MS`, e para quando ela deixa de rodar. Uma falha de
 * rede ou do servidor não para (é só falta de notícia); sessão expirada, sem permissão ou flag
 * desligada param e chamam `onError`. Devolve a função que para o acompanhamento.
 */
export function watchOperation(
  slug: string, onStatus: (s: OpStatus) => void, onError: (errorKey: string) => void = () => {},
): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const started = Date.now()
  const schedule = () => {
    const delay = Date.now() - started < POLL_FAST_FOR_MS ? POLL_FAST_MS : POLL_SLOW_MS
    timer = setTimeout(() => void tick(), delay)
  }
  const tick = async () => {
    const r = await fetchOperation(slug)
    if (stopped) return
    if (r.ok) {
      onStatus(r.data)
      if (r.data.state !== 'running') {
        stopped = true
        return
      }
    } else if (r.status === 401 || r.status === 403) {
      stopped = true
      onError(r.errorKey)
      return
    }
    schedule()
  }
  schedule()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
