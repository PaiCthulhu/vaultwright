import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { parsedFilterOf } from '../../builder/bases'
import { diskPlaces } from '../../builder/relation-places'
import { loadVaultIgnore } from '../../builder/vault-ignore'
import { vaultFolders } from '../../builder/vault-folders'

let root: string
let vault: string
const mkdir = (rel: string) => fs.mkdirSync(path.join(vault, rel), { recursive: true })
const folders = () => vaultFolders(vault, loadVaultIgnore(vault))

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-folders-'))
  vault = path.join(root, 'vault')
  fs.mkdirSync(vault)
  mkdir('World/Cities')
  mkdir('Real/Sub')
  fs.symlinkSync(path.join(vault, 'Real'), path.join(vault, 'Link'), 'junction')
  fs.writeFileSync(path.join(vault, 'Note.md'), '')
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

describe('vaultFolders', () => {
  it('pasta comum na grafia do disco; a que falta, com a parte que existe na do disco', () => {
    const { folderState } = folders()
    expect(folderState('/')).toEqual({ kind: 'folder', folder: '/' })
    expect(folderState('world/CITIES')).toEqual({ kind: 'folder', folder: 'World/Cities' })
    expect(folderState('world/New/deep')).toEqual({ kind: 'missing', folder: 'World/New/deep' })
  })

  it('link ou junção, nela ou acima, e arquivo no caminho: blocked', () => {
    const { folderState } = folders()
    for (const f of ['Link', 'link', 'Link/Sub', 'Link/Nova', 'Note.md', 'Note.md/x']) {
      expect(folderState(f)).toEqual({ kind: 'blocked' })
    }
  })

  it('acha a outra forma Unicode', () => {
    const nfd = 'Estac\u0327o\u0303es'
    mkdir(nfd)
    expect(folders().folderState('estações')).toEqual({ kind: 'folder', folder: nfd })
  })

  it('vault que não se lê: blocked, sem lançar', () => {
    expect(vaultFolders(path.join(root, 'nada'), loadVaultIgnore(vault)).folderState('A')).toEqual({ kind: 'blocked' })
  })
})

