import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  OPS_ERROR_KEYS, POLL_FAST_FOR_MS, POLL_FAST_MS, POLL_SLOW_MS, fetchBaseConfig, fetchOperation,
  patchBaseConfig, previewOp, previewResume, previewUndo, resumeOp, startOp, startUndo, statusOf, watchOperation,
} from '../../lib/property-ops-client'
import { en } from '../../lib/i18n/en'
import { ptBR } from '../../lib/i18n/pt-BR'

const STATUS = { state: 'running', base: 'Notes/My Base.base', op: { kind: 'delete', key: 'x' }, done: 1, written: 1, total: 4, failures: [] }
const PREVIEW = { total: 4, changed: 4, lost: 2, outside: 0, failing: 0, skipped: [], warnings: [] }
const CONFIG = {
  version: 'abc', base: { order: [], properties: {} }, uses: {}, locks: {}, otherBase: {}, orphan: false, options: {},
  relationTargets: { bases: [], folders: [] }, relations: {},
}

function mockFetch(...answers: [number, unknown][]) {
  const fn = vi.fn()
  for (const [status, body] of answers) {
    fn.mockImplementationOnce(async () => ({ status, type: 'basic', json: async () => body }) as unknown as Response)
  }
  vi.stubGlobal('fetch', fn)
  return fn
}
const callOf = (fn: ReturnType<typeof vi.fn>, i = 0) => fn.mock.calls[i] as unknown as [string, RequestInit]

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('chamadas', () => {
  it('estado: GET sem cache e sem seguir redirecionamento', async () => {
    const fn = mockFetch([200, STATUS])
    expect(await fetchOperation('my vault')).toEqual({ ok: true, data: STATUS })
    const [url, init] = callOf(fn)
    expect(url).toBe('/api/vault/my%20vault/property-ops')
    expect(init.redirect).toBe('manual')
    expect(init.cache).toBe('no-store')
  })

  it('o status com falha de detail em texto é aceito', async () => {
    const body = { ...STATUS, failures: [{ path: 'A', reason: 'write-error', detail: 'EIO' }] }
    mockFetch([200, body])
    expect(await fetchOperation('v')).toEqual({ ok: true, data: body })
  })

  it('prévia, início e retomada mandam o corpo certo', async () => {
    const fn = mockFetch([200, PREVIEW], [202, STATUS], [200, PREVIEW], [202, STATUS], [200, { ...STATUS, state: 'done' }])
    const op = { kind: 'delete', key: 'x' } as const
    expect(await previewOp('v', 'Notes/My Base.base', op)).toEqual({ ok: true, data: PREVIEW })
    expect(await startOp('v', 'Notes/My Base.base', op, 2)).toEqual({ ok: true, data: STATUS })
    expect(await previewResume('v')).toEqual({ ok: true, data: PREVIEW })
    expect((await resumeOp('v', 'continue', 3, 'op-1')).ok).toBe(true)
    expect((await resumeOp('v', 'abandon', null)).ok).toBe(true)
    expect(callOf(fn, 0)[0]).toBe('/api/vault/v/property-ops/preview')
    expect(JSON.parse(callOf(fn, 0)[1].body as string)).toEqual({ base: 'Notes/My Base.base', op })
    expect(callOf(fn, 1)[0]).toBe('/api/vault/v/property-ops')
    expect(JSON.parse(callOf(fn, 1)[1].body as string)).toEqual({ base: 'Notes/My Base.base', op, confirmedLost: 2 })
    expect(JSON.parse(callOf(fn, 2)[1].body as string)).toEqual({ resume: true })
    expect(callOf(fn, 3)[0]).toBe('/api/vault/v/property-ops/resume')
    expect(JSON.parse(callOf(fn, 3)[1].body as string)).toEqual({ action: 'continue', confirmedLost: 3, id: 'op-1' })
    expect(JSON.parse(callOf(fn, 4)[1].body as string)).toEqual({ action: 'abandon', id: null })
    for (let i = 0; i < 5; i++) {
      expect(callOf(fn, i)[1].method).toBe('POST')
      expect(callOf(fn, i)[1].redirect).toBe('manual')
    }
  })

  it('configuração: GET com a base na query e PATCH com a versão', async () => {
    const fn = mockFetch([200, CONFIG], [200, CONFIG])
    expect(await fetchBaseConfig('v', 'Notes/My Base.base')).toEqual({ ok: true, data: CONFIG })
    expect(callOf(fn, 0)[0]).toBe('/api/vault/v/property-config?base=Notes%2FMy%20Base.base')
    const change = { kind: 'visibility', key: 'x', visibility: 'hide' } as const
    expect((await patchBaseConfig('v', 'Notes/My Base.base', 'abc', change)).ok).toBe(true)
    expect(callOf(fn, 1)[1].method).toBe('PATCH')
    expect(JSON.parse(callOf(fn, 1)[1].body as string)).toEqual({ base: 'Notes/My Base.base', version: 'abc', change })
  })

  it('redirecionamento opaco conta como sessão expirada', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 0, type: 'opaqueredirect', json: async () => null }) as unknown as Response))
    expect(await fetchOperation('v')).toMatchObject({ ok: false, status: 401, errorKey: 'propertyOps.error.session' })
  })

  it('tempo limite: aborta e devolve erro de rede', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn((_u: string, init: RequestInit) => new Promise((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(new Error('abort')))
    })))
    const p = startOp('v', 'b.base', { kind: 'delete', key: 'x' }, 0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await p).toMatchObject({ ok: false, status: 0, errorKey: 'propertyOps.error.network' })
  })

  it.each([
    ['corpo que não é JSON', 200, undefined],
    ['estado sem forma', 200, { state: 'talvez', done: 0, total: 0, failures: [] }],
    ['falhas que não são lista', 200, { ...STATUS, failures: 'x' }],
    ['falha com detail que não é texto', 200, { ...STATUS, failures: [{ path: 'A', reason: 'write-error', detail: 3 }] }],
  ])('%s: erro genérico', async (_, status, body) => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status, type: 'basic', json: async () => { if (body === undefined) throw new Error('x'); return body },
    }) as unknown as Response))
    expect(await fetchOperation('v')).toMatchObject({ ok: false, errorKey: 'propertyOps.error.generic' })
  })

  it('prévia e configuração sem forma: erro genérico', async () => {
    mockFetch([200, { total: '4' }], [200, { version: 1 }])
    expect(await previewOp('v', 'b.base', { kind: 'delete', key: 'x' })).toMatchObject({ ok: false, errorKey: 'propertyOps.error.generic' })
    expect(await fetchBaseConfig('v', 'b.base')).toMatchObject({ ok: false, errorKey: 'propertyOps.error.generic' })
  })

  it('configuração sem orphan booleano: erro genérico', async () => {
    const without: Record<string, unknown> = { ...CONFIG }
    delete without.orphan
    mockFetch([200, without], [200, { ...CONFIG, orphan: 'sim' }])
    expect(await fetchBaseConfig('v', 'b.base')).toMatchObject({ ok: false, errorKey: 'propertyOps.error.generic' })
    expect(await fetchBaseConfig('v', 'b.base')).toMatchObject({ ok: false, errorKey: 'propertyOps.error.generic' })
  })

  it('optionLocks: objeto de códigos passa; outra forma é erro genérico', async () => {
    const ok = { ...CONFIG, optionLocks: { guarded: 'protected' } }
    mockFetch([200, ok], [200, { ...CONFIG, optionLocks: ['x'] }], [200, { ...CONFIG, optionLocks: { x: 3 } }])
    expect(await fetchBaseConfig('v', 'b.base')).toEqual({ ok: true, data: ok })
    expect(await fetchBaseConfig('v', 'b.base')).toMatchObject({ ok: false, errorKey: 'propertyOps.error.generic' })
    expect(await fetchBaseConfig('v', 'b.base')).toMatchObject({ ok: false, errorKey: 'propertyOps.error.generic' })
  })

  it('recusa: 422 com code e detail', async () => {
    mockFetch([422, { error: 'x', code: 'exists', detail: 'd' }])
    expect(await startOp('v', 'b.base', { kind: 'delete', key: 'x' }, 0)).toEqual({
      ok: false, status: 422, errorKey: 'propertyOps.error.refused', code: 'exists', detail: 'd',
    })
  })

  it('perda maior: 409 com a prévia nova', async () => {
    mockFetch([409, { error: 'x', code: 'lost', preview: PREVIEW }])
    expect(await startOp('v', 'b.base', { kind: 'delete', key: 'x' }, 0)).toEqual({
      ok: false, status: 409, errorKey: 'propertyOps.error.lost', code: 'lost', preview: PREVIEW,
    })
  })

  it('409 other-operation: chave própria e o código', async () => {
    mockFetch([409, { error: 'x', code: 'other-operation' }])
    expect(await resumeOp('v', 'abandon', 'op-1')).toEqual({
      ok: false, status: 409, errorKey: 'propertyOps.error.other-operation', code: 'other-operation',
    })
  })

  it('409 not-started: chave própria, e outra quando era um desfazer', async () => {
    mockFetch([409, { error: 'x', code: 'not-started' }], [409, { error: 'x', code: 'not-started', undoOf: 'op-1' }])
    expect(await resumeOp('v', 'continue', 0, 'a')).toEqual({
      ok: false, status: 409, errorKey: 'propertyOps.error.not-started', code: 'not-started',
    })
    expect(await resumeOp('v', 'continue', 0, 'a')).toEqual({
      ok: false, status: 409, errorKey: 'propertyOps.error.not-started-undo', code: 'not-started',
    })
    for (const k of ['not-started', 'not-started-undo']) expect(OPS_ERROR_KEYS).toContain(`propertyOps.error.${k}`)
  })

  it('404 no-pending: chave própria e o código; outro 404 continua gone', async () => {
    mockFetch([404, { error: 'x', code: 'no-pending' }], [404, { error: 'x' }])
    expect(await resumeOp('v', 'abandon', 'op-1')).toEqual({
      ok: false, status: 404, errorKey: 'propertyOps.error.no-pending', code: 'no-pending',
    })
    expect(await resumeOp('v', 'abandon', 'op-1')).toEqual({ ok: false, status: 404, errorKey: 'propertyOps.error.gone' })
  })

  it('o estado aceita id texto e recusa id de outro tipo', async () => {
    mockFetch([200, { ...STATUS, id: 'x' }], [200, { ...STATUS, id: 1 }])
    expect(await fetchOperation('v')).toMatchObject({ ok: true, data: { id: 'x' } })
    expect(await fetchOperation('v')).toMatchObject({ ok: false, errorKey: 'propertyOps.error.generic' })
  })

  it('configuração em conflito: 409 com a versão e a base atuais; operação na base: código próprio', async () => {
    mockFetch([409, { error: 'x', version: 'new', base: CONFIG.base }], [409, { error: 'x', code: 'operation' }])
    const change = { kind: 'visibility', key: 'x', visibility: 'hide' } as const
    expect(await patchBaseConfig('v', 'b.base', 'old', change)).toEqual({
      ok: false, status: 409, errorKey: 'propertyOps.error.conflict', version: 'new', base: CONFIG.base,
    })
    expect(await patchBaseConfig('v', 'b.base', 'old', change)).toEqual({
      ok: false, status: 409, errorKey: 'propertyOps.error.operation', code: 'operation',
    })
  })

  it.each([
    [0, 'network'], [401, 'session'], [403, 'forbidden'], [404, 'gone'], [409, 'conflict'],
    [400, 'invalid'], [413, 'invalid'], [503, 'unavailable'], [500, 'generic'],
  ])('status %i vira a chave %s', async (status, key) => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (status === 0) throw new Error('rede')
      return { status, type: 'basic', json: async () => ({ error: 'x' }) } as unknown as Response
    }))
    expect(await fetchOperation('v')).toMatchObject({ ok: false, errorKey: `propertyOps.error.${key}` })
  })

  it('toda chave de erro existe nos dois idiomas', () => {
    for (const k of OPS_ERROR_KEYS) {
      expect(Object.hasOwn(en, k), k).toBe(true)
      expect(Object.hasOwn(ptBR, k), k).toBe(true)
    }
  })
})

