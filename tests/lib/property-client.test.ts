import { describe, it, expect, vi, afterEach } from 'vitest'
import type { PageProperty } from '../../builder/types'
import {
  fetchPropertyOptions, fetchPropertyValues, isPageProperty, patchProperty, propertyErrorKey, PROPERTY_ERROR_KEYS,
} from '../../lib/property-client'
import { IMAGE_VALUE_ERROR, TYPE_CHANGE_ERROR } from '../../lib/property-messages'
import { en } from '../../lib/i18n/en'
import { ptBR } from '../../lib/i18n/pt-BR'

const ROW: PageProperty = { key: 'status', type: 'text', value: 'ok', html: 'ok' }

function mockFetch(status: number, body: unknown, extra: Partial<Response> = {}) {
  const fn = vi.fn(async () => ({
    status, type: 'basic', json: async () => body, ...extra,
  }) as unknown as Response)
  vi.stubGlobal('fetch', fn)
  return fn
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('patchProperty', () => {
  it('manda PATCH em JSON, sem confirm quando é false ou ausente', async () => {
    const fn = mockFetch(200, { property: ROW })
    const res = await patchProperty('my vault', { path: 'Notes/My Note', key: 'status', value: 'ok', expected: 'x' })
    expect(res).toEqual({ ok: true, property: ROW })
    const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/vault/my%20vault/properties')
    expect(init.method).toBe('PATCH')
    expect(init.redirect).toBe('manual')
    expect(init.cache).toBe('no-store')
    expect(JSON.parse(init.body as string)).toEqual({ path: 'Notes/My Note', key: 'status', value: 'ok', expected: 'x' })
    await patchProperty('v', { path: 'a', key: 'k', value: null, expected: null, confirm: false })
    const init2 = (fn.mock.calls[1] as unknown as [string, RequestInit])[1]
    expect(Object.hasOwn(JSON.parse(init2.body as string), 'confirm')).toBe(false)
  })

  it('manda confirm: true quando é true', async () => {
    const fn = mockFetch(200, { property: ROW })
    await patchProperty('v', { path: 'a', key: 'k', value: 1, expected: 2, confirm: true })
    const init = (fn.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(JSON.parse(init.body as string).confirm).toBe(true)
  })

  it('200 com corpo errado vira generic com status 200', async () => {
    mockFetch(200, { property: { key: 1 } })
    expect(await patchProperty('v', { path: 'a', key: 'k', value: 1, expected: 2 }))
      .toEqual({ ok: false, status: 200, errorKey: 'properties.error.generic' })
  })

  it('redirecionamento opaco conta como 401', async () => {
    mockFetch(0, null, { type: 'opaqueredirect' })
    expect(await patchProperty('v', { path: 'a', key: 'k', value: 1, expected: 2 }))
      .toEqual({ ok: false, status: 401, errorKey: 'properties.error.session' })
  })

  it('fetch que lança dá status 0 e network', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('x') }))
    expect(await patchProperty('v', { path: 'a', key: 'k', value: 1, expected: 2 }))
      .toEqual({ ok: false, status: 0, errorKey: 'properties.error.network' })
  })

  it('estourar os 30 s aborta e dá status 0', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn((_u: string, init: RequestInit) => new Promise((_r, rej) => {
      init.signal!.addEventListener('abort', () => rej(new DOMException('abort', 'AbortError')))
    })))
    const p = patchProperty('v', { path: 'a', key: 'k', value: 1, expected: 2 })
    await vi.advanceTimersByTimeAsync(30_000)
    const res = await p
    expect(res.ok).toBe(false)
    expect(!res.ok && res.status).toBe(0)
  })

  it('409 com property leva a linha atual; sem property não leva', async () => {
    mockFetch(409, { error: 'x', property: ROW })
    expect(await patchProperty('v', { path: 'a', key: 'k', value: 1, expected: 2 }))
      .toEqual({ ok: false, status: 409, errorKey: 'properties.error.conflict', property: ROW })
    mockFetch(409, { error: 'x' })
    const res = await patchProperty('v', { path: 'a', key: 'k', value: 1, expected: 2 })
    expect(res).toEqual({ ok: false, status: 409, errorKey: 'properties.error.conflict' })
  })

  it('400 usa a mensagem da API e se o valor mandado era null', async () => {
    mockFetch(400, { error: TYPE_CHANGE_ERROR })
    expect(await patchProperty('v', { path: 'a', key: 'k', value: null, expected: 2 }))
      .toMatchObject({ errorKey: 'properties.error.clearChangesType' })
    expect(await patchProperty('v', { path: 'a', key: 'k', value: 3, expected: 2 }))
      .toMatchObject({ errorKey: 'properties.error.valueChangesType' })
  })
})

