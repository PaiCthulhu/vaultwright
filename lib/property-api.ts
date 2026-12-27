// O que a rota de propriedades faz em volta da gravação: o log, o rebuild silencioso e a
// tradução dos erros em resposta. A escrita no disco fica em `lib/property-store.ts`.
import { NextResponse } from 'next/server'
import { json } from '@/lib/vault-session'
import { createRefusals, type NoteRequest } from '@/lib/note-create'
import { runRebuild } from '@/lib/rebuild'
import { wroteCreated, wroteFirst } from '@/lib/vault-write'
import { PropertyError } from '@/lib/property-store'
import { yamlString } from '@/lib/frontmatter-edit'

export interface PropertyWriteContext {
  slug: string
  username: string
  key: string
}

// Depois de cada gravação (e de um erro que veio com o disco já mudado): uma linha de log,
// com aspas JSON (`yamlString`, que também escapa DEL, C1, U+2028, U+2029 e U+FEFF) para nada
// do usuário injetar texto no log, e o build com a nota na frente,
// sem esperar. Pedidos seguidos se juntam num build só (`runRebuild`). `created` são as notas
// criadas junto com o valor: uma linha de log cada, e a vez delas no build logo depois da editada.
export function afterPropertyWrite(ctx: PropertyWriteContext, notePath: string | null, created: string[] = []): void {
  console.log(
    `[properties] ${yamlString(ctx.username)} ${yamlString(ctx.slug)} ${notePath === null ? 'null' : yamlString(notePath)} ${yamlString(ctx.key)}`,
  )
  for (const p of created) {
    console.log(`[properties] ${yamlString(ctx.username)} ${yamlString(ctx.slug)} ${yamlString(p)} nota criada`)
  }
  void runRebuild(ctx.slug, { first: [...(notePath ? [notePath] : []), ...created] }).catch(err =>
    console.error(`[properties] erro ao pedir o build de ${JSON.stringify(ctx.slug)}:`, err),
  )
}

/** O `create` do corpo do PATCH: ausente = nenhuma nota. Lança a recusa `create-invalid` fora da forma. */
export function parseCreate(data: Record<string, unknown>): NoteRequest[] {
  if (!Object.hasOwn(data, 'create')) return []
  if (!Array.isArray(data.create)) throw createRefusals.malformed()
  return data.create.map((raw: unknown) => {
    const { item, folder } = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    if (typeof item !== 'string' || typeof folder !== 'string') throw createRefusals.malformed()
    return { item, folder }
  })
}

// Erro da loja vira a resposta com o status dele; qualquer outro é 500, com o detalhe só no
// log. Se o disco já tinha mudado quando o erro veio, o log e o build saem assim mesmo.
export function propertyErrorResponse(err: unknown, ctx: PropertyWriteContext): NextResponse {
  const notePath = wroteFirst(err)
  if (notePath !== undefined) afterPropertyWrite(ctx, notePath, wroteCreated(err))
  if (err instanceof PropertyError) return json({ error: err.message, ...err.extra }, err.status)
  console.error('[properties] erro ao gravar a propriedade:', err)
  return json({ error: 'Erro ao gravar a propriedade' }, 500)
}
