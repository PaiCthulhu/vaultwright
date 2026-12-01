import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import { obsidianTypesHooks, updateObsidianTypes, type MutableTypes } from '@/lib/obsidian-types'
import { MAX_VAULTWRIGHT_ATTEMPTS } from '@/lib/vaultwright-store'
import { PropertyError } from '@/lib/property-messages'
import { EMPTY_PROPERTY_CONFIG, lookupPropertyType, parseObsidianTypes } from '@/builder/property-types'
import type { PropertyType } from '@/builder/types'

const BOM = '﻿'

let root: string
let vaultPath: string
const dir = () => path.join(vaultPath, '.obsidian')
const file = () => path.join(dir(), 'types.json')
const writeFile = (content: string | Buffer) => {
  fs.mkdirSync(dir(), { recursive: true })
  fs.writeFileSync(file(), content)
}
const readBytes = () => fs.readFileSync(file())
const readText = () => fs.readFileSync(file(), 'utf-8')
const readJson = () => JSON.parse(readText().replace(/^﻿/, ''))
const typesOnDisk = () => parseObsidianTypes(readText())!

async function refused(p: Promise<unknown>): Promise<PropertyError> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(PropertyError)
    return e as PropertyError
  }
  throw new Error('esperava um PropertyError')
}

// Um types.json no leiaute do JSON.stringify, com campos que o app não conhece, um número com
// zero à direita, um texto com escapes, uma entrada de tipo desconhecido e uma lista e um
// objeto vazios. `rating` é o tipo que os testes trocam.
function sample(
  rating: string,
  { indent = '  ', eol = '\n', bom = false, final = true }: { indent?: string; eol?: string; bom?: boolean; final?: boolean } = {},
): string {
  const lines: [number, string][] = [
    [0, '{'],
    [1, '"accentColor": "",'],
    [1, '"types": {'],
    [2, '"status": "text",'],
    [2, `"rating": "${rating}",`],
    [2, '"\\u00c1rea": "date",'],
    [2, '"futuro": "kanban"'],
    [1, '},'],
    [1, '"other": {'],
    [2, '"n": 1.50,'],
    [2, '"s": "\\u00e9\\/",'],
    [2, '"list": [],'],
    [2, '"empty": {}'],
    [1, '}'],
    [0, '}'],
  ]
  return (bom ? BOM : '') + lines.map(([l, s]) => indent.repeat(l) + s).join(eol) + (final ? eol : '')
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidian-types-'))
  vaultPath = path.join(root, 'test-vault')
  fs.mkdirSync(vaultPath, { recursive: true })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  obsidianTypesHooks.beforeCommit = () => {}
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('preserva o resto do arquivo', () => {
  it.each([
    ['2 espaços e LF', {}],
    ['4 espaços', { indent: '    ' }],
    ['tab', { indent: '\t' }],
    ['CRLF', { eol: '\r\n' }],
    ['BOM', { bom: true }],
    ['sem quebra final', { final: false }],
    ['tab, CRLF, BOM e sem quebra final', { indent: '\t', eol: '\r\n', bom: true, final: false }],
  ])('%s: só o valor da chave muda, byte a byte', async (_name, layout) => {
    writeFile(sample('number', layout))
    expect(await updateObsidianTypes(vaultPath, t => t.set('rating', 'text'))).toBe(true)
    expect(readText()).toBe(sample('text', layout))
  })

  it('remove só tira a linha da entrada (chave com escape, casada sem caixa)', async () => {
    writeFile(sample('number'))
    expect(await updateObsidianTypes(vaultPath, t => t.remove('área'))).toBe(true)
    expect(readText()).toBe(sample('number').replace('\n    "\\u00c1rea": "date",', ''))
  })

  it('campos desconhecidos e a ordem do topo ficam', async () => {
    writeFile(sample('number'))
    await updateObsidianTypes(vaultPath, t => t.set('nova', 'checkbox'))
    const json = readJson()
    expect(Object.keys(json)).toEqual(['accentColor', 'types', 'other'])
    expect(json.other).toEqual({ n: 1.5, s: 'é/', list: [], empty: {} })
    expect(Object.keys(json.types)).toEqual(['status', 'rating', 'Área', 'futuro', 'nova'])
    expect(json.types.futuro).toBe('kanban')
  })
})

describe('set', () => {
  it('chave existente: troca o valor no lugar', async () => {
    writeFile(JSON.stringify({ types: { a: 'text', b: 'number', c: 'date' } }, null, 2) + '\n')
    await updateObsidianTypes(vaultPath, t => t.set('b', 'checkbox'))
    expect(readText()).toBe(JSON.stringify({ types: { a: 'text', b: 'checkbox', c: 'date' } }, null, 2) + '\n')
  })

  it('chave nova: entra no fim de types', async () => {
    writeFile(JSON.stringify({ types: { a: 'text' }, z: 1 }, null, 2) + '\n')
    await updateObsidianTypes(vaultPath, t => t.set('b', 'multitext'))
    expect(readText()).toBe(JSON.stringify({ types: { a: 'text', b: 'multitext' }, z: 1 }, null, 2) + '\n')
  })

  it('outra caixa: troca a entrada existente mantendo a grafia dela', async () => {
    writeFile(JSON.stringify({ types: { Status: 'text', x: 'number' } }, null, 2) + '\n')
    await updateObsidianTypes(vaultPath, t => t.set('status', 'date'))
    expect(readText()).toBe(JSON.stringify({ types: { Status: 'date', x: 'number' } }, null, 2) + '\n')
  })

  it('outra forma Unicode (NFD no arquivo, NFC na chamada): troca a entrada, grafia NFD fica', async () => {
    const nfd = 'Ação'
    writeFile(JSON.stringify({ types: { [nfd]: 'text' } }, null, 2) + '\n')
    await updateObsidianTypes(vaultPath, t => t.set('Ação', 'number'))
    expect(readText()).toBe(JSON.stringify({ types: { [nfd]: 'number' } }, null, 2) + '\n')
  })

  it('a exata ganha da de outra caixa', async () => {
    writeFile(JSON.stringify({ types: { Status: 'text', status: 'text' } }, null, 2) + '\n')
    await updateObsidianTypes(vaultPath, t => t.set('status', 'number'))
    expect(readJson().types).toEqual({ Status: 'text', status: 'number' })
  })

  it('entrada de tipo desconhecido para o build: é trocada, sem criar outra grafia', async () => {
    writeFile(JSON.stringify({ types: { Status: 'kanban' } }, null, 2) + '\n')
    await updateObsidianTypes(vaultPath, t => t.set('status', 'text'))
    expect(readJson().types).toEqual({ Status: 'text' })
  })

  it('o build passa a ver o tipo gravado', async () => {
    writeFile(JSON.stringify({ types: { Status: 'kanban', STATUS: 'date' } }, null, 2) + '\n')
    await updateObsidianTypes(vaultPath, t => t.set('status', 'number'))
    expect(lookupPropertyType({ ...EMPTY_PROPERTY_CONFIG, types: typesOnDisk() }, 'status')).toBe('number')
  })

  it('tipo que não existe: lança e nada se grava', async () => {
    const text = JSON.stringify({ types: { a: 'text' } }, null, 2) + '\n'
    writeFile(text)
    await expect(updateObsidianTypes(vaultPath, t => t.set('a', 'kanban' as PropertyType))).rejects.toThrow()
    expect(readText()).toBe(text)
  })
})

describe('remove', () => {
  it('tira a entrada; as outras ficam', async () => {
    writeFile(JSON.stringify({ types: { a: 'text', b: 'number', c: 'date' } }, null, 2) + '\n')
    expect(await updateObsidianTypes(vaultPath, t => t.remove('b'))).toBe(true)
    expect(readText()).toBe(JSON.stringify({ types: { a: 'text', c: 'date' } }, null, 2) + '\n')
  })

  it('a do fim: a anterior perde a vírgula', async () => {
    writeFile(JSON.stringify({ types: { a: 'text', b: 'number' } }, null, 2) + '\n')
    await updateObsidianTypes(vaultPath, t => t.remove('b'))
    expect(readText()).toBe(JSON.stringify({ types: { a: 'text' } }, null, 2) + '\n')
  })

  it('entrada de tipo desconhecido para o build: fica, e nada se grava', async () => {
    const text = sample('number')
    writeFile(text)
    expect(await updateObsidianTypes(vaultPath, t => t.remove('futuro'))).toBe(false)
    expect(readText()).toBe(text)
  })

  it('por outra caixa', async () => {
    writeFile(JSON.stringify({ types: { Status: 'text', x: 'number' } }, null, 2) + '\n')
    await updateObsidianTypes(vaultPath, t => t.remove('STATUS'))
    expect(readJson().types).toEqual({ x: 'number' })
  })

  it('a última: types fica vazio', async () => {
    writeFile(JSON.stringify({ types: { a: 'text' } }, null, 2) + '\n')
    await updateObsidianTypes(vaultPath, t => t.remove('a'))
    expect(readText()).toBe(JSON.stringify({ types: {} }, null, 2) + '\n')
  })

  it('tira a entrada que o build usa, não uma de tipo desconhecido', async () => {
    writeFile(JSON.stringify({ types: { status: 'kanban', Status: 'number' } }, null, 2) + '\n')
    await updateObsidianTypes(vaultPath, t => t.remove('status'))
    expect(readJson().types).toEqual({ status: 'kanban' })
    expect(lookupPropertyType({ ...EMPTY_PROPERTY_CONFIG, types: typesOnDisk() }, 'status')).toBeUndefined()
  })
})

describe('get', () => {
  it('exata, depois findKey; tipo desconhecido é undefined', async () => {
    writeFile(JSON.stringify({ types: { Status: 'number', exata: 'date', futuro: 'kanban', n: 5 } }, null, 2))
    const seen: (PropertyType | undefined)[] = []
    await updateObsidianTypes(vaultPath, t => {
      seen.push(t.get('status'), t.get('exata'), t.get('EXATA'), t.get('futuro'), t.get('n'), t.get('nada'))
    })
    expect(seen).toEqual(['number', 'date', 'date', undefined, undefined, undefined])
  })

  it('igual ao build: uma entrada de tipo desconhecido não esconde a de outra caixa', async () => {
    const text = JSON.stringify({ types: { status: 'kanban', Status: 'number' } }, null, 2)
    writeFile(text)
    let got: PropertyType | undefined
    await updateObsidianTypes(vaultPath, t => void (got = t.get('status')))
    expect(got).toBe(lookupPropertyType({ ...EMPTY_PROPERTY_CONFIG, types: parseObsidianTypes(text)! }, 'status'))
    expect(got).toBe('number')
  })

  it('vê o que o set e o remove da mesma mudança fizeram', async () => {
    writeFile(JSON.stringify({ types: { a: 'text' } }, null, 2))
    const seen: (PropertyType | undefined)[] = []
    await updateObsidianTypes(vaultPath, t => {
      t.set('a', 'number')
      t.set('b', 'date')
      seen.push(t.get('a'), t.get('b'))
      t.remove('a')
      seen.push(t.get('a'))
    })
    expect(seen).toEqual(['number', 'date', undefined])
  })

  it('arquivo ausente: undefined', async () => {
    let got: PropertyType | undefined = 'text'
    await updateObsidianTypes(vaultPath, t => void (got = t.get('a')))
    expect(got).toBeUndefined()
  })
})

describe('sem mudança', () => {
  it.each<[string, (t: MutableTypes) => void]>([
    ['set do mesmo tipo', t => t.set('rating', 'number')],
    ['set do mesmo tipo por outra caixa', t => t.set('RATING', 'number')],
    ['remove de chave ausente', t => t.remove('nada')],
    ['nada', () => {}],
  ])('%s: não grava e devolve false', async (_name, mutate) => {
    writeFile(sample('number', { indent: '\t', eol: '\r\n' }))
    const before = fs.statSync(file()).mtimeMs
    const bytes = readBytes()
    expect(await updateObsidianTypes(vaultPath, mutate)).toBe(false)
    expect(readBytes().equals(bytes)).toBe(true)
    expect(fs.statSync(file()).mtimeMs).toBe(before)
    expect(fs.readdirSync(dir())).toEqual(['types.json'])
  })

  it('set seguido de set de volta: não grava', async () => {
    writeFile(sample('number'))
    const bytes = readBytes()
    expect(await updateObsidianTypes(vaultPath, t => {
      t.set('rating', 'text')
      t.set('rating', 'number')
    })).toBe(false)
    expect(readBytes().equals(bytes)).toBe(true)
  })

  it('arquivo ausente: não cria nada', async () => {
    expect(await updateObsidianTypes(vaultPath, t => t.remove('a'))).toBe(false)
    expect(fs.existsSync(dir())).toBe(false)
  })

  it('types ausente e nada a mudar: não cria types', async () => {
    const text = JSON.stringify({ accentColor: '' }, null, 2) + '\n'
    writeFile(text)
    expect(await updateObsidianTypes(vaultPath, t => t.remove('a'))).toBe(false)
    expect(readText()).toBe(text)
  })
})

describe('arquivo ausente', () => {
  const CREATED = '{\n  "types": {\n    "status": "number"\n  }\n}\n'

  it('sem .obsidian/: cria a pasta e o arquivo com 2 espaços, LF e quebra final', async () => {
    expect(await updateObsidianTypes(vaultPath, t => t.set('status', 'number'))).toBe(true)
    expect(readText()).toBe(CREATED)
  })

  it('com .obsidian/: cria só o arquivo, o resto da pasta fica', async () => {
    fs.mkdirSync(dir())
    fs.writeFileSync(path.join(dir(), 'app.json'), '{"x":1}')
    expect(await updateObsidianTypes(vaultPath, t => t.set('status', 'number'))).toBe(true)
    expect(readText()).toBe(CREATED)
    expect(fs.readFileSync(path.join(dir(), 'app.json'), 'utf-8')).toBe('{"x":1}')
    expect(fs.readdirSync(dir()).sort()).toEqual(['app.json', 'types.json'])
  })

  it('outro escritor cria o arquivo no meio: recomeça sobre o dele', async () => {
    const other = JSON.stringify({ types: { outra: 'date' } }, null, 2) + '\n'
    const realLink = fsp.link.bind(fsp)
    let mutated = 0
    vi.spyOn(fsp, 'link').mockImplementationOnce(async (from, to) => {
      fs.writeFileSync(to, other)
      return realLink(from, to)
    })
    expect(await updateObsidianTypes(vaultPath, t => {
      mutated++
      t.set('status', 'number')
    })).toBe(true)
    expect(mutated).toBe(2)
    expect(readText()).toBe(JSON.stringify({ types: { outra: 'date', status: 'number' } }, null, 2) + '\n')
    expect(fs.readdirSync(dir())).toEqual(['types.json'])
  })
})

describe('types ausente no arquivo', () => {
  it('é criado no fim do objeto do topo', async () => {
    writeFile(JSON.stringify({ accentColor: '', other: { a: 1 } }, null, 4))
    await updateObsidianTypes(vaultPath, t => t.set('k', 'tags'))
    expect(readText()).toBe(JSON.stringify({ accentColor: '', other: { a: 1 }, types: { k: 'tags' } }, null, 4))
  })

  it('objeto vazio no topo', async () => {
    writeFile('{}\n')
    await updateObsidianTypes(vaultPath, t => t.set('k', 'tags'))
    expect(readText()).toBe(JSON.stringify({ types: { k: 'tags' } }, null, 2) + '\n')
  })
})

describe('arquivo que não se lê', () => {
  it.each<[string, string | Buffer]>([
    ['JSON inválido', '{"types": {'],
    ['vazio', ''],
    ['chave repetida no topo', '{"types": {}, "types": {}}'],
    ['chave repetida em types', '{"types": {"a": "text", "a": "number"}}'],
    ['topo que é lista', '[]'],
    ['topo que é texto', '"x"'],
    ['types que é lista', '{"types": []}'],
    ['types que é texto', '{"types": "text"}'],
    ['types nulo', '{"types": null}'],
    ['UTF-8 inválido', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])],
  ])('%s: 503, nada gravado e aviso com o arquivo', async (_name, content) => {
    writeFile(content)
    const bytes = readBytes()
    const e = await refused(updateObsidianTypes(vaultPath, t => t.set('k', 'text')))
    expect(e.status).toBe(503)
    expect(readBytes().equals(bytes)).toBe(true)
    expect(fs.readdirSync(dir())).toEqual(['types.json'])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('.obsidian/types.json'))
  })

  it('malformado só por um instante: relê e grava', async () => {
    writeFile('')
    setTimeout(() => writeFile('{"types": {"a": "text"}}'), 10)
    expect(await updateObsidianTypes(vaultPath, t => t.set('k', 'number'))).toBe(true)
    expect(readJson()).toEqual({ types: { a: 'text', k: 'number' } })
  })

  it('.obsidian que é junção: 503 e nada gravado fora', async () => {
    const outside = path.join(root, 'fora')
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, dir(), 'junction')
    expect((await refused(updateObsidianTypes(vaultPath, t => t.set('k', 'text')))).status).toBe(503)
    expect(fs.readdirSync(outside)).toEqual([])
  })

  it('.obsidian que é arquivo: 503', async () => {
    fs.writeFileSync(dir(), 'x')
    expect((await refused(updateObsidianTypes(vaultPath, t => t.set('k', 'text')))).status).toBe(503)
    expect(fs.readFileSync(dir(), 'utf-8')).toBe('x')
  })

  it('types.json que é pasta: 503', async () => {
    fs.mkdirSync(file(), { recursive: true })
    expect((await refused(updateObsidianTypes(vaultPath, t => t.set('k', 'text')))).status).toBe(503)
  })
})

