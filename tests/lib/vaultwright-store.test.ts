import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { VaultConfig } from '@/types'
import {
  MAX_VAULTWRIGHT_ATTEMPTS,
  optionSeed,
  readVaultwright,
  updateVaultwright,
  vaultwrightHooks,
} from '@/lib/vaultwright-store'
import { PropertyError } from '@/lib/property-messages'
import { CHIP_PURE, nearestChipColor } from '@/lib/custom-color'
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
    expect(await readVaultwright(vault.path)).toEqual({ file: { version: 2, properties: {}, bases: {} }, version: '', config: null })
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

describe('operações de estrutura na entrada da base', () => {
  const v2 = (bases: Record<string, unknown>, properties: Record<string, unknown> = {}) =>
    writeFile(JSON.stringify({ version: 2, properties, bases }, null, 2) + '\n')
  const entry = () => readJson().bases[BASE]

  it('renameKey leva a entrada inteira no mesmo lugar e renomeia na order', async () => {
    v2({ [BASE]: { order: ['a', 'status', 'b'], properties: { a: {}, status: { format: 'select', options: [{ name: 'x', color: 'red' }], protected: true }, b: {} } } })
    await updateVaultwright(vault, BASE, (b) => b.renameKey('status', 'Estado'))
    expect(entry()).toEqual({ order: ['a', 'Estado', 'b'], properties: { a: {}, Estado: { format: 'select', options: [{ name: 'x', color: 'red' }], protected: true }, b: {} } })
    expect(Object.keys(entry().properties)).toEqual(['a', 'Estado', 'b'])
    // repetir não muda nada
    const before = readText()
    await updateVaultwright(vault, BASE, (b) => b.renameKey('status', 'Estado'))
    expect(readText()).toBe(before)
  })

  it('renameKey só da caixa', async () => {
    v2({ [BASE]: { order: ['status'], properties: { status: { format: 'select' } } } })
    await updateVaultwright(vault, BASE, (b) => b.renameKey('status', 'Status'))
    expect(entry()).toEqual({ order: ['Status'], properties: { Status: { format: 'select' } } })
  })

  it('renameKey sem entrada: com select geral, nasce com as options inteiras; a relation e as cores gerais vão para o nome novo', async () => {
    v2({}, { status: { select: ['a', 'b'], colors: { b: 'red' } }, jogos: { relation: 'Games' }, tag2: { colors: { x: 'blue' } } })
    await updateVaultwright(vault, BASE, (b) => {
      b.renameKey('status', 'Estado')
      b.renameKey('jogos', 'Games')
      b.renameKey('tag2', 'Etiqueta')
    })
    const json = readJson()
    // as três ficam geridas pela base (item: renomear torna a chave gerida), sem options inventada
    expect(json.bases[BASE].properties).toEqual({ Estado: { options: [{ name: 'a' }, { name: 'b', color: 'red' }] }, Games: {}, Etiqueta: {} })
    expect(json.properties.Games).toEqual({ relation: 'Games' })
    expect(json.properties.jogos).toEqual({ relation: 'Games' })
    expect(json.properties.Etiqueta).toEqual({ colors: { x: 'blue' } })
    // com select geral, as cores não vão para a configuração geral (já estão nas options)
    expect(Object.hasOwn(json.properties, 'Estado')).toBe(false)
  })

  it('renameKey sem nada a levar: a chave fica gerida, sem options; repetir não muda nada', async () => {
    v2({ [BASE]: { order: [], properties: {} } })
    await updateVaultwright(vault, BASE, (b) => b.renameKey('status', 'Estado'))
    expect(entry().properties).toEqual({ Estado: {} })
    const before = readText()
    await updateVaultwright(vault, BASE, (b) => b.renameKey('status', 'Estado'))
    expect(readText()).toBe(before)
  })

  it('renameKey sem .vaultwright cria a entrada e a chave fica gerida', async () => {
    await updateVaultwright(vault, BASE, (b) => b.renameKey('status', 'Estado'))
    expect(entry().properties).toEqual({ Estado: {} })
  })

  it('entrada existente sem options, com select geral: renomear leva a entrada inteira com a lista e as cores', async () => {
    v2({ [BASE]: { order: [], properties: { status: { visibility: 'hide-empty' } } } }, { status: { select: ['A', 'B', 'C'], colors: { A: 'red', B: 'blue', Z: 'green' } } })
    await updateVaultwright(vault, BASE, (b) => b.renameKey('status', 'Estado'))
    expect(entry().properties).toEqual({
      Estado: { visibility: 'hide-empty', options: [{ name: 'A', color: 'red' }, { name: 'B', color: 'blue' }, { name: 'C' }, { name: 'Z', color: 'green' }] },
    })
  })

  it('entrada existente sem options, com select geral: duplicar leva a lista inteira para a cópia (sem protected)', async () => {
    v2({ [BASE]: { order: [], properties: { status: { protected: true } } } }, { status: { select: ['A', 'B'], colors: { A: 'red' } } })
    await updateVaultwright(vault, BASE, (b) => b.duplicateKey('status', 'c'))
    const options = [{ name: 'A', color: 'red' }, { name: 'B' }]
    expect(entry().properties).toEqual({ status: { protected: true, options }, c: { options } })
  })

  it('entrada existente sem options, com select geral: ensureOptions parte da lista inteira', async () => {
    v2({ [BASE]: { order: [], properties: { status: { visibility: 'hide-empty' } } } }, { status: { select: ['A', 'B', 'C'], colors: { A: 'red', B: 'blue' } } })
    await updateVaultwright(vault, BASE, (b) => {
      b.setFormat('status', 'multi-select')
      b.ensureOptions('status', ['B', 'novo'])
    })
    expect(entry().properties.status).toEqual({
      visibility: 'hide-empty',
      options: [{ name: 'A', color: 'red' }, { name: 'B', color: 'blue' }, { name: 'C' }, { name: 'novo' }],
      format: 'multi-select',
    })
  })

  it('ensureOptions sem select geral: as opções levam a cor geral do valor, e o colorido sem uso entra no fim', async () => {
    v2({ [BASE]: { order: [], properties: {} } }, { status: { colors: { done: 'green', velho: 'red' } } })
    await updateVaultwright(vault, BASE, (b) => b.ensureOptions('status', ['todo', 'done']))
    expect(entry().properties.status).toEqual({ options: [{ name: 'todo' }, { name: 'done', color: 'green' }, { name: 'velho', color: 'red' }] })
  })

  it('ensureOptions numa base que já declarava options não traz o select nem as cores gerais', async () => {
    const general = { select: ['A', 'B'], colors: { A: 'red', B: 'blue', Velho: 'red' } }
    v2({ [BASE]: { order: [], properties: { status: { format: 'select', options: [{ name: 'A', color: 'green' }] } } } }, { status: general })
    await updateVaultwright(vault, BASE, (b) => b.ensureOptions('status', ['A']))
    expect(entry().properties.status.options).toEqual([{ name: 'A', color: 'green' }])
    // Um nome novo entra sem a cor geral; a lista continua a da base.
    await updateVaultwright(vault, BASE, (b) => b.ensureOptions('status', ['B', 'C']))
    expect(entry().properties.status.options).toEqual([{ name: 'A', color: 'green' }, { name: 'B' }, { name: 'C' }])
  })

  it('ensureOptions com options vazia na base: só os nomes, sem cor geral', async () => {
    v2({ [BASE]: { order: [], properties: { status: { format: 'select', options: [] } } } }, { status: { select: ['A', 'B'], colors: { A: 'red' } } })
    await updateVaultwright(vault, BASE, (b) => b.ensureOptions('status', ['A']))
    expect(entry().properties.status.options).toEqual([{ name: 'A' }])
    // Sem `select` geral, só com cores: o mesmo.
    v2({ [BASE]: { order: [], properties: { status: { options: [] } } } }, { status: { colors: { A: 'red', Velho: 'blue' } } })
    await updateVaultwright(vault, BASE, (b) => b.ensureOptions('status', ['A']))
    expect(entry().properties.status.options).toEqual([{ name: 'A' }])
  })

  it('ensureOptions sem entrada, com select geral: a lista inteira com as cores, e o colorido fora do select', async () => {
    v2({ [BASE]: { order: [], properties: {} } }, { status: { select: ['A', 'B'], colors: { A: 'red', Velho: 'blue' } } })
    await updateVaultwright(vault, BASE, (b) => b.ensureOptions('status', ['novo']))
    expect(entry().properties.status.options).toEqual([{ name: 'A', color: 'red' }, { name: 'B' }, { name: 'Velho', color: 'blue' }, { name: 'novo' }])
  })

  it('removeKey tira a entrada e o item da order, em qualquer caixa', async () => {
    v2({ [BASE]: { order: ['Status', 'a'], properties: { status: { format: 'select' }, a: {} } } }, { status: { select: ['x'] } })
    await updateVaultwright(vault, BASE, (b) => b.removeKey('status'))
    expect(entry()).toEqual({ order: ['a'], properties: { a: {} } })
    expect(readJson().properties).toEqual({ status: { select: ['x'] } })
  })

  it('duplicateKey copia a entrada sem protected, logo depois, e põe na order', async () => {
    v2({ [BASE]: { order: ['status', 'b'], properties: { status: { format: 'select', options: [{ name: 'x' }], visibility: 'hide', protected: true }, b: {} } } })
    await updateVaultwright(vault, BASE, (b) => b.duplicateKey('status', 'status (cópia)'))
    expect(entry().order).toEqual(['status', 'status (cópia)', 'b'])
    expect(Object.keys(entry().properties)).toEqual(['status', 'status (cópia)', 'b'])
    expect(entry().properties['status (cópia)']).toEqual({ format: 'select', options: [{ name: 'x' }], visibility: 'hide' })
    const before = readText()
    await updateVaultwright(vault, BASE, (b) => b.duplicateKey('status', 'status (cópia)'))
    expect(readText()).toBe(before)
  })

  it('duplicateKey sem entrada leva o select geral inteiro', async () => {
    v2({}, { status: { select: ['a'], colors: { a: 'red', z: 'blue' } } })
    await updateVaultwright(vault, BASE, (b) => b.duplicateKey('status', 'c'))
    const options = [{ name: 'a', color: 'red' }, { name: 'z', color: 'blue' }]
    expect(entry().properties).toEqual({ status: { options }, c: { options } })
  })

  it('setVisibility: grava o campo, e `always` o tira sem deixar a entrada de fora', async () => {
    v2({ [BASE]: { order: ['status'], properties: { status: { format: 'select', options: [{ name: 'x' }] } } } })
    await updateVaultwright(vault, BASE, (b) => b.setVisibility('Status', 'hide-empty'))
    expect(entry().properties.status).toEqual({ format: 'select', options: [{ name: 'x' }], visibility: 'hide-empty' })
    const before = readText()
    await updateVaultwright(vault, BASE, (b) => b.setVisibility('status', 'hide-empty'))
    expect(readText()).toBe(before)
    await updateVaultwright(vault, BASE, (b) => b.setVisibility('status', 'hide'))
    expect(entry().properties.status.visibility).toBe('hide')
    await updateVaultwright(vault, BASE, (b) => b.setVisibility('status', 'always'))
    expect(entry()).toEqual({ order: ['status'], properties: { status: { format: 'select', options: [{ name: 'x' }] } } })
  })

  it('setVisibility numa chave sem entrada: nasce como em touch (a lista inteira do select geral), sem options sem ele', async () => {
    v2({}, { status: { select: ['a', 'b'], colors: { b: 'red' } } })
    await updateVaultwright(vault, BASE, (b) => {
      b.setVisibility('status', 'hide')
      b.setVisibility('nota', 'hide-empty')
    })
    expect(entry()).toEqual({
      order: [],
      properties: {
        status: { options: [{ name: 'a' }, { name: 'b', color: 'red' }], visibility: 'hide' },
        nota: { visibility: 'hide-empty' },
      },
    })
  })

  it.each(['hide', 'always'] as const)('setVisibility %s com a entrada da chave que não é objeto: 503 e nada gravado', async (vis) => {
    v2({ [BASE]: { order: [], properties: { status: null, nota: 5 } } })
    const before = readText()
    expect((await refused(updateVaultwright(vault, BASE, (b) => b.setVisibility('status', vis)))).status).toBe(503)
    expect((await refused(updateVaultwright(vault, BASE, (b) => b.setVisibility('Nota', vis)))).status).toBe(503)
    expect(readText()).toBe(before)
  })

  it('setVisibility `always` numa chave sem entrada ou sem o campo não muda nada (nem cria o arquivo)', async () => {
    await updateVaultwright(vault, BASE, (b) => b.setVisibility('status', 'always'))
    expect(fs.existsSync(file())).toBe(false)
    v2({ [BASE]: { order: [], properties: { status: {} } } })
    const before = readText()
    await updateVaultwright(vault, BASE, (b) => b.setVisibility('status', 'always'))
    expect(readText()).toBe(before)
  })

  it('setFormat, ensureOptions e appendToOrder', async () => {
    v2({ [BASE]: { order: ['a'], properties: { a: {} } } })
    await updateVaultwright(vault, BASE, (b) => {
      b.setFormat('status', 'select')
      b.ensureOptions('status', ['b', ' a ', 'b', ''])
      b.appendToOrder('status')
      b.ensureOptions('vazia', [])
    })
    expect(entry()).toEqual({ order: ['a', 'status'], properties: { a: {}, status: { format: 'select', options: [{ name: 'b' }, { name: 'a' }] }, vazia: {} } })
    await updateVaultwright(vault, BASE, (b) => b.ensureOptions('status', ['c', 'a']))
    expect(entry().properties.status.options).toEqual([{ name: 'b' }, { name: 'a' }, { name: 'c' }])
  })

  it.each([
    ['ausente', { properties: {} }],
    ['vazia', { order: [], properties: {} }],
    ['sem item de texto', { order: [7], properties: {} }],
  ])('appendToOrder com a order %s: toca a chave e não mexe na order', async (_, base) => {
    v2({ [BASE]: base })
    await updateVaultwright(vault, BASE, (b) => b.appendToOrder('status'))
    expect(entry()).toEqual({ ...base, properties: { status: {} } })
  })

  it('appendToOrder sem entrada da base: a entrada nasce com a order vazia', async () => {
    v2({})
    await updateVaultwright(vault, BASE, (b) => b.appendToOrder('status'))
    expect(entry()).toEqual({ order: [], properties: { status: {} } })
  })

  it('nenhuma operação cria options vazia', async () => {
    v2({ [BASE]: { order: [], properties: {} } })
    await updateVaultwright(vault, BASE, (b) => {
      b.setFormat('k', 'number')
      b.duplicateKey('k', 'k2')
      b.renameKey('k2', 'k3')
    })
    expect(JSON.stringify(readJson())).not.toContain('"options"')
  })

  it('casou por nome de arquivo: a chave da entrada fica no caminho atual', async () => {
    v2({ 'Old/My Base.base': { order: ['status'], properties: { status: {} } } })
    await updateVaultwright(vault, BASE, (b) => b.renameKey('status', 'Estado'), undefined, [BASE])
    expect(Object.keys(readJson().bases)).toEqual([BASE])
    expect(entry()).toEqual({ order: ['Estado'], properties: { Estado: {} } })
  })
})