describe('respostas antigas e campos novos', () => {
  const { written: _w, ...OLD_STATUS } = STATUS
  void _w
  const { failing: _f, ...OLD_PREVIEW } = PREVIEW
  void _f
  const { options: _o, ...OLD_CONFIG } = CONFIG
  void _o

  it('estado sem written (servidor antigo): vale o done', async () => {
    mockFetch([200, { ...OLD_STATUS, done: 3 }])
    expect(await fetchOperation('v')).toEqual({ ok: true, data: { ...OLD_STATUS, done: 3, written: 3 } })
  })

  it('estado com written: fica o dele', async () => {
    mockFetch([200, { ...STATUS, done: 3, written: 2 }])
    expect(await fetchOperation('v')).toMatchObject({ ok: true, data: { done: 3, written: 2 } })
  })

  it('written que não é número: erro genérico', async () => {
    mockFetch([200, { ...STATUS, written: '2' }])
    expect(await fetchOperation('v')).toMatchObject({ ok: false, errorKey: 'propertyOps.error.generic' })
  })

  it('prévia sem failing nem left: failing 0; o left que vem fica', async () => {
    mockFetch([200, OLD_PREVIEW], [200, { ...PREVIEW, failing: 2, left: 3 }])
    expect(await previewOp('v', 'b.base', { kind: 'delete', key: 'x' })).toEqual({ ok: true, data: { ...OLD_PREVIEW, failing: 0 } })
    expect(await previewResume('v')).toEqual({ ok: true, data: { ...PREVIEW, failing: 2, left: 3 } })
  })

  it.each([
    ['failing', { failing: '1' }],
    ['left', { left: null }],
  ])('%s que não é número: erro genérico', async (_, extra) => {
    mockFetch([200, { ...PREVIEW, ...extra }])
    expect(await previewResume('v')).toMatchObject({ ok: false, errorKey: 'propertyOps.error.generic' })
  })

  it('configuração sem options (servidor antigo): lista vazia', async () => {
    mockFetch([200, OLD_CONFIG])
    expect(await fetchBaseConfig('v', 'b.base')).toEqual({ ok: true, data: { ...OLD_CONFIG, options: {} } })
  })

  it('options válidas passam inteiras; __proto__ é só uma chave', async () => {
    const status = [
      { name: 'todo', declared: true },
      { name: 'done', color: 'green', custom: { hex: '#22aa55', opacity: 60 }, declared: true },
      { name: 'later', declared: false },
    ]
    // Texto JSON à mão: um literal de objeto com `__proto__` trocaria o protótipo em vez de criar a chave.
    const raw = `{"status":${JSON.stringify(status)},"__proto__":[{"name":"x","color":"default","declared":true}]}`
    mockFetch([200, { ...CONFIG, options: JSON.parse(raw) }])
    const r = await fetchBaseConfig('v', 'b.base')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.data.options.status).toEqual(status)
    expect(Object.hasOwn(r.data.options, '__proto__')).toBe(true)
  })

  it.each([
    ['lista em vez de objeto', []],
    ['valor que não é lista', { status: 'todo' }],
    ['nome que não é texto', { status: [{ name: 1, declared: true }] }],
    ['sem declared', { status: [{ name: 'todo' }] }],
    ['cor fora da paleta', { status: [{ name: 'todo', color: 'teal', declared: true }] }],
    ['item que não é objeto', { status: ['todo'] }],
  ])('options com forma errada (%s): erro genérico', async (_, options) => {
    mockFetch([200, { ...CONFIG, options }])
    expect(await fetchBaseConfig('v', 'b.base')).toMatchObject({ ok: false, errorKey: 'propertyOps.error.generic' })
  })

  it('409 da lista de opções (code options): chave própria, com a versão, a base e as opções atuais', async () => {
    const options = { status: [{ name: 'todo', declared: true }] }
    mockFetch([409, { error: 'x', code: 'options', version: 'v2', base: CONFIG.base, options }])
    const change = { kind: 'order-options' as const, key: 'status', names: ['todo'] }
    expect(await patchBaseConfig('v', 'b.base', 'v1', change)).toEqual({
      ok: false, status: 409, errorKey: 'propertyOps.error.options', code: 'options', version: 'v2', base: CONFIG.base, options,
    })
  })

  it('409 de versão traz as opções atuais quando vêm; com forma errada, ficam de fora', async () => {
    const options = { status: [{ name: 'todo', declared: true }] }
    mockFetch([409, { error: 'x', version: 'v2', base: CONFIG.base, options }], [409, { error: 'x', version: 'v3', base: CONFIG.base, options: [] }])
    const change = { kind: 'create-option', key: 'status', name: 'done' } as const
    expect(await patchBaseConfig('v', 'b.base', 'v1', change)).toMatchObject({ errorKey: 'propertyOps.error.conflict', options })
    expect(await patchBaseConfig('v', 'b.base', 'v1', change)).not.toHaveProperty('options')
  })
})

