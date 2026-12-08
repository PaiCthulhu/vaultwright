import { NextRequest, NextResponse } from 'next/server'
import { json } from '@/lib/vault-session'
import { readJsonObject } from '@/lib/comment-api'
import { manageSession, onlyFields, opsErrorResponse, readOpBody } from '@/lib/property-ops-api'
import { NO_PENDING, previewContinue, previewOperation } from '@/lib/property-ops'
import { readPending } from '@/lib/property-pending'
import { PropertyError } from '@/lib/property-messages'
import { writeGate } from '@/lib/write-limit'

type Ctx = { params: Promise<{ slug: string }> }

// O ensaio de uma operação, sem gravar nada: `{ base, op }` dá a prévia (uma recusa vem dentro,
// em `refusal`); `{ resume: true }` dá a prévia das notas que faltam na operação parada (404 sem
// operação pendente legível; sem pendência nenhuma, com o código `no-pending`, como Continuar e
// Abandonar, para a faixa avisar que a operação sumiu).
export async function POST(request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  const session = await manageSession(slug)
  if (session instanceof NextResponse) return session
  const limited = writeGate(session, { slug, operation: false })
  if (limited) return limited
  const data = await readJsonObject(request)
  if (data instanceof NextResponse) return data
  try {
    if (Object.hasOwn(data, 'resume')) {
      if (!onlyFields(data, ['resume']) || data.resume !== true) return json({ error: 'resume inválido' }, 400)
      const preview = await previewContinue(session.vault)
      if (preview === null) {
        throw (await readPending(slug)).kind === 'none' ? NO_PENDING() : new PropertyError(404, 'Não há operação pendente neste vault')
      }
      return json(preview)
    }
    const body = readOpBody(data)
    if (body instanceof NextResponse) return body
    return json(await previewOperation(session.vault, body.base, body.op))
  } catch (err) {
    return opsErrorResponse(err, slug)
  }
}
