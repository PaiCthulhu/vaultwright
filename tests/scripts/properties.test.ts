import fs from 'fs'
import fsp from 'fs/promises'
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
import { closeHistory, historyFile, withHistory } from '@/lib/history-store'
import { opHooks, operationDone, startOperation } from '@/lib/property-ops'
import { listOperations } from '@/lib/property-undo'
import { agePending, forgetOpsState, livePending, makeRoot, makeVault, note, removeRoot, tree, type TestVault } from '../lib/property-ops-fixture'

const BASE = 'Notes/My Base.base'
let root: string
let v: TestVault
let lines: string[]

function seed(t: TestVault): void {
  t.write(BASE, 'filters:\n  and:\n    - file.inFolder("Games")\n    - status\n')
  for (let i = 1; i <= 4; i++) t.write(`Games/N${i}.md`, note(`status: todo\nrating: ${i}\ngenre:\n  - rpg\n`))
}

const cli = (...argv: string[]) => main(argv, line => lines.push(line))

// Toda leitura de `file` lança `EBUSY` (preso por outro programa, falha que passa sozinha) até a
// função devolvida rodar.
function hold(file: string): () => void {
  const same = (f: unknown) => typeof f === 'string' && path.resolve(f) === path.resolve(file)
  const busy = () => Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
  const readFile = fsp.readFile as (...x: unknown[]) => Promise<unknown>
  const readFileSync = fs.readFileSync as (...x: unknown[]) => unknown
  const a = vi.spyOn(fsp, 'readFile').mockImplementation((async (f: unknown, ...r: unknown[]) => {
    if (same(f)) throw busy()
    return readFile(f, ...r)
  }) as typeof fsp.readFile)
  const b = vi.spyOn(fs, 'readFileSync').mockImplementation(((f: unknown, ...r: unknown[]) => {
    if (same(f)) throw busy()
    return readFileSync(f, ...r)
  }) as typeof fs.readFileSync)
  return () => {
    a.mockRestore()
    b.mockRestore()
  }
}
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
  removeRoot(root)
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

  it('operação viva em outro processo sai 1', async () => {
    v.write('Games/N3.md', note('status: todo\nrating: 3\ngenre: &g\n  - rpg\n'))
    expect(await cli('delete', '--vault', 'v', '--base', BASE, '--key', 'genre', '--yes')).toBe(1)
    expect(output()).toContain('ficou pendente')
    // Outro processo assume a pendência e segue vivo, renovando o carimbo.
    livePending(root, 'v')
    forgetOpsState()
    const before = tree(root)
    lines = []
    // Sem --yes, a prévia do que falta traz a recusa `running`: sai 1, como a prévia de uma operação nova.
    expect(await cli('continue', '--vault', 'v')).toBe(1)
    expect(output()).toContain('  recusa: Há uma operação em andamento neste vault')
    lines = []
    // O abandon sem --yes também: o --yes seria recusado.
    expect(await cli('abandon', '--vault', 'v')).toBe(1)
    expect(output()).toContain('Estado: running')
    expect(output()).toContain('  recusa: Há uma operação em andamento neste vault')
    lines = []
    expect(await cli('continue', '--vault', 'v', '--yes')).toBe(1)
    expect(output()).toContain('Há uma operação em andamento neste vault')
    expect(await cli('abandon', '--vault', 'v', '--yes')).toBe(1)
    expect(await cli('create', '--vault', 'v', '--base', BASE, '--key', 'x', '--format', 'text', '--yes')).toBe(1)
    expect(tree(root)).toEqual(before)
  })

  it('continue logo depois de um rename-option --yes com nota que falha: outro processo vê incomplete e conclui', async () => {
    v.write('Games/N3.md', note('status: todo\nrating: 3\ngenre: [rpg, 1.50]\n'))
    expect(await cli('rename-option', '--vault', 'v', '--base', BASE, '--key', 'genre', '--option', 'rpg', '--to', 'indie', '--yes')).toBe(1)
    expect(output()).toContain('rode `continue`')
    // A próxima chamada do script é outro processo, logo em seguida.
    forgetOpsState()
    lines = []
    expect(await cli('continue', '--vault', 'v')).toBe(0)
    expect(output()).toContain('Estado: incomplete')
    expect(output()).not.toContain('recusa')
    v.write('Games/N3.md', note('status: todo\nrating: 3\ngenre:\n  - rpg\n'))
    forgetOpsState()
    lines = []
    expect(await cli('continue', '--vault', 'v', '--yes')).toBe(0)
    expect(v.read('Games/N3.md')).toBe(note('status: todo\nrating: 3\ngenre:\n  - "indie"\n'))
    expect(fs.existsSync(path.join(root, 'data', 'v', 'pending-operation.json'))).toBe(false)
  })

  it('abandon --yes logo depois de um Abandonar que manteve a operação: outro processo abandona', async () => {
    v.write('.obsidian/types.json', '{"types":{"x":"number"}}')
    v.write('Games/N4.md', note('status: todo\nrating: 4\nx: 1\nX: 2\n'))
    expect(await cli('rename', '--vault', 'v', '--base', BASE, '--key', 'x', '--to', 'y', '--yes')).toBe(1)
    forgetOpsState()
    // O carimbo envelhecido isola o caso: o que se confere é a pendência que o Abandonar mantém.
    agePending(root, 'v')
    // Sem nota com a chave velha, o Abandonar lê o types.json para tirar a declaração dela.
    v.write('Games/N4.md', note('status: todo\nrating: 4\n'))
    const release = hold(path.join(v.dir, '.obsidian', 'types.json'))
    lines = []
    expect(await cli('abandon', '--vault', 'v', '--yes')).toBe(1)
    release()
    expect(output()).toContain('a operação continua pendente. Rode `abandon` de novo.')
    forgetOpsState()
    lines = []
    expect(await cli('abandon', '--vault', 'v', '--yes')).toBe(0)
    expect(output()).toContain('Operação abandonada.')
    expect(fs.existsSync(path.join(root, 'data', 'v', 'pending-operation.json'))).toBe(false)
  })

  it('o status mostra o motivo no texto de hoje, com o código do sistema entre parênteses, e o antigo como está', async () => {
    v.write('Games/N4.md', note('status: todo\nrating: 4\nx: 1\nX: 2\n'))
    expect(await cli('rename', '--vault', 'v', '--base', BASE, '--key', 'x', '--to', 'y', '--yes')).toBe(1)
    expect(output()).toContain('  falha: Games/N4: A nota tem a propriedade em mais de uma grafia')
    const file = path.join(root, 'data', 'v', 'pending-operation.json')
    const p = JSON.parse(fs.readFileSync(file, 'utf8'))
    p.failures = [
      { path: 'Games/N4', reason: 'two-spellings' },
      { path: 'Games/N3', reason: 'note-unreadable', detail: 'EIO' },
      { path: 'Games/N2', reason: 'Texto antigo' },
    ]
    fs.writeFileSync(file, JSON.stringify(p, null, 2))
    forgetOpsState()
    lines = []
    await cli('continue', '--vault', 'v')
    expect(output()).toContain('  falha: Games/N4: A nota tem a propriedade em mais de uma grafia')
    expect(output()).toContain('  falha: Games/N3: A nota não pôde ser lida (EIO)')
    expect(output()).toContain('  falha: Games/N2: Texto antigo')
  })

  it('continue sem --yes e sem pendência legível sai 1, sem gravar', async () => {
    const before = tree(root)
    expect(await cli('continue', '--vault', 'v')).toBe(1)
    expect(output()).toContain('Não há operação pendente legível.')
    expect(tree(root)).toEqual(before)
    fs.mkdirSync(path.join(root, 'data', 'v'), { recursive: true })
    fs.writeFileSync(path.join(root, 'data', 'v', 'pending-operation.json'), '{')
    lines = []
    expect(await cli('continue', '--vault', 'v')).toBe(1)
    expect(output()).toContain('Não há operação pendente legível.')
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
    expect(output()).toContain('ficou sem a operação: Games/N4: A nota tem a propriedade em mais de uma grafia')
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
    expect(await cli('continue', '--vault', 'v')).toBe(1)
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
    expect(output()).toContain('ficou sem a operação: Games/N4: A nota tem a propriedade em mais de uma grafia')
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

  describe('operations e undo', () => {
    const RENAME = ['rename', '--vault', 'v', '--base', BASE, '--key', 'rating', '--to', 'nota', '--yes']
    const lastId = () => listOperations(v.vault)[0].id

    it('operations lista da mais nova para a mais velha, com a conta e se dá para desfazer', async () => {
      expect(await cli('operations', '--vault', 'v')).toBe(0)
      expect(output()).toBe('Nenhuma operação no histórico.')
      await cli(...RENAME, '--user', 'ana')
      const first = lastId()
      await cli('delete', '--vault', 'v', '--base', BASE, '--key', 'genre', '--yes')
      const second = lastId()
      const before = tree(root)
      lines = []
      expect(await cli('operations', '--vault', 'v', '--base', BASE.toUpperCase())).toBe(0)
      expect(lines).toHaveLength(2)
      expect(lines[0]).toMatch(new RegExp(`^${second}  \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d  script  delete "genre" em ${BASE}: 4 notas, dá para desfazer$`))
      expect(lines[1]).toContain(`${first}  `)
      expect(lines[1]).toContain(`  ana  rename "rating" → "nota" em ${BASE}: 4 notas, não dá para desfazer agora`)
      lines = []
      expect(await cli('operations', '--vault', 'v', '--base', 'Notes/Other.base')).toBe(0)
      expect(output()).toBe('Nenhuma operação no histórico.')
      expect(tree(root)).toEqual(before)
    })

    it('operação sem fim registrado: diz isso, e não que dá para esperar', async () => {
      await cli(...RENAME)
      const { id, op, plan, startedAt } = listOperations(v.vault)[0]
      withHistory(v.dir, h => h.beginOperation({ id: 'sem-fim', base: BASE, op, plan, username: 'ana', startedAt }))
      lines = []
      expect(await cli('operations', '--vault', 'v')).toBe(0)
      expect(lines.find(l => l.startsWith('sem-fim'))).toMatch(/: 0 notas, o fim dela não foi registrado, e não dá para desfazer$/)
      expect(lines.find(l => l.startsWith(id))).toMatch(/dá para desfazer$/)
      // A que está parada ainda pode terminar.
      const file = path.join(root, 'data', 'v', 'pending-operation.json')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify({
        version: 1, id: 'sem-fim', base: BASE, op, plan, username: 'ana', notes: [], remaining: [], failures: [], written: [],
        configDone: false, owner: 'outro', stamp: 0, startedAt,
      }))
      lines = []
      expect(await cli('operations', '--vault', 'v')).toBe(0)
      expect(lines.find(l => l.startsWith('sem-fim'))).toContain('não dá para desfazer agora')
    })

    it('undo sem --yes mostra a prévia e não grava; com --yes desfaz, com um build só', async () => {
      const original = tree(v.dir)
      await cli(...RENAME)
      const id = lastId()
      const before = tree(root)
      runRebuild.mockClear()
      for (const extra of [[], ['--yes', '--dry-run']]) {
        lines = []
        expect(await cli('undo', id, '--vault', 'v', ...extra)).toBe(0)
        expect(output()).toContain(`Prévia: desfazer rename "rating" → "nota" em ${BASE}`)
        expect(output()).toContain('  voltam inteiras: 4')
        expect(output()).toContain('Nada foi gravado (use --yes para desfazer).')
      }
      expect(tree(root)).toEqual(before)
      expect(runRebuild).not.toHaveBeenCalled()
      lines = []
      expect(await cli('undo', id, '--vault', 'v', '--yes', '--user', 'bia')).toBe(0)
      expect(output()).toContain(`Estado: done, desfazer rename "rating" → "nota" em ${BASE}, 4/4 notas`)
      expect(output()).toContain('  estão como antes no que a operação mudou: 4')
      expect(output()).toContain('Build concluído.')
      expect(output()).toContain('  .vaultwright/properties.json: de volta inteiro')
      expect(runRebuild).toHaveBeenCalledTimes(1)
      expect(tree(v.dir)).toEqual(original)
      expect(vi.mocked(console.log).mock.calls.map(c => String(c[0])).at(-1)).toMatch(/^\[properties\] undo "bia" "v" /)
      lines = []
      await cli('operations', '--vault', 'v')
      expect(output()).toContain('já desfeita')
      expect(await cli('undo', id, '--vault', 'v')).toBe(1)
      expect(output()).toContain('  recusa: Esta operação não pode ser desfeita')
      expect(await cli('undo', id, '--vault', 'v', '--yes')).toBe(1)
    })

    it('a nota que fica como está aparece com o motivo, e não é erro', async () => {
      await cli('delete', '--vault', 'v', '--base', BASE, '--key', 'rating', '--yes')
      const id = lastId()
      v.write('Games/N2.md', note('status: todo\nrating: 9\ngenre:\n  - rpg\n'))
      const line = '    Games/N2: a propriedade foi editada depois'
      lines = []
      expect(await cli('undo', id, '--vault', 'v')).toBe(0)
      expect(output()).toContain(`  ficam como estão: 1\n${line}`)
      lines = []
      expect(await cli('undo', id, '--vault', 'v', '--yes')).toBe(0)
      expect(output()).toContain(`  ficaram como estavam: 1\n${line}`)
    })

    it('recusa e id desconhecido saem 1; operação mais nova vem antes', async () => {
      await cli(...RENAME)
      const id = lastId()
      await cli('delete', '--vault', 'v', '--base', BASE, '--key', 'genre', '--yes', '--user', 'ana')
      const newer = lastId()
      const before = tree(root)
      lines = []
      expect(await cli('undo', id, '--vault', 'v', '--yes')).toBe(1)
      expect(output()).toContain('  recusa: Há uma operação mais nova')
      expect(lines.at(-1)).toMatch(new RegExp(`^  comece por ${newer}: delete "genre" em ${BASE} \\(ana, \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d\\)$`))
      expect(await cli('undo', 'nenhuma', '--vault', 'v')).toBe(1)
      expect(output()).toContain('Erro: Operação não encontrada')
      expect(await cli('undo', '--vault', 'v')).toBe(1)
      expect(await cli('undo', id, 'x', '--vault', 'v')).toBe(1)
      expect(await cli('operations', 'x', '--vault', 'v')).toBe(1)
      expect(tree(root)).toEqual(before)
    })

    it('manageProperties desligado: lista e prévia funcionam, gravar sai 1', async () => {
      await cli(...RENAME)
      const id = lastId()
      v.vault.manageProperties = false
      const before = tree(root)
      lines = []
      expect(await cli('operations', '--vault', 'v')).toBe(0)
      expect(output()).toContain('4 notas, não dá para desfazer agora')
      expect(output()).toContain('A gestão de propriedades está desligada neste vault')
      expect(await cli('undo', id, '--vault', 'v')).toBe(0)
      expect(await cli('undo', id, '--vault', 'v', '--yes')).toBe(1)
      expect(tree(root)).toEqual(before)
    })

    it('histórico estragado: sai 1 sem mostrar caminho', async () => {
      await cli(...RENAME)
      closeHistory()
      fs.writeFileSync(historyFile(v.dir), 'não é um banco '.repeat(500))
      lines = []
      expect(await cli('operations', '--vault', 'v')).toBe(1)
      expect(output()).toMatch(/^Erro ao rodar o comando: histórico indisponível: /)
      expect(output()).not.toContain(path.basename(root))
    })

    // Um desfazer que cai depois da primeira nota, visto por outro processo.
    async function stopped(): Promise<string> {
      await cli(...RENAME)
      const id = lastId()
      opHooks.afterNote = () => {
        throw new Error('queda')
      }
      expect(await cli('undo', id, '--vault', 'v', '--yes')).toBe(1)
      opHooks.afterNote = () => {}
      forgetOpsState()
      agePending(root, 'v')
      lines = []
      return id
    }

    it('desfazer parado: continue o mostra como desfazer, e termina', async () => {
      await stopped()
      expect(await cli('continue', '--vault', 'v')).toBe(0)
      expect(output()).toContain(`Estado: incomplete, desfazer rename "rating" → "nota" em ${BASE}, 0/4 notas`)
      expect(output()).toContain('Prévia do que falta:\n  notas consideradas: 4\n  voltariam: ')
      expect(output()).not.toContain('perderiam valor')
      expect(output()).not.toContain('seriam gravadas')
      lines = []
      expect(await cli('continue', '--vault', 'v', '--yes')).toBe(0)
      expect(output()).toContain('  estão como antes no que a operação mudou: 4')
      expect(v.read('Games/N1.md')).toContain('rating: 1')
    })

    it('desfazer parado: operations diz que é preciso terminá-lo antes', async () => {
      const id = await stopped()
      expect(await cli('operations', '--vault', 'v')).toBe(0)
      expect(output()).toContain(`${id}  `)
      expect(output()).toContain('4 notas, dá para desfazer depois que a operação parada terminar')
      expect(lines.at(-1)).toBe('Há uma operação parada neste vault (desfazer rename "rating" → "nota"): termine-a antes, com `continue` ou `abandon`.')
      livePending(root, 'v')
      forgetOpsState()
      lines = []
      expect(await cli('operations', '--vault', 'v')).toBe(0)
      expect(output()).toContain('dá para desfazer depois que a operação em andamento terminar')
      expect(output()).not.toContain('parada')
    })

    it('erro do sistema: sai 1 com o código e uma frase, sem caminho', async () => {
      await cli(...RENAME)
      opHooks.beforePending = () => {
        throw Object.assign(new Error(`EIO: ${root}`), { code: 'EIO' })
      }
      lines = []
      const code = await cli('undo', lastId(), '--vault', 'v', '--yes')
      opHooks.beforePending = () => {}
      expect(code).toBe(1)
      expect(lines.at(-1)).toBe('Erro ao rodar o comando: EIO')
      expect(output()).not.toContain(path.basename(root))
    })

    it('desfazer parado: abandon fala do desfazer, e a operação continua desfazível', async () => {
      const id = await stopped()
      expect(await cli('abandon', '--vault', 'v')).toBe(0)
      expect(output()).toContain('desfazer rename "rating" → "nota"')
      lines = []
      expect(await cli('abandon', '--vault', 'v', '--yes')).toBe(0)
      expect(output()).toContain('Desfazer abandonado')
      expect(output()).toContain('  estão como antes no que a operação mudou: 1')
      expect(output()).toContain('  não voltou: Games/N2: Não tratada')
      expect(output()).not.toContain('Operação abandonada')
      expect(output()).not.toContain('ficou sem a operação')
      expect(await cli('undo', id, '--vault', 'v', '--yes')).toBe(0)
    })

    const CONFIG = '.vaultwright/properties.json'
    const settings = () => {
      const c = JSON.parse(v.read(CONFIG))
      Object.values(c.bases as Record<string, { properties: Record<string, object> }>)[0].properties.mood = { format: 'select', options: [{ name: 'minha' }] }
      v.write(CONFIG, JSON.stringify(c))
    }

    it('ajuste que a prévia mostrou: undo --yes o confirma', async () => {
      await cli('create', '--vault', 'v', '--base', BASE, '--key', 'mood', '--format', 'select', '--yes')
      settings()
      lines = []
      expect(await cli('undo', lastId(), '--vault', 'v', '--yes')).toBe(0)
      expect(output()).toContain('sai também o que foi configurado depois na propriedade')
      expect(v.read(CONFIG)).not.toContain('minha')
    })

    it('ajuste feito depois da prévia impressa: não grava, mostra a prévia nova e sai 1', async () => {
      await cli('create', '--vault', 'v', '--base', BASE, '--key', 'mood', '--format', 'select', '--yes')
      const id = lastId()
      let once = true
      opHooks.beforePending = () => {
        if (once) settings()
        once = false
      }
      lines = []
      const code = await cli('undo', id, '--vault', 'v', '--yes')
      opHooks.beforePending = () => {}
      expect(code).toBe(1)
      expect(output()).toMatch(/Prévia: desfazer create[^]*Ajustes feitos depois[^]*Prévia: desfazer create[^]*sai também/)
      expect(v.read(CONFIG)).toContain('minha')
      expect(v.read('Games/N1.md')).toContain('mood')
    })

    it('desfazer parado com ajuste novo: a prévia do que falta avisa, e continue --yes o confirma', async () => {
      await cli('create', '--vault', 'v', '--base', BASE, '--key', 'mood', '--format', 'select', '--yes')
      opHooks.afterNote = () => {
        throw new Error('queda')
      }
      await cli('undo', lastId(), '--vault', 'v', '--yes')
      opHooks.afterNote = () => {}
      forgetOpsState()
      agePending(root, 'v')
      settings()
      lines = []
      expect(await cli('continue', '--vault', 'v')).toBe(0)
      expect(output()).toContain('  sai também o que foi configurado depois na propriedade')
      expect(await cli('continue', '--vault', 'v', '--yes')).toBe(0)
      expect(v.read(CONFIG)).not.toContain('minha')
    })

    it('desfazer com nota que falha: fica pendente, sai 1 e diz que é o desfazer', async () => {
      await cli(...RENAME)
      const id = lastId()
      const release = hold(path.join(v.dir, 'Games', 'N3.md'))
      lines = []
      const code = await cli('undo', id, '--vault', 'v', '--yes')
      release()
      expect(code).toBe(1)
      expect(output()).toContain('O desfazer ficou pendente.')
      expect(output()).toContain('  falha: Games/N3: ')
      expect(output()).not.toContain('A operação ficou pendente')
    })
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

describe('relação no script', () => {
  beforeEach(() => {
    v.write('World/A.md', note('x: 1\n'))
    v.write('Games/N1.md', note('status: todo\ngenre:\n  - "[[A]]"\n  - a\n  - rpg\n'))
  })
  const entry = (key: string) => JSON.parse(v.read('.vaultwright/properties.json')).bases[BASE].properties[key]

  it('retype --format relation: a prévia imprime os três números e --yes grava alvo e limite', async () => {
    const args = ['retype', '--vault', 'v', '--base', BASE, '--key', 'genre', '--format', 'relation', '--target', 'World']
    expect(await cli(...args)).toBe(0)
    expect(output()).toContain('itens que já são links: 1')
    expect(output()).toContain('itens que viram link: 1')
    expect(output()).toContain('itens que ficam soltos: 4')
    expect(await cli(...args, '--limit', '1', '--yes')).toBe(0)
    expect(entry('genre')).toEqual({ format: 'relation', relation: 'World', limit: 1 })
    expect(v.read('Games/N1.md')).toBe(note('status: todo\ngenre:\n  - "[[A]]"\n  - "rpg"\n'))
  })

  it('create com relação', async () => {
    expect(await cli('create', '--vault', 'v', '--base', BASE, '--key', 'home', '--format', 'relation', '--target', 'World', '--yes')).toBe(0)
    expect(entry('home')).toEqual({ format: 'relation', relation: 'World' })
  })

  it.each([
    [['--format', 'relation'], 'Falta --target'],
    [['--format', 'text', '--target', 'World'], '--target e --limit só valem com --format relation'],
    [['--format', 'relation', '--target', 'World', '--limit', '2'], 'Limite inválido: 2'],
    [['--format', 'relation', '--target', '../x'], 'Alvo inválido: ../x'],
    [['--format', 'relation', '--target', 'Nope'], 'recusa: O alvo da relação não existe ou não é suportado'],
  ])('%j: sai 1 com o motivo', async (args, text) => {
    expect(await cli('retype', '--vault', 'v', '--base', BASE, '--key', 'genre', ...args, '--yes')).toBe(1)
    expect(output()).toContain(text)
  })
})