describe('propertyErrorKey', () => {
  const k = (x: string) => 'properties.error.' + x
  it('mapeia a tabela inteira', () => {
    expect(propertyErrorKey(0, null, false)).toBe(k('network'))
    expect(propertyErrorKey(401, null, false)).toBe(k('session'))
    expect(propertyErrorKey(403, null, false)).toBe(k('forbidden'))
    expect(propertyErrorKey(404, null, false)).toBe(k('gone'))
    expect(propertyErrorKey(409, null, false)).toBe(k('conflict'))
    expect(propertyErrorKey(400, TYPE_CHANGE_ERROR, true)).toBe(k('clearChangesType'))
    expect(propertyErrorKey(400, TYPE_CHANGE_ERROR, false)).toBe(k('valueChangesType'))
    expect(propertyErrorKey(400, IMAGE_VALUE_ERROR, false)).toBe(k('image'))
    expect(propertyErrorKey(400, 'outra coisa', false)).toBe(k('invalid'))
    expect(propertyErrorKey(400, null, false)).toBe(k('invalid'))
    expect(propertyErrorKey(422, 'x', false)).toBe(k('unsupported'))
    expect(propertyErrorKey(503, null, false)).toBe(k('unavailable'))
    expect(propertyErrorKey(500, null, false)).toBe(k('generic'))
  })
})

describe('patchProperty com create', () => {
  const base = { path: 'A', key: 'games', value: ['[[Nova]]'], expected: [] }
  const create = [{ item: '[[Nova]]', folder: 'Games' }]

  it('manda value e create no mesmo corpo; sem create, a chave não vai', async () => {
    const fn = mockFetch(200, { property: ROW, created: ['Games/Nova'] })
    expect((await patchProperty('v', { ...base, create })).ok).toBe(true)
    await patchProperty('v', { ...base, create: [] })
    const bodies = (fn.mock.calls as unknown as [string, RequestInit][]).map(c => JSON.parse(String(c[1].body)))
    expect(bodies[0]).toMatchObject({ value: ['[[Nova]]'], create })
    expect(bodies[1]).not.toHaveProperty('create')
  })

  it.each([
    [403, 'create-disabled', 'createDisabled'], [400, 'create-invalid', 'createInvalid'],
    [409, 'create-exists', 'createExists'], [409, 'create-place', 'createPlace'], [400, 'relation-limit', 'relationLimit'],
  ])('%i %s tem mensagem própria', async (status, code, key) => {
    mockFetch(status, { error: 'x', code })
    const res = await patchProperty('v', { ...base, create })
    expect(res).toMatchObject({ ok: false, errorKey: 'properties.error.' + key })
    expect(res).not.toHaveProperty('leftover')
    expect(PROPERTY_ERROR_KEYS).toContain('properties.error.' + key)
  })

  it('code desconhecido (ou de Object.prototype) cai no status', async () => {
    mockFetch(409, { error: 'x', code: 'constructor' })
    expect(await patchProperty('v', base)).toMatchObject({ errorKey: 'properties.error.conflict' })
  })

  it.each([['create-exists', 'createExists'], ['create-place', 'createPlace'], ['create-invalid', 'createInvalid']])(
    '%s com o item: a mensagem que cita o nome', async (code, key) => {
      mockFetch(409, { error: 'x', code, item: '[[Nova]]' })
      expect(await patchProperty('v', { ...base, create })).toMatchObject({ errorKey: `properties.error.${key}Named`, name: 'Nova' })
      expect(PROPERTY_ERROR_KEYS).toContain(`properties.error.${key}Named`)
      mockFetch(409, { error: 'x', code, item: 3 })
      expect(await patchProperty('v', { ...base, create })).toMatchObject({ errorKey: 'properties.error.' + key })
    })

  it('leftover traz só os caminhos', async () => {
    mockFetch(500, { error: 'x', leftover: ['Games/Nova', 3] })
    expect(await patchProperty('v', { ...base, create })).toMatchObject({ leftover: ['Games/Nova'] })
  })
})

