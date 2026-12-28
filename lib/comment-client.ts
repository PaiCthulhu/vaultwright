// Chamadas do navegador à API de comentários (`/api/vault/<slug>/comments`). Cada uma
// devolve o resultado ou a chave i18n de um erro curto para a faixa mostrar.
import type { PageComment } from '@/builder/types'
import { commentVersion } from '@/lib/comment-version'
import { withBusyRetry, type BusyOptions } from '@/lib/retry-busy'

// O mesmo teto da API (`MAX_COMMENT_CHARS`), contado como ela conta: depois de normalizar
// as quebras de linha e aparar.
export const MAX_COMMENT_CHARS = 10_000

export function normalizeDraft(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim()
}

const REQUEST_TIMEOUT_MS = 30_000

export type CommentFailure = {
  ok: false
  status: number // 0 = rede, tempo esgotado ou redirecionamento para o login
  errorKey: string
  // No 409 do editar: o comentário como está no disco.
  comment?: PageComment
}
export type CommentResult<T> = ({ ok: true } & T) | CommentFailure

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE'

export function commentErrorKey(method: Method, status: number): string {
  if (status === 401) return 'comments.error.session'
  if (status === 403) return 'comments.error.forbidden'
  if (status === 404) return method === 'POST' ? 'comments.error.noteGone' : 'comments.error.gone'
  if (status === 409 && method === 'PATCH') return 'comments.error.conflict'
  if (status === 413) return 'comments.error.tooLong'
  if (status === 429) return 'comments.error.busy'
  return 'comments.error.generic'
}

function isComment(v: unknown): v is PageComment {
  if (typeof v !== 'object' || v === null) return false
  const c = v as Record<string, unknown>
  return (
    typeof c.path === 'string' && typeof c.author === 'string' && typeof c.body === 'string' &&
    typeof c.html === 'string' &&
    (c.authorId === undefined || typeof c.authorId === 'string') &&
    (c.createdAt === null || typeof c.createdAt === 'string') &&
    (c.updatedAt === null || typeof c.updatedAt === 'string')
  )
}

