// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup, fireEvent, act } from '@testing-library/react'
import { OPTION_ID_PREFIX, dropMark, useDragReorder } from '@/components/viewer/useDragReorder'

// Uma lista de linhas de 20px de altura (a linha i ocupa de 20i a 20i+20), cada uma com a sua alça.
const IDS = ['a', 'b', 'c', 'd']
let state: { dragging: string | null; over: number | null } = { dragging: null, over: null }

function List({ ids, onMove }: { ids: string[]; onMove: (from: number, to: number) => void }) {
  const r = useDragReorder(ids, onMove)
  React.useEffect(() => {
    state = { dragging: r.dragging, over: r.over }
  })
  return React.createElement('div', { 'data-reorder-list': '' }, ids.map(id =>
    React.createElement('div', { key: id, 'data-reorder-id': id },
      React.createElement('button', { type: 'button', 'aria-label': id, ...r.handleProps(id) }, id))))
}

function setup(ids = IDS) {
  const onMove = vi.fn()
  const view = render(React.createElement(List, { ids, onMove }))
  view.container.querySelectorAll<HTMLElement>('[data-reorder-id]').forEach((el, i) => {
    el.getBoundingClientRect = () => ({ top: i * 20, bottom: i * 20 + 20, height: 20, left: 0, right: 100, width: 100, x: 0, y: i * 20, toJSON: () => ({}) })
  })
  const handle = (id: string) => view.getByRole('button', { name: id })
  return { onMove, handle, view }
}

const down = (el: HTMLElement, y: number, extra: Record<string, unknown> = {}) =>
  fireEvent.pointerDown(el, { pointerId: 1, button: 0, pointerType: 'mouse', clientX: 10, clientY: y, ...extra })
const move = (el: HTMLElement, y: number) => fireEvent.pointerMove(el, { pointerId: 1, clientX: 10, clientY: y })
const up = (el: HTMLElement, y: number) => fireEvent.pointerUp(el, { pointerId: 1, clientX: 10, clientY: y })

afterEach(() => {
  cleanup()
  state = { dragging: null, over: null }
})

describe('arrasto por ponteiro', () => {
  it('arrastar "a" para além do meio de "c" move de 0 para 2, uma vez, ao soltar', () => {
    const { onMove, handle } = setup()
    down(handle('a'), 10)
    move(handle('a'), 20)
    expect(state.dragging).toBe('a')
    move(handle('a'), 55) // passou do meio de b (30) e de c (50)
    expect(state.over).toBe(2)
    expect(onMove).not.toHaveBeenCalled()
    up(handle('a'), 55)
    expect(onMove).toHaveBeenCalledTimes(1)
    expect(onMove).toHaveBeenCalledWith(0, 2)
    expect(state).toEqual({ dragging: null, over: null })
  })

  it('para cima: "d" acima do meio de "b" vai para 1', () => {
    const { onMove, handle } = setup()
    down(handle('d'), 70)
    move(handle('d'), 25)
    up(handle('d'), 25)
    expect(onMove).toHaveBeenCalledWith(3, 1)
  })

  it('toque funciona igual ao mouse', () => {
    const { onMove, handle } = setup()
    down(handle('a'), 10, { pointerType: 'touch' })
    move(handle('a'), 75)
    up(handle('a'), 75)
    expect(onMove).toHaveBeenCalledWith(0, 3)
  })

  it('movimento abaixo do limiar não começa o arrasto; soltar no lugar não move', () => {
    const { onMove, handle } = setup()
    down(handle('b'), 30)
    move(handle('b'), 32)
    expect(state.dragging).toBeNull()
    up(handle('b'), 32)
    down(handle('b'), 30)
    move(handle('b'), 36)
    expect(state.dragging).toBe('b')
    up(handle('b'), 36)
    expect(onMove).not.toHaveBeenCalled()
  })

  it('pointercancel cancela sem mover', () => {
    const { onMove, handle } = setup()
    down(handle('a'), 10)
    move(handle('a'), 75)
    fireEvent.pointerCancel(handle('a'), { pointerId: 1 })
    expect(state.dragging).toBeNull()
    up(handle('a'), 75)
    expect(onMove).not.toHaveBeenCalled()
  })

  it('Esc durante o arrasto cancela', () => {
    const { onMove, handle } = setup()
    down(handle('a'), 10)
    move(handle('a'), 75)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(state.dragging).toBeNull()
    up(handle('a'), 75)
    expect(onMove).not.toHaveBeenCalled()
  })

  it('botão direito do mouse não arrasta', () => {
    const { onMove, handle } = setup()
    down(handle('a'), 10, { button: 2 })
    move(handle('a'), 75)
    up(handle('a'), 75)
    expect(state.dragging).toBeNull()
    expect(onMove).not.toHaveBeenCalled()
  })

  it('a linha arrastada sumiu da lista (refresh): o arrasto acaba sem mover', () => {
    const onMove = vi.fn()
    const view = render(React.createElement(List, { ids: IDS, onMove }))
    const h = () => view.getByRole('button', { name: 'a' })
    down(h(), 10)
    move(h(), 20)
    expect(state.dragging).toBe('a')
    view.rerender(React.createElement(List, { ids: ['b', 'c', 'd'], onMove }))
    expect(state.dragging).toBeNull()
    expect(onMove).not.toHaveBeenCalled()
  })
})

