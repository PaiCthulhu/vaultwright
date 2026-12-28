import { NextRequest, NextResponse } from 'next/server'
import { pathField, readJsonObject } from '@/lib/comment-api'
import { afterRestore, historyErrorResponse, isVersionId } from '@/lib/history-api'
import { restoreVersion } from '@/lib/history-restore'
import { editorSession, json } from '@/lib/vault-session'
import { writeGate } from '@/lib/write-limit'

// Volta a nota `path` à versão `version`, ou recupera a que foi apagada: `{ path, version }`. Só
// editor do vault ou admin.
export async function POST(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const session = await editorSession(slug)
  if (session instanceof NextResponse) return session
  const limited = writeGate(session, { slug, operation: true })
  if (limited) return limited
  const data = await readJsonObject(request)
  if (data instanceof NextResponse) return data
  const path = pathField(data.path)
  if (path === null) return json({ error: 'path ausente ou inválido' }, 400)
  const { version } = data
  if (!isVersionId(version)) return json({ error: 'version ausente ou inválida' }, 400)

  const { username, uid } = session
  try {
    const restored = await restoreVersion(session.vault, { path, version, username, userUid: uid })
    if (restored.wrote) afterRestore({ slug, username }, restored.path, version)
    return json({ path: restored.path })
  } catch (err) {
    return historyErrorResponse(err, slug)
  }
}
