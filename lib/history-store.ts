// Histórico de versões das notas: um SQLite por vault, em `.vaultwright/history.db`. É cópia
// do passado, nunca a fonte: se sumir, nenhuma nota se perde.
//   - Tudo é síncrono, e comparar com a última versão e gravar ficam na mesma transação
//     `immediate`: o servidor e o script `properties.ts` escrevem no mesmo arquivo, e nenhum
//     dos dois pode decidir com base num estado que o outro já mudou.
//   - Sem WAL e com a conexão fechada quando ociosa: não sobram `-wal`/`-shm` ao lado, e uma
//     pasta sincronizada copia um banco inteiro.
//   - O caminho de uma nota (sem `.md`, com `/`) é comparado exato, inclusive a caixa e a
//     forma do acento: num disco que diferencia caixa, `P/M` e `P/m` são duas notas. Quem sabe
//     que a nota só mudou de grafia chama `rename`.
//   - A ordem das versões é a do `id`, não a da data: o relógio pode voltar.
import { AsyncLocalStorage } from 'async_hooks'
import { createHash } from 'crypto'
import fs from 'fs'
import path from 'path'
import { deflateSync, inflateSync } from 'zlib'
import Database from 'better-sqlite3'

export type VersionSource = 'baseline' | 'app' | 'external' | 'operation' | 'restore' | 'undo'

export interface VersionMeta {
  source: VersionSource
  username?: string
  /** O id da conta de `username` (`users.uid`). */
  userUid?: string
  operationId?: string
}

export interface HistoryVersion {
  id: number
  noteId: number
  /** Caminho sem `.md`, na época. */
  path: string
  /** sha256 dos bytes; null = a nota foi apagada. */
  hash: string | null
  at: number
  source: VersionSource
  username: string | null
  /** null = sem conta, ou gravada antes de o id existir. */
  userUid: string | null
  operationId: string | null
}

export interface NoteStat {
  mtimeMs: number
  ctimeMs: number
  size: number
}

export interface LiveNote {
  noteId: number
  path: string
  hash: string
  stat: NoteStat | null
}

export type OperationState = 'running' | 'done' | 'abandoned' | 'undone'
/** O `.base`, o `types.json` do Obsidian e o `properties.json` do `.vaultwright`. */
export type OperationFile = 'base' | 'types' | 'config'

/** Uma operação em massa nas propriedades de uma base. */
export interface StoredOperation {
  id: string
  base: string
  op: Record<string, unknown>
  plan: Record<string, unknown>
  username: string
  userUid: string | null
  startedAt: number
  finishedAt: number | null
  state: OperationState
  /** Terminou, e o antes e o depois de tudo o que ela gravou estão guardados. */
  complete: boolean
}

export interface OperationNote {
  noteId: number
  /** O caminho de hoje, sem `.md`. */
  path: string
  deleted: boolean
  /** Hashes: como a nota estava antes da operação e como ela a deixou. */
  before: string
  after: string
  /** A nota pode ter sido editada entre duas gravações da operação: o `before` não tem essa edição. */
  mixed: boolean
}

export interface HistoryDb {
  /** A última versão da nota, inclusive a marca de apagada. */
  last(path: string): HistoryVersion | null
  /** Guarda os bytes como versão nova; `null` = iguais aos da última. */
  record(path: string, bytes: Buffer, meta: VersionMeta, at?: number): HistoryVersion | null
  /**
   * Antes de uma escrita do app: guarda `before` (se ainda não é a última versão) e anota o que
   * vai ser gravado. `before` null = o arquivo não existe. Devolve o número da intenção.
   */
  openIntent(path: string, before: Buffer | null, after: Buffer, meta: VersionMeta): number
  /** A escrita aconteceu: a intenção vira versão, mesmo expirada. Já fechada, nenhuma versão entra. */
  confirmIntent(id: number): void
  /** A escrita não aconteceu. */
  cancelIntent(id: number): void
  /** As notas que a operação anunciou que ia gravar, sem se saber se gravou. */
  openIntents(operationId: string): string[]
  /**
   * Descarta as intenções abertas antes de `olderThan` (ms epoch). A de uma operação que pode ter
   * sido gravada deixa a operação sem ser `complete` para sempre; a que não foi gravada ainda pode
   * ser confirmada até a varredura que vier depois do fim da operação.
   */
  dropStaleIntents(olderThan: number): void
  /** Marca a nota como apagada. Sem histórico, ou já apagada, não faz nada. */
  markDeleted(path: string, at?: number): void
  /**
   * A nota mudou de caminho: o histórico segue com ela, com as intenções abertas, e a mudança
   * vira uma versão. `false` (nada muda) = `to` já tem histórico, ou `from` não é uma nota viva.
   */
  rename(from: string, to: string, at?: number): boolean
  /** As notas não apagadas, com o hash da última versão. */
  live(): LiveNote[]
  /** O stat do arquivo com o conteúdo da última versão. Uma versão nova o apaga. */
  setStat(path: string, stat: NoteStat): void
  /** Da mais nova para a mais velha. `next` é o `before` da página seguinte. */
  versions(path: string, opts: { limit: number; before?: number }): { versions: HistoryVersion[]; next: number | null }
  version(id: number): HistoryVersion | null
  /** A versão anterior da mesma nota. */
  previous(v: HistoryVersion): HistoryVersion | null
  /** Lança `DamagedContent` se o conteúdo não estiver inteiro. */
  content(hash: string): Buffer
  /** As notas apagadas, a mais recente primeiro. `versionId` = a última com conteúdo. */
  deleted(): { path: string; at: number; versionId: number }[]
  /** Para onde foi a última nota que teve cada caminho: só as que hoje vivem noutro. */
  movedTo(paths: string[]): Map<string, string>

  // Os pares antes/depois das notas entram sozinhos, com as versões de origem `operation`.

  /** Registra a operação, em andamento. Já registrada, não muda nada. */
  beginOperation(o: Pick<StoredOperation, 'id' | 'base' | 'op' | 'plan' | 'username' | 'startedAt'> & { userUid?: string }): void
  /**
   * `written` = as notas que a operação gravou, em todas as rodadas, com o caminho que cada uma
   * tinha na hora: todas precisam de par. `lost` = alguma gravação não passou pelo histórico, e a
   * operação nunca mais é `complete`. Uma desfeita não volta a outro estado.
   */
  finishOperation(id: string, state: 'done' | 'abandoned', opts: { written: string[]; lost?: boolean; at?: number }): void
  /** Só o estado muda: o resto continua o da operação. */
  finishOperation(id: string, state: 'undone'): void
  operation(id: string): StoredOperation | null
  /** Da mais nova para a mais velha. */
  operations(opts?: { base?: string; limit?: number }): StoredOperation[]
  operationNotes(id: string): OperationNote[]
  /**
   * Guarda um arquivo de configuração antes ou depois de uma rodada; `bytes` null = não existe.
   * Valem o primeiro `before` e o último `after`. Se o arquivo pode ter mudado por fora entre duas
   * rodadas, a operação nunca mais é `complete`: voltar o arquivo apagaria essa mudança.
   */
  putOperationFile(id: string, file: OperationFile, side: 'before' | 'after', path: string, bytes: Buffer | null): void
  /**
   * Os hashes; null = o arquivo não existia, ou aquele lado não foi guardado (e aí a operação não
   * é `complete`).
   */
  operationFile(id: string, file: OperationFile): { path: string; before: string | null; after: string | null } | null
}

