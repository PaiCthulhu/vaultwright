import { NextRequest, NextResponse } from 'next/server'
import { json } from '@/lib/vault-session'
import { pathField, readJsonObject } from '@/lib/comment-api'
import { MAX_KEY_CHARS, manageSession, onlyFields, opsErrorResponse } from '@/lib/property-ops-api'
import { changeBaseConfig, readBaseConfig, type ConfigChange } from '@/lib/property-config'
import { yamlString } from '@/lib/frontmatter-edit'
import { runRebuild } from '@/lib/rebuild'
import { isValidOptionName } from '@/builder/vaultwright'
import { parseRelationSetting } from '@/lib/relation-target'
import { isChipColor } from '@/lib/property-color'
import { validCustom } from '@/lib/custom-color'
import { nfc } from '@/lib/nfc'
import { writeGate } from '@/lib/write-limit'

type Ctx = { params: Promise<{ slug: string }> }

const VISIBILITIES = new Set(['always', 'hide-empty', 'hide'])
/** Quantas chaves uma mudança de ordem pode trazer. */
const MAX_ORDER_KEYS = 1000

/** Quantas opções uma reordenação pode trazer. */
const MAX_OPTION_NAMES = 10_000

const keyText = (v: unknown): v is string => typeof v === 'string' && v !== '' && v.length <= MAX_KEY_CHARS
// Nome de opção: texto que, aparado e em NFC, não é vazio, não tem quebra de linha e tem até
// 10.000 caracteres.
const optionText = (v: unknown): v is string => typeof v === 'string' && isValidOptionName(nfc(v.trim()))

// A mudança do corpo, conferida campo a campo: a visibilidade de uma chave, a ordem da base, o alvo e
// o limite de uma relação, e criar, reordenar e colorir opções.
function parseChange(raw: unknown): ConfigChange | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const c = raw as Record<string, unknown>
  if (c.kind === 'create-option') {
    if (!onlyFields(c, ['kind', 'key', 'name']) || !keyText(c.key) || !optionText(c.name)) return null
    return { kind: 'create-option', key: c.key, name: c.name }
  }
  if (c.kind === 'color-option') {
    // Uma cor com nome (`color`) ou uma personalizada (`custom`), nunca as duas.
    if (Object.hasOwn(c, 'custom')) {
      if (!onlyFields(c, ['kind', 'key', 'name', 'custom']) || !keyText(c.key) || !optionText(c.name)) return null
      const custom = c.custom
      if (typeof custom !== 'object' || custom === null || Array.isArray(custom)) return null
      if (!onlyFields(custom as Record<string, unknown>, ['hex', 'opacity'])) return null
      const valid = validCustom(custom)
      return valid && { kind: 'color-option', key: c.key, name: c.name, custom: valid }
    }
    if (!onlyFields(c, ['kind', 'key', 'name', 'color']) || !keyText(c.key) || !optionText(c.name)) return null
    if (!isChipColor(c.color)) return null
    return { kind: 'color-option', key: c.key, name: c.name, color: c.color }
  }
  if (c.kind === 'order-options') {
    if (!onlyFields(c, ['kind', 'key', 'names']) || !keyText(c.key) || !Array.isArray(c.names)) return null
    if (c.names.length === 0 || c.names.length > MAX_OPTION_NAMES || !c.names.every(optionText)) return null
    return { kind: 'order-options', key: c.key, names: c.names }
  }
  if (c.kind === 'order') {
    if (!onlyFields(c, ['kind', 'order']) || !Array.isArray(c.order)) return null
    if (c.order.length === 0 || c.order.length > MAX_ORDER_KEYS || !c.order.every(keyText)) return null
    return { kind: 'order', order: c.order }
  }
  if (c.kind === 'relation') {
    const { kind, key, ...rest } = c
    const setting = parseRelationSetting(rest)
    return keyText(key) && setting ? { kind, key, ...setting } : null
  }
  if (c.kind !== 'visibility' || !onlyFields(c, ['kind', 'key', 'visibility'])) return null
  if (!keyText(c.key)) return null
  if (typeof c.visibility !== 'string' || !VISIBILITIES.has(c.visibility)) return null
  return { kind: 'visibility', key: c.key, visibility: c.visibility as 'always' | 'hide-empty' | 'hide' }
}

// O que o log diz da mudança: o tipo dela e os textos, cada um escapado.
function describeChange(c: ConfigChange): string {
  switch (c.kind) {
    case 'visibility':
      return `visibility ${yamlString(c.key)} ${yamlString(c.visibility)}`
    case 'order':
      return `order ${c.order.map(yamlString).join(' ')}`
    case 'relation':
      return `relation ${yamlString(c.key)} ${yamlString(c.target)}${c.limit === 1 ? ' limit 1' : ''}`
    case 'create-option':
      return `create-option ${yamlString(c.key)} ${yamlString(c.name)}`
    case 'order-options':
      return `order-options ${yamlString(c.key)} ${c.names.map(yamlString).join(' ')}`
    case 'color-option':
      return c.custom
        ? `color-option ${yamlString(c.key)} ${yamlString(c.name)} custom ${yamlString(c.custom.hex)} ${c.custom.opacity}`
        : `color-option ${yamlString(c.key)} ${yamlString(c.name)} ${yamlString(c.color)}`
  }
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
  const limited = writeGate(session, { slug, operation: false })
  if (limited) return limited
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
        describeChange(done.applied),
      )
      void runRebuild(slug, { first: [] })
    }
    return json(done.state)
  } catch (err) {
    return opsErrorResponse(err, slug)
  }
}
