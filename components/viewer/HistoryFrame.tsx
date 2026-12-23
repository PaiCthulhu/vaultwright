'use client'

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { FRAME_SANDBOX, frameSource, syncFrame } from '@/lib/history-html'

function toTop(el: HTMLElement): void {
  el.scrollTop = 0
}

/**
 * O documento à parte em que uma versão aparece (ver lib/history-html.ts). O React desenha `children`
 * dentro dele por um portal. O quadro fica montado de uma versão para outra: criar um novo a cada
 * troca piscaria. Sem `children` ele se esconde; enquanto o documento carrega, aparece `loading`.
 */
export function HistoryFrame({ title, contentKey, single, loading, children }: {
  title: string
  /** Mudou = outro conteúdo: volta ao começo. */
  contentKey: string
  /** A única metade da janela. */
  single: boolean
  loading: ReactNode
  children: ReactNode
}) {
  const ref = useRef<HTMLIFrameElement>(null)
  const [source] = useState(() => frameSource(document, window.location.origin))
  const [body, setBody] = useState<HTMLElement | null>(null)

  const shown = Boolean(children)

  // Antes de pintar: sem a classe, o conteúdo apareceria um instante sem as regras do quadro.
  useLayoutEffect(() => {
    if (!body) return
    const sync = () => syncFrame(document, body.ownerDocument, single)
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, { attributeFilter: ['class', 'style', 'lang'] })
    observer.observe(document.body, { attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [body, single])

  // Só com o quadro à mostra: escondido, o Chrome ignora a rolagem e depois devolve a de antes.
  useLayoutEffect(() => {
    if (body && shown) toTop(body)
  }, [body, shown, contentKey])

  useEffect(() => {
    if (!body) return
    const own = body.ownerDocument.documentElement
    // As teclas de um quadro não chegam à página: o Esc vai para a janela por aqui.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      ref.current?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    }
    own.addEventListener('keydown', onKey, true)
    return () => own.removeEventListener('keydown', onKey, true)
  }, [body])

  return (
    <div className="vault-history-pane">
      {shown && !body ? loading : null}
      <iframe
        ref={ref} title={title} sandbox={FRAME_SANDBOX} srcDoc={source} hidden={!shown || !body}
        onLoad={e => setBody(e.currentTarget.contentDocument?.body ?? null)}
      />
      {body && createPortal(children, body)}
    </div>
  )
}
