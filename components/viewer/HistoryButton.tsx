'use client'

import { useEffect, useRef } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'

// Uma nota restaurada noutro caminho troca a página inteira, e quem tinha o foco some com ela: o
// botão da página nova o recebe. Fora do React porque a página de antes e a nova não têm nada em comum.
let focusOnMount = false

/** O próximo botão a montar pega o foco. */
export function focusNextHistoryButton(): void {
  focusOnMount = true
}

/** Abre o histórico da nota. Só para quem edita o vault. */
export function HistoryButton({ onOpen }: { onOpen: (opener: HTMLElement) => void }) {
  const { t } = useI18n()
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!focusOnMount) return
    focusOnMount = false
    ref.current?.focus()
  }, [])
  return (
    <button
      ref={ref} type="button" className="vault-history-open" title={t('history.openTitle')}
      onClick={e => onOpen(e.currentTarget)}
    >
      {t('history.open')}
    </button>
  )
}
