import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { RebuildResult } from '@/lib/rebuild'
import type { VaultConfig } from '@/types'

const ANA = '11111111-1111-4111-8111-111111111111'
const runRebuild = vi.fn<(...a: unknown[]) => Promise<RebuildResult>>()
vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (...a: unknown[]) => runRebuild(...a),
}))
let vault: VaultConfig
vi.mock('@/lib/vault-config', () => ({ getVaultBySlug: (slug: string) => (slug === 'my-vault' ? vault : undefined) }))
const user = { uid: ANA, username: 'ana2' }
vi.mock('@/lib/db', () => ({
  dbGetUserByUsername: (name: string) => (name === user.username ? user : undefined),
  dbGetUserByUid: (uid: string) => (uid === user.uid ? user : undefined),
}))

import { main } from '@/scripts/link-comments'

const TEXT = '---\nnote_type: comment\nparent: "[[Notas/Minha]]"\nauthor: ana\n---\nOi.\n'
const LINKED = TEXT.replace('ana\n', `ana\nauthor_id: "${ANA}"\n`)
let root: string
let file: string
let lines: string[]
const cli = (...argv: string[]) => main(argv, line => lines.push(line))
const ARGS = ['--vault', 'my-vault', '--author', 'ana', '--user', 'ana2']

beforeEach(() => {
  lines = []
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'link-comments-'))
  vault = { slug: 'my-vault', name: 'My Vault', path: root } as VaultConfig
  file = path.join(root, '_comments', 'a.md')
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file, TEXT)
  runRebuild.mockReset()
  runRebuild.mockResolvedValue({ ok: true, output: '' })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('scripts/link-comments.ts', () => {
  it('sem --yes só conta: sai 0, sem gravar nem refazer o build', async () => {
    expect(await cli(...ARGS)).toBe(0)
    expect(lines.join('\n')).toMatch(/: 1\n.*--yes/)
    expect(fs.readFileSync(file, 'utf8')).toBe(TEXT)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('com --yes grava e espera o build; de novo, não há o que fazer', async () => {
    expect(await cli(...ARGS, '--yes')).toBe(0)
    expect(fs.readFileSync(file, 'utf8')).toBe(LINKED)
    expect(runRebuild).toHaveBeenCalledExactlyOnceWith('my-vault', { wait: true })
    expect(await cli(...ARGS, '--yes')).toBe(0)
    expect(runRebuild).toHaveBeenCalledTimes(1)
  })

  it('sai 1 com o build que falhou e com o arquivo que não pôde ser regravado, que sai listado', async () => {
    runRebuild.mockResolvedValue({ ok: false, output: 'quebrou' })
    expect(await cli(...ARGS, '--yes')).toBe(1)
    expect(lines.join('\n')).toContain('quebrou')
    expect(lines.join('\n')).toContain('npx tsx builder/index.ts --vault my-vault')
    fs.writeFileSync(file, Buffer.from(TEXT.replace('Oi', 'Ol\u00e1'), 'latin1'))
    runRebuild.mockClear()
    expect(await cli(...ARGS, '--yes')).toBe(1)
    expect(lines.join('\n')).toContain('_comments/a')
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it.each([
    ['cofre', ['--vault', 'outro', '--author', 'ana', '--user', 'ana2'], 'Vault não encontrado: outro'],
    ['conta', ['--vault', 'my-vault', '--author', 'ana', '--user', 'ana'], 'Conta não encontrada: ana'],
    ['sem --author', ['--vault', 'my-vault', '--user', 'ana2'], 'Falta --author'],
    ['sem --user', ['--vault', 'my-vault', '--author', 'ana'], 'Falta --user'],
    ['sem --vault', ['--author', 'ana', '--user', 'ana2'], 'Falta --vault'],
    ['opção desconhecida', [...ARGS, '--nada'], 'Uso:'],
    ['argumento solto', [...ARGS, 'solto'], 'Uso:'],
  ])('%s: mensagem e código 1, sem gravar', async (_, argv, message) => {
    expect(await cli(...argv, '--yes')).toBe(1)
    expect(lines.join('\n')).toContain(message)
    expect(fs.readFileSync(file, 'utf8')).toBe(TEXT)
  })
})