describe('diskPlaces', () => {
  const run = (filter: string, name?: string) => {
    const parsed = parsedFilterOf(`filters: ${filter}\n`)
    if (!parsed.ok) throw new Error(parsed.reason)
    return diskPlaces({ filter: parsed.filter, basePath: 'My.base', group: [], typeOf: () => undefined }, folders(), name)
  }
  const at = (...list: string[]) => ({ places: list.map(folder => ({ folder, fill: [], ask: [] })) })
  const NONE = { places: [], problem: 'no-place' }

  it('inFolder sem nota no grupo: a grafia do disco; pasta que falta vale', () => {
    expect(run('file.inFolder("world/cities")')).toEqual(at('World/Cities'))
    expect(run('file.inFolder("world/new")', 'X')).toEqual(at('World/new'))
    mkdir('Estac\u0327o\u0303es')
    expect(run('file.inFolder("Estações")')).toEqual(at('Estac\u0327o\u0303es'))
  })

  it('file.folder == em outra caixa que a do disco sai: a nota ficaria na pasta do disco', () => {
    expect(run('file.folder == "world"')).toEqual(NONE)
    expect(run('file.folder == "world/New"')).toEqual(NONE)
    expect(run('{ or: [\'file.folder == "world"\', \'file.folder == "World/Cities"\'] }')).toEqual(at('World/Cities'))
  })

  it('file.folder == na outra forma Unicode: vale, na grafia do disco; a caixa conta', () => {
    const nfd = 'Estac\u0327o\u0303es'
    mkdir(nfd)
    expect(run('file.folder == "Esta\u00e7\u00f5es"')).toEqual(at(nfd))
    expect(run('file.folder == "Esta\u00e7\u00f5es/Nova"')).toEqual(at(`${nfd}/Nova`))
    expect(run('file.folder == "esta\u00e7\u00f5es"')).toEqual(NONE)
  })

  it('a grafia errada não derruba a certa, em nenhuma ordem', () => {
    const or = (...lines: string[]) => run(`{ or: [${lines.map(l => `'${l}'`).join(', ')}] }`)
    const wrong = 'file.folder == "world"'
    for (const right of ['file.inFolder("World")', 'file.inFolder("world")', 'file.folder == "World"']) {
      expect(or(wrong, right), right).toEqual(at('World'))
      expect(or(right, wrong), right).toEqual(at('World'))
    }
    // Sem a pasta no disco as duas grafias servem: um lugar só, e nunca nenhum.
    for (const lines of [['file.folder == "nova"', 'file.inFolder("Nova")'], ['file.folder == "Nova"', 'file.folder == "nova"']]) {
      expect(or(...lines).places).toHaveLength(1)
      expect(or(...lines.reverse()).places).toHaveLength(1)
    }
  })

  it('o que a alternativa da grafia errada pede não entra no lugar certo', () => {
    const right = 'file.inFolder("World")'
    const wrong = '{ and: [\'file.folder == "world"\', \'Kind == "x"\'] }'
    expect(run(`{ or: [${wrong}, '${right}'] }`)).toEqual(at('World'))
    expect(run(`{ or: ['${right}', ${wrong}] }`)).toEqual(at('World'))
  })

  it('file.folder == de uma pasta que não existe em nenhuma caixa vale como o filtro escreve', () => {
    expect(run('file.folder == "nova"')).toEqual(at('nova'))
  })

  it('link ou junção sai; sobra o outro lugar, ou no-place', () => {
    expect(run('file.inFolder("Link")')).toEqual(NONE)
    expect(run('{ or: [\'file.inFolder("Link/Sub")\', \'file.inFolder("World")\'] }')).toEqual(at('World'))
  })

  it('_comments e o que o .viewerignore esconde saem', () => {
    fs.writeFileSync(path.join(vault, '.viewerignore'), 'Private/\n')
    expect(run('file.inFolder("_comments")')).toEqual(NONE)
    expect(run('file.inFolder("Private")')).toEqual(NONE)
  })

  it('alvo pasta: existe, falta ou é link', () => {
    expect(diskPlaces({ folder: 'WORLD' }, folders())).toEqual(at('World'))
    expect(diskPlaces({ folder: 'Nada' }, folders())).toEqual({ places: [], problem: 'missing-target' })
    expect(diskPlaces({ folder: 'Link' }, folders())).toEqual({ places: [], problem: 'missing-target' })
  })

  it('alvo pasta fora do vault ou absoluto: missing-target, sem tocar no disco', () => {
    const f = folders()
    const spies = [vi.spyOn(fs, 'existsSync'), vi.spyOn(fs, 'readdirSync')]
    for (const folder of ['../fora', 'World/../../fora', '..', 'C:/Windows', '/etc', '//host/share']) {
      expect(diskPlaces({ folder }, f), folder).toEqual({ places: [], problem: 'missing-target' })
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  })

  it('pasta que falta com nome que o Windows não guarda sai; a que já existe fica', () => {
    // Pelo contrato, sem o disco: o Windows nem deixa criar a pasta que já existe com esses nomes.
    const real = new Set(['Odd.', 'World'])
    const stub = {
      isShownFolder: () => true,
      folderState: (folder: string) => ({ kind: real.has(folder) ? 'folder' as const : 'missing' as const, folder }),
    }
    const parsed = (folder: string) => {
      const p = parsedFilterOf(`filters: 'file.inFolder("${folder}")'\n`)
      if (!p.ok) throw new Error(p.reason)
      return diskPlaces({ filter: p.filter, basePath: 'My.base', group: [], typeOf: () => undefined }, stub, 'X')
    }
    for (const f of ['CON', 'World/nul', 'World/New.', 'World/New ', 'New./Sub']) expect(parsed(f), f).toEqual(NONE)
    for (const f of ['World/New', 'Odd.', 'Odd./New']) expect(parsed(f), f).toEqual(at(f))
  })
})
