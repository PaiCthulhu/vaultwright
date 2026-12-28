// Fits each Obsidian canvas of a page to the width it has. The builder writes the canvas at its
// design width (`data-width`, in canvas pixels) with the nodes positioned in percentages of it.
// Here the board is laid out at that width, with the text at its normal size, and scaled down to
// the content width of its container with CSS `zoom`, as Obsidian zooms out: text, padding and
// borders shrink together, so what fits in Obsidian fits here. Below `CANVAS_MIN_SCALE` the text
// would be too small to read, so the canvas becomes the stacked list (`data-layout="stack"`,
// styled in app/vault-content.css). The decision follows the panel, not the window: a narrow
// panel next to the sidebar and the graph counts as narrow.

export const CANVAS_MIN_SCALE = 0.6

export type CanvasLayout = { layout: 'board'; zoom: number } | { layout: 'stack' }

export function canvasLayout(available: number, designWidth: number, minScale = CANVAS_MIN_SCALE): CanvasLayout {
  if (!(designWidth > 0) || !(available > 0)) return { layout: 'stack' }
  const scale = available / designWidth
  if (scale >= 1) return { layout: 'board', zoom: 1 }
  if (scale >= minScale) return { layout: 'board', zoom: scale }
  return { layout: 'stack' }
}

function contentWidth(el: HTMLElement): number {
  const style = getComputedStyle(el)
  return el.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0)
}

function fit(canvas: HTMLElement): void {
  const parent = canvas.parentElement
  const designWidth = Number(canvas.dataset.width)
  const result = canvasLayout(parent ? contentWidth(parent) : 0, designWidth)
  if (result.layout === 'board') {
    canvas.style.width = `${designWidth}px`
    canvas.style.setProperty('zoom', String(result.zoom))
  } else {
    canvas.style.removeProperty('width')
    canvas.style.removeProperty('zoom')
  }
  canvas.dataset.layout = result.layout
}

// Fits every canvas under `root` now (call it from a layout effect, before the paint), then again
// on the frame after its container changes size. The refit waits for the frame so the change it
// makes to the container's height doesn't land inside the ResizeObserver delivery. Returns the
// cleanup.
export function fitCanvases(root: ParentNode): () => void {
  const canvases = Array.from(root.querySelectorAll<HTMLElement>('.vault-canvas'))
  if (canvases.length === 0) return () => {}
  canvases.forEach(fit)
  if (typeof ResizeObserver === 'undefined') return () => {}

  let frame = 0
  const observer = new ResizeObserver(() => {
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      // A container with no width is hidden (the global graph is open): the fit it had stays, so
      // the page comes back as it was.
      canvases.forEach(c => { if (c.parentElement?.clientWidth) fit(c) })
    })
  })
  const containers = new Set(canvases.map(c => c.parentElement).filter((p): p is HTMLElement => p !== null))
  containers.forEach(c => observer.observe(c))
  return () => {
    observer.disconnect()
    if (frame) cancelAnimationFrame(frame)
  }
}
