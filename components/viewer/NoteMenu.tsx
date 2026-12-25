'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import { MenuIcon } from './MenuIcon'

// Uma nota restaurada noutro caminho troca a página inteira, e quem tinha o foco some com ela: o
// botão da página nova o recebe. Fora do React porque a página de antes e a nova não têm nada em comum.
let focusOnMount = false

/** O próximo botão a montar pega o foco. */
export function focusNextNoteMenu(): void {
  focusOnMount = true
}

/**
 * O "•••" da nota, no canto do painel dela, como no Notion: as ações sobre a nota inteira. Só para
 * quem edita o vault, já que o histórico é a única ação por ora.
 */
export function NoteMenu({ onOpenHistory }: { onOpenHistory: (opener: HTMLElement) => void }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const id = useId()
  const wrapRef = useRef<HTMLDivElement>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const itemRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!focusOnMount) return
    focusOnMount = false
    btnRef.current?.focus()
  }, [])

  useEffect(() => {
    if (!open) return
    itemRef.current?.focus({ preventScroll: true })
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current?.contains(e.target as Node)) return
      setOpen(false)
      // Depois da ação padrão do mousedown: o clique num controle leva o foco para ele, e só o que
      // cairia no body volta ao botão.
      setTimeout(() => {
        const active = document.activeElement
        if (!active || active === document.body) btnRef.current?.focus({ preventScroll: true })
      }, 0)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  return (
    <div
      ref={wrapRef} className="vault-note-menu"
      onKeyDown={e => {
        if (!open || (e.key !== 'Escape' && e.key !== 'Tab')) return
        // O Tab segue a partir do botão, e não do item que some.
        if (e.key === 'Escape') e.preventDefault()
        e.stopPropagation()
        btnRef.current?.focus({ preventScroll: true })
        setOpen(false)
      }}
    >
      <button
        ref={btnRef} type="button" className="vault-note-menu-btn" title={t('noteMenu.open')} aria-label={t('noteMenu.open')}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        onKeyDown={e => {
          if (open || e.key !== 'ArrowDown') return
          e.preventDefault()
          setOpen(true)
        }}
      >
        <MenuIcon name="more" />
      </button>
      {open && (
        <div id={id} role="menu" aria-label={t('noteMenu.open')} className="vault-note-menu-list">
          <button
            ref={itemRef} type="button" role="menuitem" tabIndex={-1} className="vault-note-menu-item"
            onClick={() => {
              setOpen(false)
              // O item some com o menu: quem recebe o foco de volta, quando a janela fecha, é o botão.
              onOpenHistory(btnRef.current!)
            }}
          >
            <MenuIcon name="history" />
            {t('history.open')}
          </button>
        </div>
      )}
    </div>
  )
}
