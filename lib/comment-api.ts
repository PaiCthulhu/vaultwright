// O que as rotas de comentário têm em comum: quem pode escrever, a leitura do corpo JSON e
// o disparo do rebuild. A escrita no disco fica em `lib/comment-store.ts`.
import { NextResponse } from 'next/server'
import type { VaultConfig } from '@/types'
import { json, vaultSession } from '@/lib/vault-session'
import { runRebuild } from '@/lib/rebuild'
import { CommentError, MAX_COMMENT_CHARS, normalizeBody, wroteMother } from '@/lib/comment-store'
import { commentTooDeep } from '@/builder/comment-render'

const MAX_PATH_CHARS = 1000

export { json }
// A leitura do corpo mora em `lib/json-body.ts`; reexportada para as rotas que já a pegam daqui.
export { readJsonObject } from '@/lib/json-body'

const fail = (status: number, error: string): NextResponse => json({ error }, status)

export interface CommentSession {
  vault: VaultConfig
  userId: number
  username: string
  isAdmin: boolean
}

// Quem pode escrever comentários neste vault: a sessão comum (`vaultSession`) e a flag
// `comments` ligada. O nome e o papel vêm do banco, não do token.
export async function commentSession(slug: string): Promise<CommentSession | NextResponse> {
  const session = await vaultSession(slug)
  if (session instanceof NextResponse) return session
  if (session.vault.comments !== true) return fail(403, 'Comentários desligados neste vault')
  return { vault: session.vault, userId: session.userId, username: session.username, isAdmin: session.isAdmin }
}

// Campo de caminho: texto não vazio e de tamanho razoável. A validação de verdade
// (segmentos, caminho canônico) é da loja.
export function pathField(v: unknown): string | null {
  return typeof v === 'string' && v !== '' && v.length <= MAX_PATH_CHARS ? v : null
}

// Chave de idempotência da criação, escolhida pelo cliente: opcional (`undefined`), e `null` se
// veio fora do formato.
export function keyField(v: unknown): string | undefined | null {
  if (v === undefined) return undefined
  return typeof v === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(v) ? v : null
}

// Corpo do comentário, normalizado, ou a resposta de erro. Um corpo fundo demais para o
// render restrito (`commentTooDeep`) é recusado aqui, antes de qualquer escrita: no build ele
// só sairia como texto.
export function bodyField(v: unknown): string | NextResponse {
  const body = normalizeBody(v)
  if (body === null || body === '') return fail(400, 'O comentário não pode ficar vazio')
  if (body.length > MAX_COMMENT_CHARS) {
    return fail(400, `O comentário passa de ${MAX_COMMENT_CHARS} caracteres`)
  }
  if (commentTooDeep(body)) return fail(400, 'O comentário tem aninhamento demais')
  return body
}

// O "rebuild silencioso": pede o build com a mãe na frente e não espera. Pedidos seguidos
// se juntam num build só (`runRebuild`), que também loga a própria falha.
export function requestRebuild(slug: string, mother: string | null): void {
  void runRebuild(slug, { first: mother ? [mother] : [] }).catch(err =>
    console.error(`[comments] erro ao pedir o build de ${JSON.stringify(slug)}:`, err),
  )
}

// Erro da loja vira a resposta com o status dele; qualquer outro é 500, com o detalhe só
// no log. Se o disco já tinha mudado quando o erro veio, o build é pedido assim mesmo.
export function errorResponse(err: unknown, slug: string): NextResponse {
  const mother = wroteMother(err)
  if (mother !== undefined) requestRebuild(slug, mother)
  if (err instanceof CommentError) return json({ error: err.message, ...err.extra }, err.status)
  console.error('[comments] erro ao escrever comentário:', err)
  return fail(500, 'Erro ao gravar o comentário')
}
