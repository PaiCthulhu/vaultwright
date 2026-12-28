import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const db = {
  dbGetUserByUsername: vi.fn(),
  dbFindUsernameConflict: vi.fn(),
  dbCreateUser: vi.fn(),
}
vi.mock('@/lib/db', () => db)
vi.mock('@/lib/auth', () => ({ hashPassword: async () => 'hash' }))

const argv = process.argv

beforeEach(() => {
  vi.resetAllMocks()
  vi.resetModules()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  db.dbCreateUser.mockImplementation((username: string) => ({ id: 1, username }))
})

afterEach(() => {
  process.argv = argv
  vi.restoreAllMocks()
})

// O script roda ao ser importado: espera o código de saída ou a criação. O primeiro `exit` falso
// lança, para o script parar ali; o `catch` dele chama `exit` de novo, que não conta.
async function run(username: string): Promise<number | undefined> {
  process.argv = ['node', 'seed-admin', username, 'pw']
  const exit = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => {}) as typeof process.exit)
    .mockImplementationOnce(() => {
      throw new Error('exit')
    })
  await import('@/scripts/seed-admin')
  await vi.waitFor(() => expect(exit.mock.calls.length + db.dbCreateUser.mock.calls.length).toBeGreaterThan(0))
  return exit.mock.calls[0]?.[0] as number | undefined
}

describe('seed-admin', () => {
  it('nome recusado sai com 1 e a mensagem', async () => {
    expect(await run(' ana')).toBe(1)
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('espaço'))
    expect(db.dbCreateUser).not.toHaveBeenCalled()
  })

  it('nome que só difere na caixa de outro sai com 1', async () => {
    db.dbFindUsernameConflict.mockReturnValue({ id: 2, username: 'ana' })
    expect(await run('Ana')).toBe(1)
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"ana"'))
    expect(db.dbCreateUser).not.toHaveBeenCalled()
  })

  it('o mesmo nome já criado sai com 0', async () => {
    db.dbGetUserByUsername.mockReturnValue({ id: 2, username: 'ana' })
    expect(await run('ana')).toBe(0)
    expect(db.dbCreateUser).not.toHaveBeenCalled()
  })

  it('cria o admin com o nome em NFC', async () => {
    expect(await run('Jose\u0301')).toBeUndefined()
    expect(db.dbCreateUser).toHaveBeenCalledWith('Jos\u00e9', 'hash', true)
  })
})