describe('relink', () => {
  const v2 = (bases: Record<string, unknown>) =>
    writeFile(JSON.stringify({ version: 2, properties: {}, bases }, null, 2) + '\n')
  const entry = () => readJson().bases[BASE]

  it('sem entrada: leva a que casa por nome de arquivo para o caminho do .base', async () => {
    v2({ 'Old/My Base.base': { order: ['status'], properties: { status: {} } } })
    await updateVaultwright(vault, BASE, (b) => b.relink(), undefined, [BASE])
    expect(Object.keys(readJson().bases)).toEqual([BASE])
    expect(entry()).toEqual({ order: ['status'], properties: { status: {} } })
  })

  it('sem entrada e já no caminho: não grava', async () => {
    v2({ [BASE]: { order: [], properties: {} } })
    const before = readText()
    await updateVaultwright(vault, BASE, (b) => b.relink(), undefined, [BASE])
    expect(readText()).toBe(before)
  })

  it('com entrada órfã nomeada: ela vira a da base', async () => {
    v2({ 'Gone/Other.base': { order: ['x'], properties: {} } })
    await updateVaultwright(vault, BASE, (b) => b.relink('Gone/Other.base'), undefined, [BASE])
    expect(Object.keys(readJson().bases)).toEqual([BASE])
    expect(entry()).toEqual({ order: ['x'], properties: {} })
  })

  it('entrada inexistente é 404; base com entrada própria ou entrada de outra base é 409', async () => {
    v2({ [BASE]: { order: [], properties: {} }, 'Gone/Other.base': { order: [], properties: {} } })
    expect((await refused(updateVaultwright(vault, BASE, (b) => b.relink('Nope.base'), undefined, [BASE]))).status).toBe(404)
    expect((await refused(updateVaultwright(vault, BASE, (b) => b.relink('Gone/Other.base'), undefined, [BASE]))).status).toBe(409)
    v2({ 'Notes/Second.base': { order: [], properties: {} } })
    expect(
      (await refused(updateVaultwright(vault, BASE, (b) => b.relink('Notes/Second.base'), undefined, [BASE, 'Notes/Second.base']))).status,
    ).toBe(409)
  })
})

