import { NextRequest, NextResponse } from 'next/server'
import { json } from '@/lib/vault-session'
import { readJsonObject } from '@/lib/comment-api'
import { manageSession, onlyFields, opsErrorResponse } from '@/lib/property-ops-api'
import { abandonOperation, continueOperation } from '@/lib/property-ops'

type Ctx = { params: Promise<{ slug: string }> }

// Retoma a operação parada: `{ action: 'continue' }` refaz as notas que faltam (202 com o estado,
// as notas seguem em segundo plano); `{ action: 'abandon' }` desiste delas (200 com o resultado).
// A linha de log leva quem pediu.
export async function POST(request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  const session = await manageSession(slug)
  if (session instanceof NextResponse) return session
  const data = await readJsonObject(request)
  if (data instanceof NextResponse) return data
  if (!onlyFields(data, ['action']) || (data.action !== 'continue' && data.action !== 'abandon')) {
    return json({ error: 'action inválida' }, 400)
  }
  try {
    if (data.action === 'continue') {
      return json(await continueOperation(session.vault, { username: session.username }), 202)
    }
    return json(await abandonOperation(session.vault, { username: session.username }))
  } catch (err) {
    return opsErrorResponse(err, slug)
  }
}
