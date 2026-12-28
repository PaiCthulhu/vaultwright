import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/lib/db', () => ({ dbGetUserByUsername: vi.fn() }))
vi.mock('@/lib/auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  comparePassword: vi.fn(),
  hashPassword: vi.fn(),
}))

import * as db from '@/lib/db'
import { comparePassword, hashPassword, COOKIE_NAME } from '@/lib/auth'
import { resetLoginLimit } from '@/lib/login-limit'
import { MAX_REQUEST_BYTES } from '@/lib/json-body'
import { POST } from '@/app/api/auth/login/route'

const ana = {
  id: 1,
  uid: '01234567-89ab-cdef-0123-456789abcdef',
  username: 'ana',
  password_hash: 'ana-hash',
  is_admin: 0,
  created_at: '2026-01-01',
  display_name: null,
}

function req(body: BodyInit, headers: Record<string, string> = { 'Content-Type': 'application/json' }): NextRequest {
  return new NextRequest('http://test.local/api/auth/login', { method: 'POST', headers, body, duplex: 'half' })
}
const send = (body: unknown) => POST(req(JSON.stringify(body)))
const login = (username: unknown, password: unknown) => send({ username, password })

const T0 = 1_000_000_000

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret-32-chars-long-for-vitest-ok'
})

beforeEach(() => {
  // reset, não só clear: um `mockImplementationOnce` que sobrou não pode vazar para o teste seguinte
  vi.resetAllMocks()
  resetLoginLimit()
  // o hash fixo é gerado de novo em cada teste
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('vault-viewer.login-dummy-hash')]
  vi.mocked(db.dbGetUserByUsername).mockImplementation(name => (name === 'ana' ? ana : undefined))
  vi.mocked(comparePassword).mockImplementation(async (password, hash) => hash === 'ana-hash' && password === 'right')
  vi.mocked(hashPassword).mockImplementation(async () => 'dummy-hash')
  // só o relógio é falso: a leitura do corpo segue com os timers de verdade
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('POST /api/auth/login', () => {
  it('senha certa: 200 com o cookie de sessão', async () => {
    const res = await login('ana', 'right')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(res.cookies.get(COOKIE_NAME)?.value).toBeTruthy()
  })

  it('senha errada e nome inexistente: 401 com a mesma mensagem', async () => {
    const wrong = await login('ana', 'wrong')
    const ghost = await login('ghost', 'right')
    expect(wrong.status).toBe(401)
    expect(ghost.status).toBe(401)
    expect(await wrong.json()).toEqual({ error: 'Credenciais inválidas' })
    expect(await ghost.json()).toEqual({ error: 'Credenciais inválidas' })
    expect(wrong.cookies.get(COOKIE_NAME)).toBeUndefined()
  })

  it('nome inexistente confere a senha uma vez, contra o hash fixo', async () => {
    await login('ghost', 'x')
    expect(comparePassword).toHaveBeenCalledTimes(1)
    expect(comparePassword).toHaveBeenCalledWith('x', 'dummy-hash')
    await login('other', 'y')
    expect(comparePassword).toHaveBeenCalledTimes(2)
    // gerado uma vez só
    expect(hashPassword).toHaveBeenCalledTimes(1)
  })

  it('o hash fixo sai antes da busca no banco também quando o nome existe', async () => {
    expect((await login('ana', 'right')).status).toBe(200)
    expect(hashPassword).toHaveBeenCalledTimes(1)
    const hashAt = vi.mocked(hashPassword).mock.invocationCallOrder[0]
    const lookupAt = vi.mocked(db.dbGetUserByUsername).mock.invocationCallOrder[0]
    expect(hashAt).toBeLessThan(lookupAt)
    expect(comparePassword).toHaveBeenCalledWith('right', 'ana-hash')
    // as seguintes não geram de novo, exista o nome ou não
    await login('ghost', 'x')
    await login('ana', 'wrong')
    expect(hashPassword).toHaveBeenCalledTimes(1)
  })

  it('o nome que existe espera a geração do hash fixo, como o que não existe', async () => {
    let finish: (hash: string) => void = () => {}
    vi.mocked(hashPassword).mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve }))
    const pending = login('ana', 'right')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(hashPassword).toHaveBeenCalledTimes(1)
    expect(comparePassword).not.toHaveBeenCalled()
    finish('dummy-hash')
    expect((await pending).status).toBe(200)
    expect(comparePassword).toHaveBeenCalledWith('right', 'ana-hash')
  })

  it('o hash fixo só é gerado depois de passar pelo limite', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await send({ username: 'ana' })).status).toBe(400)
    expect(hashPassword).not.toHaveBeenCalled()
    for (let i = 0; i < 5; i++) await login('ana', 'wrong')
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('vault-viewer.login-dummy-hash')]
    vi.mocked(hashPassword).mockClear()
    expect((await login('ana', 'wrong')).status).toBe(429)
    expect(hashPassword).not.toHaveBeenCalled()
  })

  describe('hashPassword falhando ao gerar o hash fixo', () => {
    it('nome inexistente: a rota falha, não conta erro, solta a vaga e a próxima gera de novo', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.mocked(hashPassword).mockRejectedValueOnce(new Error('sem hash'))
      await expect(login('ghost', 'x')).rejects.toThrow('sem hash')
      expect(comparePassword).not.toHaveBeenCalled()

      // a falha não ficou guardada: a próxima gera o hash e responde normalmente
      expect((await login('ghost', 'x')).status).toBe(401)
      expect(hashPassword).toHaveBeenCalledTimes(2)
      expect(comparePassword).toHaveBeenLastCalledWith('x', 'dummy-hash')

      // se a falha tivesse contado como erro, ou prendido a vaga, a 5ª já seria 429
      for (let i = 0; i < 4; i++) expect((await login('ghost', 'x')).status).toBe(401)
      expect((await login('ghost', 'x')).status).toBe(429)
    })

    it('nome que existe: entra mesmo assim, e a próxima gera o hash de novo', async () => {
      vi.mocked(hashPassword).mockRejectedValueOnce(new Error('sem hash'))
      expect((await login('ana', 'right')).status).toBe(200)
      expect((await login('ghost', 'x')).status).toBe(401)
      expect(hashPassword).toHaveBeenCalledTimes(2)
    })

    it('com o banco também falhando, nenhuma rejeição fica solta', async () => {
      vi.mocked(hashPassword).mockRejectedValueOnce(new Error('sem hash'))
      vi.mocked(db.dbGetUserByUsername).mockImplementationOnce(() => {
        throw new Error('banco fora')
      })
      await expect(login('ana', 'right')).rejects.toThrow('banco fora')
      // dá tempo de uma rejeição solta aparecer antes do fim do teste
      await new Promise(resolve => setTimeout(resolve, 20))
      expect((await login('ana', 'right')).status).toBe(200)
    })
  })

  it('corpo malformado: 400 sem conferir senha nem tocar no limite', async () => {
    const fields: unknown[] = [
      { username: { a: 1 }, password: 'x' },
      { username: 5, password: 'x' },
      { username: '', password: 'x' },
      { username: 'ana', password: '' },
      { username: 'ana', password: 5 },
      { username: 'ana' },
    ]
    const notObjects: unknown[] = [['ana', 'right'], null, 5, 'ana']
    for (let round = 0; round < 3; round++) {
      for (const body of fields) {
        const res = await send(body)
        expect(res.status, JSON.stringify(body)).toBe(400)
        expect(await res.json()).toEqual({ error: 'Campos obrigatórios ausentes' })
      }
      for (const body of notObjects) {
        const res = await send(body)
        expect(res.status, JSON.stringify(body)).toBe(400)
        expect(await res.json()).toEqual({ error: 'Corpo inválido' })
      }
      const raw = await POST(req('{não é json'))
      expect(raw.status).toBe(400)
      expect(await raw.json()).toEqual({ error: 'JSON inválido' })
    }
    expect(comparePassword).not.toHaveBeenCalled()
    expect(db.dbGetUserByUsername).not.toHaveBeenCalled()
    // as 33 recusas não gastaram vaga da janela do servidor (20 a cada 10 s)
    for (let i = 0; i < 20; i++) expect((await login('ghost-' + i, 'x')).status).toBe(401)
  })

  it('só aceita JSON: 415 para formulário e sem Content-Type', async () => {
    const form = await POST(req('username=ana&password=right', { 'Content-Type': 'application/x-www-form-urlencoded' }))
    expect(form.status).toBe(415)
    expect(await form.json()).toEqual({ error: 'O corpo tem de ser application/json' })
    const plain = await POST(req(JSON.stringify({ username: 'ana', password: 'right' }), { 'Content-Type': 'text/plain' }))
    expect(plain.status).toBe(415)
    const none = await POST(req(JSON.stringify({ username: 'ana', password: 'right' }), {}))
    expect(none.status).toBe(415)
    const charset = await POST(
      req(JSON.stringify({ username: 'ana', password: 'right' }), { 'Content-Type': 'application/json; charset=utf-8' }),
    )
    expect(charset.status).toBe(200)
    expect(comparePassword).toHaveBeenCalledTimes(1)
  })

  it('corpo acima do teto: 413, com e sem Content-Length honesto', async () => {
    const big = JSON.stringify({ username: 'ana', password: 'a'.repeat(MAX_REQUEST_BYTES) })
    const json = { 'Content-Type': 'application/json' }

    const honest = await POST(req(big, { ...json, 'Content-Length': String(Buffer.byteLength(big)) }))
    expect(honest.status).toBe(413)
    expect(await honest.json()).toEqual({ error: 'Requisição grande demais' })

    // Content-Length mentindo, ou ausente num corpo em stream: o teto vale na leitura
    expect((await POST(req(big, { ...json, 'Content-Length': '40' }))).status).toBe(413)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(big)
        for (let i = 0; i < bytes.length; i += 16_384) controller.enqueue(bytes.subarray(i, i + 16_384))
        controller.close()
      },
    })
    const streamed = req(stream, json)
    expect(streamed.headers.get('content-length')).toBeNull()
    expect((await POST(streamed)).status).toBe(413)

    expect(comparePassword).not.toHaveBeenCalled()
    expect(db.dbGetUserByUsername).not.toHaveBeenCalled()
    // logo abaixo do teto passa
    const fits = JSON.stringify({ username: 'ana', password: 'right', pad: 'a'.repeat(MAX_REQUEST_BYTES - 100) })
    expect((await POST(req(fits))).status).toBe(200)
  })

  it('6ª tentativa errada seguida: 429 sem conferir a senha', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 5; i++) expect((await login('ana', 'wrong')).status).toBe(401)
    vi.mocked(comparePassword).mockClear()

    const res = await login('ana', 'wrong')
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('5')
    expect(await res.json()).toMatchObject({ retryAfterMs: 5_000 })

    // a senha certa, e o mesmo nome com outra grafia, também esperam
    expect((await login('ana', 'right')).status).toBe(429)
    expect((await login('ANA', 'right')).status).toBe(429)
    expect(comparePassword).not.toHaveBeenCalled()

    vi.setSystemTime(T0 + 5_000)
    expect((await login('ana', 'right')).status).toBe(200)
  })

  it('erro inesperado na conferência: a rota falha e a tentativa não conta', async () => {
    vi.mocked(comparePassword).mockRejectedValueOnce(new Error('bcrypt quebrou'))
    await expect(login('ana', 'wrong')).rejects.toThrow('bcrypt quebrou')
    vi.mocked(db.dbGetUserByUsername).mockImplementationOnce(() => {
      throw new Error('banco fora')
    })
    await expect(login('ana', 'wrong')).rejects.toThrow('banco fora')

    // se as duas tivessem contado (ou prendido a vaga), a senha certa esperaria
    for (let i = 0; i < 4; i++) expect((await login('ana', 'wrong')).status).toBe(401)
    expect((await login('ana', 'right')).status).toBe(200)
  })

  it('log: conta que existe sai com o nome entre aspas; a que não existe, sem o nome', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 6; i++) await login('ana', 'wrong')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('[login] conta em espera por 5 s: "ana"')

    warn.mockClear()
    // o que se digita no campo de usuário pode ser uma senha
    for (let i = 0; i < 5; i++) await login('senha-colada-aqui', 'x')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('[login] conta em espera por 5 s: nome desconhecido')
    expect(JSON.stringify(warn.mock.calls)).not.toContain('senha-colada-aqui')
  })
})

describe('nome digitado em outra composição', () => {
  const jose = { ...ana, username: 'Jos\u00e9' }

  it('acha a conta em NFC quando o nome como veio não existe', async () => {
    vi.mocked(db.dbGetUserByUsername).mockImplementation(name => (name === jose.username ? jose : undefined))
    expect((await login('Jose\u0301', 'right')).status).toBe(200)
    expect(vi.mocked(db.dbGetUserByUsername).mock.calls).toEqual([['Jose\u0301'], ['Jos\u00e9']])
  })

  it('o nome como veio vem primeiro', async () => {
    const nfd = { ...ana, username: 'Jose\u0301' }
    vi.mocked(db.dbGetUserByUsername).mockImplementation(name => (name === nfd.username ? nfd : undefined))
    expect((await login('Jose\u0301', 'right')).status).toBe(200)
    expect(db.dbGetUserByUsername).toHaveBeenCalledTimes(1)
  })
})