describe('setOrder', () => {
  const v2 = (bases: Record<string, unknown>, properties: Record<string, unknown> = {}) =>
    writeFile(JSON.stringify({ version: 2, properties, bases }, null, 2) + '\n')
  const entry = () => readJson().bases[BASE]

  it('troca a order e só ela: nenhuma entrada de chave nem options nasce', async () => {
    v2({ [BASE]: { order: ['a', 'b'], properties: { a: {} } } }, { status: { select: ['todo', 'done'] } })
    await updateVaultwright(vault, BASE, (b) => b.setOrder(['status', 'b', 'a']))
    expect(entry()).toEqual({ order: ['status', 'b', 'a'], properties: { a: {} } })
    expect(readJson().properties).toEqual({ status: { select: ['todo', 'done'] } })
  })

  it('itens da order velha que não vieram ficam depois do vizinho anterior que veio', async () => {
    v2({ [BASE]: { order: ['x', 'a', 'y', 'z', 'b', 'w'], properties: {} } })
    await updateVaultwright(vault, BASE, (b) => b.setOrder(['b', 'a', 'c']))
    // x não tem vizinho anterior que veio: fica no começo; y e z seguem a; w segue b.
    expect(entry().order).toEqual(['x', 'b', 'w', 'a', 'y', 'z', 'c'])
  })

  it('item que não é texto também fica ancorado, como estava', async () => {
    writeFile('{"version":2,"properties":{},"bases":{"Notes/My Base.base":{"order":["a",7,"b"],"properties":{}}}}')
    await updateVaultwright(vault, BASE, (b) => b.setOrder(['b', 'a']))
    expect(entry().order).toEqual(['b', 'a', 7])
  })

  it('a grafia nova manda; repetida na dobra fica a primeira', async () => {
    v2({ [BASE]: { order: ['Status', 'b'], properties: {} } })
    await updateVaultwright(vault, BASE, (b) => b.setOrder(['b', 'status', 'STATUS']))
    expect(entry().order).toEqual(['b', 'status'])
  })

  it('a mesma order não grava; arquivo ausente ou base sem entrada: a entrada nasce só com a order', async () => {
    await updateVaultwright(vault, BASE, (b) => b.setOrder(['a']))
    expect(readJson()).toEqual({ version: 2, properties: {}, bases: { [BASE]: { order: ['a'], properties: {} } } })
    const before = readText()
    await updateVaultwright(vault, BASE, (b) => b.setOrder(['a']))
    expect(readText()).toBe(before)
  })

  it('entrada sem o campo order: ele nasce no fim', async () => {
    v2({ [BASE]: { properties: { a: {} } } })
    await updateVaultwright(vault, BASE, (b) => b.setOrder(['a']))
    expect(entry()).toEqual({ properties: { a: {} }, order: ['a'] })
  })

  it('order que não é lista: 503 e nada gravado', async () => {
    v2({ [BASE]: { order: 'a', properties: {} } })
    const before = readText()
    expect((await refused(updateVaultwright(vault, BASE, (b) => b.setOrder(['a'])))).status).toBe(503)
    expect(readText()).toBe(before)
  })

  it('arquivo v1 vira v2 com a order', async () => {
    writeFile(JSON.stringify({ version: 1, properties: { status: { readonly: true } } }))
    await updateVaultwright(vault, BASE, (b) => b.setOrder(['status']))
    expect(readJson()).toEqual({ version: 2, properties: { status: { readonly: true } }, bases: { [BASE]: { order: ['status'], properties: {} } } })
  })
})