describe('isPageProperty', () => {
  it('aceita uma linha válida e recusa o resto', () => {
    expect(isPageProperty(ROW)).toBe(true)
    expect(isPageProperty(null)).toBe(false)
    expect(isPageProperty({ key: 'a', type: 'text' })).toBe(false)
    expect(isPageProperty({ ...ROW, html: 1 })).toBe(false)
  })
})

describe('fetchPropertyValues', () => {
  it('filtra o que não é string e codifica a chave', async () => {
    const fn = mockFetch(200, { values: ['a', 1, null, 'b'] })
    expect(await fetchPropertyValues('my vault', 'a&b')).toEqual(['a', 'b'])
    const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/vault/my%20vault/property-values?key=a%26b')
    expect(init.redirect).toBe('manual')
    expect(init.cache).toBe('no-store')
  })

  it('com base, manda o caminho da base codificado; sem ela, nem o parâmetro', async () => {
    const fn = mockFetch(200, { values: ['a'] })
    expect(await fetchPropertyValues('v', 'k', 'Notes/My Base.base')).toEqual(['a'])
    expect((fn.mock.calls[0] as unknown as [string])[0])
      .toBe('/api/vault/v/property-values?key=k&base=Notes%2FMy%20Base.base')
    await fetchPropertyValues('v', 'k', undefined)
    expect((fn.mock.calls[1] as unknown as [string])[0]).toBe('/api/vault/v/property-values?key=k')
  })

  it('403, corpo sem array e redirecionamento dão null', async () => {
    mockFetch(403, { error: 'x' })
    expect(await fetchPropertyValues('v', 'k')).toBeNull()
    mockFetch(200, { values: 'x' })
    expect(await fetchPropertyValues('v', 'k')).toBeNull()
    mockFetch(0, null, { type: 'opaqueredirect' })
    expect(await fetchPropertyValues('v', 'k')).toBeNull()
  })
})

