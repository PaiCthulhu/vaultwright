// Leitura do corpo JSON das rotas que escrevem e do login. Só importa `next/server`: a rota de
// login a usa e não deve carregar comentários nem o builder.
import { NextRequest, NextResponse } from 'next/server'

// Teto do corpo da requisição: 10.000 caracteres de comentário, no pior caso do JSON
// (`\uXXXX` para cada um), mais os outros campos.
export const MAX_REQUEST_BYTES = 128 * 1024

const fail = (status: number, error: string): NextResponse =>
  NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } })

// Corpo JSON obrigatório (`Content-Type: application/json`), com teto de tamanho, e tem de
// ser um objeto. Um formulário de outro site não consegue mandar este tipo sem preflight.
export async function readJsonObject(request: NextRequest): Promise<Record<string, unknown> | NextResponse> {
  const type = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (type !== 'application/json') return fail(415, 'O corpo tem de ser application/json')
  if (Number(request.headers.get('content-length') ?? 0) > MAX_REQUEST_BYTES) {
    return fail(413, 'Requisição grande demais')
  }

  const chunks: Uint8Array[] = []
  let total = 0
  const reader = request.body?.getReader()
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_REQUEST_BYTES) {
        await reader.cancel().catch(() => undefined)
        return fail(413, 'Requisição grande demais')
      }
      chunks.push(value)
    }
  }

  let data: unknown
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf-8'))
  } catch {
    return fail(400, 'JSON inválido')
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return fail(400, 'Corpo inválido')
  return data as Record<string, unknown>
}
