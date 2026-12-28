import { NextRequest, NextResponse } from 'next/server'
import { json } from '@/lib/vault-session'
import { readJsonObject } from '@/lib/comment-api'
import { manageSession, opsErrorResponse, readOpBody, statusReply } from '@/lib/property-ops-api'
import { getOperation, startOperation } from '@/lib/property-ops'
import { writeGate } from '@/lib/write-limit'

type Ctx = { params: Promise<{ slug: string }> }

// O estado da operação de estrutura do vault (em andamento, parada ou a última), ou o de um
// desfazer (`undoOf`). Na que terminou, `undoable` diz se ela pode ser desfeita.
export async function GET(_request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  const session = await manageSession(slug)
  if (session instanceof NextResponse) return session
  return json(statusReply(session.vault, getOperation(session.vault.slug)))
}

// Começa uma operação numa base: `{ base, op, confirmedLost }`, `confirmedLost` sendo a perda que
// a pessoa viu na prévia. Responde 202 com o estado logo que a pendência existe; as notas seguem
// em segundo plano, e o motor grava a linha de log e pede o build no fim.
export async function POST(request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  const session = await manageSession(slug)
  if (session instanceof NextResponse) return session
  const limited = writeGate(session, { slug, operation: false })
  if (limited) return limited
  const data = await readJsonObject(request)
  if (data instanceof NextResponse) return data
  const body = readOpBody(data, ['confirmedLost'])
  if (body instanceof NextResponse) return body
  const lost = data.confirmedLost
  if (typeof lost !== 'number' || !Number.isSafeInteger(lost) || lost < 0) {
    return json({ error: 'confirmedLost inválido' }, 400)
  }
  try {
    const status = await startOperation(session.vault, body.base, body.op, {
      confirmedLost: lost, username: session.username, userUid: session.uid,
    })
    return json(status, 202)
  } catch (err) {
    return opsErrorResponse(err, slug)
  }
}
