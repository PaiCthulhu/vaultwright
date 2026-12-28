import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import Database from 'better-sqlite3'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { VaultLevel } from '@/types'
import { isAccountId } from '@/lib/account-id'

type DbModule = typeof import('@/lib/db')

let tmpDir: string
let db: DbModule

beforeAll(async () => {
  // O getDb abre users.db em process.cwd(): aponta para uma pasta temporária
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-db-schema-'))
  vi.spyOn(process, 'cwd').mockReturnValue(tmpDir)
  vi.resetModules()
  db = await import('@/lib/db')
})

afterAll(() => {
  db.getDb().close()
  vi.restoreAllMocks()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

function columns(d: Database.Database): string[] {
  return (d.prepare('PRAGMA table_info(users)').all() as { name: string }[]).map((c) => c.name)
}

describe('schema de users', () => {
  it('applySchema em :memory: duas vezes não falha e cria display_name', () => {
    const mem = new Database(':memory:')
    db.applySchema(mem)
    db.applySchema(mem)
    expect(columns(mem).filter((c) => c === 'display_name')).toHaveLength(1)
    mem.close()
  })

  it('banco antigo sem a coluna ganha display_name e mantém os usuários', () => {
    const mem = new Database(':memory:')
    mem.exec(`
      CREATE TABLE users (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        username      TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        is_admin      INTEGER NOT NULL DEFAULT 0,
        created_at    TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `)
    mem.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run('ana', 'h')
    expect(columns(mem)).not.toContain('display_name')

    db.applySchema(mem)
    db.applySchema(mem)

    expect(columns(mem).filter((c) => c === 'display_name')).toHaveLength(1)
    const row = mem.prepare('SELECT * FROM users WHERE username = ?').get('ana') as {
      username: string
      display_name: string | null
    }
    expect(row.username).toBe('ana')
    expect(row.display_name).toBeNull()
    mem.close()
  })
})

describe('getDb', () => {
  // Banco em que o applySchema lança (uma VIEW chamada users faz o ALTER TABLE falhar),
  // com um `@/lib/db` novo apontando para ele.
  async function bancoQuebrado(): Promise<{ dir: string; file: string; fresh: DbModule }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-db-open-'))
    const file = path.join(dir, 'users.db')
    const pre = new Database(file)
    pre.exec('CREATE VIEW users AS SELECT 1 AS id')
    pre.close()
    vi.mocked(process.cwd).mockReturnValue(dir)
    vi.resetModules()
    const fresh: DbModule = await import('@/lib/db')
    return { dir, file, fresh }
  }

  function limpar(dir: string) {
    vi.mocked(process.cwd).mockReturnValue(tmpDir)
    // Limpeza sem lançar: com uma conexão vazada o Windows não deixa apagar o arquivo, e
    // o erro daqui esconderia a asserção que falhou.
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* fica na pasta temporária */
    }
  }

  it('se applySchema lança, fecha a conexão e a próxima chamada abre de novo com o schema', async () => {
    const { dir, file, fresh } = await bancoQuebrado()
    const close = vi.spyOn(Database.prototype, 'close')
    try {
      expect(() => fresh.getDb()).toThrow('Cannot add a column to a view')
      expect(close).toHaveBeenCalledTimes(1)

      // Conserta o banco por fora: a próxima chamada não pode devolver a conexão sem schema.
      const fix = new Database(file)
      fix.exec('DROP VIEW users')
      fix.close()
      const conn = fresh.getDb()
      expect(columns(conn)).toContain('display_name')
      expect(fresh.getDb()).toBe(conn)
      conn.close()
    } finally {
      close.mockRestore()
      limpar(dir)
    }
  })

  it('um erro no close não esconde o erro do applySchema', async () => {
    const { dir, fresh } = await bancoQuebrado()
    const realClose = Database.prototype.close
    // Fecha de verdade (para não prender o arquivo) e lança depois.
    const close = vi.spyOn(Database.prototype, 'close').mockImplementationOnce(function (this: Database.Database) {
      realClose.call(this)
      throw new Error('close falhou')
    })
    try {
      expect(() => fresh.getDb()).toThrow('Cannot add a column to a view')
      expect(close).toHaveBeenCalledTimes(1)
    } finally {
      close.mockRestore()
      limpar(dir)
    }
  })
})

