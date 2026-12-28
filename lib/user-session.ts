// Sessão do que age sobre a própria conta, fora de um vault. Como em `vaultSession`, do JWT só
// vem o id: a conta é lida do banco, e a apagada perde o acesso antes de o token vencer.
import type { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import type { UserRow } from '@/types'
import { verifyToken, COOKIE_NAME } from '@/lib/auth'
import { dbGetUserById } from '@/lib/db'
import { json } from '@/lib/vault-session'

export async function userSession(): Promise<UserRow | NextResponse> {
  const token = (await cookies()).get(COOKIE_NAME)?.value
  if (!token) return json({ error: 'Não autenticado' }, 401)
  const payload = await verifyToken(token)
  if (!payload) return json({ error: 'Token inválido' }, 401)
  return dbGetUserById(payload.userId) ?? json({ error: 'Usuário não existe mais' }, 401)
}