describe('acompanhamento', () => {
  function sequence(states: string[]) {
    const fn = vi.fn()
    for (const state of states) {
      fn.mockImplementationOnce(async () => ({
        status: 200, type: 'basic', json: async () => ({ ...STATUS, state }),
      }) as unknown as Response)
    }
    fn.mockImplementation(async () => ({ status: 200, type: 'basic', json: async () => STATUS }) as unknown as Response)
    vi.stubGlobal('fetch', fn)
    return fn
  }

  it('a cada 1 s nos primeiros 30 s, depois a cada 5 s', async () => {
    vi.useFakeTimers()
    const fn = sequence([])
    const seen: string[] = []
    const stop = watchOperation('v', s => seen.push(s.state))
    expect(POLL_FAST_MS).toBe(1000)
    expect(POLL_FAST_FOR_MS).toBe(30_000)
    expect(POLL_SLOW_MS).toBe(5000)
    await vi.advanceTimersByTimeAsync(999)
    expect(fn).toHaveBeenCalledTimes(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(fn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(29_000)
    expect(fn).toHaveBeenCalledTimes(30)
    await vi.advanceTimersByTimeAsync(4999)
    expect(fn).toHaveBeenCalledTimes(30)
    await vi.advanceTimersByTimeAsync(1)
    expect(fn).toHaveBeenCalledTimes(31)
    await vi.advanceTimersByTimeAsync(5000)
    expect(fn).toHaveBeenCalledTimes(32)
    expect(seen.every(s => s === 'running')).toBe(true)
    stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fn).toHaveBeenCalledTimes(32)
  })

  it.each(['done', 'incomplete', 'idle'])('para em %s', async state => {
    vi.useFakeTimers()
    const fn = sequence(['running', state])
    const seen: string[] = []
    watchOperation('v', s => seen.push(s.state))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fn).toHaveBeenCalledTimes(2)
    expect(seen).toEqual(['running', state])
  })

  it('uma falha passageira não para; sessão expirada ou sem permissão param', async () => {
    vi.useFakeTimers()
    const fn = vi.fn()
      .mockImplementationOnce(async () => { throw new Error('rede') })
      .mockImplementationOnce(async () => ({ status: 200, type: 'basic', json: async () => STATUS }) as unknown as Response)
      .mockImplementationOnce(async () => ({ status: 403, type: 'basic', json: async () => ({}) }) as unknown as Response)
      .mockImplementation(async () => ({ status: 200, type: 'basic', json: async () => STATUS }) as unknown as Response)
    vi.stubGlobal('fetch', fn)
    const failed: string[] = []
    watchOperation('v', () => {}, key => failed.push(key))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fn).toHaveBeenCalledTimes(3)
    expect(failed).toEqual(['propertyOps.error.forbidden'])
  })
})

