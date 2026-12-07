'use client'

import type { ReactNode } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { PageProperty } from '@/builder/types'

// Ícone do tipo ao lado da chave, para todos os leitores. Sai da linha (`relation`, `select`,
// `format` e o tipo), não de um campo próprio do `PageMeta`. É enfeite: `aria-hidden`, com o
// nome do tipo só no `title`. Uma lista comum (`multitext`) é uma seleção múltipla, como no
// spec: não há tipo "Lista" para mostrar.

export type PropertyIconKind =
  | 'text' | 'number' | 'checkbox' | 'date' | 'datetime' | 'tags' | 'aliases'
  | 'select' | 'multi-select' | 'url' | 'email' | 'phone' | 'relation'

export function propertyIconKind(row: Pick<PageProperty, 'type' | 'select' | 'relation' | 'format'>): PropertyIconKind {
  if (row.relation) return 'relation'
  if (row.select) return 'select'
  if (row.format) return row.format
  return row.type === 'multitext' ? 'multi-select' : row.type
}

// Desenhos simples num quadro de 24, só traço (`currentColor`), sem dependência.
const ICONS: Record<PropertyIconKind, ReactNode> = {
  text: <path d="M4 7h16M4 12h16M4 17h10" />,
  number: <path d="M10 4 8 20M16 4l-2 16M4 9h16M3 15h16" />,
  checkbox: <><rect x="3" y="3" width="18" height="18" rx="3" /><path d="m8 12 3 3 5-6" /></>,
  date: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4" /></>,
  datetime: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  tags: <><path d="M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9z" /><path d="M7.5 7.5h.01" /></>,
  aliases: <path d="M4 9h13l-3-3M20 15H7l3 3" />,
  select: <><circle cx="12" cy="12" r="9" /><path d="m8 10 4 4 4-4" /></>,
  'multi-select': <path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" />,
  url: (
    <path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1" />
  ),
  email: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></>,
  phone: <><rect x="7" y="3" width="10" height="18" rx="2" /><path d="M11 18h2" /></>,
  relation: <path d="M7 17 17 7M9 7h8v8" />,
}

/** O svg do tipo, sem o `span` nem o `title`: serve à linha da propriedade e ao menu dela. */
export function TypeIconSvg({ kind }: { kind: PropertyIconKind }) {
  return (
    <svg
      viewBox="0 0 24 24" width="1em" height="1em" fill="none" className="vault-prop-micon"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
    >
      {ICONS[kind]}
    </svg>
  )
}

export function PropertyIcon({ row }: { row: PageProperty }) {
  const { t } = useI18n()
  const kind = propertyIconKind(row)
  return (
    <span className="vault-prop-icon" data-kind={kind} aria-hidden="true" title={t('properties.type.' + kind)}>
      <TypeIconSvg kind={kind} />
    </span>
  )
}
