'use client'

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'

// Enquanto um painel do admin tem pedido em andamento (salvar, regerar build, excluir), sair da
// página pergunta dentro do painel, nunca com o `confirm()` do navegador: o `beforeunload` cobre a
// aba, e o clique em link (ou em botão com `data-leaves-page`, como o logout) é segurado até o
// "Sair mesmo assim".

export type PendingKind = 'save' | 'rebuild' | 'delete'

/**
 * Enquanto `pending` não é null, segura a saída da página. `ask(leave)` abre a pergunta e guarda
 * `leave`, que roda no "Sair mesmo assim"; `stay` (Ficar, Esc) fecha e devolve o foco a quem abriu,
 * se ele caiu no body. Se `pending` volta a null com a pergunta aberta, ela fecha, com a mesma
 * devolução de foco. Sem pendência nenhum listener fica no `document` nem no `window`. As funções
 * são estáveis.
 */
export function useLeaveGuard(pending: PendingKind | null) {
  const [open, setOpen] = useState(false)
  const active = pending !== null
  // A pergunta não sobrevive ao pedido: fecha durante o render, como o `useDeleteConfirm` faz.
  if (!active && open) setOpen(false)
  const asking = active && open

  const leaveRef = useRef<(() => void) | null>(null)
  const openerRef = useRef<Element | null>(null)
  // O elemento cujo clique foi repetido: passa pelo listener sem ser segurado.
  const passRef = useRef<Element | null>(null)

  // Depois do "Sair mesmo assim" a página pode ir embora sem o aviso do navegador: o admin já
  // respondeu. Volta ao normal quando `pending` muda.
  const leavingRef = useRef(false)

  // `opener` é quem recebe o foco de volta: o elemento que o chamador passa (o Safari e o Firefox
  // do macOS não focam link nem botão no clique) ou, sem ele, o foco de agora, se não for o body.
  // Com a pergunta já aberta, só a ação muda: o opener de antes fica, e o foco de agora, que pode
  // ser um botão da própria pergunta, nunca vira opener.
  const ask = useCallback((leave: () => void, opener?: HTMLElement | null) => {
    const current = openerRef.current
    if (leaveRef.current === null || !current?.isConnected) {
      const now = document.activeElement
      const outside = now && now !== document.body && !now.closest('[role="alertdialog"]')
      openerRef.current = opener ?? (outside ? now : null)
    }
    leaveRef.current = leave
    setOpen(true)
  }, [])
  const stay = useCallback(() => {
    leaveRef.current = null
    setOpen(false)
  }, [])
  const leave = useCallback(() => {
    const action = leaveRef.current
    leaveRef.current = null
    leavingRef.current = true
    setOpen(false)
    action?.()
  }, [])

  // Ao fechar, por qualquer caminho, o foco que caiu no body volta a quem abriu. A limpeza roda
  // depois que a pergunta saiu do DOM.
  useEffect(() => {
    if (!asking) return
    return () => {
      const now = document.activeElement
      if (now && now !== document.body) return
      const opener = openerRef.current
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
  }, [asking])

  useEffect(() => {
    leavingRef.current = false
    if (pending === null) leaveRef.current = null
  }, [pending])

  useEffect(() => {
    if (!active) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (leavingRef.current) return
      e.preventDefault()
      e.returnValue = ''
    }
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0) return
      if (e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return
      if (!(e.target instanceof Element)) return
      const el = e.target.closest('a[href], [data-leaves-page]')
      if (!el) return
      if (passRef.current === el) {
        passRef.current = null
        return
      }
      if (el instanceof HTMLAnchorElement) {
        if (el.target !== '' && el.target !== '_self') return
        if (el.hasAttribute('download')) return
        // Link para a página em que já está (ou só para um hash dela): o Next não sai, então não há o
        // que perguntar, e um "Sair mesmo assim" sem efeito deixaria o `beforeunload` desligado.
        const to = new URL(el.href, location.href)
        if (to.origin === location.origin && to.pathname === location.pathname && to.search === location.search) return
      }
      e.preventDefault()
      e.stopPropagation()
      ask(() => {
        passRef.current = el
        if (el instanceof HTMLElement) el.click()
        // Se o clique repetido nem chegou ao listener, não fica um passe esquecido.
        passRef.current = null
      }, el instanceof HTMLElement ? el : null)
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    document.addEventListener('click', onClick, true)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      document.removeEventListener('click', onClick, true)
    }
  }, [active, ask])

  return { asking, ask, stay, leave }
}

/**
 * O que um painel com pedido em andamento precisa além do guarda. Avisa a página enquanto `busy`
 * (ela trava a troca de item; terminar e desmontar ocupado desligam igual), e devolve a ref `left`:
 * true depois que o painel saiu, quando a resposta do pedido não mexe mais nele nem fecha o de outro
 * item, só recarrega a lista. A ref liga no efeito, e não no `useRef(false)`, para sobreviver ao
 * StrictMode, que desmonta e remonta o efeito. O aviso é em layout effect: o pai desliga a trava no
 * mesmo commit em que o pedido termina, sem uma tela com o painel livre e a tabela ainda travada.
 */
export function usePanelRequest(busy: boolean, onBusyChange?: (busy: boolean) => void) {
  const left = useRef(false)
  useEffect(() => {
    left.current = false
    return () => {
      left.current = true
    }
  }, [])
  useLayoutEffect(() => {
    if (!busy) return
    onBusyChange?.(true)
    return () => onBusyChange?.(false)
  }, [busy, onBusyChange])
  return left
}

interface ConfirmProps {
  kind: PendingKind
  onLeave: () => void
  onStay: () => void
}

/**
 * A pergunta e os botões, no lugar do rodapé do painel (mesmo layout do `DeleteConfirm`). O foco
 * vai ao Ficar, a opção que não perde nada; Esc fecha como Ficar.
 */
export function LeaveConfirm({ kind, onLeave, onStay }: ConfirmProps) {
  const { t } = useI18n()
  const questionId = useId()
  return (
    <div
      role="alertdialog"
      aria-labelledby={questionId}
      className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5 md:flex-nowrap"
      onKeyDown={(e) => {
        if (e.key === 'Escape') onStay()
      }}
    >
      <p id={questionId} className="text-[0.88rem] text-[var(--text)] wrap-anywhere md:wrap-normal">
        {t(`admin.leave.question.${kind}`)}
      </p>
      <div className="ml-auto flex flex-shrink-0 gap-2.5">
        <button
          type="button"
          onClick={onLeave}
          className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-4 py-1.5 text-[0.88rem] text-[var(--text-muted)] transition hover:bg-[var(--accent-bg)]"
        >
          {t('admin.leave.leave')}
        </button>
        <button
          type="button"
          onClick={onStay}
          autoFocus
          className="rounded-md bg-[var(--accent-strong)] px-4 py-1.5 text-[0.88rem] font-semibold text-[var(--on-accent)] transition hover:brightness-110"
        >
          {t('admin.leave.stay')}
        </button>
      </div>
    </div>
  )
}

/** O aviso do rodapé durante o pedido. O de excluir não tem: o "Excluindo…" da confirmação já avisa. */
export function PendingNotice({ kind }: { kind: PendingKind }) {
  const { t } = useI18n()
  if (kind === 'delete') return null
  return (
    <span role="status" className="text-sm text-[var(--text-muted)] wrap-anywhere md:wrap-normal">
      {t(`admin.pending.${kind}`)}
    </span>
  )
}
