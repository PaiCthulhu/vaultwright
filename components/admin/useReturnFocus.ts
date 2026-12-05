'use client'

import { useEffect, useState, type RefObject } from 'react'

function focusedElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const el = document.activeElement
  return el instanceof HTMLElement && el !== document.body ? el : null
}

/**
 * Devolve o foco a quem abriu quando o elemento de `ref` (um painel, um modal) sai da tela.
 *
 * Guarda o último elemento de fora dele que teve o foco: o que o tinha quando ele apareceu (lido
 * no render, antes de um `autoFocus` de dentro levar o foco) e, depois, cada `focusin` fora dele.
 * Ao desmontar, se o foco caiu no body (o controle que o tinha saiu junto), volta para esse
 * elemento; se ele também saiu da tela (a linha de um item apagado), vai ao primeiro botão ligado
 * do `main` em volta. Se o foco já está noutro lugar, fica onde está. Se o elemento continua no
 * DOM (a desmontagem simulada do StrictMode, no dev), não faz nada.
 */
export function useReturnFocus(ref: RefObject<HTMLElement | null>): void {
  const [opener] = useState(focusedElement)
  useEffect(() => {
    const self = ref.current
    const scope = self?.closest('main') ?? null
    let last = opener
    const onFocusIn = (e: FocusEvent) => {
      const el = e.target
      if (el instanceof HTMLElement && !ref.current?.contains(el)) last = el
    }
    document.addEventListener('focusin', onFocusIn)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
      // Depois de o React tirar o elemento do DOM.
      queueMicrotask(() => {
        if (self?.isConnected || focusedElement()) return
        const back = last?.isConnected ? last : scope?.querySelector<HTMLElement>('button:not(:disabled)')
        back?.focus()
      })
    }
  }, [ref, opener])
}
