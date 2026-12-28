// Peças comuns das rotas das operações de estrutura e da configuração da base
// (`app/api/vault/[slug]/property-ops/**`, `app/api/vault/[slug]/property-config`): a sessão, a
// leitura estrita do corpo e o mapa dos erros do motor para status HTTP.
import { NextResponse } from 'next/server'
import { editorSession, json, type VaultSession } from '@/lib/vault-session'
import { pathField } from '@/lib/comment-api'
import {
  OperationLostChanged, OperationRefused, REFUSAL_MESSAGES, isCreatableFormat,
  type BlockingOperation, type CreatableFormat, type OpStatus, type PropertyOp, type RefusalCode,
} from '@/lib/property-ops'
import { reasonOf } from '@/lib/error-reason'
import { HistoryUnavailable, readHistory } from '@/lib/history-store'
import { PropertyError } from '@/lib/property-messages'
import { UndoSettingsChanged, listOperations, type UndoPreview } from '@/lib/property-undo'
import { dbGetPeople } from '@/lib/db'
import { personOf } from '@/lib/person-label'
import { parseRelationSetting } from '@/lib/relation-target'
import { isValidOptionName } from '@/builder/vaultwright'
import { nfc } from '@/lib/nfc'
import type { VaultConfig } from '@/types'

export const MAX_KEY_CHARS = 1000

/**
 * A sessão das rotas de estrutura: a de editor (401, 401, 403, 404, 403) e, depois, a flag
 * `manageProperties` do vault (403). Com a flag desligada nenhuma rota responde, nem a leitura.
 */
export async function manageSession(slug: string): Promise<VaultSession | NextResponse> {
  const session = await editorSession(slug)
  if (session instanceof NextResponse) return session
  if (session.vault.manageProperties !== true) return json({ error: REFUSAL_MESSAGES.disabled, code: 'disabled' }, 403)
  return session
}

const bad = (error: string): NextResponse => json({ error }, 400)

/** `confirmedDrops` falta ou é `true`: quem não viu o aviso não manda o campo. */
export const dropsField = (v: unknown): v is true | undefined => v === undefined || v === true

/** O corpo tem exatamente estes campos (os opcionais podem faltar), nenhum outro. */
export function onlyFields(data: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  const allowed = new Set([...required, ...optional])
  return required.every(k => Object.hasOwn(data, k)) && Object.keys(data).every(k => allowed.has(k))
}

const keyField = (v: unknown): v is string => typeof v === 'string' && v !== '' && v.length <= MAX_KEY_CHARS

// Nome de opção: texto que, aparado e em NFC, não é vazio, não tem quebra de linha e tem até
// 10.000 caracteres.
const optionField = (v: unknown): v is string => typeof v === 'string' && isValidOptionName(nfc(v.trim()))

// Os campos de cada operação.
const OP_FIELDS: Record<string, string[]> = {
  create: ['kind', 'key', 'format'],
  rename: ['kind', 'key', 'to'],
  duplicate: ['kind', 'key'],
  retype: ['kind', 'key', 'format'],
  delete: ['kind', 'key'],
  'rename-option': ['kind', 'key', 'option', 'to'],
  'delete-option': ['kind', 'key', 'option'],
}

/** A operação do corpo, conferida campo a campo; `null` quando ela não tem a forma de nenhuma. */
export function parseOp(raw: unknown): PropertyOp | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const op = raw as Record<string, unknown>
  const kind = op.kind
  if (typeof kind !== 'string' || !Object.hasOwn(OP_FIELDS, kind)) return null
  // `relation` vai com o formato relação, e só com ele.
  const relates = (kind === 'create' || kind === 'retype') && op.format === 'relation'
  if (!onlyFields(op, relates ? [...OP_FIELDS[kind], 'relation'] : OP_FIELDS[kind])) return null
  const relation = relates ? parseRelationSetting(op.relation) : undefined
  if (relation === null) return null
  if (!keyField(op.key)) return null
  // Nas operações de opção, `to` é o nome novo da opção, não de uma chave.
  const option = kind === 'rename-option' || kind === 'delete-option'
  if (Object.hasOwn(op, 'to') && !(option ? optionField(op.to) : keyField(op.to))) return null
  if (Object.hasOwn(op, 'option') && !optionField(op.option)) return null
  if (Object.hasOwn(op, 'format') && !isCreatableFormat(op.format)) return null
  switch (kind) {
    case 'rename-option': return { kind, key: op.key, option: op.option as string, to: op.to as string }
    case 'delete-option': return { kind, key: op.key, option: op.option as string }
    case 'create':
    case 'retype': return { kind, key: op.key, format: op.format as CreatableFormat, ...(relation && { relation }) }
    case 'rename': return { kind, key: op.key, to: op.to as string }
    case 'duplicate': return { kind, key: op.key }
    default: return { kind: 'delete', key: op.key }
  }
}

