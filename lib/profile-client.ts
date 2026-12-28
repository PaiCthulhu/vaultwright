// Chamada do navegador a `PATCH /api/profile`. Devolve o nome como o servidor o gravou ou a chave
// i18n de um erro curto.
import { withBusyRetry, type Attempt, type BusyOptions } from '@/lib/retry-busy'

const REQUEST_TIMEOUT_MS = 30_000

export type ProfileResult =
  | { ok: true; displayName: string | null }
  | { ok: false; errorKey: string }

export function profileErrorKey(status: number): string {
  if (status === 0) return 'profile.error.network'
  if (status === 400) return 'profile.error.invalid'
  if (status === 401) return 'profile.error.session'
  if (status === 429) return 'profile.error.busy'
  return 'profile.error.generic'
}

async function attemptSave(displayName: string): Promise<Attempt> {
  // AbortController + setTimeout (e não AbortSignal.timeout) para o relógio falso dos testes valer.
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS)
  try {
    const res = await fetch('/api/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName }),
      // Sem cookie o proxy redireciona para o login: segui-lo daria a página como resposta.
      redirect: 'manual',
      signal: ctrl.signal,
    })
    if (res.type === 'opaqueredirect') return { status: 401, data: null }
    const data: unknown = await res.json().catch(() => null)
    return { status: res.status, data: typeof data === 'object' ? (data as Attempt['data']) : null }
  } catch {
    return { status: 0, data: null }
  } finally {
    clearTimeout(timer)
  }
}

export async function saveDisplayName(displayName: string, busy?: BusyOptions): Promise<ProfileResult> {
  const { status, data } = await withBusyRetry(() => attemptSave(displayName), REQUEST_TIMEOUT_MS, busy)
  const saved = data?.displayName
  if (status === 200 && (saved === null || typeof saved === 'string')) return { ok: true, displayName: saved }
  return { ok: false, errorKey: profileErrorKey(status) }
}
