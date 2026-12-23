// Estraga um banco do histórico para os testes. Não é teste: os `history*.test.ts` importam daqui.
import fs from 'fs'
import { deflateSync } from 'zlib'
import Database from 'better-sqlite3'
import { expect } from 'vitest'
import { closeHistory, hashOf, historyFile } from '@/lib/history-store'

/**
 * Quebra a cadeia de páginas em que está guardado `bytes` (grande e que não se comprime): ler ou
 * regravar aquele conteúdo dá SQLITE_CORRUPT, e o resto do banco segue bom.
 */
export function breakPages(vaultPath: string, bytes: Buffer): void {
  closeHistory()
  const file = historyFile(vaultPath)
  const data = fs.readFileSync(file)
  const stored = deflateSync(bytes)
  const at = data.indexOf(stored.subarray(stored.length >> 1, (stored.length >> 1) + 32))
  expect(at).toBeGreaterThan(0)
  const pageSize = data.readUInt16BE(16)
  // O começo de cada página da cadeia é o número da seguinte: aponta para uma que não existe.
  data.writeUInt32BE(0xffffffff, Math.floor(at / pageSize) * pageSize)
  fs.writeFileSync(file, data)
  const db = new Database(file, { readonly: true })
  let code: unknown
  try {
    db.prepare('SELECT data FROM blobs WHERE hash = ?').get(hashOf(bytes))
  } catch (e) {
    code = (e as { code?: unknown }).code
  } finally {
    db.close()
  }
  expect(code).toMatch(/^SQLITE_CORRUPT/)
}
