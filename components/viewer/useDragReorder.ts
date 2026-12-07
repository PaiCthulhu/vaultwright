'use client'

// Reordenar uma lista pela alça de cada item, com ponteiro (mouse, toque, caneta) e com teclado.
// A lista não se move durante o arrasto: o hook só diz qual item está sendo arrastado
// (`dragging`) e a posição em que ele ficaria (`over`), e chama `onMove(from, to)` uma vez, ao
// soltar num lugar diferente do de origem.
//
// O componente marca a lista com `data-reorder-list` e cada item com `data-reorder-id` (o id do
// item); é pela altura desses elementos que o ponteiro acha a posição.
//
// Ponteiro: o arrasto começa depois de `DRAG_THRESHOLD_PX` de movimento (um clique na alça não é
// arrasto); soltar move; `pointercancel`, perder a captura e Esc cancelam.
// Teclado na alça: Espaço ou Enter pegam o item e o soltam; ArrowUp e ArrowDown o pegam (se ainda
// não estava) e mudam a posição, sem passar das pontas; Esc cancela; perder o foco cancela.

import { useCallback, useEffect, useRef, useState, type HTMLAttributes, type KeyboardEvent, type PointerEvent } from 'react'

export const DRAG_THRESHOLD_PX = 4

/**
 * O prefixo dos ids das listas de opções que se reordenam (a do menu da propriedade e a do seletor de
 * valor). Elas ficam dentro de uma linha do bloco de propriedades, que reordena as chaves pelos mesmos
 * atributos: o prefixo separa uma opção da chave de mesmo nome.
 */
export const OPTION_ID_PREFIX = 'option:'

/**
 * A classe de um item durante o arrasto, com o espaço na frente: ` is-drag-source` no arrastado e,
 * no item da posição em que ele entraria, ` is-drop-after` quando ele desce ou ` is-drop-before`
 * quando sobe; `''` nos outros e sem arrasto. `ids` são os mesmos passados ao hook.
 */
export function dropMark(
  reorder: { dragging: string | null; over: number | null }, ids: readonly string[], id: string,
): string {
  if (reorder.dragging === id) return ' is-drag-source'
  if (reorder.dragging === null || reorder.over === null || ids[reorder.over] !== id) return ''
  return reorder.over > ids.indexOf(reorder.dragging) ? ' is-drop-after' : ' is-drop-before'
}

interface Gesture {
  id: string
  from: number
  mode: 'pointer' | 'keyboard'
  pointerId?: number
  startX: number
  startY: number
  started: boolean
  list: Element | null
}

type Mode = 'pointer' | 'keyboard'