describe('fetchPropertyOptions', () => {
  it('sem relation devolve relation null', async () => {
    mockFetch(200, { values: ['a'] })
    expect(await fetchPropertyOptions('v', 'k')).toEqual({ values: ['a'], relation: null })
  })
  it('com relation filtra candidato malformado e resolved não texto', async () => {
    mockFetch(200, {
      values: [],
      relation: {
        candidates: [{ link: '[[A]]', label: 'A', path: 'G/A' }, { link: '[[B]]', label: 'B' }, null],
        resolved: { '[[a|x]]': 'G/A', '[[b]]': 5 },
      },
    })
    expect(await fetchPropertyOptions('v', 'k')).toEqual({
      values: [],
      relation: { candidates: [{ link: '[[A]]', label: 'A', path: 'G/A' }], resolved: { '[[a|x]]': 'G/A' } },
    })
  })
  it('com relation descarta lugar e nota de fora malformados, motivo e limite desconhecidos', async () => {
    const place = { folder: 'G', fill: [{ key: 'k', value: ['a'] }, { key: 'n', value: 2 }], ask: ['t'] }
    const note = { link: '[[C]]', label: 'C', path: 'G/C', ask: ['t'] }
    mockFetch(200, {
      values: [],
      relation: {
        candidates: [], resolved: {},
        outside: [note, { ...note, ask: 't' }, { ...note, ask: [1] }, { ...note, path: 1 }, null],
        places: [
          place, { ...place, folder: 1 }, { ...place, fill: [{ key: 'k' }] }, { ...place, fill: [{ key: 'k', value: [1] }] },
          { ...place, fill: [{ key: 'k', value: null }] }, { ...place, ask: undefined }, 'x',
        ],
        problem: 'other', limit: 2,
      },
    })
    expect((await fetchPropertyOptions('v', 'k'))?.relation)
      .toStrictEqual({ candidates: [], resolved: {}, outside: [note], places: [place] })
    mockFetch(200, { values: [], relation: { candidates: [], resolved: {}, outside: [], places: [], problem: 'no-place', limit: 1 } })
    expect((await fetchPropertyOptions('v', 'k'))?.relation)
      .toStrictEqual({ candidates: [], resolved: {}, outside: [], places: [], problem: 'no-place', limit: 1 })
  })
  it('500 dá null', async () => {
    mockFetch(500, { error: 'x' })
    expect(await fetchPropertyOptions('v', 'k')).toBeNull()
  })
})

describe('dicionários', () => {
  it('toda chave de erro existe em en e em pt-BR', () => {
    for (const key of PROPERTY_ERROR_KEYS) {
      expect(en[key], key).toBeTruthy()
      expect(ptBR[key], key).toBeTruthy()
    }
  })

  it('os textos de mudança de tipo são os combinados', () => {
    expect(en['properties.error.clearChangesType']).toBe("Clearing this value would change the property's type")
    expect(en['properties.error.valueChangesType']).toBe("This value would change the property's type")
    expect(ptBR['properties.error.clearChangesType']).toBe('Limpar mudaria o tipo da propriedade')
    expect(ptBR['properties.error.valueChangesType']).toBe('Esse valor mudaria o tipo da propriedade')
  })
})

describe('patchProperty: 429', () => {
  it('reenvia a mesma requisição e devolve o sucesso; repassa onWait', async () => {
    vi.useFakeTimers()
    const answers = [
      { status: 429, body: { error: 'busy', retryAfterMs: 500 } },
      { status: 200, body: { property: ROW } },
    ]
    const fn = vi.fn(async () => {
      const a = answers.shift()!
      return { status: a.status, type: 'basic', json: async () => a.body } as unknown as Response
    })
    vi.stubGlobal('fetch', fn)
    const onWait = vi.fn()
    const p = patchProperty('v', { path: 'a', key: 'status', value: 'ok', expected: 'x' }, { onWait })
    await vi.advanceTimersByTimeAsync(600)
    expect(await p).toEqual({ ok: true, property: ROW })
    expect(fn).toHaveBeenCalledTimes(2)
    const [a, b] = fn.mock.calls as unknown as [string, RequestInit][]
    expect(b[0]).toBe(a[0])
    expect(b[1].method).toBe('PATCH')
    expect(b[1].body).toBe(a[1].body)
    expect(onWait.mock.calls).toEqual([[true], [false]])
  })

  it('429 até o fim devolve a chave busy, que existe nos dois dicionários', async () => {
    vi.useFakeTimers()
    const fn = mockFetch(429, { error: 'busy', retryAfterMs: 5000 })
    const p = patchProperty('v', { path: 'a', key: 'k', value: 'x', expected: 'y' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await p).toEqual({ ok: false, status: 429, errorKey: 'properties.error.busy' })
    expect(fn.mock.calls.length).toBe(6)
    expect(PROPERTY_ERROR_KEYS).toContain('properties.error.busy')
  })
})
