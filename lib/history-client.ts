// Chamadas do navegador às rotas do histórico (`/api/vault/<slug>/history/**`). Cada uma devolve o
// dado ou a chave i18n de um erro curto. Só tipos dos módulos do servidor: eles puxam `node:fs`.
import type { DeletedList, HistoryList, VersionItem, VersionView } from '@/lib/history-api'
import type { VersionChange } from '@/lib/history-view'
import { isPageProperty } from '@/lib/property-client'
import { withBusyRetry, type Attempt, type BusyOptions } from '@/lib/retry-busy'

const REQUEST_TIMEOUT_MS = 30_000
const KEY_PREFIX = 'history.error.'

/** Toda chave de erro que as chamadas podem devolver. */
export const HISTORY_ERROR_KEYS: readonly string[] = [
  'network', 'unsure', 'session', 'forbidden', 'note', 'version', 'no-content', 'damaged', 'exists', 'changed',
  'pending', 'running', 'busy', 'unavailable', 'generic',
].map(k => KEY_PREFIX + k)

export interface HistoryFailure {
  ok: false
  status: number // 0 = rede, tempo esgotado ou cancelada; 401 também cobre o redirecionamento para o login
  errorKey: string
}
export type HistoryResult<T> = { ok: true; data: T } | HistoryFailure

// ─── Validação ────────────────────────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string'
const isTextOrNull = (v: unknown): v is string | null => v === null || isText(v)
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

// Um `kind` que este código não conhece passa: a tela o mostra com um texto neutro.
const isChange = (v: unknown): v is VersionChange =>
  isObject(v) && isText(v.kind) && (v.kind !== 'renamed' || isText(v.from)) &&
  (v.kind !== 'property' || (isText(v.key) && isTextOrNull(v.before) && isTextOrNull(v.after)))

const isOperation = (v: unknown): boolean =>
  isObject(v) && isText(v.id) && isNumber(v.notes) && typeof v.undoable === 'boolean' &&
  (v.op === null || (isObject(v.op) && isText(v.op.kind) && isText(v.op.key)))

const isItem = (v: unknown): v is VersionItem =>
  isObject(v) && isNumber(v.id) && isNumber(v.at) && isText(v.source) && isTextOrNull(v.username) &&
  isTextOrNull(v.displayName) && Array.isArray(v.changes) && v.changes.every(isChange) &&
  (v.moreChanges === undefined || isNumber(v.moreChanges)) && (v.operation === undefined || isOperation(v.operation))

const isList = (v: unknown): v is HistoryList =>
  isObject(v) && (v.current === 'saved' || v.current === 'unsaved' || v.current === 'deleted') &&
  Array.isArray(v.versions) && v.versions.every(isItem) && (v.next === null || isNumber(v.next))

const isMarks = (v: unknown): boolean =>
  v === null || (Array.isArray(v) && v.every(m => Array.isArray(m) && m.length === 2 && m.every(isText)))

const isView = (v: unknown): v is VersionView =>
  isObject(v) && (v.version === null || isItem(v.version)) && typeof v.isCurrent === 'boolean' && isMarks(v.marks) &&
  isObject(v.rendered) && isText(v.rendered.title) && isText(v.rendered.html) && isText(v.rendered.css) &&
  isTextOrNull(v.rendered.raw) && (v.rendered.tooBig === undefined || v.rendered.tooBig === true) && Array.isArray(v.rendered.properties) && v.rendered.properties.every(isPageProperty)

const isDeleted = (v: unknown): v is DeletedList =>
  isObject(v) && Array.isArray(v.notes) &&
  v.notes.every(n => isObject(n) && isText(n.path) && isText(n.title) && isNumber(n.at) && isNumber(n.versionId) &&
    (n.comments === undefined || isNumber(n.comments))) &&
  (v.lost === undefined || (Array.isArray(v.lost) &&
    v.lost.every(n => isObject(n) && isText(n.path) && isText(n.title) && isNumber(n.comments))))

