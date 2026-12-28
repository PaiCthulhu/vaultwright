'use client'

// O desfazer de uma operação na faixa (`PropertyOperation`): o pedido da prévia e do início, a prévia
// com as contas e a recusa, e o que um desfazer rodando, parado ou terminado mostra. Nome de
// propriedade, de opção, de base e de nota entra sempre como texto, cortado quando é longo demais.

import { useId, useState } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { Flow, FlowSpec } from '@/components/viewer/PropertyOperation'
import type { OpPreview, PropertyOp } from '@/lib/property-ops'
import type { OpStatusReply } from '@/lib/property-ops-api'
import { personLabel } from '@/lib/person-label'
import { previewUndo, startUndo, type BlockedBy, type UndoPreviewReply } from '@/lib/property-ops-client'

type TFunc = (key: string, vars?: Record<string, string | number>) => string
type UndoneFile = UndoPreviewReply['files'][number]
type KeptNote = UndoPreviewReply['keptNotes'][number]

const KEY = 'propertyOps.undo.'
const MAX_NAME = 80
export const MAX_PATH = 160
/** Quantas notas uma lista mostra; o resto vira "e mais N". */
export const MAX_LISTED = 20

const TYPES = new Set([
  'text', 'number', 'select', 'multi-select', 'date', 'datetime', 'checkbox', 'url', 'email', 'phone', 'relation',
])
const REFUSALS = new Set(['running', 'pending', 'not-undoable', 'not-latest'])
const REASONS = new Set(['key-edited', 'unreadable', 'unsafe', 'hidden'])
const FILE_REASONS = new Set(['edited', 'unreadable', 'unsafe', 'notes', 'missing'])

export function clip(text: string, max = MAX_NAME): string {
  if (text.length <= max) return text
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, max - 1).join('') + '…'
}

const counted = (t: TFunc, key: string, n: number): string => t(KEY + key + (n === 1 ? 'One' : 'Many'), { n })
/** Como `counted`, com um texto próprio para zero. */
const countedOrNone = (t: TFunc, key: string, n: number): string => (n === 0 ? t(KEY + key + 'None') : counted(t, key, n))

/** O que a operação fez, ou null quando o pedido guardado não se lê. */
function opText(t: TFunc, op: PropertyOp | null | undefined): string | null {
  if (!op) return null
  const key = clip(op.key)
  const type = (f: string) => (TYPES.has(f) ? t('properties.type.' + f) : clip(f))
  switch (op.kind) {
    case 'create': return t('propertyOps.confirm.create', { key, type: type(op.format) })
    case 'retype': return t('propertyOps.confirm.retype', { key, type: type(op.format) })
    case 'rename': return t('propertyOps.confirm.rename', { key, to: clip(op.to) })
    case 'rename-option': return t(KEY + 'renameOption', { key, option: clip(op.option), to: clip(op.to) })
    case 'delete-option': return t('propertyOps.kind.delete-option', { key, option: clip(op.option) })
    case 'duplicate': return t('propertyOps.kind.duplicate', { key })
    case 'delete': return t('propertyOps.kind.delete', { key })
    default: return t('propertyOps.kind.other', { key })
  }
}

const undoTitle = (t: TFunc, op: PropertyOp | null | undefined): string => {
  const what = opText(t, op)
  return what === null ? t(KEY + 'titleUnknown') : t(KEY + 'title', { what })
}

function dateText(locale: string, at: number): string {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return '?'
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }).format(date)
  } catch {
    return date.toLocaleString()
  }
}

const fileName = (file: string, base: string): string =>
  file === 'base' ? clip(base, MAX_PATH) : file === 'types' ? '.obsidian/types.json' : '.vaultwright/properties.json'

/** Os arquivos com linha própria, na prévia e no fim: os que mudam, e os que ficam por algum motivo. */
const listedFiles = (files: readonly UndoneFile[]): UndoneFile[] => files.filter(f => f.result !== 'same' || f.partial)
/**
 * Os ajustes feitos depois que saem com o desfazer (`drops`, vão sair; `dropped`, saíram). Numa troca de
 * tipo são só o alvo e o limite da relação: as opções, as cores e a visibilidade ficam.
 */
export const dropsText = (t: TFunc, when: 'drops' | 'dropped', op: PropertyOp | null | undefined): string =>
  t(KEY + when + (op?.kind === 'retype' ? 'Relation' : ''))

const dropsSettings = (files: readonly UndoneFile[]): boolean => files.some(f => f.dropsSettings)

