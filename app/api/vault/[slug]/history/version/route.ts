import { NextRequest, NextResponse } from 'next/server'
import { pathField } from '@/lib/comment-api'
import { historyErrorResponse, idParam, showVersion } from '@/lib/history-api'
import { editorSession, json } from '@/lib/vault-session'

// Uma versão (`?id=`) da nota `?path=`, renderizada. Só editor do vault ou admin. Só lê.
export async function GET(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const session = await editorSession(slug)
  if (session instanceof NextResponse) return session
  const { searchParams } = request.nextUrl
  const path = pathField(searchParams.get('path'))
  if (path === null) return json({ error: 'path ausente ou inválido' }, 400)
  const id = idParam(searchParams.get('id'))
  if (id === null) return json({ error: 'id ausente ou inválido' }, 400)
  try {
    return json(await showVersion(session.vault, path, id))
  } catch (err) {
    return historyErrorResponse(err, slug)
  }
}
