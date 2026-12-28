import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { parseYamlFrontmatter } from '@/builder/frontmatter'
import { withHistory } from '@/lib/history-store'
import { noteHooks, planNotes, writePlanned, type NoteRequest } from '@/lib/note-create'
import { readPropertyConfig } from '@/lib/property-store'
import { ensureVaultDir, NotPlainDir } from '@/lib/vault-write'
import { makeRoot, makeVault, note, removeRoot, tree, type TestVault } from './property-ops-fixture'

const BASE = 'World/Places.base'
const CITY = 'filters:\n  and:\n    - file.inFolder("World/Cities")\n    - Tags.contains("City")\n    - Scale\n'

let root: string
let v: TestVault

beforeEach(() => {
  root = makeRoot()
  v = makeVault(root, 'v', { createNotes: true })
  v.write(BASE, CITY)
  v.write('World/Cities/Alpha.md', note('Tags:\n  - City\nScale: big\n'))
  v.write('World/Cities/Beta.md', note('Tags:\n  - City\nScale: small\n'))
  v.write('Notes/Hero.md', note('places: []\n'))
  v.write('.obsidian/types.json', '{"types":{"Tags":"multitext","Scale":"text"}}')
})

afterEach(() => {
  noteHooks.beforeWrite = () => {}
  vi.restoreAllMocks()
  removeRoot(root)
})

const plan = async (target: string, ...requests: [name: string, folder: string][]) =>
  planNotes(v.vault, target, await readPropertyConfig(v.dir),
    requests.map(([name, folder]): NoteRequest => ({ item: `[[${name}]]`, folder })))
const refusal = (p: Promise<unknown>) =>
  p.then(() => 'ok', e => [e.status, e.extra?.code])
const text = (n: { content: Buffer }) => n.content.toString('utf8')
const PLACE = [409, 'create-place']
const EXISTS = [409, 'create-exists']
const INVALID = [400, 'create-invalid']

function junction(to: string, rel: string, skip: (why: string) => void): void {
  const at = path.join(v.dir, ...rel.split('/'))
  fs.mkdirSync(path.dirname(at), { recursive: true })
  try {
    fs.symlinkSync(to, at, 'junction')
  } catch {
    skip('sem permissão para criar link')
  }
}

describe('planNotes: a nota pronta contra o filtro', () => {
  const filter = (...lines: string[]) =>
    v.write(BASE, `filters:\n  and:\n    - file.inFolder("World/Cities")\n${lines.map(l => `    - '${l}'\n`).join('')}`)

  it.each(['Name == "Fixed"', '!Name.contains("Gam")'])('o título não cumpre %s: create-place, mesmo com ask', async line => {
    v.vault.titleProperty = 'Name'
    filter(line, 'Scale')
    expect(await refusal(plan(BASE, ['Gamma', 'World/Cities']))).toEqual(PLACE)
  })

  it('só falta preencher o ask: cria', async () => {
    v.vault.titleProperty = 'Name'
    filter('Name.contains("Gam")', 'Scale')
    expect(text((await plan(BASE, ['Gamma', 'World/Cities']))[0])).toBe('---\nName: "Gamma"\nScale:\n---\n')
  })

  it('o filtro pede um valor que cita imagem do vault: create-place', async () => {
    filter('Cover == "img/a.png"')
    expect(await refusal(plan(BASE, ['Gamma', 'World/Cities']))).toEqual(PLACE)
  })

  it('file.folder em outra caixa que a do disco: create-place, sem gravar', async () => {
    v.write(BASE, 'filters: file.folder == "world/cities"\n')
    expect(await refusal(plan(BASE, ['Gamma', 'world/cities']))).toEqual(PLACE)
  })
})