// `will` = a prévia, `did` = o que já aconteceu.
function fileText(t: TFunc, when: 'will' | 'did', f: UndoneFile, base: string): string {
  // "Não mudou" não serve a um arquivo que sumiu.
  if (f.result === 'kept' && f.reason === 'missing') return `${fileName(f.file, base)}: ${t(KEY + 'file.reason.missing')}`
  const result = f.result === 'back' || f.result === 'fields' ? f.result : 'kept'
  return `${fileName(f.file, base)}: ` + [
    t(`${KEY}file.${when}.${result}`),
    ...(f.reason && FILE_REASONS.has(f.reason) ? [t(KEY + 'file.reason.' + f.reason)] : []),
    ...(f.partial ? [t(KEY + 'file.partial')] : []),
  ].join('; ')
}

/** O pedido de desfazer a operação `id`, para `useOpFlow`. */
export function undoSpec(slug: string, id: string): FlowSpec<UndoPreviewReply> {
  return {
    title: '',
    undoId: id,
    preview: busy => previewUndo(slug, id, busy),
    start: (_lost, busy, drops) => startUndo(slug, id, busy, drops),
    // Pedir de novo é seguro: o servidor recusa o que já foi desfeito. Só conta como aceito o desfazer
    // desta operação que não é o que já se conhecia (um abandonado antes tem o mesmo `undoOf`).
    accepted: (now, before) => now.undoOf === id && now.id !== before?.id,
    refusal: f => (f.status === 409 && f.code !== undefined && REFUSALS.has(f.code)
      ? { code: f.code, ...(f.blockedBy && { blockedBy: f.blockedBy }) } : undefined),
  }
}

// Uma linha de conta e, quando há notas a citar, a lista delas, recolhida.
function NoteList({ text, notes, total }: { text: string; notes: readonly KeptNote[]; total: number }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const id = useId()
  const listed = notes.slice(0, MAX_LISTED)
  const more = Math.max(total, notes.length) - listed.length
  return (
    <li>
      {text}
      {listed.length > 0 ? (
        <>
          {' '}
          <button
            type="button" className="vault-prop-op-toggle" aria-expanded={open} aria-controls={open ? id : undefined}
            onClick={() => setOpen(o => !o)}
          >
            {t(KEY + (open ? 'listHide' : 'list'))}
          </button>
        </>
      ) : null}
      {open ? (
        <ul id={id} className="vault-prop-op-failures">
          {listed.map((n, i) => (
            <li key={i}>{`${clip(n.path, MAX_PATH)}: ${t(KEY + 'reason.' + (REASONS.has(n.reason) ? n.reason : 'other'))}`}</li>
          ))}
          {more > 0 ? <li>{t(KEY + 'more', { n: more })}</li> : null}
        </ul>
      ) : null}
    </li>
  )
}

function UndoCounts({ p }: { p: UndoPreviewReply }) {
  const { t } = useI18n()
  return (
    <ul className="vault-prop-op-counts">
      {p.whole + p.keys === 0 ? <li>{t(KEY + 'none')}</li> : null}
      {p.whole > 0 ? <li>{counted(t, 'whole', p.whole)}</li> : null}
      {p.keys > 0 ? <li>{counted(t, 'keys', p.keys)}</li> : null}
      {p.kept > 0 ? <NoteList text={counted(t, 'keep', p.kept)} notes={p.keptNotes} total={p.kept} /> : null}
      {p.deleted > 0 ? <li>{counted(t, 'gone', p.deleted)}</li> : null}
      {p.done > 0 ? <li>{counted(t, 'asBefore', p.done)}</li> : null}
      {p.failing > 0 ? <li>{counted(t, 'failing', p.failing)}</li> : null}
      {listedFiles(p.files).map(f => <li key={f.file}>{fileText(t, 'will', f, p.base)}</li>)}
      {dropsSettings(p.files) ? <li className="vault-prop-op-lost">{dropsText(t, 'drops', p.op)}</li> : null}
    </ul>
  )
}

