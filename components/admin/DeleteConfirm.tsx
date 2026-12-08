'use client'

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'

// O Excluir dos painéis do admin pergunta dentro do painel, nunca com o `confirm()` do navegador,
// no padrão da faixa de comentários: a confirmação toma o lugar dos botões do rodapé e o foco nunca
// cai no body.

/**
 * Abre e fecha a confirmação. Fechar sem excluir (Cancelar, Esc) devolve o foco ao Excluir, que
 * volta à tela com o rodapé (`openerRef` vai nele); se o foco já estiver noutro lugar, fica onde
 * está. `item` é o item que o painel mostra: quando ele troca, a confirmação fecha sem mexer no
 * foco. As funções são estáveis.
 */
export function useDeleteConfirm(item: unknown) {
  const [confirming, setConfirming] = useState(false)
  const [shown, setShown] = useState(item)
  if (shown !== item) {
    setShown(item)
    setConfirming(false)
  }
  const openerRef = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)

  useEffect(() => {
    if (confirming || !refocus.current) return
    refocus.current = false
    const now = document.activeElement
    if (now && now !== document.body) return
    openerRef.current?.focus()
  }, [confirming])

  const open = useCallback(() => setConfirming(true), [])
  const close = useCallback(() => {
    refocus.current = true
    setConfirming(false)
  }, [])
  return { confirming, openerRef, open, close }
}

interface Props {
  question: string
  // O rótulo do botão que exclui: o mesmo do Excluir do rodapé.
  confirmLabel: string
  error: string | null
  busy: boolean
  onConfirm: () => void
  onCancel: () => void
}

/**
 * A pergunta, a mensagem de erro e os botões de excluir e cancelar. Ao abrir, o foco vai ao
 * Cancelar (o rodapé, que tinha o Excluir, saiu da tela). Esc fecha, menos durante o pedido. Uma
 * falha deixa a confirmação na tela: o Excluir ficou desligado durante o pedido e o navegador tirou
 * o foco dele, então o foco volta a ele, onde o Esc ainda fecha; com o foco noutro lugar, fica onde
 * está.
 */
export function DeleteConfirm({ question, confirmLabel, error, busy, onConfirm, onCancel }: Props) {
  const { t } = useI18n()
  const questionId = useId()
  const confirmRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (busy || error === null) return
    const now = document.activeElement
    if (now && now !== document.body) return
    confirmRef.current?.focus()
  }, [busy, error])

  return (
    <div
      role="alertdialog"
      aria-labelledby={questionId}
      className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5 md:flex-nowrap"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy) onCancel()
      }}
    >
      <p id={questionId} className="text-[0.88rem] text-[var(--text)] wrap-anywhere md:wrap-normal">
        {question}
      </p>
      {error && (
        <span role="alert" className="text-sm admin-error-text wrap-anywhere md:wrap-normal">
          {error}
        </span>
      )}
      <div className="ml-auto flex flex-shrink-0 gap-2.5">
        <button
          ref={confirmRef}
          type="button"
          onClick={onConfirm}
          disabled={busy}
          className="rounded-md border border-red-500/20 bg-red-500/15 px-4 py-1.5 text-[0.88rem] admin-danger-text transition hover:bg-red-500/25 disabled:opacity-60"
        >
          {busy ? t('common.deleting') : confirmLabel}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          autoFocus
          className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-4 py-1.5 text-[0.88rem] text-[var(--text-muted)] transition hover:bg-[var(--accent-bg)] disabled:opacity-60"
        >
          {t('common.cancel')}
        </button>
      </div>
    </div>
  )
}
