import { NextRequest, NextResponse } from 'next/server'
import { json } from '@/lib/vault-session'
import { readJsonObject } from '@/lib/comment-api'
import { blockedByReply, dropsField, isOperationId, manageSession, onlyFields, opsErrorResponse } from '@/lib/property-ops-api'
import { previewUndo, startUndo } from '@/lib/property-undo'
import { writeGate } from '@/lib/write-limit'

type Ctx = { params: Promise<{ slug: string }> }

// O que desfazer a operação `?id=` faria agora (`UndoPreview`), sem gravar nada, nem no histórico;
// uma recusa vem dentro, em `refusal`, como na prévia das operações. Lê todas as notas dela: gasta
// uma ficha do mesmo limite daquela prévia.
export async function GET(request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  const session = await manageSession(slug)
  if (session instanceof NextResponse) return session
  const limited = writeGate(session, { slug, operation: false })
  if (limited) return limited
  const id = request.nextUrl.searchParams.get('id')
  if (!isOperationId(id)) return json({ error: 'id ausente ou inválido' }, 400)
  try {
    const { refusal, ...preview } = await previewUndo(session.vault, id)
    if (!refusal) return json(preview)
    const { code, blockedBy } = refusal
    return json({ ...preview, refusal: { code, ...(blockedBy && { blockedBy: blockedByReply(blockedBy) }) } })
  } catch (err) {
    return opsErrorResponse(err, slug)
  }
}

// Começa a desfazer a operação: `{ id, confirmedDrops? }`. `confirmedDrops: true` diz que a prévia
// avisou que saem também ajustes feitos depois na propriedade; sem ele, se saíssem agora, 409
// `settings-changed` com a prévia nova, sem gravar nada. Responde 202 com o estado logo que a pendência existe; o
// resto segue em segundo plano. O estado, Continuar e Abandonar são os das operações.
export async function POST(request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  const session = await manageSession(slug)
  if (session instanceof NextResponse) return session
  const limited = writeGate(session, { slug, operation: false })
  if (limited) return limited
  const data = await readJsonObject(request)
  if (data instanceof NextResponse) return data
  if (!onlyFields(data, ['id'], ['confirmedDrops']) || !isOperationId(data.id)) return json({ error: 'id ausente ou inválido' }, 400)
  const { id, confirmedDrops } = data
  if (!dropsField(confirmedDrops)) return json({ error: 'confirmedDrops inválido' }, 400)
  try {
    return json(await startUndo(session.vault, id, { username: session.username, confirmedDrops }), 202)
  } catch (err) {
    return opsErrorResponse(err, slug)
  }
}
