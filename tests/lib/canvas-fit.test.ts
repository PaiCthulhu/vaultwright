// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CANVAS_MIN_SCALE, canvasLayout, fitCanvases } from '../../lib/canvas-fit'

describe('canvasLayout', () => {
  it('keeps the board at its design size when the panel is wider', () => {
    expect(canvasLayout(2000, 1548)).toEqual({ layout: 'board', zoom: 1 })
  })

  it('scales the board down to the panel while the scale stays at the minimum or above', () => {
    expect(canvasLayout(1500, 2000)).toEqual({ layout: 'board', zoom: 0.75 })
    expect(canvasLayout(1200, 2000)).toEqual({ layout: 'board', zoom: 0.6 })
    expect(CANVAS_MIN_SCALE).toBe(0.6)
  })

  it('turns into the stacked list below the minimum scale', () => {
    expect(canvasLayout(1199, 2000)).toEqual({ layout: 'stack' })
    expect(canvasLayout(375, 1548)).toEqual({ layout: 'stack' })
  })

  it('stacks when the design width is unknown or the panel has no width', () => {
    expect(canvasLayout(1000, NaN)).toEqual({ layout: 'stack' })
    expect(canvasLayout(1000, 0)).toEqual({ layout: 'stack' })
    expect(canvasLayout(0, 1548)).toEqual({ layout: 'stack' })
  })
})

describe('fitCanvases', () => {
  let observers: { callback: () => void; observed: Element[]; disconnected: boolean }[]
  let frames: (() => void)[]

  beforeEach(() => {
    observers = []
    frames = []
    vi.stubGlobal('ResizeObserver', class {
      entry: { callback: () => void; observed: Element[]; disconnected: boolean }
      constructor(callback: () => void) {
        this.entry = { callback, observed: [], disconnected: false }
        observers.push(this.entry)
      }
      observe(el: Element) { this.entry.observed.push(el) }
      disconnect() { this.entry.disconnected = true }
    })
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.push(cb); return frames.length })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames[id - 1] = () => {} })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  // The article that holds the canvas, with a content width the test controls (jsdom has no layout).
  function mount(designWidth: string | null, panel: { width: number; padding?: number }) {
    const article = document.createElement('article')
    const pad = panel.padding ?? 0
    article.style.paddingLeft = `${pad}px`
    article.style.paddingRight = `${pad}px`
    Object.defineProperty(article, 'clientWidth', { configurable: true, get: () => panel.width + 2 * pad })
    const canvas = document.createElement('div')
    canvas.className = 'vault-canvas'
    if (designWidth !== null) canvas.setAttribute('data-width', designWidth)
    canvas.setAttribute('style', 'aspect-ratio: 2000 / 1000;')
    article.appendChild(canvas)
    document.body.appendChild(article)
    return { article, canvas }
  }

  it('sets the board at its design width, zoomed to the content width of its container', () => {
    const { canvas } = mount('2000', { width: 1500, padding: 40 })
    fitCanvases(document.body)
    expect(canvas.getAttribute('data-layout')).toBe('board')
    expect(canvas.style.width).toBe('2000px')
    expect(canvas.style.getPropertyValue('zoom')).toBe('0.75')
  })

  it('stacks the canvas below the minimum scale, without width or zoom', () => {
    const { canvas } = mount('2000', { width: 800 })
    fitCanvases(document.body)
    expect(canvas.getAttribute('data-layout')).toBe('stack')
    expect(canvas.style.width).toBe('')
    expect(canvas.style.getPropertyValue('zoom')).toBe('')
  })

  it('stacks a canvas built before the design width existed', () => {
    const { canvas } = mount(null, { width: 3000 })
    fitCanvases(document.body)
    expect(canvas.getAttribute('data-layout')).toBe('stack')
  })

  it('refits on the next frame when the container is resized', () => {
    const panel = { width: 1800 }
    const { article, canvas } = mount('2000', panel)
    fitCanvases(document.body)
    expect(canvas.getAttribute('data-layout')).toBe('board')
    expect(observers[0].observed).toEqual([article])

    panel.width = 600
    observers[0].callback()
    observers[0].callback()
    expect(canvas.getAttribute('data-layout')).toBe('board')
    expect(frames).toHaveLength(1)
    frames[0]()
    expect(canvas.getAttribute('data-layout')).toBe('stack')
    expect(canvas.style.width).toBe('')

    panel.width = 2400
    observers[0].callback()
    frames[1]()
    expect(canvas.getAttribute('data-layout')).toBe('board')
    expect(canvas.style.getPropertyValue('zoom')).toBe('1')
  })

  it('keeps the fit while the container is hidden', () => {
    const panel = { width: 1800 }
    const { canvas } = mount('2000', panel)
    fitCanvases(document.body)
    panel.width = 0
    observers[0].callback()
    frames[0]()
    expect(canvas.getAttribute('data-layout')).toBe('board')
    expect(canvas.style.getPropertyValue('zoom')).toBe('0.9')
  })

  it('stops observing and drops the pending frame on cleanup', () => {
    const panel = { width: 1800 }
    const { canvas } = mount('2000', panel)
    const cleanup = fitCanvases(document.body)
    panel.width = 600
    observers[0].callback()
    cleanup()
    expect(observers[0].disconnected).toBe(true)
    frames[0]()
    expect(canvas.getAttribute('data-layout')).toBe('board')
  })

  it('does nothing when the page has no canvas', () => {
    document.body.innerHTML = '<article><p>x</p></article>'
    const cleanup = fitCanvases(document.body)
    expect(observers).toHaveLength(0)
    expect(() => cleanup()).not.toThrow()
  })
})