const isRestored = (v: unknown): v is { path: string } => isObject(v) && isText(v.path) && v.path !== ''

// ─── Chamadas ─────────────────────────────────────────────────────────────────

const CONFLICTS = new Set(['exists', 'changed', 'pending', 'running'])

function errorKey(status: number, code: unknown, write: boolean): string {
  switch (status) {
    // Sem resposta a uma escrita, não se sabe se ela valeu.
    case 0: return KEY_PREFIX + (write ? 'unsure' : 'network')
    case 401: return KEY_PREFIX + 'session'
    case 403: return KEY_PREFIX + 'forbidden'
    case 404: return KEY_PREFIX + (code === 'version' ? 'version' : 'note')
    case 409: return KEY_PREFIX + (isText(code) && CONFLICTS.has(code) ? code : 'generic')
    case 422: return KEY_PREFIX + (code === 'no-content' || code === 'damaged' ? code : 'generic')
    case 429: return KEY_PREFIX + 'busy'
    case 503: return KEY_PREFIX + 'unavailable'
    default: return KEY_PREFIX + 'generic'
  }
}

async function request(url: string, init: RequestInit, signal?: AbortSignal): Promise<Attempt> {
  if (signal?.aborted) return { status: 0, data: null }
  // AbortController + setTimeout (e não AbortSignal.timeout) para o relógio falso dos testes valer.
  const ctrl = new AbortController()
  const abort = () => ctrl.abort()
  const timer = setTimeout(abort, REQUEST_TIMEOUT_MS)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const res = await fetch(url, { ...init, cache: 'no-store', redirect: 'manual', signal: ctrl.signal })
    // Sem cookie de sessão o proxy redireciona para o login: segui-lo leria a página de login.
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
    signal?.removeEventListener('abort', abort)
  }
}

// Reenvia sozinha no 429: o servidor recusa antes de escrever, então repetir é seguro.
async function call<T>(
  slug: string, sub: string, valid: (v: unknown) => v is T, busy: BusyOptions, init: RequestInit = {},
): Promise<HistoryResult<T>> {
  const url = `/api/vault/${encodeURIComponent(slug)}/history${sub}`
  const { status, data } = await withBusyRetry(() => request(url, init, busy.signal), REQUEST_TIMEOUT_MS, busy)
  if (status !== 200) return { ok: false, status, errorKey: errorKey(status, data?.code, init.method === 'POST') }
  return valid(data) ? { ok: true, data } : { ok: false, status, errorKey: KEY_PREFIX + 'generic' }
}

/** Uma página das versões; `before` é o `next` da anterior. */
export const fetchHistory = (
  slug: string, path: string, before?: number, signal?: AbortSignal,
): Promise<HistoryResult<HistoryList>> =>
  call(slug, `?path=${encodeURIComponent(path)}${before === undefined ? '' : `&before=${before}`}`, isList, { signal })

/** Uma versão renderizada; `current` = o estado de hoje no disco, a única resposta sem `version`. */
export const fetchVersion = (
  slug: string, path: string, id: number | 'current', signal?: AbortSignal,
): Promise<HistoryResult<VersionView>> =>
  call(
    slug, `/version?path=${encodeURIComponent(path)}&id=${id}`,
    (v): v is VersionView => isView(v) && (id === 'current' || v.version !== null), { signal },
  )

export const fetchDeleted = (slug: string, signal?: AbortSignal): Promise<HistoryResult<DeletedList>> =>
  call(slug, '/deleted', isDeleted, { signal })

/** Restaura a versão, ou recupera a nota apagada. Devolve o caminho dela no disco. */
export async function restoreNote(
  slug: string, path: string, version: number, busy: BusyOptions = {},
): Promise<HistoryResult<string>> {
  const res = await call(slug, '/restore', isRestored, busy, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path, version }),
  })
  return res.ok ? { ok: true, data: res.data.path } : res
}
