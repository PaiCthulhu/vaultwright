import { NextRequest, NextResponse } from 'next/server'
import { pathField } from '@/lib/comment-api'
import { historyErrorResponse, idParam, listVersions } from '@/lib/history-api'
import { editorSession, json } from '@/lib/vault-session'

// As versões de uma nota (`?path=`), 50 por página, da mais nova para a mais velha; `before` é o
// `next` da página anterior. Só editor do vault ou admin, como todo o histórico: uma versão antiga
// pode ter algo tirado de propósito. Só lê.
export async function GET(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const session = await editorSession(slug)
  if (session instanceof NextResponse) return session
  const { searchParams } = request.nextUrl
  const path = pathField(searchParams.get('path'))
  if (path === null) return json({ error: 'path ausente ou inválido' }, 400)
  const before = searchParams.has('before') ? idParam(searchParams.get('before')) : undefined
  if (before === null) return json({ error: 'before inválido' }, 400)
  try {
    return json(await listVersions(session.vault, path, before))
  } catch (err) {
    return historyErrorResponse(err, slug)
  }
}
