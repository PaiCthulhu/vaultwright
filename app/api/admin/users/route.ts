import { NextRequest, NextResponse } from 'next/server'
import { dbGetAllUsers, dbCreateUser, dbGetUserVaultPermissions, dbFindUsernameConflict } from '@/lib/db'
import { hashPassword } from '@/lib/auth'
import { requireAdmin } from '@/lib/admin-guard'
import { validateDisplayName, DISPLAY_NAME_INVALID } from '@/lib/display-name'
import { validateUsername, isUniqueViolation, USERNAME_TAKEN } from '@/lib/username'
import type { UserPublic } from '@/types'

export async function GET() {
  const denied = await requireAdmin()
  if (denied) return denied

  const users = dbGetAllUsers()
  const result: UserPublic[] = users.map((u) => ({
    id: u.id,
    username: u.username,
    displayName: u.display_name ?? null,
    isAdmin: Boolean(u.is_admin),
    createdAt: u.created_at,
    vaults: dbGetUserVaultPermissions(u.id),
  }))
  return NextResponse.json({ users: result })
}

export async function POST(request: NextRequest) {
  const denied = await requireAdmin()
  if (denied) return denied

  const body = await request.json().catch(() => null)
  const username = validateUsername(body?.username)
  if ('error' in username) return NextResponse.json(username, { status: 400 })
  if (typeof body.password !== 'string' || !body.password) {
    return NextResponse.json({ error: 'password é obrigatório e deve ser texto' }, { status: 400 })
  }

  let displayName: string | null = null
  if (body.displayName !== undefined) {
    const checked = validateDisplayName(body.displayName)
    if ('error' in checked) return NextResponse.json({ error: checked.error, code: DISPLAY_NAME_INVALID }, { status: 400 })
    displayName = checked.value
  }

  const passwordHash = await hashPassword(body.password)

  // Depois do hash: sem `await` entre a conferência e o INSERT, dois pedidos não passam juntos
  if (dbFindUsernameConflict(username.value)) return NextResponse.json(USERNAME_TAKEN, { status: 409 })

  try {
    const user = dbCreateUser(username.value, passwordHash, Boolean(body.isAdmin), displayName)
    const result: UserPublic = {
      id: user.id,
      username: user.username,
      displayName: user.display_name ?? null,
      isAdmin: Boolean(user.is_admin),
      createdAt: user.created_at,
      vaults: [],
    }
    return NextResponse.json({ user: result }, { status: 201 })
  } catch (e) {
    if (!isUniqueViolation(e)) throw e
    return NextResponse.json(USERNAME_TAKEN, { status: 409 })
  }
}
