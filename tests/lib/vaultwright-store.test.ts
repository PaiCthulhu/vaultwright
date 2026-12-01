import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { VaultConfig } from '@/types'
import {
  MAX_VAULTWRIGHT_ATTEMPTS,
  readVaultwright,
  updateVaultwright,
  vaultwrightHooks,
} from '@/lib/vaultwright-store'
import { PropertyError } from '@/lib/property-messages'
import { parseVaultwrightProperties } from '@/builder/property-types'

const BASE = 'Notes/My Base.base'
const BOM = '\uFEFF'

let root: string
let vault: VaultConfig
const file = () => path.join(vault.path, '.vaultwright', 'properties.json')
const writeFile = (content: string | Buffer) => {
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  fs.writeFileSync(file(), content)
}
const readText = () => fs.readFileSync(file(), 'utf-8')
const readJson = () => JSON.parse(readText())
// As bases do último build (`data/<slug>/bases.json`), que o store usa para casar entradas.
const setBases = (paths: string[]) => {
  const dir = path.join(root, 'data', 'v')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'bases.json'), JSON.stringify(paths.map(p => ({
    path: p, supported: true, noteCount: 0, keys: [], filterKeys: [], viewFilterKeys: [], formulaKeys: [],
  }))))
}

async function refused(p: Promise<unknown>): Promise<PropertyError> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(PropertyError)
    return e as PropertyError
  }
  throw new Error('esperava um PropertyError')
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultwright-store-'))
  vault = { slug: 'v', name: 'v', path: path.join(root, 'vault'), description: '', homePage: '', coverImage: null }
  fs.mkdirSync(vault.path, { recursive: true })
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  setBases([BASE])
})