describe('outro escritor', () => {
  const TEXT = JSON.stringify({ types: { a: 'text' } }, null, 2) + '\n'

  it('bytes mudados entre a leitura e a troca: recomeça e mantém a mudança dele', async () => {
    writeFile(TEXT)
    let calls = 0
    let mutated = 0
    obsidianTypesHooks.beforeCommit = () => {
      if (calls++ > 0) return
      writeFile(JSON.stringify({ types: { a: 'text', dele: 'date' } }, null, 2) + '\n')
    }
    expect(await updateObsidianTypes(vaultPath, t => {
      mutated++
      t.set('minha', 'number')
    })).toBe(true)
    expect(mutated).toBe(2)
    expect(readText()).toBe(JSON.stringify({ types: { a: 'text', dele: 'date', minha: 'number' } }, null, 2) + '\n')
    expect(fs.readdirSync(dir())).toEqual(['types.json'])
  })

  it('o arquivo mudando sempre: 409 depois de MAX_VAULTWRIGHT_ATTEMPTS', async () => {
    writeFile(TEXT)
    let n = 0
    obsidianTypesHooks.beforeCommit = () => writeFile(TEXT + ' '.repeat(++n))
    const e = await refused(updateObsidianTypes(vaultPath, t => t.set('b', 'number')))
    expect(e.status).toBe(409)
    expect(e.message).toBe('O .obsidian/types.json mudou enquanto era gravado')
    expect(n).toBe(MAX_VAULTWRIGHT_ATTEMPTS)
    expect(fs.readdirSync(dir())).toEqual(['types.json'])
  })
})