describe('opções de uma chave', () => {
  const v2 = (bases: Record<string, unknown>, properties: Record<string, unknown> = {}) =>
    writeFile(JSON.stringify({ version: 2, properties, bases }, null, 2) + '\n')
  const status = () => readJson().bases[BASE].properties.status

  it('optionSeed: com select geral, ele inteiro com as cores; sem ele, os usados com as cores e os coloridos sem uso', () => {
    const general = parseVaultwrightProperties(JSON.stringify({ version: 1, properties: { s: { select: ['A', 'B'], colors: { A: 'red', Z: 'blue' } }, t: { colors: { y: 'green', w: 'pink' } } } }))
    expect(optionSeed(general, 's', ['q'])).toEqual([{ name: 'A', color: 'red' }, { name: 'B' }, { name: 'Z', color: 'blue' }])
    expect(optionSeed(general, 't', ['x', ' y ', 'x', ''])).toEqual([{ name: 'x' }, { name: 'y', color: 'green' }, { name: 'w', color: 'pink' }])
    expect(optionSeed(null, 't', [])).toEqual([])
  })

  it('fillOptions grava a lista inteira só quando a base não declara options; vazia vira []', async () => {
    v2({ [BASE]: { order: [], properties: {} } }, { status: { colors: { done: 'green' } } })
    await updateVaultwright(vault, BASE, b => b.fillOptions('status', ['todo', 'done']))
    expect(status()).toEqual({ options: [{ name: 'todo' }, { name: 'done', color: 'green' }] })
    await updateVaultwright(vault, BASE, b => b.fillOptions('status', ['outro']))
    expect(status().options).toHaveLength(2)
    await updateVaultwright(vault, BASE, b => b.fillOptions('vazia', []))
    expect(readJson().bases[BASE].properties.vazia).toEqual({ options: [] })
  })

  it('fillOptions recusa options que não é lista e chave que não é objeto', async () => {
    v2({ [BASE]: { order: [], properties: { status: { options: 'x' } } } })
    expect((await refused(updateVaultwright(vault, BASE, b => b.fillOptions('status', [])))).status).toBe(503)
    v2({ [BASE]: { order: [], properties: { status: 'x' } } })
    expect((await refused(updateVaultwright(vault, BASE, b => b.fillOptions('status', [])))).status).toBe(503)
  })

  it('renameOption mantém cor e custom; sem cor grava a dada; tira a repetida; não declarada entra no fim; nome que já é opção recusa', async () => {
    v2({ [BASE]: { order: [], properties: { status: { options: [{ name: 'a', color: 'red', custom: { hex: '#ff0000', opacity: 5 } }, { name: 'b' }, { name: 'b ' }] } } } })
    await updateVaultwright(vault, BASE, b => {
      b.renameOption('status', 'a', ' A2 ', 'blue')
      b.renameOption('status', 'b', 'B2', 'green')
      b.renameOption('status', 'solta', 'nova', 'pink')
    })
    expect(status().options).toEqual([
      { name: 'A2', color: 'red', custom: { hex: '#ff0000', opacity: 5 } },
      { name: 'B2', color: 'green' },
      { name: 'nova', color: 'pink' },
    ])
    // Para um nome que já é opção, recusa: duas opções nunca se fundem.
    const before = readText()
    const e = await refused(updateVaultwright(vault, BASE, b => b.renameOption('status', 'nova', 'B2', 'gray')))
    expect(e).toMatchObject({ status: 422, message: 'Já existe uma opção com esse nome nesta propriedade' })
    expect(readText()).toBe(before)
    // O nome novo já é opção e o velho não: só com `resumed` conta como já renomeada, e nada muda.
    expect(await refused(updateVaultwright(vault, BASE, b => b.renameOption('status', 'a', 'A2', 'blue')))).toMatchObject({ status: 422 })
    await updateVaultwright(vault, BASE, b => b.renameOption('status', 'a', 'A2', 'blue', true))
    await updateVaultwright(vault, BASE, b => b.renameOption('status', 'a', 'A2', 'blue', true))
    expect(await refused(updateVaultwright(vault, BASE, b => b.renameOption('status', 'nova', 'B2', 'gray', true)))).toMatchObject({ status: 422 })
    expect(readText()).toBe(before)
  })

  it('renameOption troca uma cor inválida pela dada e tira o custom que não valia', async () => {
    v2({ [BASE]: { order: [], properties: { status: { options: [{ name: 'a', color: 'roxo', custom: { hex: '#ff0000', opacity: 5 } }] } } } })
    await updateVaultwright(vault, BASE, b => b.renameOption('status', 'a', 'b', 'purple'))
    expect(status().options).toEqual([{ name: 'b', color: 'purple' }])
  })

  it('removeOption tira em NFC e pode deixar []', async () => {
    v2({ [BASE]: { order: [], properties: { status: { options: [{ name: 'ação' }, { name: 'x' }] } } } })
    await updateVaultwright(vault, BASE, b => b.removeOption('status', 'ação'.normalize('NFD')))
    expect(status().options).toEqual([{ name: 'x' }])
    await updateVaultwright(vault, BASE, b => b.removeOption('status', 'x'))
    expect(status().options).toEqual([])
    const before = readText()
    await updateVaultwright(vault, BASE, b => b.removeOption('status', 'x'))
    expect(readText()).toBe(before)
  })

  it('orderOptions reaproveita os objetos, declara o que não estava e deixa o resto no fim', async () => {
    v2({ [BASE]: { order: [], properties: { status: { options: [{ name: 'a', color: 'red' }, { name: 'b' }, { name: 'c' }] } } } })
    await updateVaultwright(vault, BASE, b => b.orderOptions('status', ['c', 'novo', 'a']))
    expect(status().options).toEqual([{ name: 'c' }, { name: 'novo' }, { name: 'a', color: 'red' }, { name: 'b' }])
    const before = readText()
    await updateVaultwright(vault, BASE, b => b.orderOptions('status', ['c', 'novo', 'a', 'b']))
    expect(readText()).toBe(before)
  })

  it('colorOption troca a cor e tira o custom; a mesma cor sem custom não grava; não declarada entra com a cor', async () => {
    v2({ [BASE]: { order: [], properties: { status: { options: [{ name: 'a', color: 'red', custom: { hex: '#ff0000', opacity: 5 } }, { name: 'b', color: 'green' }] } } } })
    const before = readText()
    await updateVaultwright(vault, BASE, b => b.colorOption('status', 'b', 'green'))
    expect(readText()).toBe(before)
    // A mesma cor com nome numa opção de cor personalizada tira o custom: a tela mostrava o custom.
    await updateVaultwright(vault, BASE, b => b.colorOption('status', 'a', 'red'))
    expect(status().options[0]).toEqual({ name: 'a', color: 'red' })
    await updateVaultwright(vault, BASE, b => {
      b.colorOption('status', 'a', 'blue')
      b.colorOption('status', 'b', 'default')
      b.colorOption('status', 'solta', 'yellow')
    })
    expect(status().options).toEqual([{ name: 'a', color: 'blue' }, { name: 'b', color: 'default' }, { name: 'solta', color: 'yellow' }])
  })

  it('customColorOption grava custom com hex minúsculo e, em color, a cor com nome mais próxima', async () => {
    v2({ [BASE]: { order: [], properties: { status: { options: [{ name: 'a', color: 'red', note: 'fica' }, { name: 'b' }] } } } })
    await updateVaultwright(vault, BASE, b => {
      b.customColorOption('status', 'a', { hex: '#1F8F5F', opacity: 40 })
      b.customColorOption('status', 'b', { hex: CHIP_PURE.purple, opacity: 0 })
      b.customColorOption('status', ' solta ', { hex: '#abcdef', opacity: 100 })
    })
    expect(status().options).toEqual([
      { name: 'a', color: nearestChipColor('#1f8f5f'), note: 'fica', custom: { hex: '#1f8f5f', opacity: 40 } },
      { name: 'b', color: 'purple', custom: { hex: CHIP_PURE.purple, opacity: 0 } },
      { name: 'solta', color: nearestChipColor('#abcdef'), custom: { hex: '#abcdef', opacity: 100 } },
    ])
    // A opacidade é número no arquivo, e o mesmo custom não grava de novo.
    expect(readText()).toContain('"opacity": 40')
    const before = readText()
    await updateVaultwright(vault, BASE, b => b.customColorOption('status', 'a', { hex: '#1f8f5f', opacity: 40 }))
    expect(readText()).toBe(before)
    // O formato v2 continua o mesmo: o build lê a opção com a cor e o custom.
    const cfg = parseVaultwrightProperties(readText())!
    expect(cfg.bases!.get(BASE)!.properties.get('status')!.options![0]).toMatchObject({ name: 'a', custom: { hex: '#1f8f5f', opacity: 40 } })
  })

  it('customColorOption troca só hex e opacidade de um custom que já existe, e guarda os outros campos dele', async () => {
    v2({ [BASE]: { order: [], properties: { status: { options: [
      { name: 'a', color: 'red', custom: { hex: '#ff0000', extra: 'fica', opacity: 5 } },
    ] } } } })
    await updateVaultwright(vault, BASE, b => b.customColorOption('status', 'a', { hex: '#1F8F5F', opacity: 40 }))
    expect(status().options).toEqual([
      { name: 'a', color: nearestChipColor('#1f8f5f'), custom: { hex: '#1f8f5f', extra: 'fica', opacity: 40 } },
    ])
    expect(readText()).toMatch(/"hex": "#1f8f5f",\s*"extra": "fica",\s*"opacity": 40/)
  })

  it('customColorOption recusa hex ou opacidade inválidos sem gravar', async () => {
    v2({ [BASE]: { order: [], properties: { status: { options: [{ name: 'a', color: 'red' }] } } } })
    const before = readText()
    for (const c of [{ hex: 'red', opacity: 5 }, { hex: '#12345', opacity: 5 }, { hex: '#123456', opacity: 101 }, { hex: '#123456', opacity: 2.5 }]) {
      const e = await refused(updateVaultwright(vault, BASE, b => b.customColorOption('status', 'a', c)))
      expect(e.status).toBe(400)
    }
    expect(readText()).toBe(before)
  })
})

