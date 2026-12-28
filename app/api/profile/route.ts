// A própria conta. Só o nome de exibição muda por aqui: nome de usuário, senha e papel são do admin.
import { NextRequest, NextResponse } from 'next/server'
import { dbUpdateUser } from '@/lib/db'
import { validateDisplayName, DISPLAY_NAME_INVALID } from '@/lib/display-name'
import { readJsonObject } from '@/lib/json-body'
import { userSession } from '@/lib/user-session'
import { json } from '@/lib/vault-session'
import { writeGate } from '@/lib/write-limit'

export async function PATCH(request: NextRequest): Promise<NextResponse> {
  const user = await userSession()
  if (user instanceof NextResponse) return user
  const limited = writeGate({ userId: user.id, username: user.username })
  if (limited) return limited
  const body = await readJsonObject(request)
  if (body instanceof NextResponse) return body

  // Campo ausente chega como `undefined`, que a validação recusa
  const checked = validateDisplayName(body.displayName)
  if ('error' in checked) return json({ error: checked.error, code: DISPLAY_NAME_INVALID }, 400)
  dbUpdateUser(user.id, { displayName: checked.value })
  return json({ displayName: checked.value })
}