describe('planNotes: conteúdo', () => {
  it('título, fill e ask vazio na order da base alvo; Tags como lista', async () => {
    v.vault.titleProperty = 'Name'
    v.write('.vaultwright/properties.json', JSON.stringify({
      version: 2, properties: {}, bases: { [BASE]: { order: ['Scale', 'name', 'Tags'], properties: {} } },
    }))
    const [n] = await plan(BASE, ['Gamma', 'World/Cities'])
    expect(n).toMatchObject({ path: 'World/Cities/Gamma', link: '[[Gamma]]', item: '[[Gamma]]' })
    expect(text(n)).toBe('---\nScale:\nName: "Gamma"\nTags:\n  - "City"\n---\n')
  })

  it('sem order: título, fill, ask', async () => {
    v.vault.titleProperty = 'Name'
    expect(text((await plan(BASE, ['Gamma', 'World/Cities']))[0])).toBe('---\nName: "Gamma"\nTags:\n  - "City"\nScale:\n---\n')
  })

  it('sem nada a escrever, arquivo de 0 byte', async () => {
    expect((await plan('World/Cities', ['Gamma', 'World/Cities']))[0].content).toHaveLength(0)
  })

  it('ask de lista nasce como lista vazia', async () => {
    v.write(BASE, 'filters:\n  and:\n    - file.inFolder("World/Cities")\n    - Tags\n')
    v.write('World/Cities/Beta.md', note('Tags:\n  - Town\n'))
    expect(text((await plan(BASE, ['Gamma', 'World/Cities']))[0])).toBe('---\nTags: []\n---\n')
  })

  it('número e checkbox do filtro saem no tipo deles; chave que pede aspas as leva', async () => {
    v.write('.obsidian/types.json', '{"types":{"Level":"number","Open":"checkbox"}}')
    v.write(BASE, `filters:\n  and:\n    - file.folder == "World/New"\n    - Level == 3\n    - Open == true\n    - 'note["a: b"] == "x"'\n`)
    expect(text((await plan(BASE, ['Gamma', 'World/New']))[0])).toBe('---\nLevel: 3\nOpen: true\n"a: b": "x"\n---\n')
  })

  it.each([`D'Ávila`, 'a, b & {c}', "'x'", '- item', '123', '2024-01-02', 'true', '%a @b !c'])('o nome %j volta igual pelo YAML', async name => {
    v.vault.titleProperty = 'Name'
    const [n] = await plan('Notes', [name, 'Notes'])
    expect(parseYamlFrontmatter(text(n)).data).toEqual({ Name: name })
  })

  it('um valor do filtro com aspas, dois-pontos e # volta igual pelo YAML', async () => {
    v.write(BASE, `filters:\n  and:\n    - file.inFolder("World/Cities")\n    - 'Kind == "a: \\"b\\" #c"'\n`)
    const [n] = await plan(BASE, ['Gamma', 'World/Cities'])
    expect(parseYamlFrontmatter(text(n)).data).toEqual({ Kind: 'a: "b" #c' })
  })

  it('o título preenche a chave que a base pedia', async () => {
    v.vault.titleProperty = 'Name'
    v.write(BASE, 'filters:\n  and:\n    - file.inFolder("World/Cities")\n    - Name\n')
    expect(text((await plan(BASE, ['Gamma', 'World/Cities']))[0])).toBe('---\nName: "Gamma"\n---\n')
  })

  it('título que a base recusaria: a conferência final não deixa', async () => {
    v.vault.titleProperty = 'Name'
    v.write(BASE, 'filters:\n  and:\n    - file.inFolder("World/Cities")\n    - Name == "Other"\n')
    expect(await refusal(plan(BASE, ['Gamma', 'World/Cities']))).toEqual(PLACE)
  })
})

describe('planNotes: link', () => {
  it('nome igual ao de nota de outra pasta: o link sai com o caminho', async () => {
    v.write('Gamma.md', 'x')
    expect((await plan(BASE, ['Gamma', 'World/Cities']))[0].link).toBe('[[World/Cities/Gamma]]')
  })

  it('base na raiz: a nota nasce na raiz', async () => {
    v.write('All.base', 'filters:\n  and:\n    - Kind == "x"\n')
    expect((await plan('All.base', ['Gamma', '/']))[0]).toMatchObject({ path: 'Gamma', link: '[[Gamma]]' })
  })

  it('pasta que nenhum link alcança: create-place', async () => {
    v.write('C#/A.md', 'x')
    v.write('Gamma.md', 'x')
    expect(await refusal(plan('C#', ['Gamma', 'C#']))).toEqual(PLACE)
    expect((await plan('C#', ['Delta', 'C#']))[0].link).toBe('[[Delta]]')
  })
})