describe('setRelation', () => {
  const edit = (mutate: Parameters<typeof updateVaultwright>[2]) => updateVaultwright(vault, BASE, mutate)
  const place = () => readJson().bases[BASE].properties.place

  it('cria a entrada com format, relation e limit; sem limit, ele sai; repetir não grava', async () => {
    await edit(b => b.setRelation('place', { target: 'World/Places.base', limit: 1 }))
    expect(place()).toEqual({ format: 'relation', relation: 'World/Places.base', limit: 1 })
    const same = readText()
    await edit(b => b.setRelation('Place', { target: 'World/Places.base', limit: 1 }))
    expect(readText()).toBe(same)
    await edit(b => b.setRelation('place', { target: 'World' }))
    expect(place()).toEqual({ format: 'relation', relation: 'World' })
  })

  it('declarar outro formato tira relation e limit, mesmo com o format já certo; relation os mantém', async () => {
    await edit(b => b.setRelation('place', { target: 'World', limit: 1 }))
    await edit(b => b.setFormat('place', 'relation'))
    expect(place()).toEqual({ format: 'relation', relation: 'World', limit: 1 })
    await edit(b => b.setFormat('place', 'multi-select'))
    expect(place()).toEqual({ format: 'multi-select' })
    writeFile(JSON.stringify({ version: 2, properties: {}, bases: { [BASE]: { order: [], properties: { place: { format: 'text', relation: 'World', limit: 1, tool: 1 } } } } }))
    await edit(b => b.setFormat('place', 'text'))
    expect(place()).toEqual({ format: 'text', tool: 1 })
  })

  it('entrada da chave que não é objeto: 503, sem gravar', async () => {
    writeFile(JSON.stringify({ version: 2, properties: {}, bases: { [BASE]: { order: [], properties: { place: 3 } } } }))
    const before = readText()
    expect((await refused(edit(b => b.setRelation('place', { target: 'World' })))).status).toBe(503)
    expect(readText()).toBe(before)
  })
})