/** `{ base, op }`, ou a resposta 400. */
export function readOpBody(
  data: Record<string, unknown>, extra: string[] = [],
): { base: string; op: PropertyOp } | NextResponse {
  if (!onlyFields(data, ['base', 'op', ...extra])) return bad('Campos ausentes ou a mais')
  const base = pathField(data.base)
  if (base === null) return bad('base ausente ou inválida')
  const op = parseOp(data.op)
  if (op === null) return bad('op inválida')
  return { base, op }
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** A forma do id de uma operação, para conferir antes de ir ao banco. */
export const isOperationId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v)

/** O estado como as rotas o entregam. */
export type OpStatusReply = OpStatus & {
  /**
   * A operação que terminou pode ser desfeita agora. Num desfazer abandonado, fala da operação que ele
   * desfazia (`undoOf`). Falta num desfazer que chegou ao fim, numa operação que não terminou, na que o
   * histórico não registrou e quando ele não se lê.
   */
  undoable?: boolean
}

/**
 * Junta `undoable` ao estado. O histórico fora do ar só tira o campo: o estado sai do mesmo jeito, e
 * sem esperar por um banco travado por outro processo, o que pararia o servidor por segundos.
 */
export function statusReply(vault: VaultConfig, status: OpStatus): OpStatusReply {
  const id = status.undoOf === undefined ? status.id : status.abandoned ? status.undoOf : undefined
  if (status.state !== 'done' || id === undefined) return status
  try {
    // A leitura de dentro usa a mesma conexão, e por isso também não espera.
    const ops = readHistory(vault.path, () => listOperations(vault), { wait: false })
    const undoable = ops?.find(op => op.id === id)?.undoable
    return undoable === undefined ? status : { ...status, undoable }
  } catch (err) {
    console.warn(`[history] ${JSON.stringify(vault.slug)}: ${reasonOf(err)}`)
    return status
  }
}

const CONFLICTS: ReadonlySet<RefusalCode> = new Set<RefusalCode>(['running', 'pending', 'other-operation', 'not-undoable', 'not-latest'])

/** A operação que trava outra, como as rotas a entregam: `op` null = o pedido guardado não se lê. */
const blockedByReply = (b: BlockingOperation) => ({ ...withPerson(b), op: parseOp(b.op) })

// Os nomes de agora de quem fez a operação, lidos a cada resposta como nas rotas do histórico, no lugar do
// id da conta, que não vai ao cliente.
function withPerson<T extends { username: string; userUid: string | null }>({ userUid, ...rest }: T) {
  return { ...rest, ...personOf(dbGetPeople(userUid === null ? [] : [userUid]), { username: rest.username, userUid }) }
}

/** A prévia de um desfazer como as rotas a entregam: com os nomes de agora de quem fez cada operação. */
export function undoPreviewReply({ refusal, ...preview }: UndoPreview) {
  return {
    ...withPerson(preview),
    ...(refusal && { refusal: { code: refusal.code, ...(refusal.blockedBy && { blockedBy: blockedByReply(refusal.blockedBy) }) } }),
  }
}

/** O erro do motor como resposta: recusa 422 (as de `CONFLICTS`, 409), perda e ajustes a mais 409, sem o histórico 503, o resto 500. */
export function opsErrorResponse(err: unknown, slug: string): NextResponse {
  if (err instanceof OperationLostChanged) {
    return json({ error: err.message, code: 'lost', preview: err.preview }, 409)
  }
  if (err instanceof UndoSettingsChanged) {
    return json({ error: err.message, code: 'settings-changed', preview: 'files' in err.preview ? undoPreviewReply(err.preview) : err.preview }, 409)
  }
  if (err instanceof OperationRefused) {
    const status = CONFLICTS.has(err.code) ? 409 : err.code === 'disabled' ? 403 : 422
    return json({
      error: err.message,
      code: err.code,
      ...(err.detail !== undefined ? { detail: err.detail } : {}),
      ...(err.preview !== undefined ? { preview: err.preview } : {}),
      ...(err.blockedBy !== undefined ? { blockedBy: blockedByReply(err.blockedBy) } : {}),
    }, status)
  }
  if (err instanceof HistoryUnavailable) {
    console.warn(`[history] ${JSON.stringify(slug)}: ${reasonOf(err)}`)
    return json({ error: 'O histórico deste vault não está disponível agora', code: 'unavailable' }, 503)
  }
  if (err instanceof PropertyError) return json({ error: err.message, ...err.extra }, err.status)
  console.error(`[properties] erro na operação de estrutura em ${JSON.stringify(slug)}: ${reasonOf(err)}`)
  return json({ error: 'Erro na operação de propriedades' }, 500)
}