describe('planNotes: recusas', () => {
  it.each(['CON', 'a.md', 'a/b', '../x', 'a|b', '', 'a'.repeat(201), '!&lbrack;&lbrack;a.png&rbrack;&rbrack;'])(
    'nome %j: create-invalid', async name => {
      expect(await refusal(plan('Notes', [name, 'Notes']))).toEqual(INVALID)
    })

  it('item que não é um link simples, item ou nome repetido, pedidos demais: create-invalid', async () => {
    const config = await readPropertyConfig(v.dir)
    for (const item of ['Gamma', '[[Gamma|G]]', '![[Gamma]]', '[[ Gamma]]']) {
      expect(await refusal(planNotes(v.vault, 'Notes', config, [{ item, folder: 'Notes' }])), item).toEqual(INVALID)
    }
    expect(await refusal(plan('Notes', ['Gamma', 'Notes'], ['gamma', 'Notes']))).toEqual(INVALID)
    expect(await refusal(plan('Notes', ...Array.from({ length: 21 }, (_, i): [string, string] => [`N${i}`, 'Notes'])))).toEqual(INVALID)
  })

  it.each(['Notes', 'World', '../World/Cities', 'World/Cities/', 'World/Cities/Sub', '', '/', 'World\\Cities', 'World/Cities::$INDEX_ALLOCATION'])(
    'pasta %j, que não é um lugar da base: create-place', async folder => {
      expect(await refusal(plan(BASE, ['Gamma', folder]))).toEqual(PLACE)
    })

  it('base que não existe ou que o app não entende: create-place', async () => {
    expect(await refusal(plan('World/Nope.base', ['Gamma', 'World']))).toEqual(PLACE)
    v.write(BASE, 'filters:\n  and:\n    - file.mtime > 3\n')
    expect(await refusal(plan(BASE, ['Gamma', 'World/Cities']))).toEqual(PLACE)
  })

  it('o filtro que recusa o nome: create-place', async () => {
    v.write(BASE, 'filters:\n  and:\n    - file.inFolder("World/Cities")\n    - file.name != "Gamma"\n')
    expect(await refusal(plan(BASE, ['Gamma', 'World/Cities']))).toEqual(PLACE)
    expect(await refusal(plan(BASE, ['Delta', 'World/Cities']))).toBe('ok')
  })

  it('lugar escondido pelo .viewerignore, ou em _comments: create-place', async () => {
    v.write('_comments/x.txt', '')
    expect(await refusal(plan('_comments', ['Gamma', '_comments']))).toEqual(PLACE)
    v.write('.viewerignore', 'World/Cities/*.md\nSecret/\n')
    expect(await refusal(plan(BASE, ['Gamma', 'World/Cities']))).toEqual(PLACE)
    expect(await refusal(plan('Secret', ['Gamma', 'Secret']))).toEqual(PLACE)
  })

  it('nota que nasceria comentário ou aba: create-place', async () => {
    v.write(BASE, 'filters:\n  and:\n    - file.inFolder("World/Cities")\n    - note_type == "comment"\n    - parent == "x"\n')
    expect(await refusal(plan(BASE, ['Gamma', 'World/Cities']))).toEqual(PLACE)
  })

  it('nome já existente em outra caixa ou forma Unicode: create-exists', async () => {
    v.write('World/Cities/Ac\u0327a\u0303o.md', 'nfd')
    v.write('World/Cities/Desenho.canvas', '{}')
    const before = tree(v.dir)
    for (const name of ['ALPHA', 'Ação', 'ação', 'desenho']) {
      expect(await refusal(plan(BASE, [name, 'World/Cities'])), name).toEqual(EXISTS)
      expect(await refusal(plan('World/Cities', [name, 'World/Cities'])), name).toEqual(EXISTS)
    }
    expect(tree(v.dir)).toEqual(before)
  })

  it('candidato de mesmo nome numa subpasta, e arquivo escondido na mesma pasta: create-exists', async () => {
    v.write('World/Cities/Old/Gamma.md', note('Tags:\n  - City\nScale: x\n'))
    v.write('World/Cities/Delta.canvas', '{}')
    v.write('.viewerignore', '*.canvas\n')
    expect(await refusal(plan(BASE, ['gamma', 'World/Cities']))).toEqual(EXISTS)
    expect(await refusal(plan(BASE, ['delta', 'World/Cities']))).toEqual(EXISTS)
  })

  it('pasta que é junção, ou que passa por uma: create-place, e nada sai do vault', async ({ skip }) => {
    const outside = path.join(root, 'outside')
    fs.mkdirSync(path.join(outside, 'Sub'), { recursive: true })
    junction(outside, 'Link', skip)
    v.write('L.base', 'filters:\n  or:\n    - file.inFolder("Link")\n    - file.inFolder("Link/Sub")\n    - file.inFolder("Link/New")\n')
    for (const folder of ['Link', 'Link/Sub', 'Link/New']) {
      expect(await refusal(plan('L.base', ['Gamma', folder])), folder).toEqual(PLACE)
      expect(await refusal(plan(folder, ['Gamma', folder])), folder).toEqual(PLACE)
    }
    expect(fs.readdirSync(outside)).toEqual(['Sub'])
  })

  it('pasta nova com nome que o Windows reserva ou muda: create-place', async () => {
    for (const folder of ['World/NUL', 'World/Fim.', 'World/Fim ']) {
      v.write(BASE, `filters:\n  and:\n    - file.folder == "${folder}"\n`)
      expect(await refusal(plan(BASE, ['Gamma', folder])), folder).toEqual(PLACE)
    }
  })

  it('alvo pasta que não existe: create-place, como o menu', async () => {
    expect(await refusal(plan('World/None', ['Gamma', 'World/None']))).toEqual(PLACE)
  })
})