function permColumns(d: Database.Database): string[] {
  return (d.prepare('PRAGMA table_info(vault_permissions)').all() as { name: string }[]).map(
    (c) => c.name,
  )
}

describe('schema de vault_permissions', () => {
  const USERS_ANTIGO = `
    CREATE TABLE users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      is_admin      INTEGER NOT NULL DEFAULT 0,
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `

  function bancoAntigo(): Database.Database {
    const mem = new Database(':memory:')
    mem.exec(`${USERS_ANTIGO}
      CREATE TABLE vault_permissions (
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        vault_slug TEXT NOT NULL,
        granted_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (user_id, vault_slug)
      );
    `)
    mem.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run('ana', 'h')
    mem.prepare('INSERT INTO vault_permissions (user_id, vault_slug) VALUES (1, ?)').run('my-vault')
    mem.prepare('INSERT INTO vault_permissions (user_id, vault_slug) VALUES (1, ?)').run('test-vault')
    return mem
  }

  function checkRecusa(mem: Database.Database) {
    expect(() =>
      mem.prepare("UPDATE vault_permissions SET level = 'admin' WHERE vault_slug = 'my-vault'").run(),
    ).toThrow(/CHECK constraint failed/)
    expect(() =>
      mem
        .prepare("INSERT INTO vault_permissions (user_id, vault_slug, level) VALUES (1, 'x-vault', 'Editor')")
        .run(),
    ).toThrow(/CHECK constraint failed/)
    mem.prepare("UPDATE vault_permissions SET level = 'editor' WHERE vault_slug = 'my-vault'").run()
    const row = mem
      .prepare("SELECT level FROM vault_permissions WHERE vault_slug = 'my-vault'")
      .get() as { level: string }
    expect(row.level).toBe('editor')
  }

  it('banco novo: vault_permissions tem level com default reader', () => {
    const mem = new Database(':memory:')
    db.applySchema(mem)
    mem.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run('ana', 'h')
    mem.prepare('INSERT INTO vault_permissions (user_id, vault_slug) VALUES (1, ?)').run('my-vault')
    const row = mem.prepare('SELECT level FROM vault_permissions').get() as { level: string }
    expect(row.level).toBe('reader')
    mem.close()
  })

  it('banco antigo sem level ganha a coluna e os acessos viram reader', () => {
    const mem = bancoAntigo()
    expect(permColumns(mem)).not.toContain('level')
    db.applySchema(mem)
    db.applySchema(mem)
    expect(permColumns(mem).filter((c) => c === 'level')).toHaveLength(1)
    const rows = mem
      .prepare('SELECT vault_slug, level FROM vault_permissions ORDER BY vault_slug')
      .all()
    expect(rows).toEqual([
      { vault_slug: 'my-vault', level: 'reader' },
      { vault_slug: 'test-vault', level: 'reader' },
    ])
    mem.close()
  })

  it('o CHECK recusa outro nível', () => {
    const migrado = bancoAntigo()
    db.applySchema(migrado)
    checkRecusa(migrado)
    migrado.close()

    const novo = new Database(':memory:')
    db.applySchema(novo)
    novo.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run('ana', 'h')
    novo.prepare('INSERT INTO vault_permissions (user_id, vault_slug) VALUES (1, ?)').run('my-vault')
    checkRecusa(novo)
    novo.close()
  })
})