describe('teclado na alça', () => {
  it('ArrowDown pega e desce; o fim da lista segura; Enter solta e move uma vez', () => {
    const { onMove, handle } = setup()
    fireEvent.keyDown(handle('b'), { key: 'ArrowDown' })
    expect(state).toEqual({ dragging: 'b', over: 2 })
    fireEvent.keyDown(handle('b'), { key: 'ArrowDown' })
    fireEvent.keyDown(handle('b'), { key: 'ArrowDown' })
    expect(state.over).toBe(3)
    expect(onMove).not.toHaveBeenCalled()
    fireEvent.keyDown(handle('b'), { key: 'Enter' })
    expect(onMove).toHaveBeenCalledTimes(1)
    expect(onMove).toHaveBeenCalledWith(1, 3)
    expect(state.dragging).toBeNull()
  })

  it('Espaço pega sem mover; ArrowUp no topo segura; Espaço solta', () => {
    const { onMove, handle } = setup()
    fireEvent.keyDown(handle('b'), { key: ' ' })
    expect(state).toEqual({ dragging: 'b', over: 1 })
    fireEvent.keyDown(handle('b'), { key: 'ArrowUp' })
    fireEvent.keyDown(handle('b'), { key: 'ArrowUp' })
    expect(state.over).toBe(0)
    fireEvent.keyDown(handle('b'), { key: ' ' })
    expect(onMove).toHaveBeenCalledWith(1, 0)
  })

  it('soltar no lugar de origem não move', () => {
    const { onMove, handle } = setup()
    fireEvent.keyDown(handle('b'), { key: 'Enter' })
    fireEvent.keyDown(handle('b'), { key: 'Enter' })
    expect(onMove).not.toHaveBeenCalled()
  })

  it('Esc cancela, e o Esc não vaza para fora', () => {
    const { onMove, handle } = setup()
    const outside = vi.fn()
    fireEvent.keyDown(handle('a'), { key: 'ArrowDown' })
    document.addEventListener('keydown', outside)
    fireEvent.keyDown(handle('a'), { key: 'Escape' })
    document.removeEventListener('keydown', outside)
    expect(state.dragging).toBeNull()
    expect(outside).not.toHaveBeenCalled()
    expect(onMove).not.toHaveBeenCalled()
  })

  it('perder o foco cancela sem mover', () => {
    const { onMove, handle } = setup()
    fireEvent.keyDown(handle('a'), { key: 'ArrowDown' })
    act(() => { fireEvent.blur(handle('a')) })
    expect(state.dragging).toBeNull()
    expect(onMove).not.toHaveBeenCalled()
  })

  it('outras teclas não fazem nada', () => {
    const { handle } = setup()
    fireEvent.keyDown(handle('a'), { key: 'Tab' })
    fireEvent.keyDown(handle('a'), { key: 'x' })
    expect(state.dragging).toBeNull()
  })
})

describe('dropMark', () => {
  const marks = (reorder: { dragging: string | null; over: number | null }) => IDS.map(id => dropMark(reorder, IDS, id))

  it('sem arrasto, nenhuma marca', () => {
    expect(marks({ dragging: null, over: null })).toEqual(['', '', '', ''])
  })

  it('o arrastado, e a barra depois do item da posição quando desce', () => {
    expect(marks({ dragging: 'a', over: 2 })).toEqual([' is-drag-source', '', ' is-drop-after', ''])
  })

  it('a barra antes do item da posição quando sobe', () => {
    expect(marks({ dragging: 'd', over: 1 })).toEqual(['', ' is-drop-before', '', ' is-drag-source'])
  })

  it('na posição de origem, só o arrastado', () => {
    expect(marks({ dragging: 'b', over: 1 })).toEqual(['', ' is-drag-source', '', ''])
  })
})

describe('OPTION_ID_PREFIX', () => {
  it('separa o id de uma opção da chave de mesmo nome que o bloco reordena', () => {
    expect(OPTION_ID_PREFIX + 'status').not.toBe('status')
    expect(OPTION_ID_PREFIX).toBe('option:')
  })
})