describe('pasta', () => {
  it('a que existe em outra caixa ou forma é a usada: não nasce uma segunda', async () => {
    v.write('World/Estac\u0327o\u0303es/A.md', 'x')
    v.write(BASE, 'filters:\n  or:\n    - file.inFolder("world/ESTAÇÕES")\n')
    fs.rmSync(path.join(v.dir, 'World', 'Estac\u0327o\u0303es', 'A.md'))
    const notes = await plan(BASE, ['Gamma', 'world/ESTAÇÕES'])
    expect(notes[0].path).toBe('World/Estac\u0327o\u0303es/Gamma')
    await writePlanned(v.vault, notes)
    expect(v.exists('World/Estac\u0327o\u0303es/Gamma.md')).toBe(true)
    expect(fs.readdirSync(path.join(v.dir, 'World')).sort()).toEqual(['Cities', 'Estac\u0327o\u0303es', 'Places.base'])
  })

  it('a que falta é criada, e o undo a tira', async () => {
    v.write(BASE, 'filters:\n  and:\n    - file.inFolder("World/New/Deep")\n')
    const before = tree(v.dir)
    const { undo } = await writePlanned(v.vault, await plan(BASE, ['Gamma', 'World/New/Deep']))
    expect(v.read('World/New/Deep/Gamma.md')).toBe('')
    expect(await undo()).toEqual([])
    expect(v.exists('World/New')).toBe(false)
    expect(tree(v.dir)).toEqual(before)
  })
})

