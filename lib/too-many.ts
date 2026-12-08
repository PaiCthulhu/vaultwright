import { NextResponse } from 'next/server'

// A resposta 429 dos limites de requisição. Só importa `next/server`: a rota de login também
// a usa e não deve carregar o motor de operações.
export function tooMany(retryAfterMs: number): NextResponse {
  return NextResponse.json(
    { error: 'Muitas requisições. Tente de novo em instantes.', retryAfterMs },
    {
      status: 429,
      headers: {
        'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
        'Cache-Control': 'no-store',
      },
    },
  )
}
