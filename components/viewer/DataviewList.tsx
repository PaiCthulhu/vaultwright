'use client'

import { useState, useMemo } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import { visibleText } from '@/lib/dataview-text'

interface DataviewListProps {
  items: unknown[]
  vault: string
}

export function DataviewList({ items }: DataviewListProps) {
  const { t } = useI18n()
  const [search, setSearch] = useState('')

  const stringItems = useMemo(() => items.map(i => String(i ?? '')), [items])

  // Texto que o leitor vê em cada item; o filtro compara com ele, não com o HTML.
  const textItems = useMemo(() => stringItems.map(visibleText), [stringItems])

  const filtered = useMemo(() => {
    if (!search) return stringItems
    const q = search.toLowerCase()
    return stringItems.filter((_, i) => textItems[i].toLowerCase().includes(q))
  }, [stringItems, textItems, search])

  return (
    <div className="dv-wrapper">
      <div className="dv-controls">
        <input
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder={t('dv.filterList')}
          className="dv-search"
        />
      </div>
      <ul className="dv-list">
        {filtered.map((item, i) => (
          <li key={i} dangerouslySetInnerHTML={{ __html: item }} />
        ))}
      </ul>
      <p className="dv-count">{t(filtered.length === 1 ? 'dv.itemsOne' : 'dv.itemsMany', { count: filtered.length })}</p>
    </div>
  )
}