describe('writePlanned', () => {
  it('grava o conteúdo, e a versão no histórico tem a origem e o autor', async () => {
    const notes = await plan(BASE, ['Gamma', 'World/Cities'])
    await writePlanned(v.vault, notes, { username: 'ana', userUid: 'uid-ana' })
    expect(v.read('World/Cities/Gamma.md')).toBe(text(notes[0]))
    expect(withHistory(v.dir, h => h.last('World/Cities/Gamma'))).toMatchObject({ source: 'app', username: 'ana', userUid: 'uid-ana' })
  })

  it('a nota que aparece entre a conferência e a gravação fica intacta, e a outra sai', async () => {
    const notes = await plan(BASE, ['Gamma', 'World/Cities'], ['Delta', 'World/Cities'])
    noteHooks.beforeWrite = p => {
      if (p.endsWith('Delta')) v.write('World/Cities/Delta.md', 'alheia')
    }
    expect(await refusal(writePlanned(v.vault, notes))).toEqual(EXISTS)
    expect(v.read('World/Cities/Delta.md')).toBe('alheia')
    expect(v.exists('World/Cities/Gamma.md')).toBe(false)
  })

  it('erro na segunda: a primeira sai', async () => {
    const before = tree(v.dir)
    const notes = await plan(BASE, ['Gamma', 'World/Cities'], ['Delta', 'World/Cities'])
    noteHooks.beforeWrite = p => {
      if (p.endsWith('Delta')) throw new Error('disco')
    }
    await expect(writePlanned(v.vault, notes)).rejects.toThrow('disco')
    expect(tree(v.dir)).toEqual(before)
  })

  it('o arquivo chega ao disco e a gravação devolve erro: conta como gravado', async () => {
    const link = fsp.link.bind(fsp)
    vi.spyOn(fsp, 'link').mockImplementationOnce(async (a, b) => {
      await link(a, b)
      throw Object.assign(new Error('rede'), { code: 'EIO' })
    })
    const notes = await plan(BASE, ['Gamma', 'World/Cities'])
    const { undo } = await writePlanned(v.vault, notes)
    expect(v.read('World/Cities/Gamma.md')).toBe(text(notes[0]))
    expect(await undo()).toEqual([])
    expect(v.exists('World/Cities/Gamma.md')).toBe(false)
  })

  it('a pasta virou junção depois do plano: nada fica do lado de fora', async ({ skip }) => {
    const notes = await plan(BASE, ['Gamma', 'World/Cities'])
    const outside = path.join(root, 'outside')
    fs.renameSync(path.join(v.dir, 'World', 'Cities'), outside)
    junction(outside, 'World/Cities', skip)
    expect(await refusal(writePlanned(v.vault, notes))).toEqual(PLACE)
    expect(fs.readdirSync(outside).sort()).toEqual(['Alpha.md', 'Beta.md'])
  })

  it('undo: a que mudou fica e é relatada; a que já sumiu, não', async () => {
    const notes = await plan(BASE, ['Gamma', 'World/Cities'], ['Delta', 'World/Cities'], ['Eta', 'World/Cities'])
    const { undo } = await writePlanned(v.vault, notes)
    v.write('World/Cities/Gamma.md', 'editada')
    fs.rmSync(path.join(v.dir, 'World', 'Cities', 'Delta.md'))
    expect(await undo()).toEqual(['World/Cities/Gamma'])
    expect(v.read('World/Cities/Gamma.md')).toBe('editada')
    expect(v.exists('World/Cities/Eta.md')).toBe(false)
    expect(withHistory(v.dir, h => h.live().map(n => n.path))).not.toContain('World/Cities/Eta')
  })
})

describe('ensureVaultDir', () => {
  it('cria segmento a segmento e devolve o caminho canônico; um arquivo no lugar é NotPlainDir', () => {
    expect(ensureVaultDir(v.dir, 'New/Deep')).toBe(fs.realpathSync.native(path.join(v.dir, 'New', 'Deep')))
    expect(ensureVaultDir(v.dir, '')).toBe(fs.realpathSync.native(v.dir))
    v.write('File', 'x')
    expect(() => ensureVaultDir(v.dir, 'File')).toThrow(NotPlainDir)
  })

  it('não cria nada dentro de uma junção', ({ skip }) => {
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    junction(outside, 'Link', skip)
    expect(() => ensureVaultDir(v.dir, 'Link/New')).toThrow(NotPlainDir)
    expect(fs.readdirSync(outside)).toEqual([])
  })
})
