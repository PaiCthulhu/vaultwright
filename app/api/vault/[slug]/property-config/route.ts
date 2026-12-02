import { NextRequest, NextResponse } from 'next/server'
import { json } from '@/lib/vault-session'
import { pathField, readJsonObject } from '@/lib/comment-api'
import { MAX_KEY_CHARS, manageSession, onlyFields, opsErrorResponse } from '@/lib/property-ops-api'
import { changeBaseConfig, readBaseConfig, type ConfigChange } from '@/lib/property-config'
import { yamlString } from '@/lib/frontmatter-edit'
import { runRebuild } from '@/lib/rebuild'

type Ctx = { params: Promise<{ slug: string }> }

const VISIBILITIES = new Set(['always', 'hide-empty', 'hide'])

// A mudança do corpo, conferida campo a campo. Só a visibilidade existe por enquanto; a ordem e as
// opções chegam com as Tasks delas.
function parseChange(raw: unknown): ConfigChange | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const c = raw as Record<string, unknown>
  if (c.kind !== 'visibility' || !onlyFields(c, ['kind', 'key', 'visibility'])) return null
  if (typeof c.key !== 'string' || c.key === '' || c.key.length > MAX_KEY_CHARS) return null
  if (typeof c.visibility !== 'string' || !VISIBILITIES.has(c.visibility)) return null
  return { kind: 'visibility', key: c.key, visibility: c.visibility as ConfigChange['visibility'] }
}

// O estado da configuração de uma base (`?base=`), para o menu de propriedades.
export async function GET(request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  const session = await manageSession(slug)
  if (session instanceof NextResponse) return session
  const base = pathField(request.nextUrl.searchParams.get('base'))
  if (base === null) return json({ error: 'base ausente ou inválida' }, 400)
  try {
    return json(await readBaseConfig(session.vault, base))
  } catch (err) {
    return opsErrorResponse(err, slug)
  }
}

// Muda a configuração da base: `{ base, version, change }`, `version` sendo a que o cliente leu.
// Versão diferente é 409 com a versão e a base atuais.
export async function PATCH(request: NextRequest, { params }: Ctx) {
  const { slug } = await params
  const session = await manageSession(slug)
  if (session instanceof NextResponse) return session
  const data = await readJsonObject(request)
  if (data instanceof NextResponse) return data
  if (!onlyFields(data, ['base', 'version', 'change'])) return json({ error: 'Campos ausentes ou a mais' }, 400)
  const base = pathField(data.base)
  if (base === null) return json({ error: 'base ausente ou inválida' }, 400)
  if (typeof data.version !== 'string') return json({ error: 'version inválida' }, 400)
  const change = parseChange(data.change)
  if (change === null) return json({ error: 'change inválida' }, 400)
  try {
    const done = await changeBaseConfig(session.vault, base, data.version, change)
    if (done.wrote) {
      console.log(
        `[properties] config ${yamlString(session.username)} ${yamlString(slug)} ${yamlString(done.basePath)} ` +
        `visibility ${yamlString(done.key)} ${yamlString(change.visibility)}`,
      )
      void runRebuild(slug, { first: [] })
    }
    return json(done.state)
  } catch (err) {
    return opsErrorResponse(err, slug)
  }
}
