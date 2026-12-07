'use client'

// A camada da edição de uma opção, por cima da lista onde a opção está (o menu da propriedade, ou
// o seletor de valor de uma nota), ancorada na linha dela. Quem usa a desenha fora da lista que
// rola, para ela não ser cortada pela altura máxima da lista, e dentro do mesmo invólucro que
// confere o foco que sai e o clique fora (por `contains`), para o foco nela não fechar a lista.
// A posição é absoluta no contêiner posicionado (`container`) e sai dos retângulos da linha, do
// contêiner e da parte visível dele na tela (a janela cortada pelo painel que rola): refeita a cada
// render (e de novo no quadro seguinte), no scroll, no resize e quando a camada muda de tamanho. A
// camada nunca começa acima do topo visível; sem espaço para ela inteira, a altura é limitada e ela
// rola por dentro. A linha que sai de vista fecha a camada; Esc e o clique fora dela (que não caia
// na linha de uma opção nem na barra de rolagem de uma lista) também. A posição mexe só no DOM
// (estilo e classe), sem estado: o React não a reescreve.

import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import { topInset } from '@/lib/menu-dom'

/** Distância entre a linha e a camada. */
const GAP = 2
/** Folga entre a camada e a borda da parte visível (a mesma dos menus). */
const MARGIN = 8
/**
 * A menor altura (em rem) que vale limitar: com menos espaço que isso nos dois lados, a camada abre
 * embaixo, inteira, e o painel rola até ela.
 */
const MIN_HEIGHT_REM = 12

export type OptionPopoverClose = 'escape' | 'outside'

const clips = (s: CSSStyleDeclaration, axis: 'x' | 'y') =>
  /auto|scroll|hidden|clip/.test(axis === 'x' ? s.overflowX : s.overflowY)
/** Só o que rola tem barra: o que apenas corta (`hidden`, `clip`), não. */
const scrolls = (s: CSSStyleDeclaration, axis: 'x' | 'y') =>
  /auto|scroll/.test(axis === 'x' ? s.overflowX : s.overflowY)

interface Box { left: number; right: number; top: number; bottom: number }

/**
 * A parte da tela onde a camada pode ficar: a janela (embaixo da barra presa no alto), cortada, em
 * cada eixo, pela área de conteúdo de cada ancestral do contêiner que rola ou corta naquele eixo (o
 * painel de conteúdo). Passar dela para o lado criaria rolagem horizontal; passar para cima deixaria
 * o começo da camada fora de alcance, porque o que transborda para cima não rola.
 */
function visibleBox(container: HTMLElement): Box {
  const box = { left: 0, right: document.documentElement.clientWidth || window.innerWidth, top: topInset(), bottom: window.innerHeight }
  for (let el = container.parentElement; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    const s = getComputedStyle(el)
    const x = clips(s, 'x')
    const y = clips(s, 'y')
    if (!x && !y) continue
    const r = el.getBoundingClientRect()
    if (x) {
      box.left = Math.max(box.left, r.left + el.clientLeft)
      box.right = Math.min(box.right, r.left + el.clientLeft + el.clientWidth)
    }
    if (y) {
      box.top = Math.max(box.top, r.top + el.clientTop)
      box.bottom = Math.min(box.bottom, r.top + el.clientTop + el.clientHeight)
    }
  }
  return box
}

const remPx = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16

/**
 * A linha saiu da área visível da lista que rola (o meio dela passou da borda de um ancestral que
 * corta, entre a linha e o contêiner), ou saiu da página.
 */
function outOfView(anchor: HTMLElement, container: HTMLElement): boolean {
  if (!anchor.isConnected) return true
  const a = anchor.getBoundingClientRect()
  const middle = (a.top + a.bottom) / 2
  for (let el = anchor.parentElement; el && el !== container; el = el.parentElement) {
    if (!clips(getComputedStyle(el), 'y')) continue
    const r = el.getBoundingClientRect()
    if (middle < r.top || middle > r.bottom) return true
  }
  return false
}

/**
 * O mousedown caiu na barra de rolagem de um elemento que rola (arrastá-la não é clicar fora): o
 * ponto passa da área de conteúdo dele, que não inclui a barra.
 */
function onScrollbar(e: MouseEvent, el: Element): boolean {
  if (!(el instanceof HTMLElement)) return false
  const s = getComputedStyle(el)
  if (scrolls(s, 'y') && el.scrollHeight > el.clientHeight && e.offsetX >= el.clientWidth) return true
  return scrolls(s, 'x') && el.scrollWidth > el.clientWidth && e.offsetY >= el.clientHeight
}

/**
 * Põe a camada no lugar, dentro da parte visível (`visibleBox`). A largura é a do CSS, sem passar da
 * largura visível. Embaixo (`below`): logo abaixo da linha, alinhada à esquerda dela e puxada para a
 * esquerda se passaria da borda direita (sem passar da esquerda). Inteira embaixo, se cabe; senão
 * inteira em cima (`is-up`), se cabe; senão no lado com mais espaço, com a altura limitada a ele
 * (`is-scroll`, rolando por dentro: o nome, no alto, continua à mostra); com menos que o mínimo nos
 * dois lados, embaixo e inteira. Ao lado (`right`): à direita da linha, na altura dela, subindo o que
 * passaria do pé, com a altura limitada à parte visível quando nem ela cabe (e, com a parte visível
 * menor que o mínimo, na altura da linha e inteira: o painel rola até o resto); sem espaço à
 * direita, cai para embaixo.
 */