describe('__proto__ como chave', () => {
  it('lê, troca no lugar e o build vê; nada no protótipo', async () => {
    writeFile('{\n  "types": {\n    "__proto__": "number",\n    "a": "text"\n  }\n}\n')
    let got: PropertyType | undefined
    await updateObsidianTypes(vaultPath, t => {
      got = t.get('__proto__')
      t.set('__proto__', 'date')
    })
    expect(got).toBe('number')
    expect(readText()).toBe('{\n  "types": {\n    "__proto__": "date",\n    "a": "text"\n  }\n}\n')
    expect(typesOnDisk().get('__proto__')).toBe('date')
    expect(({} as Record<string, unknown>).date).toBeUndefined()
  })

  it('acrescenta e tira como qualquer chave', async () => {
    writeFile(JSON.stringify({ types: { a: 'text' } }, null, 2) + '\n')
    await updateObsidianTypes(vaultPath, t => t.set('__proto__', 'checkbox'))
    expect(readText()).toBe('{\n  "types": {\n    "a": "text",\n    "__proto__": "checkbox"\n  }\n}\n')
    expect(typesOnDisk().get('__proto__')).toBe('checkbox')
    await updateObsidianTypes(vaultPath, t => t.remove('__proto__'))
    expect(readText()).toBe(JSON.stringify({ types: { a: 'text' } }, null, 2) + '\n')
  })

  it('__proto__ no topo fica', async () => {
    const text = '{\n  "__proto__": {"x": 1},\n  "types": {}\n}'
    writeFile(text)
    await updateObsidianTypes(vaultPath, t => t.set('a', 'text'))
    expect(readText()).toBe('{\n  "__proto__": {\n    "x": 1\n  },\n  "types": {\n    "a": "text"\n  }\n}')
  })
})
