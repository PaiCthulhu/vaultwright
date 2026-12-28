import { NextRequest, NextResponse } from 'next/server'
import { dbGetUserById, dbUpdateUser, dbDeleteUser, dbFindUsernameConflict } from '@/lib/db'
import { hashPassword } from '@/lib/auth'
import { requireAdmin } from '@/lib/admin-guard'
import { validateDisplayName, DISPLAY_NAME_INVALID } from '@/lib/display-name'
import { validateUsername, isUniqueViolation, USERNAME_TAKEN } from '@/lib/username'

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const denied = await requireAdmin()
  if (denied) return denied

  const { id } = await params
  const userId = parseInt(id, 10)
  if (isNaN(userId)) return NextResponse.json({ error: 'ID inválido' }, { status: 400 })

  const user = dbGetUserById(userId)
  if (!user) return NextResponse.json({ error: 'Usuário não encontrado' }, { status: 404 })

  const body = (await request.json().catch(() => ({}))) ?? {}
  // Corpo primitivo (`5`, `"x"`, `true`) faria o `in` abaixo lançar TypeError (500).
  if (typeof body !== 'object' || body === null) {
    return NextResponse.json({ error: 'Corpo inválido' }, { status: 400 })
  }
  const fields: { username?: string; passwordHash?: string; displayName?: string | null } = {}

  // O painel reenvia sempre o nome atual: igual não é troca e não passa pela regra, senão uma
  // conta antiga fora dela não salvaria mais nada.
  if (body.username !== undefined && body.username !== user.username) {
    const checked = validateUsername(body.username)
    if ('error' in checked) return NextResponse.json(checked, { status: 400 })
    fields.username = checked.value
  }
  if (body.password && typeof body.password !== 'string') {
    return NextResponse.json({ error: 'password deve ser texto' }, { status: 400 })
  }
  // Igual ao gravado também não é troca: o painel reenvia, e o valor antigo pode estar fora da regra
  if ('displayName' in body && body.displayName !== user.display_name) {
    const checked = validateDisplayName(body.displayName)
    if ('error' in checked) return NextResponse.json({ error: checked.error, code: DISPLAY_NAME_INVALID }, { status: 400 })
    fields.displayName = checked.value
  }

  if (body.password) fields.passwordHash = await hashPassword(body.password)

  // Depois do hash: sem `await` entre a conferência e o UPDATE
  if (fields.username !== undefined && dbFindUsernameConflict(fields.username, userId)) {
    return NextResponse.json(USERNAME_TAKEN, { status: 409 })
  }
  try {
    dbUpdateUser(userId, fields)
  } catch (e) {
    if (!isUniqueViolation(e)) throw e
    return NextResponse.json(USERNAME_TAKEN, { status: 409 })
  }
  return NextResponse.json({ success: true })
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const denied = await requireAdmin()
  if (denied) return denied

  const { id } = await params
  const userId = parseInt(id, 10)
  if (isNaN(userId)) return NextResponse.json({ error: 'ID inválido' }, { status: 400 })

  const user = dbGetUserById(userId)
  if (!user) return NextResponse.json({ error: 'Usuário não encontrado' }, { status: 404 })
  if (user.is_admin) return NextResponse.json({ error: 'Não é possível deletar o admin' }, { status: 403 })

  dbDeleteUser(userId)
  return NextResponse.json({ success: true })
}
