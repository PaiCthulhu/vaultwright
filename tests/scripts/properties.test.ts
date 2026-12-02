import fs from 'fs'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RebuildResult } from '@/lib/rebuild'
import type { VaultConfig } from '@/types'

const runRebuild = vi.fn<(...a: unknown[]) => Promise<RebuildResult>>(() => Promise.resolve({ ok: true, output: '' }))
vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (...a: unknown[]) => runRebuild(...a),
}))
const vaults = new Map<string, VaultConfig>()
vi.mock('@/lib/vault-config', () => ({ getVaultBySlug: (slug: string) => vaults.get(slug) }))

import { main } from '@/scripts/properties'
import { opHooks, operationDone, startOperation } from '@/lib/property-ops'
import { agePending, forgetOpsState, makeRoot, makeVault, note, tree, type TestVault } from '../lib/property-ops-fixture'

const BASE = 'Notes/My Base.base'
let root: string
let v: TestVault
let lines: string[]

function seed(t: TestVault): void {
  t.write(BASE, 'filters:\n  and:\n    - file.inFolder("Games")\n    - status\n')
  for (let i = 1; i <= 4; i++) t.write(`Games/N${i}.md`, note(`status: todo\nrating: ${i}\ngenre:\n  - rpg\n`))
}

const cli = (...argv: string[]) => main(argv, line => lines.push(line))
const output = () => lines.join('\n')

beforeEach(() => {
  forgetOpsState()
  runRebuild.mockClear()
  lines = []
  root = makeRoot()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  v = makeVault(root, 'v')
  seed(v)
  vaults.clear()
  vaults.set('v', v.vault)
})

