// O que a janela do histórico escreve e escolhe a partir das respostas das rotas: datas, origem,
// resumo das mudanças, a versão aberta primeiro e as propriedades que diferem. Puro: sem React e sem
// Node. Tudo aqui devolve texto puro, nunca HTML.
import type { HistoryList, VersionItem, VersionOperation, VersionView } from '@/lib/history-api'
import type { VersionChange } from '@/lib/history-view'
import type { TFunc } from '@/lib/i18n'
import { nfc } from '@/lib/nfc'
import { personLabel } from '@/lib/person-label'

/** O tamanho em que um valor ou um nome é cortado no resumo. */
export const CHANGE_CLIP = 60

// ─── Datas: no fuso e na língua de quem vê ────────────────────────────────────

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

export function dayLabel(t: TFunc, locale: string, at: number, now: number): string {
  const day = new Date(at)
  const today = new Date(now)
  if (sameDay(day, today)) return t('history.today')
  if (sameDay(day, new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1))) return t('history.yesterday')
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric', month: 'long', ...(day.getFullYear() !== today.getFullYear() && { year: 'numeric' as const }),
  }).format(day)
}

export const timeLabel = (locale: string, at: number): string =>
  new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(new Date(at))

/** Os itens seguidos do mesmo dia, juntos, na ordem em que vieram. */
export function groupByDay<T extends { at: number }>(items: readonly T[]): { at: number; items: T[] }[] {
  const groups: { at: number; items: T[] }[] = []
  for (const item of items) {
    const last = groups.at(-1)
    if (last && sameDay(new Date(last.at), new Date(item.at))) last.items.push(item)
    else groups.push({ at: item.at, items: [item] })
  }
  return groups
}

// ─── A linha de uma versão ────────────────────────────────────────────────────

const SOURCES = new Set<string>(['external', 'operation', 'undo', 'restore', 'baseline'])

/** Quem, ou de onde: numa edição pelo app, só a pessoa. */
export function originText(t: TFunc, v: VersionItem): string {
  const who = v.username === null ? null : personLabel(v.username, v.displayName)
  if (v.source === 'app') return who ?? t('history.source.app')
  const source = t(SOURCES.has(v.source) ? `history.source.${v.source}` : 'history.source.other')
  return who === null ? source : `${source} · ${who}`
}

type Clip = (text: string) => string
const whole: Clip = text => text
const clip: Clip = text => {
  // Sem deixar meio caractere no fim.
  return text.length <= CHANGE_CLIP ? text : `${text.slice(0, CHANGE_CLIP).replace(/[\uD800-\uDBFF]$/, '')}…`
}

const OPERATIONS = new Set<string>(['create', 'rename', 'duplicate', 'retype', 'delete', 'rename-option', 'delete-option'])

function operationText(t: TFunc, { op, notes }: VersionOperation): string {
  const what = op && OPERATIONS.has(op.kind)
    ? t(`history.op.${op.kind}`, {
      key: clip(op.key), to: 'to' in op ? clip(op.to) : '', option: 'option' in op ? clip(op.option) : '',
    })
    : t('history.op.other')
  return t(notes === 1 ? 'history.op.inOne' : 'history.op.inMany', { what, n: notes })
}

function changeText(t: TFunc, c: VersionChange, oldest: boolean, clip: Clip): string {
  switch (c.kind) {
    // Também é a versão que vem depois de uma marca de apagada: só a mais antiga é a primeira.
    case 'created': return t(oldest ? 'history.change.first' : 'history.change.back')
    case 'deleted': return t('history.change.deleted')
    case 'renamed': return t('history.change.renamed', { from: clip(c.from) })
    case 'body': return t('history.change.body')
    case 'property': {
      const value = (v: string) => (v === '' ? t('properties.empty') : clip(v))
      const key = clip(c.key)
      if (c.after === null) return t('history.change.removed', { key })
      if (c.before === null) return t('history.change.added', { key, after: value(c.after) })
      // Dois textos longos podem ficar iguais depois do corte.
      const [before, after] = [value(c.before), value(c.after)]
      return before === after ? t('history.change.changed', { key }) : t('history.change.value', { key, before, after })
    }
    default: return t('history.change.other')
  }
}

export interface Summary {
  /** A linha mostrada: a primeira mudança, ou o que a operação fez. */
  text: string
  /** Quantas mudanças ficaram fora de `text`. */
  more: number
  /** Todas as que a rota mandou, sem o corte da linha, para o `title`. */
  full: string
}

/** `oldest`: a versão é a mais antiga da nota (a última da lista, sem página seguinte). */
export function summaryText(t: TFunc, v: VersionItem, oldest: boolean): Summary {
  const one = (text: string): Summary => ({ text, more: 0, full: text })
  if (v.damaged) return one(t('history.change.damaged'))
  if (v.operation) return one(operationText(t, v.operation))
  if (v.changes.length === 0) return one(t('history.change.none'))
  const texts = v.changes.map(c => changeText(t, c, oldest, whole))
  const hidden = v.moreChanges ?? 0
  return {
    text: changeText(t, v.changes[0], oldest, clip),
    more: texts.length - 1 + hidden,
    full: [...texts, ...(hidden > 0 ? [t('history.more', { n: hidden })] : [])].join('; '),
  }
}

// ─── Escolhas ─────────────────────────────────────────────────────────────────

const hasContent = (v: VersionItem) => !v.damaged && !v.changes.some(c => c.kind === 'deleted')

/** A versão que a janela abre: a anterior à atual que dê para ver; null = não há. */
export function pickVersion({ current, versions }: HistoryList): number | null {
  return versions.slice(current === 'saved' ? 1 : 0).find(hasContent)?.id ?? null
}

/** As chaves (em NFC) que diferem entre duas versões, as de um lado só inclusive. */
export function differingKeys(a: VersionView['marks'], b: VersionView['marks']): Set<string> {
  const out = new Set<string>()
  if (!a || !b) return out
  // Uma nota pode ter a mesma chave nas duas formas Unicode: valem as marcas das duas.
  const [left, right] = [a, b].map(marks => {
    const byKey = new Map<string, string>()
    for (const [key, mark] of [...marks].sort(([, x], [, y]) => (x < y ? -1 : 1))) {
      byKey.set(nfc(key), `${byKey.get(nfc(key)) ?? ''} ${mark}`)
    }
    return byKey
  })
  for (const key of [...left.keys(), ...right.keys()]) if (left.get(key) !== right.get(key)) out.add(key)
  return out
}