/** A prévia do desfazer. Com recusa, só o motivo e, se outra vem antes, o caminho até ela. */
export function UndoConfirm({ flow, onConfirm, onCancel, onOpen }: {
  flow: Flow<UndoPreviewReply>
  onConfirm: () => void
  onCancel: () => void
  /** Troca esta prévia pela da operação que tem de ser desfeita antes. */
  onOpen: (id: string) => void
}) {
  const { t, locale } = useI18n()
  const p = flow.preview
  const refusal = p?.refusal
  const blocked = refusal?.blockedBy
  const made = (o: Pick<BlockedBy, 'username' | 'displayName' | 'at' | 'base'>) =>
    t(KEY + 'made', { user: personLabel(clip(o.username), o.displayName && clip(o.displayName)), date: dateText(locale, o.at), base: clip(o.base, MAX_PATH) })
  return (
    <div className="vault-prop-op-confirm" aria-busy={flow.phase === 'confirm' ? undefined : 'true'}>
      <p className="vault-prop-op-title">{undoTitle(t, p?.op)}</p>
      {p ? <p className="vault-prop-op-made">{made(p)}</p> : null}
      {flow.phase === 'analyzing' ? <p role="status">{t('propertyOps.confirm.analyzing')}</p> : null}
      {p && !refusal ? <UndoCounts key={p.id} p={p} /> : null}
      {refusal ? (
        <p className="vault-prop-error" role="alert">
          {t(REFUSALS.has(refusal.code) ? 'propertyOps.refusal.' + refusal.code : 'propertyOps.error.refused')}
        </p>
      ) : null}
      {blocked ? (
        <>
          <p>{t(KEY + 'first', { what: opText(t, blocked.op) ?? t(KEY + 'unknown') })}</p>
          <p className="vault-prop-op-made">{made(blocked)}</p>
        </>
      ) : null}
      {flow.error ? <p className="vault-prop-error" role="alert">{flow.error}</p> : null}
      <div className="vault-prop-op-actions">
        {p && !refusal ? (
          <button type="button" className="vault-prop-btn is-primary" disabled={flow.phase !== 'confirm'} onClick={onConfirm}>
            {t(KEY + 'confirm')}
          </button>
        ) : null}
        {blocked ? (
          <button type="button" className="vault-prop-btn is-primary" onClick={() => onOpen(blocked.id)}>{t(KEY + 'openFirst')}</button>
        ) : null}
        <button type="button" className="vault-prop-btn" onClick={onCancel}>{t('propertyOps.confirm.cancel')}</button>
      </div>
    </div>
  )
}

// Um `done` também vem do Abandonar.
const wasAbandoned = (s: OpStatusReply): boolean => s.state === 'done' && s.abandoned === true

/** A operação que o botão Desfazer da faixa oferece, ou null. Sem `undoable` não se sabe: sem botão. */
export const undoableId = (s: OpStatusReply): string | null =>
  s.state !== 'done' || s.undoable !== true ? null : s.undoOf === undefined ? s.id ?? null : wasAbandoned(s) ? s.undoOf : null

/** O que a faixa diz que está sendo desfeito; com a base, quando não é a da nota aberta. */
export function undoWhat(t: TFunc, s: OpStatusReply, otherBase: boolean): string {
  const what = undoTitle(t, s.op)
  return otherBase && s.base !== undefined ? t(KEY + 'inBase', { what, base: clip(s.base, MAX_PATH) }) : what
}

export function undoStatusText(t: TFunc, s: OpStatusReply): string {
  if (s.state === 'running') {
    return s.total === 0 ? t(KEY + 'runningNone') : t(KEY + (s.total === 1 ? 'runningOne' : 'runningMany'), { done: s.done, n: s.total })
  }
  if (s.preparing) return t(KEY + 'stoppedEarly')
  // `back` conta também as que já estavam como antes: o texto diz como estão, e não que voltaram.
  return countedOrNone(t, s.state === 'incomplete' ? 'stopped' : wasAbandoned(s) ? 'abandoned' : 'done', s.back ?? 0)
}

/** As notas que não voltaram e os arquivos, num desfazer parado ou terminado. */
export function UndoResult({ s }: { s: OpStatusReply }) {
  const { t } = useI18n()
  if (s.state === 'running') return null
  const kept = s.kept ?? 0
  const deleted = s.deleted ?? 0
  const all = s.files ?? []
  const files = listedFiles(all)
  const drops = dropsSettings(all)
  const abandoned = wasAbandoned(s)
  if (kept + deleted + files.length === 0 && !drops && !abandoned) return null
  return (
    <ul className="vault-prop-op-counts">
      {kept > 0 ? <NoteList text={counted(t, 'kept', kept)} notes={s.keptNotes ?? []} total={kept} /> : null}
      {deleted > 0 ? <li>{counted(t, 'deleted', deleted)}</li> : null}
      {files.map(f => <li key={f.file}>{fileText(t, 'did', f, s.base ?? '')}</li>)}
      {drops ? <li>{dropsText(t, 'dropped', s.op)}</li> : null}
      {abandoned ? <li>{t(KEY + (undoableId(s) === null ? 'stays' : 'stillUndoable'))}</li> : null}
    </ul>
  )
}

/** As contas do que falta num desfazer parado, na confirmação de Continuar. */
export function remainingLines(t: TFunc, p: OpPreview): string[] {
  const kept = p.kept ?? 0
  if (p.changed + kept + p.failing === 0) return [t(KEY + 'nothingLeft')]
  return [
    p.changed > 0 ? counted(t, 'return', p.changed) : t(KEY + 'none'),
    ...(kept > 0 ? [counted(t, 'keep', kept)] : []),
    ...(p.failing > 0 ? [counted(t, 'failing', p.failing)] : []),
  ]
}

/** O que Abandonar um desfazer deixa. `left` ausente = não deu para contar. */
export const abandonText = (t: TFunc, left: number | undefined): string =>
  left === undefined ? t(KEY + 'leftUnknown') : countedOrNone(t, 'left', left)
