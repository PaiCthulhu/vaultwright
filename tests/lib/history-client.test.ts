import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HISTORY_ERROR_KEYS, fetchDeleted, fetchHistory, fetchVersion, restoreNote } from '@/lib/history-client'
import { getDict } from '@/lib/i18n'

const ITEM = {
  id: 7, at: 1_798_000_000_000, source: 'app', username: 'ana', displayName: 'Ana', operationId: null,
  changes: [{ kind: 'property', key: 'status', before: 'a', after: null }],
}
const LIST = { current: 'saved', versions: [ITEM], next: null }
const RENDERED = { title: 'N', html: '<p>x</p>', css: '', properties: [], removed: [], raw: null }
const VIEW = { version: ITEM, rendered: RENDERED, marks: [['status', 'm']], isCurrent: false }

let fetchMock: ReturnType<typeof vi.fn>
const reply = (status: number, body: unknown) => ({ status, type: 'basic', json: async () => body })
const answer = (status: number, body: unknown) => fetchMock.mockResolvedValue(reply(status, body))

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('endereços e opções', () => {
  it('codifica o caminho, não segue redirecionamento e não usa cache', async () => {
    answer(200, LIST)
    await fetchHistory('v', 'A & B/Nota #1', 12)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/vault/v/history?path=A%20%26%20B%2FNota%20%231&before=12')
    expect(init).toMatchObject({ redirect: 'manual', cache: 'no-store' })
  })

  it('a versão, a atual, as apagadas e o corpo da restauração', async () => {
    answer(200, VIEW)
    await fetchVersion('v', 'N', 7)
    await fetchVersion('v', 'N', 'current')
    answer(200, { notes: [] })
    await fetchDeleted('v')
    answer(200, { path: 'N' })
    expect(await restoreNote('v', 'n', 7)).toEqual({ ok: true, data: 'N' })
    expect(fetchMock.mock.calls.map(c => c[0])).toEqual([
      '/api/vault/v/history/version?path=N&id=7', '/api/vault/v/history/version?path=N&id=current',
      '/api/vault/v/history/deleted', '/api/vault/v/history/restore',
    ])
    expect(fetchMock.mock.calls[3][1]).toMatchObject({ method: 'POST', body: '{"path":"n","version":7}' })
  })
})

describe('respostas validadas', () => {
  it('aceita o que a rota manda', async () => {
    const operation = { id: 'OP', op: { kind: 'rename', key: 'a', to: 'b' }, notes: 3, undoable: false }
    const list = {
      current: 'unsaved', next: 3,
      versions: [
        { ...ITEM, source: 'operation', operation, moreChanges: 2 }, { ...ITEM, operation: { ...operation, op: null } },
        { ...ITEM, changes: [], damaged: true }, { ...ITEM, changes: [{ kind: 'renamed', from: 'X' }, { kind: 'body' }] },
      ],
    }
    answer(200, list)
    expect(await fetchHistory('v', 'N')).toEqual({ ok: true, data: list })
    answer(200, { ...VIEW, version: null, marks: null, rendered: { ...RENDERED, raw: 'cru' } })
    expect((await fetchVersion('v', 'N', 'current')).ok).toBe(true)
  })

  it.each([
    ['lista sem versões', () => fetchHistory('v', 'N'), { current: 'saved', next: null }],
    ['`current` desconhecido', () => fetchHistory('v', 'N'), { ...LIST, current: 'x' }],
    ['valor que não é texto', () => fetchHistory('v', 'N'),
      { ...LIST, versions: [{ ...ITEM, changes: [{ kind: 'property', key: 'a', before: 1, after: null }] }] }],
    ['operação malformada', () => fetchHistory('v', 'N'), { ...LIST, versions: [{ ...ITEM, operation: { op: {} } }] }],
    ['versão sem render', () => fetchVersion('v', 'N', 7), { ...VIEW, rendered: null }],
    ['marcas malformadas', () => fetchVersion('v', 'N', 7), { ...VIEW, marks: { a: 'b' } }],
    ['versão null fora da atual', () => fetchVersion('v', 'N', 7), { ...VIEW, version: null }],
    ['apagadas', () => fetchDeleted('v'), { notes: [{ path: 'x' }] }],
    ['restauração sem caminho', () => restoreNote('v', 'N', 7), {}],
    ['página de login', () => fetchHistory('v', 'N'), null],
  ] as const)('recusa: %s', async (_name, run, body) => {
    answer(200, body)
    expect(await run()).toMatchObject({ ok: false, errorKey: 'history.error.generic' })
  })
})

