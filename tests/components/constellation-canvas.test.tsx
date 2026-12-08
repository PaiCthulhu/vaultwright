// @vitest-environment jsdom
// O céu do login anda devagar. Para quem pede menos movimento ao sistema ele fica parado: desenha
// um quadro e não agenda o seguinte.
import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import { ConstellationCanvas } from '@/components/login/ConstellationCanvas'

type Listener = () => void

function setup(reduce: boolean) {
  const listeners = new Set<Listener>()
  const media = {
    matches: reduce,
    addEventListener: (_: string, fn: Listener) => listeners.add(fn),
    removeEventListener: (_: string, fn: Listener) => listeners.delete(fn),
  }
  vi.stubGlobal('matchMedia', vi.fn(() => media))
  const ctx = {
    clearRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(), fill: vi.fn(),
    moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(),
    strokeStyle: '', fillStyle: '', lineWidth: 0,
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D)
  const raf = vi.fn(() => 1)
  vi.stubGlobal('requestAnimationFrame', raf)
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  return { media, listeners, ctx, raf }
}

beforeEach(() => vi.restoreAllMocks())
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('ConstellationCanvas', () => {
  it('sem pedido de menos movimento, desenha e agenda o próximo quadro', () => {
    const { ctx, raf } = setup(false)
    render(<ConstellationCanvas />)
    expect(ctx.clearRect).toHaveBeenCalledTimes(1)
    expect(raf).toHaveBeenCalledTimes(1)
  })

  it('com o pedido, desenha um quadro só e não agenda outro', () => {
    const { ctx, raf } = setup(true)
    render(<ConstellationCanvas />)
    expect(ctx.clearRect).toHaveBeenCalledTimes(1)
    expect(ctx.arc).toHaveBeenCalled()
    expect(raf).not.toHaveBeenCalled()
  })

  it('segue a mudança da preferência com a página aberta, e larga o ouvinte ao sair', () => {
    const { media, listeners, raf } = setup(true)
    const { unmount } = render(<ConstellationCanvas />)
    expect(listeners.size).toBe(1)
    media.matches = false
    for (const fn of listeners) fn()
    expect(raf).toHaveBeenCalledTimes(1)
    unmount()
    expect(listeners.size).toBe(0)
  })
})
