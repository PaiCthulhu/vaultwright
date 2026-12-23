// Vault de teste para o motor de operações de propriedade (`lib/property-ops.ts`). Não é teste:
// os arquivos `property-ops*.test.ts` importam daqui.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { closeHistory } from '@/lib/history-store'
import type { VaultConfig } from '@/types'

export interface TestVault {
  root: string
  dir: string
  vault: VaultConfig
  write(rel: string, content: string | Buffer): void
  read(rel: string): string
  exists(rel: string): boolean
}

export function makeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'propops-'))
}

/** Apaga a pasta do teste. O histórico fecha antes: o Windows não apaga um banco aberto. */
export function removeRoot(root: string): void {
  closeHistory()
  fs.rmSync(root, { recursive: true, force: true })
}

export function makeVault(root: string, slug: string, extra: Partial<VaultConfig> = {}): TestVault {
  const dir = path.join(root, `vault-${slug}`)
  fs.mkdirSync(dir, { recursive: true })
  const vault: VaultConfig = {
    slug,
    name: slug,
    path: dir,
    description: '',
    homePage: '',
    coverImage: null,
    manageProperties: true,
    ...extra,
  }
  const abs = (rel: string) => path.join(dir, ...rel.split('/'))
  return {
    root,
    dir,
    vault,
    write(rel, content) {
      fs.mkdirSync(path.dirname(abs(rel)), { recursive: true })
      fs.writeFileSync(abs(rel), content)
    },
    read: rel => fs.readFileSync(abs(rel), 'utf8'),
    exists: rel => fs.existsSync(abs(rel)),
  }
}

/** Arquivo do histórico de versões, que toda escrita numa nota muda (`lib/history-store.ts`). */
export const isHistoryFile = (rel: string): boolean => /(^|\/)\.vaultwright\/(history\.db[^/]*|\.gitignore)$/.test(rel)

/** Todos os arquivos sob `dir`, menos os do histórico: caminho relativo → conteúdo em hex. */
export function tree(dir: string): Record<string, string> {
  const out: [string, string][] = []
  const walk = (d: string) => {
    if (!fs.existsSync(d)) return
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      const rel = path.relative(dir, p).split(path.sep).join('/')
      if (e.isDirectory()) walk(p)
      else if (!isHistoryFile(rel)) out.push([rel, fs.readFileSync(p).toString('hex')])
    }
  }
  walk(dir)
  return Object.fromEntries(out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

export const note = (fm: string, body = 'Corpo.\n') => `---\n${fm}---\n${body}`

/** Esquece o estado do motor neste processo (simula outro processo ou um reinício). */
export function forgetOpsState(): void {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('vault-viewer.property-ops')]
}

/** Dá a pendência do vault a um dono vivo de outro processo (carimbo de agora). */
export function livePending(root: string, slug: string, owner = 'outro-processo'): void {
  const file = path.join(root, 'data', slug, 'pending-operation.json')
  const p = JSON.parse(fs.readFileSync(file, 'utf8'))
  p.owner = owner
  p.stamp = Date.now()
  fs.writeFileSync(file, JSON.stringify(p, null, 2))
}

/** Envelhece o carimbo da pendência do vault (operação interrompida há mais de 30 s). */
export function agePending(root: string, slug: string, ms = 31_000): void {
  const file = path.join(root, 'data', slug, 'pending-operation.json')
  const p = JSON.parse(fs.readFileSync(file, 'utf8'))
  p.stamp -= ms
  fs.writeFileSync(file, JSON.stringify(p, null, 2))
}
