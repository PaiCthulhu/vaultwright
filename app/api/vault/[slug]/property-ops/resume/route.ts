import { NextRequest, NextResponse } from 'next/server'
import { json } from '@/lib/vault-session'
import { readJsonObject } from '@/lib/comment-api'
import { dropsField, manageSession, onlyFields, opsErrorResponse, statusReply } from '@/lib/property-ops-api'
import { abandonOperation, continueOperation } from '@/lib/property-ops'
import { writeGate } from '@/lib/write-limit'

type Ctx = { params: Promise<{ slug: string }> }

// Retoma a operação parada: `{ action: 'continue', confirmedLost, id }` refaz as notas que faltam
// (202 com o estado, as notas seguem em segundo plano; perda maior que a confirmada na prévia do que
// falta é 409 `lost` com a prévia nova; num desfazer, `confirmedDrops: true` vale como no início dele);
// `{ action: 'abandon', id }` desiste delas (200 com o
// resultado). `id` é a operação que a tela leu (texto, ou `null` para a pendência sem identidade) e
// é obrigatório: se a pendência atual é outra, 409 `other-operation` e nada é tocado. A linha de log
// leva quem pediu.
export async function POST(request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  const session = await manageSession(slug)
  if (session instanceof NextResponse) return session
  const limited = writeGate(session, { slug, operation: false })
  if (limited) return limited
  const data = await readJsonObject(request)
  if (data instanceof NextResponse) return data
  const lost = data.confirmedLost
  const idOk = data.id === null || typeof data.id === 'string'
  const valid =
    idOk && (data.action === 'continue'
      ? onlyFields(data, ['action', 'confirmedLost', 'id'], ['confirmedDrops']) && dropsField(data.confirmedDrops) && Number.isSafeInteger(lost) && (lost as number) >= 0
      : data.action === 'abandon' && onlyFields(data, ['action', 'id']))
  if (!valid) return json({ error: 'action inválida' }, 400)
  try {
    if (data.action === 'continue') {
      return json(await continueOperation(session.vault, {
        username: session.username, userUid: session.uid, confirmedLost: lost as number, confirmedDrops: data.confirmedDrops === true, id: data.id as string | null,
      }), 202)
    }
    const status = await abandonOperation(session.vault, { username: session.username, userUid: session.uid, id: data.id as string | null })
    return json(statusReply(session.vault, status))
  } catch (err) {
    return opsErrorResponse(err, slug)
  }
}
