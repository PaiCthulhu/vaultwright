import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const waiting = vi.hoisted(() => ({ n: 0 }))
const running = vi.hoisted(() => ({ on: false }))

vi.mock('@/lib/vault-write', () => ({ waitingWrites: () => waiting.n }))
vi.mock('@/lib/property-ops', () => ({ operationRunning: () => running.on }))

import {
  takeWrite, writeGate, resetWriteLimit, WRITE_BURST, WRITE_REFILL_MS, VAULT_QUEUE_MAX,
} from '@/lib/write-limit'
import { tooMany } from '@/lib/too-many'

const user = { userId: 1, username: 'ana' }

beforeEach(() => {
  resetWriteLimit()
  waiting.n = 0
  running.on = false
})
afterEach(() => vi.restoreAllMocks())

describe('takeWrite', () => {
  it('30 no mesmo instante passam; a 31ª espera um intervalo', () => {
    for (let i = 0; i < WRITE_BURST; i++) expect(takeWrite(1, 0)).toBe(0)
    expect(takeWrite(1, 0)).toBe(WRITE_REFILL_MS)
    expect(takeWrite(1, 400)).toBe(600)
    expect(takeWrite(1, 1000)).toBe(0)
  })

  it('parado por uma hora, o balde não passa de 30', () => {
    for (let i = 0; i < WRITE_BURST; i++) takeWrite(1, 0)
    const later = 3_600_000
    for (let i = 0; i < WRITE_BURST; i++) expect(takeWrite(1, later)).toBe(0)
    expect(takeWrite(1, later)).toBeGreaterThan(0)
  })

  it('relógio que recua não rende fichas a mais', () => {
    const t = 100_000
    for (let i = 0; i < WRITE_BURST; i++) takeWrite(1, t)
    expect(takeWrite(1, t - 10_000)).toBeGreaterThan(0)
    expect(takeWrite(1, t + 1000)).toBe(0)
    expect(takeWrite(1, t + 1000)).toBeGreaterThan(0)
  })

  it('usuários diferentes têm baldes separados', () => {
    for (let i = 0; i < WRITE_BURST; i++) takeWrite(1, 0)
    expect(takeWrite(1, 0)).toBeGreaterThan(0)
    expect(takeWrite(2, 0)).toBe(0)
  })
})

describe('tooMany', () => {
  it('429 com Retry-After em segundos inteiros', async () => {
    const res = tooMany(2500)
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('3')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await res.json()).toEqual({ error: 'Muitas requisições. Tente de novo em instantes.', retryAfterMs: 2500 })
    expect(tooMany(10).headers.get('Retry-After')).toBe('1')
  })
})

describe('writeGate', () => {
  it('sem vault: 30 passam, depois 429', () => {
    for (let i = 0; i < WRITE_BURST; i++) expect(writeGate(user)).toBeNull()
    expect(writeGate(user)?.status).toBe(429)
  })

  it('fila cheia recusa sem consumir ficha', async () => {
    waiting.n = VAULT_QUEUE_MAX
    const res = writeGate(user, { slug: 'my-vault', operation: false })
    expect(res?.status).toBe(429)
    expect((await res!.json()).retryAfterMs).toBe(1000)
    waiting.n = 0
    for (let i = 0; i < WRITE_BURST; i++) expect(writeGate(user, { slug: 'my-vault', operation: false })).toBeNull()
  })

  it('operação rodando recusa só com operation true, sem consumir', () => {
    running.on = true
    expect(writeGate(user, { slug: 'my-vault', operation: true })?.status).toBe(429)
    expect(writeGate(user, { slug: 'my-vault', operation: false })).toBeNull()
    running.on = false
    for (let i = 0; i < WRITE_BURST - 1; i++) expect(writeGate(user, { slug: 'my-vault', operation: true })).toBeNull()
  })

  describe('log', () => {
    beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
    afterEach(() => vi.useRealTimers())

    it('uma linha por minuto, com a contagem desde a última', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      for (let i = 0; i < WRITE_BURST; i++) writeGate(user)
      for (let i = 0; i < 5; i++) writeGate(user)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toBe('[limit] "ana" acima do limite de escrita (1 recusa desde o último aviso)')
      vi.setSystemTime(1_000_000 + 61_000)
      // 61 s depois o balde já repôs fichas: esgota de novo
      for (let i = 0; i <= WRITE_BURST; i++) writeGate(user)
      expect(warn).toHaveBeenCalledTimes(2)
      expect(warn.mock.calls[1][0]).toContain('(5 recusas')
    })

    it('o nome sai escapado, numa linha só', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const odd = { userId: 9, username: 'a\nb' }
      for (let i = 0; i <= WRITE_BURST; i++) writeGate(odd)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).not.toContain('\n')
      expect(String(warn.mock.calls[0][0])).toContain('"a\\nb"')
    })
  })
})