describe('erros', () => {
  it('redirecionamento opaco é sessão vencida', async () => {
    fetchMock.mockResolvedValue({ status: 0, type: 'opaqueredirect', json: async () => null })
    expect(await fetchHistory('v', 'N')).toEqual({ ok: false, status: 401, errorKey: 'history.error.session' })
  })

  it.each([
    [403, undefined, 'forbidden'], [404, 'note', 'note'], [404, 'version', 'version'], [404, undefined, 'note'],
    [422, 'no-content', 'no-content'], [422, 'damaged', 'damaged'], [409, 'exists', 'exists'], [409, 'changed', 'changed'],
    [409, 'pending', 'pending'], [409, 'running', 'running'], [409, 'outro', 'generic'], [503, 'unavailable', 'unavailable'],
    [400, 'path', 'generic'], [500, undefined, 'generic'],
  ])('%i %s vira %s', async (status, code, key) => {
    answer(status, { error: 'x', code })
    expect(await restoreNote('v', 'N', 7)).toEqual({ ok: false, status, errorKey: `history.error.${key}` })
  })

  it('sem resposta: ao restaurar, não se sabe se valeu', async () => {
    fetchMock.mockRejectedValue(new TypeError('rede'))
    expect(await fetchHistory('v', 'N')).toMatchObject({ status: 0, errorKey: 'history.error.network' })
    expect(await restoreNote('v', 'N', 7)).toMatchObject({ status: 0, errorKey: 'history.error.unsure' })
  })

  it('toda chave de erro existe nos dois dicionários', () => {
    for (const code of ['en', 'pt-BR']) {
      const dict = getDict(code)
      expect(HISTORY_ERROR_KEYS.filter(k => !Object.hasOwn(dict, k)), code).toEqual([])
    }
  })
})

describe('429 e cancelamento', () => {
  it('reenvia no 429 e avisa que espera', async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValueOnce(reply(429, { retryAfterMs: 1000 })).mockResolvedValueOnce(reply(200, { path: 'N' }))
    const onWait = vi.fn()
    const done = restoreNote('v', 'N', 7, { onWait })
    await vi.advanceTimersByTimeAsync(1000)
    expect(await done).toEqual({ ok: true, data: 'N' })
    expect(onWait.mock.calls).toEqual([[true], [false]])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('429 até o fim do prazo: ocupado', async () => {
    vi.useFakeTimers()
    answer(429, { retryAfterMs: 5000 })
    const done = restoreNote('v', 'N', 7)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await done).toMatchObject({ status: 429, errorKey: 'history.error.busy' })
  })

  it('o `signal` interrompe a requisição em voo, e nenhuma nova começa depois dele', async () => {
    let seen: AbortSignal | undefined
    fetchMock.mockImplementation((_u: string, init: RequestInit) => new Promise((_r, reject) => {
      seen = init.signal!
      seen.addEventListener('abort', () => reject(new Error('abort')))
    }))
    const ctrl = new AbortController()
    const done = fetchVersion('v', 'N', 7, ctrl.signal)
    ctrl.abort()
    expect((await done).ok).toBe(false)
    expect(seen!.aborted).toBe(true)
    await fetchVersion('v', 'N', 7, ctrl.signal)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