afterEach(() => {
  vaultwrightHooks.beforeCommit = () => {}
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('arquivo ausente', () => {
  it('cria .vaultwright/ e o arquivo v2, com recuo de 2 e \\n no fim', async () => {
    const { version } = await updateVaultwright(vault, BASE, b => b.touch('status'))
    const text = readText()
    expect(text).toBe(JSON.stringify({
      version: 2, properties: {}, bases: { [BASE]: { order: [], properties: { status: {} } } },
    }, null, 2) + '\n')
    expect(version).toMatch(/^[0-9a-f]{40}$/)
    expect((await readVaultwright(vault.path)).version).toBe(version)
  })

  it('sem mudança, não cria nada', async () => {
    const { version } = await updateVaultwright(vault, BASE, b => void b.appendOption('status', 'x'))
    expect(version).toBe('')
    expect(fs.existsSync(path.join(vault.path, '.vaultwright'))).toBe(false)
  })

  it('readVaultwright dá uma v2 vazia com versão vazia', async () => {
    expect(await readVaultwright(vault.path)).toEqual({ file: { version: 2, properties: {}, bases: {} }, version: '' })
  })
})

describe('v1 → v2 na primeira gravação', () => {
  const V1 = {
    version: 1,
    properties: {
      status: { select: ['todo', 'done'], colors: { done: 'green', late: 'red' } },
      cor: { colors: { a: 'blue' } },
      ID: { readonly: true },
    },
  }

  it('copia o select inteiro como options, com as cores, e a cor fora do select vira opção no fim', async () => {
    writeFile(JSON.stringify(V1, null, 2))
    await updateVaultwright(vault, BASE, b => b.touch('Status'))
    const json = readJson()
    expect(json.version).toBe(2)
    expect(json.properties).toEqual(V1.properties)
    expect(Object.keys(json)).toEqual(['version', 'properties', 'bases'])
    expect(json.bases[BASE]).toEqual({
      order: [],
      properties: { Status: { options: [{ name: 'todo' }, { name: 'done', color: 'green' }, { name: 'late', color: 'red' }] } },
    })
    // O build lê o resultado como v2.
    expect(parseVaultwrightProperties(readText())?.version).toBe(2)
  })

  it('chave só com colors, ou sem nada, nasce sem options (nem [])', async () => {
    writeFile(JSON.stringify(V1))
    await updateVaultwright(vault, BASE, b => {
      b.touch('cor')
      b.touch('nova')
    })
    expect(readJson().bases[BASE].properties).toEqual({ cor: {}, nova: {} })
  })

  it('nomes das opções copiadas em NFC, uma vez cada', async () => {
    const nfd = 'Ac\u0327a\u0303o'
    writeFile(JSON.stringify({
      version: 1, properties: { s: { select: [nfd, 'Ação'], colors: { [nfd]: 'pink' } } },
    }))
    await updateVaultwright(vault, BASE, b => b.touch('s'))
    expect(readJson().bases[BASE].properties.s.options).toEqual([{ name: 'Ação', color: 'pink' }])
  })

  it('tocar uma chave que a base já tem não grava, e o arquivo fica v1', async () => {
    const text = JSON.stringify({ ...V1, bases: { [BASE]: { properties: { status: {} } } } })
    writeFile(text)
    await updateVaultwright(vault, BASE, b => b.touch('STATUS'))
    expect(readText()).toBe(text)
  })
})

describe('preservação', () => {
  const ORIGINAL = [
    '{',
    '  "version": 2,',
    '  "zeta": {"b": 1, "a": [1.50, 2e3, true, null]},',
    '  "properties": {},',
    '  "bases": {',
    '    "Notes/My Base.base": {',
    '      "order": ["x"],',
    '      "extra": "fica",',
    '      "properties": {',
    '        "status": {"options": [{"name": "a", "color": "red", "custom": {"hex": "#112233", "opacity": 40}, "note": "fica"}]}',
    '      }',
    '    }',
    '  },',
    '  "10": "chave numérica",',
    '  "__proto__": {"x": 1}',
    '}',
  ].join('\n')

  it('campos desconhecidos, ordem das chaves e texto dos números ficam', async () => {
    writeFile(ORIGINAL)
    await updateVaultwright(vault, BASE, b => {
      expect(b.appendOption('status', ' b ')).toBe(true)
    })
    expect(readText()).toBe([
      '{',
      '  "version": 2,',
      '  "zeta": {',
      '    "b": 1,',
      '    "a": [',
      '      1.50,',
      '      2e3,',
      '      true,',
      '      null',
      '    ]',
      '  },',
      '  "properties": {},',
      '  "bases": {',
      '    "Notes/My Base.base": {',
      '      "order": [',
      '        "x"',
      '      ],',
      '      "extra": "fica",',
      '      "properties": {',
      '        "status": {',
      '          "options": [',
      '            {',
      '              "name": "a",',
      '              "color": "red",',
      '              "custom": {',
      '                "hex": "#112233",',
      '                "opacity": 40',
      '              },',
      '              "note": "fica"',
      '            },',
      '            {',
      '              "name": "b"',
      '            }',
      '          ]',
      '        }',
      '      }',
      '    }',
      '  },',
      '  "10": "chave numérica",',
      '  "__proto__": {',
      '    "x": 1',
      '  }',
      '}',
    ].join('\n'))
  })

  it('CRLF, recuo de tab e quebra final do original ficam', async () => {
    writeFile(['{', '\t"version": 2,', '\t"bases": {}', '}', ''].join('\r\n'))
    await updateVaultwright(vault, BASE, b => b.touch('k'))
    const text = readText()
    expect(text).toBe([
      '{',
      '\t"version": 2,',
      '\t"properties": {},',
      '\t"bases": {',
      '\t\t"Notes/My Base.base": {',
      '\t\t\t"order": [],',
      '\t\t\t"properties": {',
      '\t\t\t\t"k": {}',
      '\t\t\t}',
      '\t\t}',
      '\t}',
      '}',
      '',
    ].join('\r\n'))
  })

  it('opção que já existe em NFC não grava', async () => {
    writeFile(ORIGINAL)
    await updateVaultwright(vault, BASE, b => {
      expect(b.appendOption('Status', 'a')).toBe(false)
    })
    expect(readText()).toBe(ORIGINAL)
  })

  it('base sem options declarada para a chave: appendOption não faz nada', async () => {
    const text = JSON.stringify({ version: 2, bases: { [BASE]: { properties: { status: {} } } } })
    writeFile(text)
    await updateVaultwright(vault, BASE, b => {
      expect(b.appendOption('status', 'x')).toBe(false)
      expect(b.appendOption('outra', 'x')).toBe(false)
    })
    expect(readText()).toBe(text)
  })

  it('entrada casada por caixa muda para o caminho novo, no mesmo lugar', async () => {
    writeFile(JSON.stringify({
      version: 2,
      bases: {
        'Other.base': {},
        'notes/my base.base': { properties: { status: { options: [] } } },
        'Last.base': {},
      },
    }))
    setBases([BASE, 'Other.base', 'Last.base'])
    await updateVaultwright(vault, BASE, b => void b.appendOption('status', 'novo'))
    const json = readJson()
    expect(Object.keys(json.bases)).toEqual(['Other.base', BASE, 'Last.base'])
    expect(json.bases[BASE]).toEqual({ properties: { status: { options: [{ name: 'novo' }] } } })
  })

  it('arquivo com BOM: o build lê, então a gravação também, e o BOM volta', async () => {
    writeFile(BOM + '{\n  "version": 2,\n  "bases": {}\n}\n')
    await updateVaultwright(vault, BASE, b => b.touch('k'))
    const text = readText()
    expect(text.startsWith(BOM)).toBe(true)
    expect(text.slice(1)).toBe(JSON.stringify({
      version: 2, properties: {}, bases: { [BASE]: { order: [], properties: { k: {} } } },
    }, null, 2) + '\n')
    expect(parseVaultwrightProperties(text)?.bases?.has(BASE)).toBe(true)
    expect((await readVaultwright(vault.path)).file.bases).toEqual({ [BASE]: { order: [], properties: { k: {} } } })
  })

  it('o texto cru dos textos e das chaves fica (escapes não são refeitos)', async () => {
    writeFile([
      '{',
      '  "version": 2,',
      '  "nota": "caf\\u00e9 a\\/b",',
      '  "properties": {},',
      '  "bases": {',
      '    "Notes\\/My Base.base": {',
      '      "properties": {',
      '        "st\\u0061tus": {',
      '          "options": []',
      '        }',
      '      }',
      '    }',
      '  }',
      '}',
    ].join('\n'))
    await updateVaultwright(vault, BASE, b => {
      expect(b.appendOption('status', 'b')).toBe(true)
    })
    expect(readText()).toBe([
      '{',
      '  "version": 2,',
      '  "nota": "caf\\u00e9 a\\/b",',
      '  "properties": {},',
      '  "bases": {',
      '    "Notes\\/My Base.base": {',
      '      "properties": {',
      '        "st\\u0061tus": {',
      '          "options": [',
      '            {',
      '              "name": "b"',
      '            }',
      '          ]',
      '        }',
      '      }',
      '    }',
      '  }',
      '}',
    ].join('\n'))
  })

  it('entrada que não é objeto não conta para o casamento, como no build', async () => {
    writeFile(JSON.stringify({
      version: 2,
      bases: { 'NOTES/MY BASE.BASE': 5, 'notes/my base.base': { properties: { status: { options: [] } } } },
    }))
    // O build ignora a entrada 5, então casa a outra por caixa; o store tem de achar a mesma.
    expect(parseVaultwrightProperties(readText())?.bases?.size).toBe(1)
    await updateVaultwright(vault, BASE, b => {
      expect(b.appendOption('status', 'novo')).toBe(true)
    })
    const json = readJson()
    expect(Object.keys(json.bases)).toEqual(['NOTES/MY BASE.BASE', BASE])
    expect(json.bases[BASE]).toEqual({ properties: { status: { options: [{ name: 'novo' }] } } })
  })

  it('renomear a entrada para um caminho ocupado por uma que não é objeto: 503 e nada gravado', async () => {
    const text = JSON.stringify({
      version: 2,
      bases: { [BASE]: 5, 'notes/my base.base': { properties: { status: { options: [] } } } },
    })
    writeFile(text)
    const e = await refused(updateVaultwright(vault, BASE, b => void b.appendOption('status', 'novo')))
    expect(e.status).toBe(503)
    expect(readText()).toBe(text)
  })
})

describe('concorrência e versão', () => {
  const TEXT = JSON.stringify({ version: 2, bases: { [BASE]: { properties: { s: { options: [{ name: 'a' }] } } } } }, null, 2)

  it('bytes mudados entre a leitura e a troca: tenta de novo sobre o arquivo novo', async () => {
    writeFile(TEXT)
    let calls = 0
    let mutated = 0
    vaultwrightHooks.beforeCommit = () => {
      if (calls++ > 0) return
      const json = JSON.parse(readText())
      json.bases[BASE].properties.s.options.push({ name: 'outro', color: 'blue' })
      writeFile(JSON.stringify(json, null, 2))
    }
    await updateVaultwright(vault, BASE, b => {
      mutated++
      b.appendOption('s', 'b')
    })
    expect(mutated).toBe(2)
    expect(readJson().bases[BASE].properties.s.options).toEqual([
      { name: 'a' }, { name: 'outro', color: 'blue' }, { name: 'b' },
    ])
  })

  it('o arquivo mudando sempre: 409 depois de MAX_VAULTWRIGHT_ATTEMPTS', async () => {
    writeFile(TEXT)
    let n = 0
    vaultwrightHooks.beforeCommit = () => writeFile(TEXT + ' '.repeat(++n))
    const e = await refused(updateVaultwright(vault, BASE, b => void b.appendOption('s', 'b')))
    expect(e.status).toBe(409)
    expect(n).toBe(MAX_VAULTWRIGHT_ATTEMPTS)
  })

  it('expectedVersion velho é 409 e nada se grava; o atual passa', async () => {
    writeFile(TEXT)
    const { version } = await readVaultwright(vault.path)
    const e = await refused(updateVaultwright(vault, BASE, b => void b.appendOption('s', 'b'), 'velha'))
    expect(e.status).toBe(409)
    expect(readText()).toBe(TEXT)
    const out = await updateVaultwright(vault, BASE, b => void b.appendOption('s', 'b'), version)
    expect(out.version).not.toBe(version)
    expect((await readVaultwright(vault.path)).version).toBe(out.version)
  })

  it('arquivo ausente tem versão vazia', async () => {
    await refused(updateVaultwright(vault, BASE, b => b.touch('k'), 'x'))
    await updateVaultwright(vault, BASE, b => b.touch('k'), '')
    expect(readJson().bases[BASE].properties).toEqual({ k: {} })
  })
})

describe('arquivo que o build não lê', () => {
  it.each([
    ['JSON inválido', '{"version": 2,'],
    ['versão desconhecida', '{"version": 3}'],
    ['bases que não é objeto', '{"version": 2, "bases": []}'],
    ['chave repetida', '{"version": 2, "bases": {}, "bases": {}}'],
    ['vazio', ''],
  ])('%s: 503 e nada gravado', async (_name, text) => {
    writeFile(text)
    const e = await refused(updateVaultwright(vault, BASE, b => b.touch('k')))
    expect(e.status).toBe(503)
    expect(readText()).toBe(text)
    expect((await refused(readVaultwright(vault.path))).status).toBe(503)
  })

  it('UTF-8 inválido: 503', async () => {
    writeFile(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]))
    expect((await refused(updateVaultwright(vault, BASE, b => b.touch('k')))).status).toBe(503)
  })

  it('malformado só por um instante: relê e grava', async () => {
    writeFile('')
    setTimeout(() => writeFile('{"version": 2}'), 10)
    await updateVaultwright(vault, BASE, b => b.touch('k'))
    expect(readJson()).toEqual({ version: 2, properties: {}, bases: { [BASE]: { order: [], properties: { k: {} } } } })
  })

  it('entrada da base que não é objeto: 503 ao mudar', async () => {
    const text = JSON.stringify({ version: 2, bases: { [BASE]: 5 } })
    writeFile(text)
    expect((await refused(updateVaultwright(vault, BASE, b => b.touch('k')))).status).toBe(503)
    expect(readText()).toBe(text)
  })

  it('.vaultwright que é junção: 503 e nada gravado fora', async () => {
    const outside = path.join(root, 'fora')
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, path.join(vault.path, '.vaultwright'), 'junction')
    expect((await refused(updateVaultwright(vault, BASE, b => b.touch('k')))).status).toBe(503)
    expect(fs.readdirSync(outside)).toEqual([])
  })
})