export function useDragReorder(
  ids: string[], onMove: (from: number, to: number) => void,
): { handleProps: (id: string) => HTMLAttributes<HTMLElement>; dragging: string | null; over: number | null } {
  const [drag, setDrag] = useState<{ id: string; mode: Mode } | null>(null)
  const [over, setOverState] = useState<number | null>(null)
  const gesture = useRef<Gesture | null>(null)
  const overRef = useRef<number | null>(null)
  const idsRef = useRef(ids)
  const moveRef = useRef(onMove)
  useEffect(() => {
    idsRef.current = ids
    moveRef.current = onMove
  })

  // O item arrastado saiu da lista (um refresh): o arrasto acaba sem mover. O gesto que ficou na
  // ref não vale mais (`alive`), e o próximo evento dele só o descarta.
  if (drag !== null && !ids.includes(drag.id)) {
    setDrag(null)
    setOverState(null)
  }
  const alive = (g: Gesture | null): g is Gesture => g !== null && idsRef.current.includes(g.id)

  const setOver = (n: number | null) => {
    overRef.current = n
    setOverState(n)
  }

  const reset = useCallback(() => {
    gesture.current = null
    overRef.current = null
    setDrag(null)
    setOverState(null)
  }, [])

  // Solta: move de onde o item está agora para a posição mostrada, quando são diferentes.
  const drop = useCallback(() => {
    const g = gesture.current
    const to = overRef.current
    reset()
    if (!g || !g.started || to === null) return
    const from = idsRef.current.indexOf(g.id)
    if (from >= 0 && to !== from) moveRef.current(from, Math.min(to, idsRef.current.length - 1))
  }, [reset])

  // Esc cancela o arrasto por ponteiro (o do teclado trata o Esc na alça).
  const pointerDragging = drag?.mode === 'pointer'
  useEffect(() => {
    if (!pointerDragging) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      reset()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [pointerDragging, reset])

  // A posição em que o item ficaria com o ponteiro em `y`: quantos dos outros itens têm o meio
  // acima dele.
  function targetAt(g: Gesture, y: number): number {
    if (!g.list) return g.from
    let to = 0
    for (const el of Array.from(g.list.querySelectorAll('[data-reorder-id]'))) {
      const id = el.getAttribute('data-reorder-id')
      if (id === null || id === g.id || !idsRef.current.includes(id)) continue
      const r = el.getBoundingClientRect()
      if (r.top + r.height / 2 < y) to++
    }
    return to
  }

  function start(g: Gesture, at: number) {
    g.started = true
    gesture.current = g
    setDrag({ id: g.id, mode: g.mode })
    setOver(at)
  }

  const handleProps = (id: string): HTMLAttributes<HTMLElement> => ({
    onPointerDown(e: PointerEvent<HTMLElement>) {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      const from = idsRef.current.indexOf(id)
      if (from < 0) return
      e.preventDefault()
      e.currentTarget.setPointerCapture?.(e.pointerId)
      gesture.current = {
        id, from, mode: 'pointer', pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, started: false,
        list: e.currentTarget.closest('[data-reorder-list]'),
      }
    },
    onPointerMove(e: PointerEvent<HTMLElement>) {
      const g = gesture.current
      if (!g || g.mode !== 'pointer' || g.pointerId !== e.pointerId) return
      if (!alive(g)) return reset()
      if (!g.started) {
        if (Math.hypot(e.clientX - g.startX, e.clientY - g.startY) < DRAG_THRESHOLD_PX) return
        start(g, g.from)
      }
      const to = targetAt(g, e.clientY)
      if (to !== overRef.current) setOver(to)
    },
    onPointerUp(e: PointerEvent<HTMLElement>) {
      const g = gesture.current
      if (!g || g.mode !== 'pointer' || g.pointerId !== e.pointerId) return
      e.currentTarget.releasePointerCapture?.(e.pointerId)
      drop()
    },
    onPointerCancel(e: PointerEvent<HTMLElement>) {
      const g = gesture.current
      if (g?.mode === 'pointer' && g.pointerId === e.pointerId) reset()
    },
    onLostPointerCapture(e: PointerEvent<HTMLElement>) {
      const g = gesture.current
      if (g?.mode === 'pointer' && g.pointerId === e.pointerId) reset()
    },
    onKeyDown(e: KeyboardEvent<HTMLElement>) {
      const g = gesture.current
      const mine = g?.mode === 'keyboard' && g.id === id && alive(g) ? g : null
      const last = idsRef.current.length - 1
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const from = idsRef.current.indexOf(id)
        if (from < 0) return
        e.preventDefault()
        const at = mine ? overRef.current ?? from : from
        const to = Math.min(last, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)))
        if (mine) setOver(to)
        else start({ id, from, mode: 'keyboard', startX: 0, startY: 0, started: false, list: null }, to)
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        if (mine) {
          drop()
          return
        }
        const from = idsRef.current.indexOf(id)
        if (from >= 0) start({ id, from, mode: 'keyboard', startX: 0, startY: 0, started: false, list: null }, from)
      } else if (e.key === 'Escape' && mine) {
        e.preventDefault()
        e.stopPropagation()
        e.nativeEvent.stopImmediatePropagation()
        reset()
      }
    },
    onBlur() {
      if (gesture.current?.mode === 'keyboard' && gesture.current.id === id) reset()
    },
  })

  const lost = drag !== null && !ids.includes(drag.id)
  return { handleProps, dragging: lost || drag === null ? null : drag.id, over: lost ? null : over }
}