describe('nível no banco', () => {
  it('grava e lê o nível de cada vault', () => {
    const u = db.dbCreateUser('nivel1', 'h')
    db.dbSetUserPermissions(u.id, [
      { slug: 'test-vault', level: 'editor' },
      { slug: 'my-vault', level: 'reader' },
    ])
    expect(db.dbGetUserVaultPermissions(u.id)).toEqual([
      { slug: 'my-vault', level: 'reader' },
      { slug: 'test-vault', level: 'editor' },
    ])
    expect(db.dbGetUserVaultLevel(u.id, 'test-vault')).toBe('editor')
    expect(db.dbGetUserVaultLevel(u.id, 'other')).toBeNull()
    expect(db.dbGetUserPermissions(u.id).sort()).toEqual(['my-vault', 'test-vault'])
    expect(db.dbUserHasVaultAccess(u.id, 'my-vault')).toBe(true)
  })

  it('regravar troca o nível e remove o que saiu', () => {
    const u = db.dbCreateUser('nivel2', 'h')
    db.dbSetUserPermissions(u.id, [
      { slug: 'my-vault', level: 'editor' },
      { slug: 'test-vault', level: 'editor' },
    ])
    db.dbSetUserPermissions(u.id, [{ slug: 'my-vault', level: 'reader' }])
    expect(db.dbGetUserVaultLevel(u.id, 'my-vault')).toBe('reader')
    expect(db.dbGetUserVaultLevel(u.id, 'test-vault')).toBeNull()
  })

  it('nível inválido ou slug repetido: lança e não muda nada', () => {
    const u = db.dbCreateUser('nivel3', 'h')
    db.dbSetUserPermissions(u.id, [{ slug: 'my-vault', level: 'editor' }])
    expect(() =>
      db.dbSetUserPermissions(u.id, [{ slug: 'test-vault', level: 'admin' as VaultLevel }]),
    ).toThrow()
    expect(() =>
      db.dbSetUserPermissions(u.id, [
        { slug: 'my-vault', level: 'reader' },
        { slug: 'my-vault', level: 'editor' },
      ]),
    ).toThrow()
    expect(db.dbGetUserVaultLevel(u.id, 'my-vault')).toBe('editor')
    expect(db.dbGetUserVaultLevel(u.id, 'test-vault')).toBeNull()
  })

  it('apagar os acessos de um vault tira só aquele slug, de todos os usuários', () => {
    const a = db.dbCreateUser('apaga1', 'h')
    const b = db.dbCreateUser('apaga2', 'h')
    db.dbSetUserPermissions(a.id, [
      { slug: 'gone-vault', level: 'editor' },
      { slug: 'my-vault', level: 'reader' },
      { slug: 'Gone-Vault', level: 'reader' },
    ])
    db.dbSetUserPermissions(b.id, [{ slug: 'gone-vault', level: 'reader' }])

    expect(db.dbDeleteVaultPermissions('gone-vault')).toBe(2)
    expect(db.dbGetUserVaultPermissions(a.id)).toEqual([
      { slug: 'Gone-Vault', level: 'reader' },
      { slug: 'my-vault', level: 'reader' },
    ])
    expect(db.dbGetUserVaultPermissions(b.id)).toEqual([])
    expect(db.dbDeleteVaultPermissions('gone-vault')).toBe(0)
  })
})

describe('display_name no banco', () => {
  it('currentUsername: o nome de agora, ou o do token se a conta não existe mais', () => {
    const u = db.dbCreateUser('ana', 'h')
    db.dbUpdateUser(u.id, { username: 'bia' })
    expect(db.currentUsername({ userId: u.id, username: 'ana' })).toBe('bia')
    db.dbDeleteUser(u.id)
    expect(db.currentUsername({ userId: u.id, username: 'ana' })).toBe('ana')
  })

  it('dbUpdateUser grava e limpa displayName', () => {
    const u = db.dbCreateUser('caio', 'h')
    db.dbUpdateUser(u.id, { displayName: 'Ana' })
    expect(db.dbGetUserById(u.id)?.display_name).toBe('Ana')
    db.dbUpdateUser(u.id, { username: 'caio2' })
    expect(db.dbGetUserById(u.id)?.display_name).toBe('Ana')
    db.dbUpdateUser(u.id, { displayName: null })
    expect(db.dbGetUserById(u.id)?.display_name).toBeNull()
  })
})