/** O hash com que o conteúdo é guardado. */
export const hashOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

/** O histórico não pôde ser aberto, lido ou gravado. A mensagem não traz caminho; a causa pode trazer. */
export class HistoryUnavailable extends Error {
  constructor(cause: unknown) {
    const code = (cause as { code?: unknown } | null | undefined)?.code
    const detail = typeof code === 'string' ? code : cause instanceof Refused ? cause.message : 'erro inesperado'
    super(`histórico indisponível: ${detail}`, { cause })
    this.name = 'HistoryUnavailable'
  }
}

/** Só este conteúdo não se lê (sumiu, ou não é o que o hash diz): o resto do histórico segue valendo. */
export class DamagedContent extends HistoryUnavailable {
  constructor() {
    super(new Refused('conteúdo danificado'))
    this.name = 'DamagedContent'
  }
}

/** O banco tem uma página estragada: insistir não adianta, mas o que está nas outras segue bom. */
export const isCorrupt = (e: unknown): boolean => /^SQLITE_CORRUPT/.test(sqliteCode(e))

/** Outro processo segura o banco: quem esperou já esperou o que podia. */
export const isLocked = (e: unknown): boolean => /^SQLITE_(?:BUSY|LOCKED)/.test(sqliteCode(e))

function sqliteCode(e: unknown): string {
  const { code } = ((e instanceof HistoryUnavailable ? e.cause : e) ?? {}) as { code?: unknown }
  return typeof code === 'string' ? code : ''
}

// Recusa do próprio módulo: a mensagem é nossa, então pode ir para o log.
class Refused extends Error {}

function guarded<T>(fn: () => T): T {
  try {
    return fn()
  } catch (e) {
    throw e instanceof HistoryUnavailable ? e : new HistoryUnavailable(e)
  }
}

// ─── Caminhos ─────────────────────────────────────────────────────────────────

const DIR = '.vaultwright'
const FILE = 'history.db'
// Também as cópias que uma ferramenta de sincronização deixa ao lado (`history (1).db`). Cobre a linha
// `history.db*`, que um `.gitignore` mais antigo tem no lugar desta.
const IGNORE_LINE = 'history*.db*'

export const historyFile = (vaultPath: string): string => path.join(vaultPath, DIR, FILE)

const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT'

function exists(file: string): boolean {
  try {
    fs.lstatSync(file)
    return true
  } catch (e) {
    if (isMissing(e)) return false
    throw e
  }
}

// O caminho canônico de `file`, que tem de estar dentro de `realRoot` (e não ser ele: um
// `.vaultwright` que aponta para a raiz poria o `.gitignore` nela). Um link que não resolve
// lança: o SQLite criaria o arquivo no destino dele.
function realInside(realRoot: string, file: string): string {
  const real = fs.realpathSync.native(file)
  const rel = path.relative(realRoot, real)
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Refused('o caminho sai do vault')
  }
  return real
}

// O caminho canônico do banco, ou null se ele não existe. Não cria nada.
function existingFile(vaultPath: string): string | null {
  const dir = path.join(vaultPath, DIR)
  if (!exists(dir)) return null
  const realRoot = fs.realpathSync.native(vaultPath)
  const file = path.join(realInside(realRoot, dir), FILE)
  return exists(file) ? realInside(realRoot, file) : null
}

