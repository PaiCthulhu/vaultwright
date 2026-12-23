import { NextRequest, NextResponse } from 'next/server'
import { historyErrorResponse, listDeleted } from '@/lib/history-api'
import { editorSession, json } from '@/lib/vault-session'

// As notas apagadas do vault, a mais recente primeiro. Só editor do vault ou admin. Só lê.
export async function GET(_request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const session = await editorSession(slug)
  if (session instanceof NextResponse) return session
  try {
    return json({ notes: await listDeleted(session.vault) })
  } catch (err) {
    return historyErrorResponse(err, slug)
  }
}