afterEach(() => {
  vi.restoreAllMocks()
  forgetOpsState()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('scripts/properties.ts', () => {
  it('bases lista as bases e as órfãs', async () => {
    v.write('.vaultwright/properties.json', JSON.stringify({ version: 2, properties: {}, bases: { 'Gone/X.base': {} } }))
    expect(await cli('bases', '--vault', 'v')).toBe(0)
    expect(output()).toContain(`${BASE}: 4 notas`)
    expect(output()).toContain('Entrada órfã no .vaultwright: Gone/X.base')
  })

  it.each([
    ['create', '--key', 'nova', '--format', 'select'],
    ['rename', '--key', 'rating', '--to', 'nota'],
    ['duplicate', '--key', 'genre'],
    ['retype', '--key', 'rating', '--format', 'text'],
    ['delete', '--key', 'rating'],
  ])('%s sem --yes imprime a prévia, sai 0 e não grava', async (...args) => {
    const before = tree(root)
    expect(await cli(...args, '--vault', 'v', '--base', BASE)).toBe(0)
    expect(output()).toContain('notas consideradas: 4')
    expect(output()).toContain('Nada foi gravado')
    expect(tree(root)).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('--dry-run vence o --yes', async () => {
    const before = tree(root)
    expect(await cli('delete', '--vault', 'v', '--base', BASE, '--key', 'rating', '--yes', '--dry-run')).toBe(0)
    expect(tree(root)).toEqual(before)
  })

  it('com --yes grava, espera o fim e roda o build', async () => {
    expect(await cli('rename', '--vault', 'v', '--base', BASE, '--key', 'rating', '--to', 'nota', '--yes')).toBe(0)
    expect(v.read('Games/N1.md')).toBe(note('status: todo\nnota: 1\ngenre:\n  - rpg\n'))
    expect(runRebuild).toHaveBeenCalledTimes(1)
    expect(output()).toContain('Build concluído.')
    expect(await cli('delete', '--vault', 'v', '--base', BASE, '--key', 'genre', '--yes')).toBe(0)
    expect(v.read('Games/N2.md')).toBe(note('status: todo\nnota: 2\n'))
  })

  it('build que falha sai 1', async () => {
    runRebuild.mockResolvedValueOnce({ ok: false, output: 'quebrou' })
    expect(await cli('create', '--vault', 'v', '--base', BASE, '--key', 'x', '--format', 'text', '--yes')).toBe(1)
    expect(output()).toContain('Build falhou: quebrou')
  })

  it('recusa sai 1 com a mensagem, sem gravar', async () => {
    const before = tree(root)
    expect(await cli('delete', '--vault', 'v', '--base', BASE, '--key', 'status', '--yes')).toBe(1)
    expect(output()).toContain('recusa: A propriedade é usada no filtro da base')
    expect(tree(root)).toEqual(before)
  })

  it('manageProperties desligado: a prévia e bases funcionam, gravar sai 1', async () => {
    const off = makeVault(root, 'off', { manageProperties: false })
    seed(off)
    vaults.set('off', off.vault)
    const before = tree(off.dir)
    expect(await cli('bases', '--vault', 'off')).toBe(0)
    expect(await cli('delete', '--vault', 'off', '--base', BASE, '--key', 'rating')).toBe(0)
    expect(await cli('delete', '--vault', 'off', '--base', BASE, '--key', 'rating', '--yes')).toBe(1)
    expect(output()).toContain('A gestão de propriedades está desligada neste vault')
    expect(await cli('relink', '--vault', 'off', '--base', BASE, '--yes')).toBe(1)
    expect(await cli('continue', '--vault', 'off', '--yes')).toBe(1)
    expect(tree(off.dir)).toEqual(before)
  })

  it('pendência de outro processo sai 1', async () => {
    v.write('Games/N3.md', note('status: todo\nrating: 3\ngenre: &g\n  - rpg\n'))
    expect(await cli('delete', '--vault', 'v', '--base', BASE, '--key', 'genre', '--yes')).toBe(1)
    expect(output()).toContain('ficou pendente')
    forgetOpsState()
    lines = []
    expect(await cli('continue', '--vault', 'v', '--yes')).toBe(1)
    expect(output()).toContain('Há uma operação em andamento neste vault')
    expect(await cli('create', '--vault', 'v', '--base', BASE, '--key', 'x', '--format', 'text', '--yes')).toBe(1)
  })

  it('continue e abandon', async () => {
    v.write('Games/N3.md', note('status: todo\nrating: 3\ngenre: &g\n  - rpg\n'))
    expect(await cli('delete', '--vault', 'v', '--base', BASE, '--key', 'genre', '--yes')).toBe(1)
    // Continuar sem --yes só mostra; com a nota corrigida, conclui.
    lines = []
    expect(await cli('continue', '--vault', 'v')).toBe(0)
    expect(output()).toContain('Estado: incomplete')
    v.write('Games/N3.md', note('status: todo\nrating: 3\ngenre:\n  - rpg\n'))
    lines = []
    // Com --yes, mostra a prévia do que falta e confirma a perda dela.
    expect(await cli('continue', '--vault', 'v', '--yes')).toBe(0)
    expect(output()).toContain('Prévia do que falta:\n  notas consideradas: 1\n  seriam gravadas: 1\n  perderiam valor: 1')
    expect(v.read('Games/N3.md')).toBe(note('status: todo\nrating: 3\n'))
    expect(fs.existsSync(path.join(root, 'data', 'v', 'pending-operation.json'))).toBe(false)

    // Abandonar lista o que ficou.
    v.write('Games/N4.md', note('status: todo\nrating: 4\nx: 1\nX: 2\n'))
    expect(await cli('rename', '--vault', 'v', '--base', BASE, '--key', 'x', '--to', 'y', '--yes')).toBe(1)
    forgetOpsState()
    agePending(root, 'v')
    lines = []
    expect(await cli('abandon', '--vault', 'v', '--yes')).toBe(0)
    expect(output()).toContain('ficou sem a operação: Games/N4')
    expect(await cli('abandon', '--vault', 'v', '--yes')).toBe(1)
  })

  it('continue de renomear opção com o nome novo já declarado: a recusa fala da opção e nada é gravado', async () => {
    // A rodada cai logo depois da primeira nota: a configuração fica por gravar.
    opHooks.afterNote = p => {
      if (p === 'Games/N1') throw new Error('queda')
    }
    await startOperation(v.vault, BASE, { kind: 'rename-option', key: 'genre', option: 'rpg', to: 'indie' }, { confirmedLost: 0, username: 'ana' })
    await operationDone('v').catch(() => undefined)
    opHooks.afterNote = () => {}
    forgetOpsState()
    agePending(root, 'v')
    v.write('.vaultwright/properties.json', JSON.stringify({
      version: 2, properties: {}, bases: { [BASE]: { order: [], properties: { genre: { options: [{ name: 'rpg' }, { name: 'indie' }] } } } },
    }))
    const before = v.read('Games/N2.md')
    lines = []
    expect(await cli('continue', '--vault', 'v')).toBe(0)
    expect(output()).toContain('  recusa: Já existe uma opção com esse nome nesta propriedade')
    lines = []
    expect(await cli('continue', '--vault', 'v', '--yes')).toBe(1)
    expect(output()).toContain('Recusado: Já existe uma opção com esse nome nesta propriedade')
    expect(v.read('Games/N2.md')).toBe(before)
  })

  it('continue e abandon põem o --user na linha de log, como o início (padrão script)', async () => {
    const logged = () => vi.mocked(console.log).mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[properties] '))
    v.write('Games/N3.md', note('status: todo\nrating: 3\ngenre: &g\n  - rpg\n'))
    expect(await cli('delete', '--vault', 'v', '--base', BASE, '--key', 'genre', '--yes', '--user', 'ana')).toBe(1)
    expect(logged().at(-1)).toMatch(/^\[properties\] op "ana" "v" /)
    v.write('Games/N3.md', note('status: todo\nrating: 3\ngenre:\n  - rpg\n'))
    expect(await cli('continue', '--vault', 'v', '--yes', '--user', 'bia')).toBe(0)
    expect(logged().at(-1)).toMatch(/^\[properties\] continue "bia" "v" /)

    v.write('Games/N4.md', note('status: todo\nrating: 4\nx: 1\nX: 2\n'))
    expect(await cli('rename', '--vault', 'v', '--base', BASE, '--key', 'x', '--to', 'y', '--yes', '--user', 'ana')).toBe(1)
    forgetOpsState()
    agePending(root, 'v')
    expect(await cli('abandon', '--vault', 'v', '--yes')).toBe(0)
    expect(logged().at(-1)).toMatch(/^\[properties\] abandon "script" "v" /)
  })

  it('abandon com a configuração que não dá para gravar: termina, lista a falha e sai 1', async () => {
    v.write('Games/N4.md', note('status: todo\nrating: 4\nx: 1\nX: 2\n'))
    expect(await cli('rename', '--vault', 'v', '--base', BASE, '--key', 'x', '--to', 'y', '--yes')).toBe(1)
    const file = path.join(root, 'data', 'v', 'pending-operation.json')
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), configDone: false }))
    forgetOpsState()
    agePending(root, 'v')
    fs.rmSync(path.join(v.dir, ...BASE.split('/')))
    lines = []
    runRebuild.mockClear()
    expect(await cli('abandon', '--vault', 'v', '--yes')).toBe(1)
    expect(output()).toContain('Operação abandonada.')
    expect(output()).toContain(`configuração não gravada: ${BASE}: `)
    expect(output()).toContain('ficou sem a operação: Games/N4')
    expect(runRebuild).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(file)).toBe(false)
  })

  it('relink leva a entrada para o caminho do .base e roda o build', async () => {
    v.write('.vaultwright/properties.json', JSON.stringify({ version: 2, properties: {}, bases: { 'Old/My Base.base': { order: ['rating'], properties: {} } } }))
    expect(await cli('relink', '--vault', 'v', '--base', BASE)).toBe(0)
    expect(output()).toContain('Entrada atual: Old/My Base.base')
    expect(await cli('relink', '--vault', 'v', '--base', BASE, '--yes')).toBe(0)
    expect(Object.keys(JSON.parse(v.read('.vaultwright/properties.json')).bases)).toEqual([BASE])
    expect(runRebuild).toHaveBeenCalledTimes(1)
    expect(await cli('relink', '--vault', 'v', '--base', BASE, '--yes')).toBe(0)
    expect(output()).toContain('Nada a mudar.')
  })

  it('rename-option sem --yes mostra a prévia; com --yes troca o valor, grava a lista e loga o --user', async () => {
    const logged = () => vi.mocked(console.log).mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[properties] '))
    v.write('Games/N2.md', note('status: todo\nrating: 2\ngenre:\n  - fps\n'))
    const before = tree(root)
    expect(await cli('rename-option', '--vault', 'v', '--base', BASE, '--key', 'genre', '--option', 'rpg', '--to', 'RPG')).toBe(0)
    expect(output()).toContain('Prévia: rename-option "genre" "rpg" → "RPG" em')
    expect(output()).toContain('notas consideradas: 4\n  seriam gravadas: 3\n  perderiam valor: 0')
    expect(tree(root)).toEqual(before)
    expect(await cli('rename-option', '--vault', 'v', '--base', BASE, '--key', 'genre', '--option', 'rpg', '--to', 'RPG', '--yes', '--user', 'ana')).toBe(0)
    expect(v.read('Games/N1.md')).toBe(note('status: todo\nrating: 1\ngenre:\n  - "RPG"\n'))
    expect(v.read('Games/N2.md')).toBe(note('status: todo\nrating: 2\ngenre:\n  - fps\n'))
    expect(JSON.parse(v.read('.vaultwright/properties.json')).bases[BASE].properties.genre.options.map((o: { name: string }) => o.name))
      .toEqual(['fps', 'RPG'])
    expect(logged().at(-1)).toBe(`[properties] op "ana" "v" "${BASE}" rename-option "genre" "rpg" "RPG" 3/4 falhas 0`)
    expect(runRebuild).toHaveBeenCalledTimes(1)
  })

  it('rename-option para um nome que já existe sai 1 com o texto da opção', async () => {
    v.write('Games/N2.md', note('status: todo\nrating: 2\ngenre:\n  - fps\n'))
    const before = tree(root)
    expect(await cli('rename-option', '--vault', 'v', '--base', BASE, '--key', 'genre', '--option', 'rpg', '--to', 'fps', '--yes')).toBe(1)
    expect(output()).toContain('recusa: Já existe uma opção com esse nome nesta propriedade')
    expect(tree(root)).toEqual(before)
  })

  it('delete-option confirma a perda da prévia e tira o item', async () => {
    expect(await cli('delete-option', '--vault', 'v', '--base', BASE, '--key', 'genre', '--option', 'rpg')).toBe(0)
    expect(output()).toContain('Prévia: delete-option "genre" "rpg" em')
    expect(output()).toContain('perderiam valor: 4')
    expect(await cli('delete-option', '--vault', 'v', '--base', BASE, '--key', 'genre', '--option', 'rpg', '--yes')).toBe(0)
    expect(v.read('Games/N3.md')).toBe(note('status: todo\nrating: 3\ngenre: []\n'))
    expect(JSON.parse(v.read('.vaultwright/properties.json')).bases[BASE].properties.genre.options).toEqual([])
  })

  it('a prévia conta as notas que falhariam', async () => {
    v.write('Games/N4.md', note('status: todo\nrating: 4\nx: 1\nX: 2\n'))
    expect(await cli('rename', '--vault', 'v', '--base', BASE, '--key', 'x', '--to', 'y')).toBe(0)
    expect(output()).toContain('  falhariam: 1')
  })

  it('uso errado sai 1', async () => {
    expect(await cli()).toBe(1)
    expect(await cli('nope', '--vault', 'v')).toBe(1)
    expect(await cli('create', '--vault', 'v', '--base', BASE, '--key', 'x', '--format', 'lista')).toBe(1)
    expect(await cli('create', '--vault', 'v', '--base', BASE, '--key', 'x')).toBe(1)
    expect(await cli('bases', '--vault', 'nenhum')).toBe(1)
    expect(await cli('bases', '--vault', 'v', '--bogus')).toBe(1)
    expect(await cli('rename-option', '--vault', 'v', '--base', BASE, '--key', 'genre', '--to', 'x')).toBe(1)
    expect(await cli('rename-option', '--vault', 'v', '--base', BASE, '--key', 'genre', '--option', 'rpg')).toBe(1)
    expect(await cli('delete-option', '--vault', 'v', '--base', BASE, '--key', 'genre')).toBe(1)
    expect(output()).toContain('Falta --option')
  })
})
