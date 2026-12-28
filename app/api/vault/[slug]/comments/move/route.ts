import { NextRequest, NextResponse } from 'next/server'
import { commentSession, errorResponse, json, pathField, readJsonObject, requestRebuild } from '@/lib/comment-api'
import { commentTargets, moveComments } from '@/lib/comment-move'
import { writeGate } from '@/lib/write-limit'

type Ctx = { params: Promise<{ slug: string }> }

const MAX_QUERY_CHARS = 200

// Só admin: os comentários são de outras pessoas, e a tela fica no painel dele.
async function adminSession(slug: string) {
  const session = await commentSession(slug)
  if (session instanceof NextResponse || session.isAdmin) return session
  return json({ error: 'Só um admin move comentários' }, 403)
}

// As notas para onde os comentários podem ir: `?q=`. Só lê.
export async function GET(request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  const session = await adminSession(slug)
  if (session instanceof NextResponse) return session
  const q = (request.nextUrl.searchParams.get('q') ?? '').slice(0, MAX_QUERY_CHARS)
  try {
    return json({ notes: await commentTargets(session.vault, q) })
  } catch (err) {
    return errorResponse(err, slug)
  }
}

// Leva os comentários da nota que estava em `from`, e não está mais no vault, para `to`.
export async function POST(request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  const session = await adminSession(slug)
  if (session instanceof NextResponse) return session
  const limited = writeGate(session, { slug, operation: true })
  if (limited) return limited
  const data = await readJsonObject(request)
  if (data instanceof NextResponse) return data
  const from = pathField(data.from)
  const to = pathField(data.to)
  if (from === null || to === null) return json({ error: 'from ou to ausente ou inválido' }, 400)

  try {
    const done = await moveComments(session.vault, { from, to })
    if (done.moved > 0) requestRebuild(slug, done.to)
    return json(done)
  } catch (err) {
    return errorResponse(err, slug)
  }
}