function place(layer: HTMLElement, anchor: HTMLElement, container: HTMLElement, side: 'below' | 'right') {
  const vis = visibleBox(container)
  // Antes de medir, para a largura medida já ser a que fica.
  layer.style.maxWidth = Math.max(0, Math.floor(vis.right - vis.left)) + 'px'
  const a = anchor.getBoundingClientRect()
  const c = container.getBoundingClientRect()
  const box = layer.getBoundingClientRect()
  // A altura inteira, mesmo com a altura já limitada por uma posição anterior (o conteúdo que rola).
  const natural = Math.max(box.height, layer.scrollHeight + layer.offsetHeight - layer.clientHeight)
  const min = MIN_HEIGHT_REM * remPx()
  let left: number
  let top: number
  let up = false
  let limit: number | null = null
  if (side === 'right' && a.right + GAP + box.width <= vis.right) {
    left = a.right + GAP
    const room = vis.bottom - vis.top - 2 * MARGIN
    if (natural <= room) top = Math.max(vis.top + MARGIN, Math.min(a.top, vis.bottom - MARGIN - natural))
    else if (room >= min) {
      top = vis.top + MARGIN
      limit = room
    } else top = Math.max(vis.top + MARGIN, a.top)
  } else {
    const below = vis.bottom - a.bottom - GAP - MARGIN
    const above = a.top - vis.top - GAP - MARGIN
    if (natural > below) {
      if (natural <= above) up = true
      else if (Math.max(below, above) >= min) {
        up = above > below
        limit = up ? above : below
      }
    }
    left = Math.max(vis.left, Math.min(a.left, vis.right - box.width))
    top = up ? a.top - GAP - (limit ?? natural) : a.bottom + GAP
  }
  // A posição absoluta conta da borda interna do contêiner.
  layer.style.left = Math.round(left - c.left - container.clientLeft) + 'px'
  layer.style.top = Math.round(top - c.top - container.clientTop) + 'px'
  layer.style.maxHeight = limit === null ? '' : Math.floor(limit) + 'px'
  layer.classList.toggle('is-up', up)
  layer.classList.toggle('is-scroll', limit !== null)
}

export function OptionPopover({ anchor, container, side, label, onClose, children }: {
  /** A linha da opção (o botão dela, com `data-option-anchor`). */
  anchor: HTMLElement | null
  /** O ancestral posicionado onde a camada é desenhada (o bloco de contenção dela). */
  container: HTMLElement | null
  /** O menu da propriedade abre embaixo; o seletor de valor, ao lado (cai para embaixo sem espaço). */
  side: 'below' | 'right'
  /** O nome acessível da camada (`role="dialog"`). */
  label: string
  /** Esc, ou o clique fora (e a linha que sai de vista). */
  onClose: (reason: OptionPopoverClose) => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const closeRef = useRef(onClose)
  useEffect(() => {
    closeRef.current = onClose
  })

  // A cada render (a lista mudou embaixo dela, outra opção abriu), antes de pintar. E de novo no
  // quadro seguinte: a lista em volta se ajusta à janela no efeito dela, que roda depois deste no
  // mesmo commit (o menu que passa a abrir para cima, ou fica mais baixo), e a linha muda de lugar.
  useLayoutEffect(() => {
    const layer = ref.current
    if (!layer || !anchor || !container) return
    place(layer, anchor, container, side)
    const frame = requestAnimationFrame(() => {
      if (anchor.isConnected) place(layer, anchor, container, side)
    })
    return () => cancelAnimationFrame(frame)
  })

  // A lista (ou a página) rolou, a janela mudou, a camada mudou de tamanho (o seletor da cor
  // personalizada, a confirmação): de novo no lugar, ou fecha, com a linha fora de vista.
  useEffect(() => {
    const layer = ref.current
    if (!layer || !anchor || !container) return
    const update = () => {
      if (outOfView(anchor, container)) closeRef.current('outside')
      else place(layer, anchor, container, side)
    }
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && layer.contains(e.target)) return
      update()
    }
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', update)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => place(layer, anchor, container, side))
    observer?.observe(layer)
    return () => {
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', update)
      observer?.disconnect()
    }
  }, [anchor, container, side])

  // O clique fora fecha; na linha de uma opção, não: quem usa decide (abrir outra, fechar esta). Nem
  // na barra de rolagem da lista, que cai no elemento que rola.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : e.target instanceof Node ? e.target.parentElement : null
      if (target && (ref.current?.contains(target) || target.closest('[data-option-anchor]'))) return
      if (target && e.target === target && onScrollbar(e, target)) return
      closeRef.current('outside')
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [])

  if (!anchor || !container) return null
  return (
    <div
      ref={ref}
      className="vault-prop-optedit"
      role="dialog"
      aria-label={label}
      onKeyDown={e => {
        // Esc fecha só a camada: a lista em volta continua aberta.
        if (e.key !== 'Escape' || e.defaultPrevented) return
        e.preventDefault()
        e.stopPropagation()
        onClose('escape')
      }}
    >
      {children}
    </div>
  )
}