// O caminho do banco para gravar, com a pasta pronta. O `.gitignore` é conferido em toda
// abertura e vem antes do banco, para o git do vault nunca chegar a vê-lo; se ele não puder
// ignorar o banco, ele não abre.
function writableFile(vaultPath: string): string {
  const realRoot = fs.realpathSync.native(vaultPath)
  const dir = path.join(vaultPath, DIR)
  try {
    fs.mkdirSync(dir)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const realDir = realInside(realRoot, dir)
  const file = path.join(realDir, FILE)
  const real = exists(file) ? realInside(realRoot, file) : file
  const ignore = path.join(realDir, '.gitignore')
  if (exists(ignore)) realInside(realRoot, ignore)
  ignoreHistory(ignore)
  return real
}

// A linha de antes, que ignora o banco mas não as cópias dele. Num arquivo que a tem e não se deixa mudar
// (só para leitura, por exemplo), a nova que falta vira um aviso, um por processo, e o histórico segue.
const OLD_IGNORE_LINE = 'history.db*'
const unwritable = new Set<string>()

function ignoreHistory(file: string): void {
  try {
    fs.writeFileSync(file, `${IGNORE_LINE}\n.gitignore\n`, { flag: 'wx' })
    return
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const text = fs.readFileSync(file, 'utf8')
  const has = (wanted: string) => text.replace(/^\uFEFF/, '').split(/\r?\n/).some(line => line.trimEnd() === wanted)
  if (has(IGNORE_LINE)) return
  try {
    const eol = text.includes('\r\n') ? '\r\n' : '\n'
    fs.appendFileSync(file, `${text === '' || text.endsWith('\n') ? '' : eol}${IGNORE_LINE}${eol}`)
  } catch (e) {
    if (!has(OLD_IGNORE_LINE)) throw e
    if (unwritable.has(file)) return
    unwritable.add(file)
    console.warn(`[history] a linha ${IGNORE_LINE} não entrou no .gitignore de .vaultwright: ${(e as NodeJS.ErrnoException).code ?? 'erro inesperado'}`)
  }
}

// ─── Schema ───────────────────────────────────────────────────────────────────

const SCHEMA_VERSION = 3

// A versão 1. Não muda mais: um banco novo nasce nela e passa pela mesma migração de um antigo.
// `AUTOINCREMENT` nas intenções: fechar uma apaga a linha, e um número reusado faria a
// confirmação atrasada de uma cair em outra.
const SCHEMA = `
  CREATE TABLE blobs (
    hash TEXT PRIMARY KEY,
    data BLOB NOT NULL
  );

  CREATE TABLE notes (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    path     TEXT NOT NULL UNIQUE,
    mtime_ms REAL,
    ctime_ms REAL,
    size     INTEGER
  );

  CREATE TABLE versions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    note_id      INTEGER NOT NULL REFERENCES notes(id),
    path         TEXT NOT NULL,
    hash         TEXT REFERENCES blobs(hash),
    at           INTEGER NOT NULL,
    source       TEXT NOT NULL,
    username     TEXT,
    operation_id TEXT
  );
  CREATE INDEX versions_note ON versions (note_id, id);
  CREATE INDEX versions_hash ON versions (hash);

  CREATE TABLE intents (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    path         TEXT NOT NULL,
    hash         TEXT NOT NULL REFERENCES blobs(hash),
    source       TEXT NOT NULL,
    username     TEXT,
    operation_id TEXT,
    opened_at    INTEGER NOT NULL
  );
`

// A versão 2: as operações em massa. Nenhum `operation_id` referencia `operations`, porque o registro
// da operação pode falhar e o das notas não.
//   - `intents`: `opened_path` é o caminho na hora da escrita (`path` segue a nota renomeada), e
//     `before_version`, a última versão da nota ao anunciar (0 = nenhuma). `expired` = passou do
//     prazo sem sinal de escrita, e a operação ainda roda: a escrita pode só estar lenta.
//   - `operation_intents_closed`: as fechadas como não gravadas. Uma confirmação ainda pode chegar, e
//     aí falta à operação o par dela.
//   - `operations.written`: lista JSON dos caminhos gravados, conferida com `operation_paths`, os
//     que os pares cobrem.
//   - `operation_lost`: as operações com algo que os pares e os arquivos guardados não desfazem, ou
//     podem não desfazer. Ninguém sai daqui.
//   - `operation_files`: `has_before` e `has_after` separam o arquivo que não existia do lado que
//     não foi guardado; `reopened` = outra rodada começou, e o depois dela ainda não chegou.
const SCHEMA_2 = `
  ALTER TABLE intents ADD COLUMN before_hash TEXT REFERENCES blobs(hash);
  ALTER TABLE intents ADD COLUMN before_version INTEGER;
  ALTER TABLE intents ADD COLUMN opened_path TEXT;
  ALTER TABLE intents ADD COLUMN expired INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE operations (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    id          TEXT NOT NULL UNIQUE,
    base        TEXT NOT NULL,
    op          TEXT NOT NULL,
    plan        TEXT NOT NULL,
    username    TEXT NOT NULL,
    started_at  INTEGER NOT NULL,
    finished_at INTEGER,
    state       TEXT NOT NULL,
    written     TEXT
  );

  CREATE TABLE operation_notes (
    operation_id TEXT NOT NULL,
    note_id      INTEGER NOT NULL REFERENCES notes(id),
    before_hash  TEXT NOT NULL REFERENCES blobs(hash),
    after_hash   TEXT NOT NULL REFERENCES blobs(hash),
    mixed        INTEGER NOT NULL,
    PRIMARY KEY (operation_id, note_id)
  );

  CREATE TABLE operation_paths (
    operation_id TEXT NOT NULL,
    path         TEXT NOT NULL,
    PRIMARY KEY (operation_id, path)
  );

  CREATE TABLE operation_lost (operation_id TEXT PRIMARY KEY);

  CREATE TABLE operation_intents_closed (
    intent_id    INTEGER PRIMARY KEY,
    operation_id TEXT NOT NULL
  );

  CREATE TABLE operation_files (
    operation_id TEXT NOT NULL,
    file         TEXT NOT NULL,
    path         TEXT NOT NULL,
    before_hash  TEXT REFERENCES blobs(hash),
    has_before   INTEGER NOT NULL DEFAULT 0,
    after_hash   TEXT REFERENCES blobs(hash),
    has_after    INTEGER NOT NULL DEFAULT 0,
    reopened     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (operation_id, file)
  );
`

// A versão 3: o id da conta ao lado de cada `username`.
const SCHEMA_3 = `
  ALTER TABLE versions ADD COLUMN user_uid TEXT;
  ALTER TABLE intents ADD COLUMN user_uid TEXT;
  ALTER TABLE operations ADD COLUMN user_uid TEXT;
`

const versionOf = (db: Database.Database): number => db.pragma('user_version', { simple: true }) as number

// 0 = banco ainda vazio (outro processo o está criando, ou caiu antes do schema).
// Um banco com tabelas e sem a nossa versão é de outro programa: não se toca.
// As duas leituras vão numa transação só: soltas, outro processo poderia criar o schema entre
// elas, e o nosso próprio banco passaria por alheio.
function schemaOf(db: Database.Database): number {
  return db.transaction(() => {
    const version = versionOf(db)
    if (version >= 1 && version <= SCHEMA_VERSION) return version
    if (version !== 0) throw new Refused('versão desconhecida do banco')
    if (db.prepare('SELECT 1 FROM sqlite_master').get()) throw new Refused('banco de outro programa')
    return 0
  }).deferred()
}

// ─── Conexões ─────────────────────────────────────────────────────────────────

const IDLE_MS = 5000
const BUSY_MS = 5000

interface Connection {
  db: Database.Database
  timer: NodeJS.Timeout | undefined
  // Chamadas em andamento: uma pode acontecer dentro de outra.
  depth: number
  // Pediram para fechar no meio de uma chamada: fecha quando ela terminar.
  closing: boolean
}

// Em `globalThis` pelo mesmo motivo do estado do build (`lib/rebuild.ts`): uma variável de
// módulo pode existir em mais de uma cópia no mesmo processo. Só a conexão fica aqui: a classe
// do erro é de cada cópia do módulo, e o `instanceof` falharia se os métodos também ficassem.
const CACHE_KEY = Symbol.for('vault-viewer.history')
type GlobalWithCache = typeof globalThis & { [CACHE_KEY]?: Map<string, Connection> }
const connections = (): Map<string, Connection> =>
  ((globalThis as GlobalWithCache)[CACHE_KEY] ??= new Map<string, Connection>())

type Mode = 'write' | 'read'
const keyOf = (mode: Mode, vaultPath: string): string => `${mode}:${path.resolve(vaultPath)}`

function connect(file: string, mode: Mode, timeout = BUSY_MS): Database.Database | null {
  const readonly = mode === 'read'
  const db = new Database(file, { readonly, fileMustExist: readonly, timeout })
  try {
    let version = schemaOf(db)
    if (!readonly) {
      db.pragma('journal_mode = DELETE')
      db.pragma('foreign_keys = ON')
      // Confere de novo já com a trava: dois processos podem criar ou migrar o banco ao mesmo
      // tempo. O schema e o número da versão entram juntos, ou nenhum entra.
      if (version !== SCHEMA_VERSION) {
        db.transaction(() => {
          const current = schemaOf(db)
          if (current === SCHEMA_VERSION) return
          if (current < 1) db.exec(SCHEMA)
          if (current < 2) db.exec(SCHEMA_2)
          db.exec(SCHEMA_3)
          db.pragma(`user_version = ${SCHEMA_VERSION}`)
        }).immediate()
        version = SCHEMA_VERSION
      }
    }
    if (version !== 0) return db
  } catch (e) {
    closeQuietly(db)
    throw e
  }
  closeQuietly(db)
  return null
}

function closeQuietly(db: Database.Database): void {
  try {
    db.close()
  } catch {
    /* nada a fazer: quem chamou já tem o resultado, ou o erro original */
  }
}

// Fecha esta conexão. O cache só perde a chave se ela ainda for a dele. Fechar no meio de uma
// chamada desfaria a transação dela: fica para o fim.
function drop(key: string, c: Connection): void {
  if (c.depth > 0) {
    c.closing = true
    return
  }
  if (connections().get(key) === c) connections().delete(key)
  clearTimeout(c.timer)
  closeQuietly(c.db)
}

function withConnection<T>(key: string, open: () => Database.Database | null, fn: (db: Database.Database) => T): T | null {
  let c = connections().get(key)
  if (!c) {
    const db = guarded(open)
    if (!db) return null
    c = { db, timer: undefined, depth: 0, closing: false }
    connections().set(key, c)
  }
  const conn = c
  clearTimeout(conn.timer)
  conn.depth++
  try {
    return fn(conn.db)
  } catch (e) {
    // Depois de um erro do banco a próxima chamada abre de novo: o arquivo pode ter sido
    // trocado ou ter saído do lugar.
    if (e instanceof HistoryUnavailable) conn.closing = true
    throw e
  } finally {
    conn.depth--
    if (conn.depth === 0) {
      if (conn.closing) {
        drop(key, conn)
      } else {
        conn.timer = setTimeout(() => drop(key, conn), IDLE_MS)
        conn.timer.unref()
      }
    }
  }
}

// Uma transação que já nasce com a trava de escrita. O erro de `fn` sai como veio; o de abrir
// ou fechar a transação, como `HistoryUnavailable`.
function transact<T>(db: Database.Database, fn: () => T): T {
  let own: { error: unknown } | undefined
  try {
    return db.transaction(() => {
      try {
        return fn()
      } catch (error) {
        own = { error }
        throw error
      }
    }).immediate()
  } catch (e) {
    if (own && own.error === e) throw e
    throw new HistoryUnavailable(e)
  }
}

/**
 * Roda `fn` com o histórico aberto para gravar, criando o banco se faltar. Síncrono: `h` não
 * vale depois que `fn` volta. A chamada inteira é uma transação: gravar 20 notas numa chamada
 * custa um commit, não 20, e nada muda no banco entre uma leitura e a gravação que depende
 * dela. Se `fn` lança, nada do que ela gravou fica; um erro que ela mesma pega desfaz só o
 * método que falhou. Erro do banco sai como `HistoryUnavailable`; o de `fn`, como veio.
 */
export function withHistory<T>(vaultPath: string, fn: (h: HistoryDb) => T): T {
  const open = () => connect(writableFile(vaultPath), 'write')
  // Aberto para gravar, `connect` nunca devolve null.
  return withConnection(keyOf('write', vaultPath), open, db => {
    try {
      return transact(db, () => fn(apiOf(db)))
    } finally {
      if (!db.inTransaction) dropOrphans(db)
    }
  }) as T
}

// ─── Conteúdos sem dono ───────────────────────────────────────────────────────

// Os hashes que a transação em curso pode ter deixado sem dono, por conexão.
const orphans = new WeakMap<Database.Database, Set<string>>()

function orphansOf(db: Database.Database): Set<string> {
  let hashes = orphans.get(db)
  if (!hashes) orphans.set(db, (hashes = new Set()))
  return hashes
}

// Os hashes de `operation_notes` e o `before_hash` das intenções são sempre de alguma versão.
const DROP_ORPHAN = `
  DELETE FROM blobs WHERE hash = @hash
     AND NOT EXISTS (SELECT 1 FROM versions WHERE hash = @hash)
     AND NOT EXISTS (SELECT 1 FROM intents WHERE hash = @hash)
     AND NOT EXISTS (SELECT 1 FROM operation_files WHERE @hash IN (before_hash, after_hash))`

// Só depois do commit, cada um na sua transação: apagar um conteúdo numa página corrompida faz o
// SQLite recusar tudo o que vier depois na mesma transação, o commit também, mesmo com um savepoint.
// O que não se apaga fica no banco, sem mal nenhum, e por isso não há erro que saia daqui, nem se
// espera por uma trava. Se a transação se desfez, os conteúdos ainda têm dono, e o DELETE os deixa.
function dropOrphans(db: Database.Database): void {
  const hashes = [...orphansOf(db)]
  if (hashes.length === 0) return
  orphansOf(db).clear()
  try {
    db.pragma('busy_timeout = 0')
    const drop = db.prepare<[{ hash: string }]>(DROP_ORPHAN)
    for (const hash of hashes) {
      try {
        drop.run({ hash })
      } catch {
        // Fica.
      }
    }
  } catch {
    // Idem.
  } finally {
    db.pragma(`busy_timeout = ${BUSY_MS}`)
  }
}

/**
 * Como `withHistory`, só para ler: não cria nem grava nada. `null` = o vault não tem histórico.
 * Se um processo caiu no meio de um commit, o journal que sobrou só pode ser desfeito por quem
 * grava: até o próximo `withHistory` (a varredura, no máximo), a leitura é `HistoryUnavailable`.
 * Um banco de versão anterior se lê sem migrar: no da 1 não há operações, e nenhum dos dois tem `userUid`.
 *
 * Síncrona, ela para o processo enquanto outro segura o banco: até uns 7 s, ou o que resta da
 * paciência de quem a chama (`withPatience`). Com `wait: false` o banco travado é `HistoryUnavailable`
 * na hora, também para uma `readHistory` do mesmo vault dentro de `fn`.
 */
export function readHistory<T>(vaultPath: string, fn: (h: HistoryDb) => T, opts: { wait?: boolean } = {}): T | null {
  const patience = patiences.getStore()
  const started = performance.now()
  const waitMs = () =>
    opts.wait === false ? 0
      : patience ? Math.max(0, Math.round(patience.left - (performance.now() - started)))
        : BUSY_MS
  const open = () => {
    const file = existingFile(vaultPath)
    const ms = waitMs()
    const db = file === null ? null : connect(file, 'read', ms)
    // As próximas chamadas usam esta conexão, cada uma com a sua espera.
    if (ms !== BUSY_MS) db?.pragma(`busy_timeout = ${BUSY_MS}`)
    return db
  }
  try {
    return withConnection(keyOf('read', vaultPath), open, db => {
      const ms = waitMs()
      if (ms === BUSY_MS) return fn(apiOf(db))
      const before = db.pragma('busy_timeout', { simple: true })
      db.pragma(`busy_timeout = ${ms}`)
      try {
        return fn(apiOf(db))
      } finally {
        db.pragma(`busy_timeout = ${before}`)
      }
    })
  } finally {
    if (patience) patience.left -= performance.now() - started
  }
}

// Quanto as leituras de cada `withPatience` em curso ainda podem esperar, ao todo.
const patiences = new AsyncLocalStorage<{ left: number }>()

/**
 * Roda `fn`, em que as `readHistory` esperam por um banco travado `ms` ao todo, e não 5 s cada uma. O
 * SQLite conta o que pediu para dormir, não o que dormiu: no Windows, 500 ms dão cerca de 1 s. O tempo
 * gasto lendo também conta: esgotado, uma trava é `HistoryUnavailable` na hora, e um banco livre se lê
 * do mesmo jeito.
 */
export const withPatience = <T>(ms: number, fn: () => Promise<T>): Promise<T> => patiences.run({ left: ms }, fn)

/** Fecha as conexões do vault, ou todas. Uma em uso fecha quando a chamada termina. */
export function closeHistory(vaultPath?: string): void {
  const keys = vaultPath === undefined ? [...connections().keys()] : [keyOf('write', vaultPath), keyOf('read', vaultPath)]
  for (const key of keys) {
    const c = connections().get(key)
    if (c) drop(key, c)
  }
}

// ─── Consultas ────────────────────────────────────────────────────────────────

interface NoteRow {
  id: number
  path: string
}

interface IntentRow {
  id: number
  path: string
  hash: string
  source: VersionSource
  username: string | null
  userUid: string | null
  operationId: string | null
  beforeHash: string | null
  beforeVersion: number | null
  openedPath: string | null
}

interface OperationRow extends Omit<StoredOperation, 'op' | 'plan' | 'complete'> {
  op: string
  plan: string
  complete: number
}

interface OperationFileRow {
  path: string
  before: string | null
  after: string | null
  hasAfter: number
  reopened: number
}

type Meta = Pick<HistoryVersion, 'source' | 'username' | 'userUid' | 'operationId'>

const EXTERNAL: Meta = { source: 'external', username: null, userUid: null, operationId: null }

const apis = new WeakMap<Database.Database, { version: number; api: HistoryDb }>()

// As consultas dependem da versão do banco, e outro processo pode migrá-lo com esta conexão aberta: até a
// última versão, ela se confere a cada chamada.
function apiOf(db: Database.Database): HistoryDb {
  const known = apis.get(db)
  if (known?.version === SCHEMA_VERSION) return known.api
  return guarded(() => {
    const version = versionOf(db)
    if (known?.version === version) return known.api
    const api = createApi(db, version)
    apis.set(db, { version, api })
    return api
  })
}

function createApi(db: Database.Database, version: number): HistoryDb {
  const hasOperations = version >= 2
  const USER_UID = version >= 3 ? 'user_uid' : 'NULL'
  const VERSION = `SELECT id, note_id AS noteId, path, hash, at, source, username, ${USER_UID} AS userUid,
                          operation_id AS operationId FROM versions`
  const INTENT = `SELECT id, path, hash, source, username, ${USER_UID} AS userUid, operation_id AS operationId, before_hash AS beforeHash,
                         before_version AS beforeVersion, opened_path AS openedPath FROM intents`
  const LAST_ID = 'SELECT MAX(id) FROM versions WHERE note_id = n.id'

  // O que usa uma tabela ou coluna que a versão 1 não tem só se prepara no primeiro uso: um leitor pode
  // estar num banco ainda não migrado, onde preparar falharia.
  const lazy = <P extends unknown[], R = unknown>(source: string) => {
    let statement: Database.Statement<P, R> | undefined
    return () => (statement ??= db.prepare<P, R>(source))
  }

  const noteByPath = db.prepare<[string], NoteRow>('SELECT id, path FROM notes WHERE path = ?')
  const addNote = db.prepare<[string], NoteRow>('INSERT INTO notes (path) VALUES (?) RETURNING id, path')
  const moveNote = db.prepare<[string, number]>('UPDATE notes SET path = ? WHERE id = ?')
  const putStat = db.prepare<[number | null, number | null, number | null, number]>(
    'UPDATE notes SET mtime_ms = ?, ctime_ms = ?, size = ? WHERE id = ?',
  )
  const lastOf = db.prepare<[number], HistoryVersion>(`${VERSION} WHERE note_id = ? ORDER BY id DESC LIMIT 1`)
  const before = db.prepare<[number, number, number], HistoryVersion>(
    `${VERSION} WHERE note_id = ? AND id < ? ORDER BY id DESC LIMIT ?`,
  )
  const versionById = db.prepare<[number], HistoryVersion>(`${VERSION} WHERE id = ?`)
  const addVersion = lazy<[Omit<HistoryVersion, 'id'>]>(
    `INSERT INTO versions (note_id, path, hash, at, source, username, user_uid, operation_id)
     VALUES (@noteId, @path, @hash, @at, @source, @username, @userUid, @operationId)`,
  )
  const putBlob = db.prepare<[string, Buffer]>(
    'INSERT INTO blobs (hash, data) VALUES (?, ?) ON CONFLICT (hash) DO UPDATE SET data = excluded.data',
  )
  const blob = db.prepare<[string], { data: Buffer }>('SELECT data FROM blobs WHERE hash = ?')
  const addIntent = lazy<[Omit<IntentRow, 'id'> & { openedAt: number }]>(
    `INSERT INTO intents (path, hash, source, username, user_uid, operation_id, opened_at, before_hash, before_version, opened_path)
     VALUES (@path, @hash, @source, @username, @userUid, @operationId, @openedAt, @beforeHash, @beforeVersion, @openedPath)`,
  )
  const intentById = lazy<[number], IntentRow>(`${INTENT} WHERE id = ?`)
  const intentsFor = lazy<[string, string], IntentRow>(`${INTENT} WHERE path = ? AND hash = ? ORDER BY id DESC`)
  const olderIntents = lazy<[{ operationId: string; path: string; id: number }], IntentRow>(
    `${INTENT} WHERE source = 'operation' AND operation_id = @operationId AND path = @path AND id < @id ORDER BY id`,
  )
  // Sinal de que a escrita anunciada aconteceu: a nota teve outro conteúdo depois do anúncio, ou o
  // conteúdo anunciado apareceu em algum lugar (a nota foi renomeada).
  const maybeWritten = lazy<[Pick<IntentRow, 'path' | 'hash' | 'beforeHash' | 'beforeVersion'>]>(
    `SELECT 1 WHERE @beforeVersion IS NULL
        OR EXISTS (SELECT 1 FROM versions v JOIN notes n ON n.id = v.note_id
                    WHERE n.path = @path AND v.id > @beforeVersion AND v.hash IS NOT @beforeHash)
        OR EXISTS (SELECT 1 FROM versions WHERE hash = @hash AND id > @beforeVersion)`,
  )
  const intentPaths = lazy<[string], { path: string }>(
    `SELECT DISTINCT path FROM intents WHERE operation_id = ? AND source = 'operation'`,
  )
  const staleIntents = lazy<[number], IntentRow>(`${INTENT} WHERE opened_at < ? AND NOT expired`)
  const markExpired = lazy<[number]>('UPDATE intents SET expired = 1 WHERE id = ?')
  const reviveExpired = lazy<[string]>('UPDATE intents SET expired = 0 WHERE operation_id = ? AND expired')
  const addClosed = lazy<[number, string]>('INSERT INTO operation_intents_closed (intent_id, operation_id) VALUES (?, ?)')
  const takeClosed = lazy<[number], { operationId: string }>(
    'DELETE FROM operation_intents_closed WHERE intent_id = ? RETURNING operation_id AS operationId',
  )
  const moveIntents = db.prepare<[string, string]>('UPDATE intents SET path = ? WHERE path = ?')
  const dropIntent = db.prepare<[number]>('DELETE FROM intents WHERE id = ?')
  const dropIntentsFor = db.prepare<[string, string]>('DELETE FROM intents WHERE path = ? AND hash = ?')
  const liveNotes = db.prepare<[], { noteId: number; path: string; hash: string; mtimeMs: number | null; ctimeMs: number; size: number }>(
    `SELECT n.id AS noteId, n.path, v.hash, n.mtime_ms AS mtimeMs, n.ctime_ms AS ctimeMs, n.size
       FROM notes n JOIN versions v ON v.id = (${LAST_ID})
      WHERE v.hash IS NOT NULL ORDER BY n.id`,
  )
  const deletedNotes = db.prepare<[], { path: string; at: number; versionId: number }>(
    `SELECT n.path, v.at, (SELECT MAX(id) FROM versions WHERE note_id = n.id AND hash IS NOT NULL) AS versionId
       FROM notes n JOIN versions v ON v.id = (${LAST_ID})
      WHERE v.hash IS NULL ORDER BY v.id DESC`,
  )

  // Com `MAX`, o SQLite tira as outras colunas da linha do máximo: a nota que teve o caminho por último.
  const lastHolders = db.prepare<[string], { was: string; path: string; lastId: number }>(
    `SELECT v.path AS was, n.path AS path, MAX(v.id) AS lastId FROM versions v JOIN notes n ON n.id = v.note_id
      WHERE v.path IN (SELECT value FROM json_each(?)) GROUP BY v.path`,
  )

  // Pode dar falso por engano, e nunca verdadeiro. Uma intenção aberta é uma escrita que pode ter
  // acontecido (o processo caiu no meio): segura até a varredura decidir.
  const OPERATION = `
    SELECT id, base, op, plan, username, ${USER_UID} AS userUid, started_at AS startedAt, finished_at AS finishedAt, state,
           o.written IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM json_each(o.written) w WHERE NOT EXISTS (
             SELECT 1 FROM operation_paths WHERE operation_id = o.id AND path = w.value))
           AND NOT EXISTS (SELECT 1 FROM operation_lost WHERE operation_id = o.id)
           AND NOT EXISTS (SELECT 1 FROM intents WHERE operation_id = o.id AND source = 'operation' AND NOT expired)
           AND (SELECT COUNT(*) FROM operation_files
                 WHERE operation_id = o.id AND has_before AND has_after AND NOT reopened) = 3 AS complete
      FROM operations o`
  const addOperation = lazy<[Pick<OperationRow, 'id' | 'base' | 'op' | 'plan' | 'username' | 'userUid' | 'startedAt'>]>(
    `INSERT INTO operations (id, base, op, plan, username, user_uid, started_at, state)
     VALUES (@id, @base, @op, @plan, @username, @userUid, @startedAt, 'running') ON CONFLICT (id) DO NOTHING`,
  )
  const endOperation = lazy<[{ id: string; state: OperationState; written: string; at: number }]>(
    `UPDATE operations SET state = @state, written = @written, finished_at = @at WHERE id = @id AND state <> 'undone'`,
  )
  const isRunning = lazy<[string]>(`SELECT 1 FROM operations WHERE id = ? AND state = 'running'`)
  const undoneOperation = lazy<[string]>(`UPDATE operations SET state = 'undone' WHERE id = ?`)
  const operationById = lazy<[string], OperationRow>(`${OPERATION} WHERE id = ?`)
  const listOperations = lazy<[{ base: string | null; limit: number }], OperationRow>(
    `${OPERATION} WHERE @base IS NULL OR base = @base ORDER BY seq DESC LIMIT @limit`,
  )
  const markLost = lazy<[string]>('INSERT INTO operation_lost (operation_id) VALUES (?) ON CONFLICT DO NOTHING')
  const addPath = lazy<[string, string]>('INSERT INTO operation_paths (operation_id, path) VALUES (?, ?) ON CONFLICT DO NOTHING')
  // `first` é o antes que vale se a nota ainda não tem par; `before`, o desta gravação. Se ela não
  // partiu do que a anterior deixou, alguém editou a nota no meio.
  const putPair = lazy<[{ operationId: string; noteId: number; first: string; before: string; after: string; mixed: number }]>(
    `INSERT INTO operation_notes (operation_id, note_id, before_hash, after_hash, mixed)
     VALUES (@operationId, @noteId, @first, @after, @mixed)
     ON CONFLICT (operation_id, note_id) DO UPDATE SET
       after_hash = @after, mixed = MAX(mixed, @mixed, @before <> after_hash)`,
  )
  const hasPair = lazy<[string, number]>('SELECT 1 FROM operation_notes WHERE operation_id = ? AND note_id = ?')
  const pairsOf = lazy<[string], Omit<OperationNote, 'deleted' | 'mixed'> & { deleted: number; mixed: number }>(
    `SELECT p.note_id AS noteId, n.path, v.hash IS NULL AS deleted, p.before_hash AS before, p.after_hash AS after, p.mixed
       FROM operation_notes p JOIN notes n ON n.id = p.note_id JOIN versions v ON v.id = (${LAST_ID})
      WHERE p.operation_id = ? ORDER BY p.note_id`,
  )
  const fileOf = lazy<[string, OperationFile], OperationFileRow>(
    `SELECT path, before_hash AS before, after_hash AS after, has_after AS hasAfter, reopened
       FROM operation_files WHERE operation_id = ? AND file = ?`,
  )
  const addFileBefore = lazy<[string, OperationFile, string, string | null]>(
    'INSERT INTO operation_files (operation_id, file, path, before_hash, has_before) VALUES (?, ?, ?, ?, 1)',
  )
  const putFileAfter = lazy<[string, OperationFile, string, string | null]>(
    `INSERT INTO operation_files (operation_id, file, path, after_hash, has_after) VALUES (?, ?, ?, ?, 1)
     ON CONFLICT (operation_id, file) DO UPDATE SET after_hash = excluded.after_hash, has_after = 1, reopened = 0`,
  )
  const reopenFile = lazy<[string, OperationFile]>('UPDATE operation_files SET reopened = 1 WHERE operation_id = ? AND file = ?')

  const last = (p: string): HistoryVersion | null => {
    const note = noteByPath.get(p)
    return (note && lastOf.get(note.id)) ?? null
  }

  // O hash já estar no banco não basta: se o conteúdo dele se estragou, este é o momento em que há
  // como consertá-lo, e quem guarda o estado atual conta com ele inteiro.
  const isStored = (hash: string, bytes: Buffer): boolean => {
    let row: { data: Buffer } | undefined
    try {
      row = blob.get(hash)
    } catch (e) {
      if (isCorrupt(e)) return false // regravar decide: se nem isso der, a gravação falha
      throw e
    }
    if (!row) return false
    try {
      return inflateSync(row.data).equals(bytes)
    } catch {
      return false
    }
  }

  const saveBlob = (bytes: Buffer): string => {
    const hash = hashOf(bytes)
    if (!isStored(hash, bytes)) putBlob.run(hash, deflateSync(bytes))
    return hash
  }

  const metaOf = (m: VersionMeta): Meta => ({
    source: m.source,
    username: m.username ?? null,
    userUid: m.userUid ?? null,
    operationId: m.operationId ?? null,
  })

  // As funções daqui até `writes` rodam sempre dentro de uma transação.

  // O stat guardado era do conteúdo anterior: sem ele, a varredura relê o arquivo. É o que
  // corrige sozinho uma confirmação que chega depois de outra edição já vista.
  const insert = (note: NoteRow, hash: string | null, at: number, meta: Meta): HistoryVersion => {
    putStat.run(null, null, null, note.id)
    const { source, username, userUid, operationId } = meta
    const row = { noteId: note.id, path: note.path, hash, at: Math.trunc(at), source, username, userUid, operationId }
    return { id: Number(addVersion().run(row).lastInsertRowid), ...row }
  }

  const append = (p: string, hash: string, at: number, meta: Meta): HistoryVersion | null => {
    if (last(p)?.hash === hash) return null
    return insert(noteByPath.get(p) ?? addNote.get(p)!, hash, at, meta)
  }

  const discard = (intent: IntentRow): void => {
    dropIntent.run(intent.id)
    orphansOf(db).add(intent.hash)
  }

  const wasMaybeWritten = ({ path: p, hash, beforeHash, beforeVersion }: IntentRow): boolean =>
    maybeWritten().get({ path: p, hash, beforeHash, beforeVersion }) !== undefined

  // Fecha uma intenção sem ninguém dizer se a escrita aconteceu.
  const close = (intent: IntentRow): void => {
    if (intent.source === 'operation' && intent.operationId !== null) {
      if (wasMaybeWritten(intent)) markLost().run(intent.operationId)
      else addClosed().run(intent.id, intent.operationId)
    }
    discard(intent)
  }

  // Passou do prazo. Enquanto a operação roda, a que não foi gravada fica à espera: a escrita pode
  // estar parada (a máquina suspensa no meio) e terminar depois.
  const expire = (intent: IntentRow): void => {
    const { id, source, operationId } = intent
    const waits = source === 'operation' && operationId !== null && isRunning().get(operationId) && !wasMaybeWritten(intent)
    if (waits) markExpired().run(id)
    else close(intent)
  }

  // A escrita anunciada aconteceu: se era de uma operação, o antes e o depois da nota entram nela.
  // O antes é o da intenção, e não a versão anterior: numa confirmação atrasada pode haver uma
  // edição externa entre as duas. As intenções mais velhas da mesma operação na nota, que ninguém
  // decidiu, podem ter sido gravadas: o antes é o da primeira delas, e o par as cobre todas. Se esta
  // partiu de outro conteúdo e a nota não tinha par, não há como saber qual era o antes de verdade.
  const pair = (intent: IntentRow): void => {
    const { id, path: p, source, operationId, beforeHash, hash } = intent
    if (source !== 'operation' || operationId === null) return
    const older = olderIntents().all({ operationId, path: p, id })
    const first = older.length > 0 ? older[0].beforeHash : beforeHash
    if (beforeHash === null || first === null) {
      markLost().run(operationId)
      return
    }
    const noteId = noteByPath.get(p)!.id
    const mixed = older.some(o => o.beforeHash !== beforeHash) ? 1 : 0
    if (mixed && !hasPair().get(operationId, noteId)) markLost().run(operationId)
    putPair().run({ operationId, noteId, first, before: beforeHash, after: hash, mixed })
    for (const { openedPath } of [...older, intent]) addPath().run(operationId, openedPath ?? p)
    older.forEach(discard)
  }

  // Um conteúdo visto no disco sem se saber quem o gravou. Se uma escrita do app o anunciou e
  // ainda não confirmou (o processo caiu, ou é outro processo), a versão é dela. Intenções
  // iguais: vale a mais nova, e todas se fecham.
  const observe = (p: string, bytes: Buffer, at: number, meta: Meta): HistoryVersion | null => {
    const hash = saveBlob(bytes)
    if (last(p)?.hash === hash) return null
    const [intent, ...others] = intentsFor().all(p, hash)
    // Antes da versão nova, que faria toda intenção igual parecer gravada. As da mesma operação
    // são do par.
    for (const o of others) if (o.source !== 'operation' || o.operationId !== intent.operationId) close(o)
    const v = append(p, hash, at, intent ?? meta)
    if (intent) {
      pair(intent)
      dropIntentsFor.run(p, hash)
    }
    return v
  }

  const markDeleted = (p: string, at: number): void => {
    const note = noteByPath.get(p)
    if (note && lastOf.get(note.id)?.hash) insert(note, null, at, EXTERNAL)
  }

  const putFile = (id: string, file: OperationFile, side: 'before' | 'after', p: string, bytes: Buffer | null): void => {
    const row = fileOf().get(id, file)
    if (side === 'after') {
      putFileAfter().run(id, file, p, bytes && saveBlob(bytes))
      if (row?.after) orphansOf(db).add(row.after)
      // Um depois novo sem o antes da rodada dele: não se sabe se alguém mexeu no meio.
      if (row?.hasAfter && !row.reopened) markLost().run(id)
      return
    }
    if (!row) {
      addFileBefore().run(id, file, p, bytes && saveBlob(bytes))
      return
    }
    // Um antes que faltou na primeira rodada não se completa aqui: este já pode trazer o que ela
    // gravou.
    reopenFile().run(id, file)
    // Diferente de como a rodada anterior deixou. Sem o depois dela (caiu no meio), não dá para
    // saber quem mudou o arquivo, e vale o mesmo cuidado.
    if ((bytes && hashOf(bytes)) !== (row.hasAfter ? row.after : row.before)) markLost().run(id)
  }

  // Um texto que não é um objeto JSON vira `{}`: uma linha estragada não pode esconder as outras.
  const recordOf = (text: string): Record<string, unknown> => {
    try {
      const x: unknown = JSON.parse(text)
      return typeof x === 'object' && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  }

  const operationOf = (row: OperationRow): StoredOperation => ({
    ...row,
    op: recordOf(row.op),
    plan: recordOf(row.plan),
    complete: row.complete === 1,
  })

  // Um savepoint da transação do `withHistory`: um método entra inteiro ou não entra. Há erros
  // (disco cheio, por exemplo) em que o SQLite desfaz a transação inteira: se quem chama pega o
  // erro e continua, o método seguinte não pode gravar sozinho o que era parte de um todo.
  const writes = <T>(fn: () => T): T =>
    guarded(() => {
      if (!db.inTransaction) throw new Refused('gravação fora de uma transação')
      return transact(db, fn)
    })

  return {
    last: p => guarded(() => last(p)),

    record: (p, bytes, meta, at = Date.now()) =>
      writes(() => {
        // `baseline` também é a varredura olhando o disco, só que pela primeira vez.
        if (meta.source === 'external' || meta.source === 'baseline') return observe(p, bytes, at, metaOf(meta))
        return append(p, saveBlob(bytes), at, metaOf(meta))
      }),

    openIntent: (p, beforeBytes, after, meta) =>
      writes(() => {
        const now = Date.now()
        if (beforeBytes) observe(p, beforeBytes, now, EXTERNAL)
        else markDeleted(p, now)
        const beforeHash = beforeBytes && hashOf(beforeBytes)
        const beforeVersion = last(p)?.id ?? 0
        const row = { path: p, openedPath: p, hash: saveBlob(after), openedAt: now, beforeHash, beforeVersion, ...metaOf(meta) }
        return Number(addIntent().run(row).lastInsertRowid)
      }),

    confirmIntent: id =>
      writes(() => {
        const intent = intentById().get(id)
        if (!intent) {
          const closed = takeClosed().get(id)
          if (closed) markLost().run(closed.operationId)
          return
        }
        append(intent.path, intent.hash, Date.now(), intent)
        pair(intent)
        dropIntent.run(id)
      }),

    cancelIntent: id =>
      writes(() => {
        const intent = intentById().get(id)
        if (intent) discard(intent)
        else takeClosed().get(id)
      }),

    openIntents: operationId =>
      guarded(() => (hasOperations ? intentPaths().all(operationId).map(i => i.path) : [])),

    dropStaleIntents: olderThan =>
      writes(() => {
        for (const intent of staleIntents().all(olderThan)) expire(intent)
      }),

    markDeleted: (p, at = Date.now()) => writes(() => markDeleted(p, at)),

    rename: (from, to, at = Date.now()) =>
      writes(() => {
        const note = noteByPath.get(from)
        const hash = note && lastOf.get(note.id)?.hash
        if (!hash || noteByPath.get(to)) return false
        moveNote.run(to, note.id)
        moveIntents.run(to, from)
        insert({ id: note.id, path: to }, hash, at, EXTERNAL)
        return true
      }),

    live: () =>
      guarded(() =>
        liveNotes.all().map(({ noteId, path: p, hash, mtimeMs, ctimeMs, size }) => ({
          noteId,
          path: p,
          hash,
          stat: mtimeMs === null ? null : { mtimeMs, ctimeMs, size },
        })),
      ),

    setStat: (p, stat) =>
      writes(() => {
        const note = noteByPath.get(p)
        if (note) putStat.run(stat.mtimeMs, stat.ctimeMs, stat.size, note.id)
      }),

    versions: (p, { limit, before: from = Number.MAX_SAFE_INTEGER }) =>
      guarded(() => {
        const note = noteByPath.get(p)
        // Uma a mais que a página: diz se existe a seguinte.
        const rows = note ? before.all(note.id, from, limit + 1) : []
        const page = rows.slice(0, limit)
        return { versions: page, next: rows.length > limit ? page[page.length - 1].id : null }
      }),

    version: id => guarded(() => versionById.get(id) ?? null),

    previous: v => guarded(() => before.get(v.noteId, v.id, 1) ?? null),

    content: hash =>
      guarded(() => {
        let row: { data: Buffer } | undefined
        try {
          row = blob.get(hash)
        } catch (e) {
          // Uma página estragada só com este conteúdo; se for o banco todo, as outras leituras falham.
          if (isCorrupt(e)) throw new DamagedContent()
          throw e
        }
        if (!row) throw new DamagedContent()
        let bytes: Buffer
        try {
          bytes = inflateSync(row.data)
        } catch {
          throw new DamagedContent()
        }
        if (hashOf(bytes) !== hash) throw new DamagedContent()
        return bytes
      }),

    deleted: () => guarded(() => deletedNotes.all()),

    movedTo: paths =>
      guarded(() => {
        const moved = new Map<string, string>()
        for (const { was, path: now } of lastHolders.all(JSON.stringify(paths))) {
          if (now !== was && last(now)?.hash) moved.set(was, now)
        }
        return moved
      }),

    beginOperation: ({ id, base, op, plan, username, userUid = null, startedAt }) =>
      writes(() => {
        addOperation().run({
          id, base, op: JSON.stringify(op), plan: JSON.stringify(plan), username, userUid, startedAt: Math.trunc(startedAt),
        })
      }),

    finishOperation: (id: string, state: 'done' | 'abandoned' | 'undone', opts?: { written: string[]; lost?: boolean; at?: number }) =>
      writes(() => {
        // Uma escrita que terminou depois de expirar pode ainda não ter sido vista: a operação só é
        // `complete` quando a próxima varredura achar o conteúdo, ou fechar a intenção.
        reviveExpired().run(id)
        if (state === 'undone') {
          undoneOperation().run(id)
          return
        }
        if (!opts) throw new Refused('operação terminada sem a lista de notas')
        if (opts.lost) markLost().run(id)
        endOperation().run({ id, state, written: JSON.stringify(opts.written), at: Math.trunc(opts.at ?? Date.now()) })
      }),

    operation: id =>
      guarded(() => {
        const row = hasOperations ? operationById().get(id) : undefined
        return row ? operationOf(row) : null
      }),

    // -1 = sem limite.
    operations: ({ base = null, limit = -1 }: { base?: string | null; limit?: number } = {}) =>
      guarded(() => (hasOperations ? listOperations().all({ base, limit }).map(operationOf) : [])),

    operationNotes: id =>
      guarded(() => (hasOperations ? pairsOf().all(id).map(n => ({ ...n, deleted: n.deleted === 1, mixed: n.mixed === 1 })) : [])),

    putOperationFile: (id, file, side, p, bytes) => writes(() => putFile(id, file, side, p, bytes)),

    operationFile: (id, file) =>
      guarded(() => {
        const row = hasOperations ? fileOf().get(id, file) : undefined
        return row ? { path: row.path, before: row.before, after: row.after } : null
      }),
  }
}