async function attemptCall(
  slug: string, method: Method, payload: Record<string, unknown> | null, sub = '', signal?: AbortSignal,
): Promise<{ status: number; data: Record<string, unknown> | null }> {
  // AbortController + setTimeout (e não AbortSignal.timeout) para o relógio falso dos testes valer.
  const ctrl = new AbortController()
  const abort = () => ctrl.abort()
  const timer = setTimeout(abort, REQUEST_TIMEOUT_MS)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const res = await fetch('/api/vault/' + encodeURIComponent(slug) + '/comments' + sub, {
      method,
      ...(payload && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
      cache: 'no-store',
      // Sem cookie de sessão o proxy redireciona para o login: sem isto o fetch seguiria
      // o redirecionamento e receberia a página de login como se fosse a resposta.
      redirect: 'manual',
      signal: ctrl.signal,
    })
    if (res.type === 'opaqueredirect') return { status: 401, data: null }
    let data: unknown = null
    try {
      data = await res.json()
    } catch {
      data = null
    }
    const obj = typeof data === 'object' && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null
    return { status: res.status, data: obj }
  } catch {
    return { status: 0, data: null }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

// Reenvia sozinha no 429: o servidor recusa antes de escrever, então repetir é seguro.
const call = (
  slug: string, method: Method, payload: Record<string, unknown>, busy?: BusyOptions,
) => withBusyRetry(() => attemptCall(slug, method, payload), REQUEST_TIMEOUT_MS, busy)

const failure = (method: Method, status: number): CommentFailure =>
  ({ ok: false, status, errorKey: commentErrorKey(method, status) })

// Chave de um envio. `getRandomValues`, e não `randomUUID`, que só existe em contexto seguro (o app
// pode ser servido por http na rede local).
export function newCommentKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
}

// `parent`: o caminho da nota (comentário principal) ou o de um comentário (resposta). `key`: repetir
// o envio com a mesma chave não cria o comentário duas vezes. `writtenAt`: quando o servidor o gravou.
export async function postComment(
  slug: string, parent: string, body: string, key: string, busy?: BusyOptions,
): Promise<CommentResult<{ comment: PageComment; replyTo: string | null; writtenAt: number | null }>> {
  const { status, data } = await call(slug, 'POST', { parent, body, key }, busy)
  if (status !== 201 || !data || !isComment(data.comment)) return failure('POST', status === 201 ? 0 : status)
  return {
    ok: true,
    comment: data.comment,
    replyTo: typeof data.replyTo === 'string' ? data.replyTo : null,
    writtenAt: typeof data.writtenAt === 'number' ? data.writtenAt : null,
  }
}

// `current`: o comentário como a faixa o mostra; a versão dele vai junto, e a API recusa
// (409, com o comentário atual) se o arquivo mudou desde então.
export async function patchComment(
  slug: string, current: PageComment, body: string, busy?: BusyOptions,
): Promise<CommentResult<{ comment: PageComment }>> {
  const { status, data } = await call(slug, 'PATCH', {
    path: current.path, body, version: commentVersion(current),
  }, busy)
  if (status === 200 && data && isComment(data.comment)) return { ok: true, comment: data.comment }
  const fail = failure('PATCH', status === 200 ? 0 : status)
  if (status === 409 && data && isComment(data.comment)) fail.comment = data.comment
  return fail
}

export async function deleteComment(
  slug: string, path: string, busy?: BusyOptions,
): Promise<CommentResult<{ deleted: number }>> {
  const { status, data } = await call(slug, 'DELETE', { path }, busy)
  if (status !== 200 || !data) return failure('DELETE', status === 200 ? 0 : status)
  return { ok: true, deleted: typeof data.deleted === 'number' ? data.deleted : 0 }
}

// ─── Comentários de uma nota que saiu do lugar (só admin) ─────────────────────

const MOVE_ERRORS = new Map([
  [0, 'comments.move.error.unsure'], [400, 'comments.move.error.target'], [401, 'comments.error.session'],
  [403, 'comments.error.forbidden'], [404, 'comments.move.error.gone'], [429, 'comments.error.busy'],
])
const moveFailure = (status: number): CommentFailure =>
  ({ ok: false, status, errorKey: MOVE_ERRORS.get(status) ?? 'comments.error.generic' })

export interface CommentTarget { path: string; title: string }

const isTarget = (v: unknown): v is CommentTarget => {
  const n = v as Partial<CommentTarget> | null
  return typeof n === 'object' && n !== null && typeof n.path === 'string' && typeof n.title === 'string'
}

/** As notas que aceitam comentários e têm `query` no título ou no caminho. */
export async function findCommentTargets(
  slug: string, query: string, signal?: AbortSignal,
): Promise<CommentResult<{ notes: CommentTarget[] }>> {
  const { status, data } = await attemptCall(slug, 'GET', null, `/move?q=${encodeURIComponent(query)}`, signal)
  if (status === 200 && Array.isArray(data?.notes) && data.notes.every(isTarget)) return { ok: true, notes: data.notes }
  // Uma leitura que não chegou não deixa dúvida sobre o disco.
  return status === 0 ? { ok: false, status, errorKey: 'comments.error.generic' } : moveFailure(status)
}

/** `moved` e `left` contam conversas: as que foram para `to` e as que não puderam ser regravadas. */
export async function moveComments(
  slug: string, from: string, to: string, busy?: BusyOptions,
): Promise<CommentResult<{ moved: number; left: number }>> {
  const { status, data } = await withBusyRetry(() => attemptCall(slug, 'POST', { from, to }, '/move'), REQUEST_TIMEOUT_MS, busy)
  if (status !== 200) return moveFailure(status)
  const { moved, left } = data ?? {}
  return typeof moved === 'number' && typeof left === 'number' ? { ok: true, moved, left } : moveFailure(500)
}
