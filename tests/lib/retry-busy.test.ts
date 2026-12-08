import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import {
  RETRY_DEFAULT_MS, RETRY_MAX_MS, RETRY_MIN_MS, retryDelay, withBusyRetry, type Attempt,
} from '../../lib/retry-busy'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const busy = (ms?: unknown): Attempt => ({ status: 429, data: ms === undefined ? null : { retryAfterMs: ms } })
const ok: Attempt = { status: 200, data: { ok: true } }

describe('retryDelay', () => {
  it('usa o pedido do servidor, dentro dos extremos', () => {
    expect(RETRY_MIN_MS).toBe(500)
    expect(RETRY_MAX_MS).toBe(5000)
    expect(RETRY_DEFAULT_MS).toBe(1500)
    expect(retryDelay({ retryAfterMs: 2000 })).toBe(2000)
    expect(retryDelay({ retryAfterMs: 100 })).toBe(500)
    expect(retryDelay({ retryAfterMs: 60_000 })).toBe(5000)
  })

  it('valor inválido, não positivo ou infinito dá o padrão', () => {
    for (const v of [undefined, '2000', NaN, -1, Infinity, 0]) {
      expect(retryDelay(v === undefined ? {} : { retryAfterMs: v })).toBe(1500)
    }
    expect(retryDelay(null)).toBe(1500)
  })
})

describe('withBusyRetry', () => {
  it('200 de primeira: uma tentativa, sem onWait', async () => {
    const attempt = vi.fn(async () => ok)
    const onWait = vi.fn()
    expect(await withBusyRetry(attempt, 30_000, { onWait })).toBe(ok)
    expect(attempt).toHaveBeenCalledTimes(1)
    expect(onWait).not.toHaveBeenCalled()
  })

  it('429, 429, 200: espera o pedido entre as tentativas e avisa uma vez', async () => {
    const attempt = vi.fn<() => Promise<Attempt>>()
      .mockResolvedValueOnce(busy(2000)).mockResolvedValueOnce(busy(1000)).mockResolvedValueOnce(ok)
    const onWait = vi.fn()
    const p = withBusyRetry(attempt, 30_000, { onWait })
    await vi.advanceTimersByTimeAsync(0)
    expect(attempt).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1999)
    expect(attempt).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(attempt).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await p).toBe(ok)
    expect(attempt).toHaveBeenCalledTimes(3)
    expect(onWait.mock.calls).toEqual([[true], [false]])
  })

  it('429 sempre: devolve o 429 e nenhuma tentativa começa com o prazo esgotado', async () => {
    const starts: number[] = []
    const t0 = Date.now()
    const attempt = vi.fn(async () => {
      starts.push(Date.now() - t0)
      return busy(5000)
    })
    const onWait = vi.fn()
    const p = withBusyRetry(attempt, 30_000, { onWait })
    await vi.advanceTimersByTimeAsync(60_000)
    expect((await p).status).toBe(429)
    expect(starts.every(s => s < 30_000)).toBe(true)
    expect(starts).toEqual([0, 5000, 10_000, 15_000, 20_000, 25_000])
    expect(onWait.mock.calls).toEqual([[true], [false]])
  })

  it.each([401, 409])('429 e depois %i: devolve o %i sem terceira tentativa', async (status) => {
    const other: Attempt = { status, data: null }
    const attempt = vi.fn<() => Promise<Attempt>>().mockResolvedValueOnce(busy(500)).mockResolvedValueOnce(other)
    const p = withBusyRetry(attempt, 30_000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await p).toBe(other)
    expect(attempt).toHaveBeenCalledTimes(2)
  })

  it('signal abortado na espera: status 0, onWait(false), sem nova tentativa', async () => {
    const ctrl = new AbortController()
    const attempt = vi.fn(async () => busy(2000))
    const onWait = vi.fn()
    const p = withBusyRetry(attempt, 30_000, { onWait, signal: ctrl.signal })
    await vi.advanceTimersByTimeAsync(500)
    ctrl.abort()
    expect(await p).toEqual({ status: 0, data: null })
    expect(onWait.mock.calls).toEqual([[true], [false]])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(attempt).toHaveBeenCalledTimes(1)
  })

  it('tentativa em curso que passa do prazo e responde 200 devolve o 200', async () => {
    const attempt = vi.fn(() => new Promise<Attempt>(r => setTimeout(() => r(ok), 40_000)))
    const p = withBusyRetry(attempt, 30_000)
    await vi.advanceTimersByTimeAsync(40_000)
    expect(await p).toBe(ok)
    expect(attempt).toHaveBeenCalledTimes(1)
  })

  it('timer atrasado: com o prazo já estourado depois da espera, não começa tentativa nova', async () => {
    const attempt = vi.fn(async () => busy(1000))
    const p = withBusyRetry(attempt, 30_000)
    await vi.advanceTimersByTimeAsync(0)
    vi.setSystemTime(Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(1000)
    expect((await p).status).toBe(429)
    expect(attempt).toHaveBeenCalledTimes(1)
  })

  it('attempt que lança depois de uma espera: onWait(false) e o erro se propaga', async () => {
    const boom = new Error('boom')
    const attempt = vi.fn<() => Promise<Attempt>>().mockResolvedValueOnce(busy(500)).mockRejectedValueOnce(boom)
    const onWait = vi.fn()
    const p = withBusyRetry(attempt, 30_000, { onWait })
    const assertion = expect(p).rejects.toBe(boom)
    await vi.advanceTimersByTimeAsync(600)
    await assertion
    expect(onWait.mock.calls).toEqual([[true], [false]])
  })
})