describe('429', () => {
  const BUSY = { error: 'busy', retryAfterMs: 500 }

  it('previewOp reenvia a mesma requisição e repassa onWait', async () => {
    vi.useFakeTimers()
    const fn = mockFetch([429, BUSY], [200, PREVIEW])
    const onWait = vi.fn()
    const op = { kind: 'delete', key: 'x' } as const
    const p = previewOp('v', 'Notes/My Base.base', op, { onWait })
    await vi.advanceTimersByTimeAsync(600)
    expect(await p).toEqual({ ok: true, data: PREVIEW })
    expect(fn).toHaveBeenCalledTimes(2)
    expect(callOf(fn, 1)[0]).toBe(callOf(fn, 0)[0])
    expect(callOf(fn, 1)[1].body).toBe(callOf(fn, 0)[1].body)
    expect(onWait.mock.calls).toEqual([[true], [false]])
  })

  it('previewOp reenvia por até 60 s e devolve a chave busy', async () => {
    vi.useFakeTimers()
    const fn = vi.fn(async () => ({ status: 429, type: 'basic', json: async () => ({ error: 'busy', retryAfterMs: 5000 }) }) as unknown as Response)
    vi.stubGlobal('fetch', fn)
    const t0 = Date.now()
    const p = previewOp('v', 'b', { kind: 'delete', key: 'x' })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await p).toEqual({ ok: false, status: 429, errorKey: 'propertyOps.error.busy' })
    expect(fn.mock.calls.length).toBe(12)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55_000)
    expect(OPS_ERROR_KEYS).toContain('propertyOps.error.busy')
  })

  it('patchBaseConfig reenvia no 429', async () => {
    vi.useFakeTimers()
    const fn = mockFetch([429, BUSY], [200, CONFIG])
    const p = patchBaseConfig('v', 'b', 'abc', { kind: 'order', order: [] } as never, {})
    await vi.advanceTimersByTimeAsync(600)
    expect((await p).ok).toBe(true)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('fetchOperation (leitura) não reenvia', async () => {
    const fn = mockFetch([429, BUSY], [200, STATUS])
    expect(await fetchOperation('v')).toEqual({ ok: false, status: 429, errorKey: 'propertyOps.error.busy' })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('previewResume, resumeOp continue e resumeOp abandon repassam busy e mantêm os argumentos no corpo', async () => {
    vi.useFakeTimers()
    const fn = mockFetch(
      [429, BUSY], [200, PREVIEW], [429, BUSY], [202, STATUS], [429, BUSY], [200, { ...STATUS, state: 'done' }],
    )
    const onWait = vi.fn()
    const body = (i: number) => JSON.parse(callOf(fn, i)[1].body as string)

    const p0 = previewResume('v', { onWait })
    await vi.advanceTimersByTimeAsync(600)
    expect((await p0).ok).toBe(true)
    expect(body(0)).toEqual({ resume: true })
    expect(body(1)).toEqual({ resume: true })

    const p1 = resumeOp('v', 'continue', 3, 'op-1', { onWait })
    await vi.advanceTimersByTimeAsync(600)
    expect((await p1).ok).toBe(true)
    expect(body(2)).toEqual({ action: 'continue', confirmedLost: 3, id: 'op-1' })
    expect(body(3)).toEqual(body(2))

    const p2 = resumeOp('v', 'abandon', 'op-1', { onWait })
    await vi.advanceTimersByTimeAsync(600)
    expect((await p2).ok).toBe(true)
    expect(body(4)).toEqual({ action: 'abandon', id: 'op-1' })
    expect(body(5)).toEqual(body(4))

    expect(fn).toHaveBeenCalledTimes(6)
    expect(onWait.mock.calls).toEqual([[true], [false], [true], [false], [true], [false]])
  })
})

describe('desfazer', () => {
  const OP = '11111111-1111-4111-8111-111111111111'
  const UNDO: Record<string, unknown> = {
    id: OP, base: 'Notes/My Base.base', op: { kind: 'delete', key: 'x' }, username: 'ana', at: 1798007728953,
    whole: 2, keys: 0, kept: 1, keptNotes: [{ path: 'Games/N2', reason: 'key-edited' }], deleted: 0, done: 0, failing: 0,
    files: [{ file: 'types', result: 'back' }, { file: 'config', result: 'kept', reason: 'notes', partial: true, dropsSettings: true }],
  }
  const BLOCK = { id: 'op-2', base: 'B.base', op: { kind: 'create', key: 'mood', format: 'text' }, username: 'ana', at: 1 }

  it('prévia e pedido: endereço, corpo e sem seguir redirecionamento', async () => {
    const status = { ...STATUS, undoOf: OP, back: 0, kept: 0, keptNotes: [], deleted: 0, files: [] }
    const fn = mockFetch([200, UNDO], [202, status])
    expect(await previewUndo('my vault', 'a&b')).toEqual({ ok: true, data: UNDO })
    expect(await startUndo('my vault', OP)).toEqual({ ok: true, data: status })
    expect(callOf(fn, 0)[0]).toBe('/api/vault/my%20vault/property-ops/undo?id=a%26b')
    expect(callOf(fn, 0)[1].method).toBeUndefined()
    expect(callOf(fn, 1)[0]).toBe('/api/vault/my%20vault/property-ops/undo')
    expect(JSON.parse(callOf(fn, 1)[1].body as string)).toEqual({ id: OP })
    for (const i of [0, 1]) expect(callOf(fn, i)[1].redirect).toBe('manual')
  })

  it('a recusa da prévia traz a operação que vem antes; op ilegível vira null', async () => {
    mockFetch(
      [200, { ...UNDO, refusal: { code: 'not-latest', blockedBy: BLOCK } }],
      [200, { ...UNDO, op: {}, refusal: { code: 'not-latest', blockedBy: { ...BLOCK, op: null } } }],
      [200, { ...UNDO, refusal: { code: 'not-latest', blockedBy: { id: 3 } } }],
    )
    expect(await previewUndo('v', OP)).toMatchObject({ ok: true, data: { refusal: { code: 'not-latest', blockedBy: BLOCK } } })
    expect(await previewUndo('v', OP)).toMatchObject({ ok: true, data: { op: null, refusal: { blockedBy: { id: 'op-2', op: null } } } })
    expect(await previewUndo('v', OP)).toMatchObject({ ok: true, data: { refusal: { code: 'not-latest' } } })
  })

  it('o nome de exibição passa na prévia e em quem vem antes', async () => {
    const named = { ...UNDO, displayName: 'Ana Lima', refusal: { code: 'not-latest', blockedBy: { ...BLOCK, displayName: null } } }
    mockFetch([200, named], [200, { ...UNDO, displayName: 3 }], [409, { code: 'not-latest', blockedBy: { ...BLOCK, displayName: 'Ana Lima' } }])
    expect(await previewUndo('v', OP)).toEqual({ ok: true, data: named })
    expect(await previewUndo('v', OP)).toMatchObject({ ok: false })
    expect(await startUndo('v', OP)).toMatchObject({ blockedBy: { displayName: 'Ana Lima' } })
  })

  it('prévia sem forma: erro genérico', async () => {
    const bad = [
      { ...UNDO, whole: '2' }, { ...UNDO, keptNotes: [{ path: 1, reason: 'x' }] }, { ...UNDO, files: {} },
      { ...UNDO, at: undefined }, { ...UNDO, refusal: 'x' }, null,
    ]
    mockFetch(...bad.map(b => [200, b] as [number, unknown]))
    for (const b of bad) {
      expect(await previewUndo('v', OP), JSON.stringify(b)).toMatchObject({ ok: false, errorKey: 'propertyOps.error.generic' })
    }
  })

  it('cada recusa tem a sua chave', async () => {
    const cases: [number, unknown, string][] = [
      [409, { code: 'not-undoable' }, 'not-undoable'], [409, { code: 'not-latest', blockedBy: BLOCK }, 'not-latest'],
      [409, { code: 'running' }, 'running'], [409, { code: 'pending' }, 'pending'],
      [404, { code: 'no-operation' }, 'no-operation'], [404, {}, 'gone'],
      [403, { code: 'disabled' }, 'disabled'], [403, {}, 'forbidden'],
      [503, { code: 'unavailable' }, 'history'], [503, {}, 'unavailable'],
    ]
    mockFetch(...cases.map(([status, body]) => [status, body] as [number, unknown]))
    for (const [status, body, key] of cases) {
      const r = await startUndo('v', OP)
      expect(r).toMatchObject({ ok: false, status, errorKey: 'propertyOps.error.' + key })
      if (key === 'not-latest') expect(r).toMatchObject({ blockedBy: BLOCK })
      else expect(r, JSON.stringify(body)).not.toHaveProperty('blockedBy')
    }
  })

  it('a confirmação dos ajustes vai no pedido e no Continuar só quando é verdadeira', async () => {
    const fn = mockFetch([202, STATUS], [202, STATUS], [202, STATUS])
    await startUndo('v', OP, undefined, true)
    await resumeOp('v', 'continue', 0, 'u', undefined, true)
    await resumeOp('v', 'continue', 0, 'u')
    expect([0, 1, 2].map(i => JSON.parse(callOf(fn, i)[1].body as string))).toEqual([
      { id: OP, confirmedDrops: true },
      { action: 'continue', confirmedLost: 0, id: 'u', confirmedDrops: true },
      { action: 'continue', confirmedLost: 0, id: 'u' },
    ])
  })

  it('409 settings-changed traz a prévia nova, a do desfazer ou a do que falta', async () => {
    const left = { total: 1, changed: 1, lost: 0, failing: 0, outside: 0, skipped: [], warnings: [], dropsSettings: true }
    mockFetch([409, { code: 'settings-changed', preview: { ...UNDO, op: {} } }], [409, { code: 'settings-changed', preview: left }])
    const errorKey = 'propertyOps.error.settings-changed'
    expect(await startUndo('v', OP)).toEqual({ ok: false, status: 409, code: 'settings-changed', errorKey, undoPreview: { ...UNDO, op: null } })
    expect(await resumeOp('v', 'continue', 0, 'u')).toEqual({ ok: false, status: 409, code: 'settings-changed', errorKey, preview: left })
  })

  it('429: a prévia e o pedido reenviam o mesmo', async () => {
    vi.useFakeTimers()
    const busy = [429, { retryAfterMs: 500 }] as [number, unknown]
    const fn = mockFetch(busy, [200, UNDO], busy, [202, STATUS])
    const onWait = vi.fn()
    const preview = previewUndo('v', OP, { onWait })
    await vi.advanceTimersByTimeAsync(600)
    expect((await preview).ok).toBe(true)
    const start = startUndo('v', OP, { onWait })
    await vi.advanceTimersByTimeAsync(600)
    expect((await start).ok).toBe(true)
    expect(callOf(fn, 1)).toMatchObject([callOf(fn, 0)[0], {}])
    expect(callOf(fn, 3)[1].body).toBe(callOf(fn, 2)[1].body)
    expect(onWait.mock.calls).toEqual([[true], [false], [true], [false]])
  })

  it('estado com op vazio, null ou de outra coisa vale, sem o op', async () => {
    const { op: _op, ...rest } = STATUS
    void _op
    const undo = { ...rest, undoOf: OP, back: 1, kept: 0, keptNotes: [], deleted: 0, files: [] }
    const ops = [{}, null, { a: 1 }, { kind: 'rename', key: 'x' }, { kind: 'rename-option', key: 'x', to: 'y' }]
    mockFetch(...ops.map(op => [200, { ...undo, op }] as [number, unknown]))
    for (const op of ops) expect(await fetchOperation('v'), JSON.stringify(op)).toEqual({ ok: true, data: undo })
    expect(statusOf({ ...undo, op: {} } as never)).toEqual(undo)
  })

  it('estado com campo do desfazer sem forma: erro genérico', async () => {
    const bad = [{ undoOf: 1 }, { undoable: 'sim' }, { back: '1' }, { kept: null }, { keptNotes: [1] }, { files: [{ file: 'base' }] }, { deleted: [] }, { abandoned: 'sim' }, { preparing: 1 }]
    mockFetch(...bad.map(b => [200, { ...STATUS, ...b }] as [number, unknown]))
    for (const b of bad) expect(await fetchOperation('v'), JSON.stringify(b)).toMatchObject({ ok: false })
  })
})

describe('relação', () => {
  it('relationTargets: listas de texto passam, a falta vira vazio, outra forma é erro genérico', async () => {
    const targets = { bases: ['World/Places.base'], folders: ['World'] }
    mockFetch([200, { ...CONFIG, relationTargets: targets }], [200, { ...CONFIG, relationTargets: undefined }],
      [200, { ...CONFIG, relationTargets: { bases: [1], folders: [] } }], [200, { ...CONFIG, relationTargets: { bases: [] } }])
    expect(await fetchBaseConfig('v', 'b.base')).toMatchObject({ ok: true, data: { relationTargets: targets } })
    expect(await fetchBaseConfig('v', 'b.base')).toMatchObject({ ok: true, data: { relationTargets: { bases: [], folders: [] } } })
    expect(await fetchBaseConfig('v', 'b.base')).toMatchObject({ ok: false })
    expect(await fetchBaseConfig('v', 'b.base')).toMatchObject({ ok: false })
  })

  it('relations: alvo e limite passam, a falta vira vazio, outra forma é erro genérico', async () => {
    const relations = { place: { target: 'World', limit: 1 }, broad: { target: 'Zoo' } }
    mockFetch([200, { ...CONFIG, relations }], [200, { ...CONFIG, relations: undefined }],
      [200, { ...CONFIG, relations: { place: { target: 1 } } }], [200, { ...CONFIG, relations: { place: { target: 'World', limit: 2 } } }])
    expect(await fetchBaseConfig('v', 'b.base')).toMatchObject({ ok: true, data: { relations } })
    expect(await fetchBaseConfig('v', 'b.base')).toMatchObject({ ok: true, data: { relations: {} } })
    expect(await fetchBaseConfig('v', 'b.base')).toMatchObject({ ok: false })
    expect(await fetchBaseConfig('v', 'b.base')).toMatchObject({ ok: false })
  })

  it('prévia com os três números; outra forma é erro genérico', async () => {
    const op = { kind: 'retype', key: 'x', format: 'relation', relation: { target: 'World' } } as const
    const relation = { links: 1, linked: 2, loose: 3 }
    mockFetch([200, { ...PREVIEW, relation }], [200, { ...PREVIEW, relation: { links: 1 } }])
    expect(await previewOp('v', 'b.base', op)).toEqual({ ok: true, data: { ...PREVIEW, relation } })
    expect(await previewOp('v', 'b.base', op)).toMatchObject({ ok: false })
  })
})