describe('uid da conta', () => {
  const USERS_SEM_UID = `
    CREATE TABLE users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      is_admin      INTEGER NOT NULL DEFAULT 0,
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `
  const uids = (d: Database.Database) =>
    (d.prepare('SELECT uid FROM users ORDER BY id').all() as { uid: string | null }[]).map((r) => r.uid)

  it('banco antigo ganha a coluna, um id por linha, que não muda na próxima abertura', () => {
    const mem = new Database(':memory:')
    mem.exec(USERS_SEM_UID)
    const ins = mem.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    ins.run('ana', 'h')
    ins.run('bia', 'h')

    db.applySchema(mem)
    const first = uids(mem)
    expect(first.every(isAccountId)).toBe(true)
    expect(new Set(first).size).toBe(2)

    db.applySchema(mem)
    expect(uids(mem)).toEqual(first)

    // linha criada por uma versão antiga do app, sem o uid
    ins.run('caio', 'h')
    db.applySchema(mem)
    expect(uids(mem).slice(0, 2)).toEqual(first)
    expect(isAccountId(uids(mem)[2])).toBe(true)

    expect(() => mem.prepare('UPDATE users SET uid = ? WHERE username = ?').run(first[0], 'bia')).toThrow(
      /UNIQUE/,
    )
    mem.close()
  })

  it('a migração pega a trava de escrita antes de olhar o banco', () => {
    const file = path.join(tmpDir, 'lock.db')
    const a = new Database(file)
    db.applySchema(a)
    const b = new Database(file, { timeout: 0 })
    a.exec('BEGIN IMMEDIATE')
    expect(() => db.applySchema(b)).toThrow(/locked/)
    a.exec('ROLLBACK')
    b.close()
    a.close()
  })

  it('dbCreateUser gera o uid e dbGetUserByUid acha a conta', () => {
    const u = db.dbCreateUser('uid1', 'h')
    expect(isAccountId(u.uid)).toBe(true)
    expect(db.dbGetUserByUid(u.uid)).toEqual(u)
    expect(db.dbGetUserByUid('nao-existe')).toBeUndefined()
  })

  it('linha criada sem uid com o banco já aberto: dbGetUserById grava um, e as leituras seguintes dão o mesmo', () => {
    const id = Number(
      db.getDb().prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run('antiga', 'h').lastInsertRowid,
    )
    const first = db.dbGetUserById(id)!
    expect(isAccountId(first.uid)).toBe(true)
    expect(first.username).toBe('antiga')
    expect(db.dbGetUserById(id)).toEqual(first)
    expect(db.dbGetUserByUid(first.uid)).toEqual(first)
    expect(db.dbGetUserById(id + 1000)).toBeUndefined()
  })

  it('outro processo grava o uid entre a leitura e a escrita: vale o que ficou no banco', () => {
    const conn = db.getDb()
    const id = Number(conn.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run('corrida', 'h').lastInsertRowid)
    const other = '11111111-1111-4111-8111-111111111111'
    const real = conn.prepare.bind(conn)
    const prepare = vi.spyOn(conn, 'prepare').mockImplementation(((sql: string) => {
      if (sql.startsWith('UPDATE')) real('UPDATE users SET uid = ? WHERE id = ?').run(other, id)
      return real(sql)
    }) as typeof conn.prepare)
    try {
      expect(db.dbGetUserById(id)?.uid).toBe(other)
    } finally {
      prepare.mockRestore()
    }
    expect(db.dbGetUserById(id)?.uid).toBe(other)
  })

  it('dbGetPeople só devolve contas que existem, mesmo com mais ids que o limite do SQLite', () => {
    const a = db.dbCreateUser('uid2', 'h', false, 'Ana Souza')
    const b = db.dbCreateUser('uid3', 'h')
    const unknown = Array.from({ length: 40_000 }, (_, i) => `x${i}`)
    expect(db.dbGetPeople([a.uid, ...unknown, b.uid, a.uid])).toEqual(
      new Map([
        [a.uid, { username: 'uid2', displayName: 'Ana Souza' }],
        [b.uid, { username: 'uid3', displayName: null }],
      ]),
    )
    const prepare = vi.spyOn(db.getDb(), 'prepare')
    expect(db.dbGetPeople([])).toEqual(new Map())
    expect(prepare).not.toHaveBeenCalled()
    prepare.mockRestore()
  })

  it('dbFindUsernameConflict compara sem caixa nem composição e poupa a própria conta', () => {
    const u = db.dbCreateUser('Jos\u00e9', 'h')
    expect(db.dbFindUsernameConflict('JOSE\u0301')?.id).toBe(u.id)
    expect(db.dbFindUsernameConflict('jos\u00e9', u.id)).toBeUndefined()
    expect(db.dbFindUsernameConflict('josias')).toBeUndefined()
  })
})
