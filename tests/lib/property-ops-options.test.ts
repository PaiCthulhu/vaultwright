// Renomear e excluir uma opção de seleção (`rename-option`, `delete-option`) no motor de operações
// (`lib/property-ops.ts`), num vault em pasta temporária. O build é mock (`runRebuild`).
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RebuildResult } from '@/lib/rebuild'

const runRebuild = vi.fn<(...a: unknown[]) => Promise<RebuildResult>>(() => Promise.resolve({ ok: true, output: '' }))
vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (...a: unknown[]) => runRebuild(...a),
}))

import { readFrontmatterData } from '@/lib/frontmatter-edit'
import { propertyColor } from '@/lib/property-color'
import {
  OperationLostChanged,
  OperationRefused,
  abandonOperation,
  continueOperation,
  opHooks,
  operationDone,
  previewContinue,
  previewOperation,
  refusalMessage,
  startOperation,
  type OpStatus,
  type PropertyOp,
} from '@/lib/property-ops'
import { startUndo, undoableOperation } from '@/lib/property-undo'
import { vaultwrightHooks } from '@/lib/vaultwright-store'
import { agePending, forgetOpsState, makeRoot, makeVault, note, removeRoot, type TestVault } from './property-ops-fixture'

const BASE = 'Notes/My Base.base'
const NFD = (s: string) => s.normalize('NFD')

const MY_BASE = 'filters:\n  or:\n    - file.inFolder("Games")\n    - stage == "x"\nviews:\n  - type: table\n    name: Tabela\n'

const CONFIG = {
  version: 2,
  properties: { lock: { readonly: true, select: ['x', 'y'] } },
  bases: {
    [BASE]: {
      order: [],
      properties: {
        genre: {
          format: 'multi-select',
          options: [{ name: 'rpg' }, { name: 'fps', color: 'red', custom: { hex: '#ff0000', opacity: 50 } }, { name: 'ação' }],
        },
        status: { format: 'select', options: [{ name: 'todo' }, { name: 'done', color: 'green' }] },
        guarded: { format: 'select', options: [{ name: 'a' }], protected: true },
        stage: { format: 'select', options: [{ name: 'x' }] },
        solo: { format: 'select', options: [{ name: 'only' }] },
      },
    },
  },
}

function seed(t: TestVault): void {
  t.write(BASE, MY_BASE)
  t.write('.obsidian/types.json', `${JSON.stringify({ types: { rating: 'number' } }, null, 2)}\n`)
  t.write('.vaultwright/properties.json', `${JSON.stringify(CONFIG, null, 2)}\n`)
  t.write('Games/G01.md', note('status: todo\ngenre:\n  - rpg\n  - indie\nsolo: only\n'))
  t.write('Games/G02.md', note('status: doing\ngenre:\n  - fps\nrating: 2\n'))
  t.write('Games/G03.md', note('status: "todo "\ngenre:\n  - RPG\n'))
  t.write('Games/G04.md', note('status: done\ngenre:\n  - rpg\n  - fps\nguarded: a\nlock: x\nstage: x\n'))
  t.write('Games/G05.md', note(`genre:\n  - ${NFD('ação')}\n`))
  t.write('Games/G06.md', note('status: todo\nStatus: todo\n'))
  t.write('Games/G07.md', note('genre: rpg\n'))
  t.write('Other/O.md', note('status: todo\ngenre:\n  - rpg\n'))
}

let root: string
let v: TestVault

beforeEach(() => {
  forgetOpsState()
  runRebuild.mockClear()
  root = makeRoot()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  v = makeVault(root, 'v')
  seed(v)
})

afterEach(() => {
  opHooks.beforeNote = () => {}
  opHooks.afterNote = () => {}
  vi.restoreAllMocks()
  forgetOpsState()
  removeRoot(root)
})

async function run(t: TestVault, op: PropertyOp, confirmedLost = 1000): Promise<OpStatus> {
  const s = await startOperation(t.vault, BASE, op, { confirmedLost, username: 'ana' })
  expect(s.state).toBe('running')
  return operationDone(t.vault.slug)
}

const fm = (t: TestVault, rel: string): Record<string, unknown> => {
  const r = readFrontmatterData(t.read(rel))
  if (!r.ok) throw new Error(`frontmatter ilegível: ${rel}`)
  return r.data
}
const props = (t: TestVault) => JSON.parse(t.read('.vaultwright/properties.json')).bases[BASE].properties
const logLines = () => (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(c => String(c[0]))

describe('renomear opção', () => {
  it('seleção única: troca o valor igual (aparado) nas notas e grava a cor que a opção tinha', async () => {
    const p = await previewOperation(v.vault, BASE, { kind: 'rename-option', key: 'status', option: 'todo', to: 'pending' })
    expect(p).toMatchObject({ changed: 2, lost: 0, failing: 1, outside: 1 })
    expect(p.refusal).toBeUndefined()
    const s = await run(v, { kind: 'rename-option', key: 'status', option: 'todo', to: 'pending' })
    expect(s.state).toBe('incomplete')
    expect(s.failures).toEqual([{ path: 'Games/G06', reason: 'two-spellings' }])
    expect(s.written).toBe(2)
    expect(v.read('Games/G01.md')).toBe(note('status: "pending"\ngenre:\n  - rpg\n  - indie\nsolo: only\n'))
    expect(fm(v, 'Games/G03.md').status).toBe('pending')
    expect(fm(v, 'Games/G04.md').status).toBe('done')
    expect(fm(v, 'Other/O.md').status).toBe('todo')
    expect(props(v).status.options).toEqual([{ name: 'pending', color: propertyColor('status', 'todo') }, { name: 'done', color: 'green' }])
    expect(logLines().some(l => l.includes('rename-option "status" "todo" "pending" 2/7 falhas 1'))).toBe(true)
  })

  it('seleção múltipla: troca o item igual e mantém cor e custom da opção que tinha cor', async () => {
    const s = await run(v, { kind: 'rename-option', key: 'genre', option: 'fps', to: 'shooter' })
    expect(s).toMatchObject({ state: 'done', failures: [] })
    expect(fm(v, 'Games/G02.md').genre).toEqual(['shooter'])
    expect(fm(v, 'Games/G04.md').genre).toEqual(['rpg', 'shooter'])
    expect(props(v).genre.options[1]).toEqual({ name: 'shooter', color: 'red', custom: { hex: '#ff0000', opacity: 50 } })
  })

  it('casa o item em NFD e o texto solto de uma seleção múltipla', async () => {
    await run(v, { kind: 'rename-option', key: 'genre', option: 'ação', to: 'aventura' })
    expect(fm(v, 'Games/G05.md').genre).toEqual(['aventura'])
    await run(v, { kind: 'rename-option', key: 'genre', option: 'rpg', to: 'role' })
    expect(fm(v, 'Games/G07.md').genre).toBe('role')
    expect(fm(v, 'Games/G03.md').genre).toEqual(['RPG'])
  })

  it('não repete o item quando a nota já tem o nome novo', async () => {
    opHooks.beforeNote = p => {
      if (p === 'Games/G04') v.write('Games/G04.md', note('genre:\n  - rpg\n  - novo\n  - fps\n'))
    }
    await run(v, { kind: 'rename-option', key: 'genre', option: 'rpg', to: 'novo' })
    expect(fm(v, 'Games/G04.md').genre).toEqual(['novo', 'fps'])
  })

  it('valor usado e não declarado: renomeia nas notas e entra nas opções com a cor que tinha', async () => {
    const s = await run(v, { kind: 'rename-option', key: 'status', option: 'doing', to: 'started' })
    expect(s.written).toBe(1)
    expect(fm(v, 'Games/G02.md').status).toBe('started')
    expect(props(v).status.options).toEqual([
      { name: 'todo' },
      { name: 'done', color: 'green' },
      { name: 'started', color: propertyColor('status', 'doing') },
    ])
  })

  it('recusa o nome que já é opção ou valor usado, e o nome inválido', async () => {
    const exists = await previewOperation(v.vault, BASE, { kind: 'rename-option', key: 'status', option: 'todo', to: 'done' })
    expect(exists.refusal).toEqual({ code: 'exists' })
    const used = await previewOperation(v.vault, BASE, { kind: 'rename-option', key: 'genre', option: 'rpg', to: 'indie' })
    expect(used.refusal).toEqual({ code: 'exists' })
    const nfd = await previewOperation(v.vault, BASE, { kind: 'rename-option', key: 'genre', option: 'rpg', to: NFD('ação') })
    expect(nfd.refusal).toEqual({ code: 'exists' })
    for (const to of ['', '   ', 'a\nb', 'x'.repeat(10_001)]) {
      const bad = await previewOperation(v.vault, BASE, { kind: 'rename-option', key: 'status', option: 'todo', to })
      expect(bad.refusal?.code).toBe('name')
    }
    expect(refusalMessage('exists', { kind: 'rename-option' })).toBe('Já existe uma opção com esse nome nesta propriedade')
    await expect(startOperation(v.vault, BASE, { kind: 'rename-option', key: 'status', option: 'todo', to: 'done' }, { confirmedLost: 0, username: 'ana' }))
      .rejects.toMatchObject({ code: 'exists', message: 'Já existe uma opção com esse nome nesta propriedade' })
  })

  // O nome novo vira o valor das notas: a regra da API de valor vale aqui também (nada de caminho
  // de imagem inteiro nem de embed), na seleção única e na múltipla.
  it('recusa o nome novo que citaria imagem do vault', async () => {
    const IMAGE_NAMES = [
      'img/a.png', '[[a.png]]', 'Pasta/B.JPG', 'x ![[a.png]] y', 'x ![[a.png|legenda', '![[../../api/x.png]]',
      '!&#91;&#91;a.png&#93;&#93;', '!<!---->[[a.png]]',
    ]
    for (const [key, option] of [['status', 'todo'], ['genre', 'rpg']]) {
      for (const to of IMAGE_NAMES) {
        const p = await previewOperation(v.vault, BASE, { kind: 'rename-option', key, option, to })
        expect(p.refusal, `${key} → ${to}`).toEqual({ code: 'name', detail: 'o nome novo citaria imagem do vault' })
      }
    }
    await expect(startOperation(v.vault, BASE, { kind: 'rename-option', key: 'status', option: 'todo', to: 'img/a.png' }, { confirmedLost: 0, username: 'ana' }))
      .rejects.toMatchObject({ code: 'name', message: 'Nome de opção inválido: o nome novo citaria imagem do vault' })
    // URL inteira e embed de nota não citam imagem.
    for (const to of ['https://example.com/a.png', 'x ![[Outra Nota]]']) {
      const ok = await previewOperation(v.vault, BASE, { kind: 'rename-option', key: 'status', option: 'todo', to })
      expect(ok.refusal, to).toBeUndefined()
    }
  })

  // Cada nome passa sozinho (`![[` não tem alvo, `a.png]]` não abre nada), mas a lista que a nota
  // fica, com os itens colados, forma um embed: a nota é falha e não se grava. A nota que já citava
  // imagem (escrita no Obsidian) só tem a opção trocada.
  it('a nota cuja lista passaria a citar imagem do vault é falha, sem gravar', async () => {
    const split = note('genre:\n  - "![["\n  - fps\n')
    v.write('Games/G08.md', split)
    v.write('Games/G09.md', note('genre:\n  - fps\n  - "x ![[a.png]]"\n'))
    const s = await run(v, { kind: 'rename-option', key: 'genre', option: 'fps', to: 'a.png]]' })
    expect(s).toMatchObject({ state: 'incomplete', failures: [{ path: 'Games/G08', reason: 'image-value' }] })
    expect(v.read('Games/G08.md')).toBe(split)
    expect(fm(v, 'Games/G02.md').genre).toEqual(['a.png]]'])
    expect(fm(v, 'Games/G09.md').genre).toEqual(['a.png]]', 'x ![[a.png]]'])
  })

  it('excluir a opção do meio que juntaria um embed é falha, sem gravar', async () => {
    const split = note('genre:\n  - "![[a.p"\n  - fps\n  - "ng]]"\n')
    v.write('Games/G08.md', split)
    const s = await run(v, { kind: 'delete-option', key: 'genre', option: 'fps' })
    expect(s).toMatchObject({ state: 'incomplete', failures: [{ path: 'Games/G08', reason: 'image-value' }] })
    expect(v.read('Games/G08.md')).toBe(split)
    expect(fm(v, 'Games/G02.md').genre).toEqual([])
  })

  it('seleção única: recusa o nome novo que mudaria o tipo da propriedade nas notas', async () => {
    for (const to of ['2024-01-02', '2024-01-02T10:00']) {
      const p = await previewOperation(v.vault, BASE, { kind: 'rename-option', key: 'status', option: 'todo', to })
      expect(p.refusal).toEqual({ code: 'name', detail: 'o nome novo mudaria o tipo da propriedade nas notas' })
    }
    // Item de lista não muda o tipo da múltipla.
    const multi = await previewOperation(v.vault, BASE, { kind: 'rename-option', key: 'genre', option: 'fps', to: '2024-01-02' })
    expect(multi.refusal).toBeUndefined()
    // Mas o texto solto `genre: rpg` (G07) viraria data nessa nota.
    const loose = await previewOperation(v.vault, BASE, { kind: 'rename-option', key: 'genre', option: 'rpg', to: '2024-01-02' })
    expect(loose.refusal).toEqual({ code: 'name', detail: 'o nome novo mudaria o tipo da propriedade nas notas' })
    // Com o tipo declarado no types.json, o valor continua texto.
    v.write('.obsidian/types.json', JSON.stringify({ types: { rating: 'number', status: 'text' } }))
    const declared = await previewOperation(v.vault, BASE, { kind: 'rename-option', key: 'status', option: 'todo', to: '2024-01-02' })
    expect(declared.refusal).toBeUndefined()
  })

  it('a cor do hash é a da grafia que a operação pede (a da linha na tela), quando uma nota a tem', async () => {
    v.write('Games/A00.md', note('Status: later\n'))
    expect(propertyColor('Status', 'later')).not.toBe(propertyColor('status', 'later'))
    await run(v, { kind: 'rename-option', key: 'status', option: 'later', to: 'started' })
    expect(props(v).status.options.at(-1)).toEqual({ name: 'started', color: propertyColor('status', 'later') })
  })
})

describe('excluir opção', () => {
  it('seleção única: esvazia o valor e conta a perda; a opção sai da lista', async () => {
    const p = await previewOperation(v.vault, BASE, { kind: 'delete-option', key: 'status', option: 'todo' })
    expect(p).toMatchObject({ changed: 2, lost: 2, failing: 1 })
    await run(v, { kind: 'delete-option', key: 'status', option: 'todo' })
    expect(v.read('Games/G01.md')).toBe(note('status:\ngenre:\n  - rpg\n  - indie\nsolo: only\n'))
    expect(fm(v, 'Games/G03.md').status).toBeNull()
    expect(props(v).status.options).toEqual([{ name: 'done', color: 'green' }])
  })

  it('seleção múltipla: tira o item; a lista que fica vazia é []', async () => {
    await run(v, { kind: 'delete-option', key: 'genre', option: 'fps' })
    expect(v.read('Games/G02.md')).toBe(note('status: doing\ngenre: []\nrating: 2\n'))
    expect(fm(v, 'Games/G04.md').genre).toEqual(['rpg'])
    expect(props(v).genre.options).toEqual([{ name: 'rpg' }, { name: 'ação' }])
  })

  it('excluir a última opção deixa options: []', async () => {
    await run(v, { kind: 'delete-option', key: 'solo', option: 'only' })
    expect(fm(v, 'Games/G01.md').solo).toBeNull()
    expect(props(v).solo.options).toEqual([])
  })

  it('valor usado e não declarado: esvazia nas notas e a lista não muda', async () => {
    const before = props(v).status.options
    await run(v, { kind: 'delete-option', key: 'status', option: 'doing' })
    expect(fm(v, 'Games/G02.md').status).toBeNull()
    expect(props(v).status.options).toEqual(before)
  })

  it('perda maior que a confirmada recusa no início, sem gravar nada', async () => {
    const before = v.read('Games/G01.md')
    await expect(startOperation(v.vault, BASE, { kind: 'delete-option', key: 'status', option: 'todo' }, { confirmedLost: 1, username: 'ana' }))
      .rejects.toBeInstanceOf(OperationLostChanged)
    expect(v.read('Games/G01.md')).toBe(before)
  })
})

describe('recusas das operações de opção', () => {
  const refusal = async (op: PropertyOp) => (await previewOperation(v.vault, BASE, op)).refusal
  it('protected, readonly e filter', async () => {
    expect(await refusal({ kind: 'rename-option', key: 'guarded', option: 'a', to: 'b' })).toEqual({ code: 'protected' })
    expect(await refusal({ kind: 'delete-option', key: 'guarded', option: 'a' })).toEqual({ code: 'protected' })
    expect(await refusal({ kind: 'rename-option', key: 'lock', option: 'x', to: 'z' })).toEqual({ code: 'readonly' })
    expect(await refusal({ kind: 'delete-option', key: 'stage', option: 'x' })).toEqual({ code: 'filter' })
  })

  it('opção que não está na lista, e chave que não é de seleção', async () => {
    expect((await refusal({ kind: 'delete-option', key: 'status', option: 'nada' }))?.code).toBe('option')
    expect((await refusal({ kind: 'rename-option', key: 'rating', option: '2', to: '3' }))?.code).toBe('option')
    expect((await refusal({ kind: 'delete-option', key: 'missing', option: 'x' }))?.code).toBe('option')
  })
})

describe('semente das opções', () => {
  it('sem options na base e com select geral: a lista inteira do select, com as cores, antes da mudança', async () => {
    const config = { ...CONFIG, properties: { ...CONFIG.properties, mood: { select: ['calm', 'angry'], colors: { angry: 'red' } } } }
    v.write('.vaultwright/properties.json', JSON.stringify(config, null, 2))
    v.write('Games/M1.md', note('mood: calm\n'))
    v.write('Games/M2.md', note('mood: happy\n'))
    await run(v, { kind: 'rename-option', key: 'mood', option: 'calm', to: 'serene' })
    expect(fm(v, 'Games/M1.md').mood).toBe('serene')
    expect(props(v).mood.options).toEqual([{ name: 'serene', color: propertyColor('mood', 'calm') }, { name: 'angry', color: 'red' }])
  })

  it('sem options nem select geral: os valores usados em ordem pt-BR, com as cores, e os coloridos sem uso', async () => {
    const config = { ...CONFIG, properties: { ...CONFIG.properties, topics: { colors: { space: 'blue', unused: 'pink' } } } }
    v.write('.vaultwright/properties.json', JSON.stringify(config, null, 2))
    v.write('Games/T1.md', note('topics:\n  - space\n  - ocean\n'))
    v.write('Games/T2.md', note('topics:\n  - zoo\n'))
    await run(v, { kind: 'delete-option', key: 'topics', option: 'ocean' })
    expect(fm(v, 'Games/T1.md').topics).toEqual(['space'])
    expect(props(v).topics.options).toEqual([{ name: 'space', color: 'blue' }, { name: 'zoo' }, { name: 'unused', color: 'pink' }])
  })
})

describe('retomada e contagens', () => {
  it('Continuar reconfere a perda confirmada e soma as gravadas de todas as rodadas', async () => {
    const s = await run(v, { kind: 'delete-option', key: 'status', option: 'todo' })
    expect(s).toMatchObject({ state: 'incomplete', written: 2 })
    v.write('Games/G06.md', note('status: todo\n'))
    forgetOpsState()
    agePending(root, 'v')
    const p = await previewContinue(v.vault)
    expect(p).toMatchObject({ changed: 1, lost: 1, failing: 0, left: 1 })
    await expect(continueOperation(v.vault, { confirmedLost: 0, username: 'bia' })).rejects.toBeInstanceOf(OperationLostChanged)
    await continueOperation(v.vault, { confirmedLost: 1, username: 'bia' })
    const done = await operationDone('v')
    expect(done).toMatchObject({ state: 'done', written: 3, failures: [] })
    expect(fm(v, 'Games/G06.md').status).toBeNull()
    expect(logLines().some(l => l.startsWith('[properties] continue "bia"') && l.includes('3/7'))).toBe(true)
  })

  it('a prévia do que falta diz quantas ficariam sem a operação, o mesmo número do Abandonar', async () => {
    // Cai logo depois de gravar G03: ela fica em `remaining`, mas já está no estado final.
    opHooks.afterNote = p => {
      if (p === 'Games/G03') throw new Error('queda')
    }
    await startOperation(v.vault, BASE, { kind: 'rename-option', key: 'status', option: 'todo', to: 'pending' }, { confirmedLost: 0, username: 'ana' })
    await operationDone('v').catch(() => undefined)
    opHooks.afterNote = () => {}
    forgetOpsState()
    agePending(root, 'v')
    const p = await previewContinue(v.vault)
    // Faltam G03..G07 (5); só G06 não está no estado final, e falharia (duas grafias).
    expect(p).toMatchObject({ total: 5, changed: 0, failing: 1, left: 1 })
    const s = await abandonOperation(v.vault, { username: 'ana' })
    expect(s.failures.filter(f => f.path.startsWith('Games/'))).toHaveLength(1)
  })

  it('a prévia de uma operação de chave conta como falha a nota com a chave em duas grafias', async () => {
    const p = await previewOperation(v.vault, BASE, { kind: 'delete', key: 'status' })
    expect(p.failing).toBe(1)
    expect(p.refusal).toBeUndefined()
  })

  it('OperationRefused fala da opção', () => {
    expect(new OperationRefused('name', undefined, undefined, { kind: 'delete-option' }).message).toBe('Nome de opção inválido')
    expect(new OperationRefused('name').message).toBe('Nome de propriedade inválido')
  })
})

// ─── Rodada de correção ───────────────────────────────────────────────────────

const pendingFile = () => path.join(root, 'data', 'v', 'pending-operation.json')
const editPlan = (edit: (plan: Record<string, unknown>) => void) => {
  const p = JSON.parse(fs.readFileSync(pendingFile(), 'utf8'))
  edit(p.plan)
  fs.writeFileSync(pendingFile(), JSON.stringify(p, null, 2))
}
// Começa a operação e derruba a rodada logo depois de `at`: a configuração não chega a ser gravada.
async function crashAfter(op: PropertyOp, at: string): Promise<void> {
  opHooks.afterNote = p => {
    if (p === at) throw new Error('queda')
  }
  await startOperation(v.vault, BASE, op, { confirmedLost: 1000, username: 'ana' })
  await operationDone('v').catch(() => undefined)
  opHooks.afterNote = () => {}
  forgetOpsState()
  agePending(root, 'v')
}

describe('lista: só o item da opção muda', () => {
  const MIXED = 'genre:\n  - rpg\n  - 2024-01-05T10:00:00-03:00\n  - 2024-01-05 10:00:30\n  - 1.50\n  - 0x1F\n  - "quoted" # nota\n'

  it('renomear troca só a linha do item; os outros ficam como estão escritos', async () => {
    v.write('Games/L1.md', note(MIXED))
    const p = await previewOperation(v.vault, BASE, { kind: 'rename-option', key: 'genre', option: 'rpg', to: 'role' })
    expect(p.lost).toBe(0)
    await run(v, { kind: 'rename-option', key: 'genre', option: 'rpg', to: 'role' })
    expect(v.read('Games/L1.md')).toBe(note(MIXED.replace('  - rpg\n', '  - "role"\n')))
  })

  it('excluir tira só a linha do item', async () => {
    v.write('Games/L1.md', note(MIXED))
    await run(v, { kind: 'delete-option', key: 'genre', option: 'rpg' })
    expect(v.read('Games/L1.md')).toBe(note(MIXED.replace('  - rpg\n', '')))
  })

  it('lista em fluxo com item que não é texto: falha prevista, com motivo, e a nota fica', async () => {
    v.write('Games/L2.md', note('genre: [rpg, 1.50]\n'))
    const before = v.read('Games/L2.md')
    const p = await previewOperation(v.vault, BASE, { kind: 'delete-option', key: 'genre', option: 'rpg' })
    expect(p.failing).toBe(1)
    const s = await run(v, { kind: 'delete-option', key: 'genre', option: 'rpg' })
    expect(s.state).toBe('incomplete')
    expect(s.failures).toEqual([{ path: 'Games/L2', reason: 'list-not-rewritable' }])
    expect(v.read('Games/L2.md')).toBe(before)
  })

  it('o comentário de fim de linha do item trocado sai com ele; o dos outros fica', async () => {
    v.write('Games/L4.md', note('genre:\n  - rpg # minha\n  - indie # outra\n'))
    await run(v, { kind: 'rename-option', key: 'genre', option: 'rpg', to: 'role' })
    expect(v.read('Games/L4.md')).toBe(note('genre:\n  - "role"\n  - indie # outra\n'))
  })

  it('a lista inteira de novo sai em bloco: perde as aspas originais e os comentários de dentro dela', async () => {
    v.write('Games/L5.md', note("genre: [rpg, 'indie'] # gêneros\nstatus: todo\n"))
    await run(v, { kind: 'rename-option', key: 'genre', option: 'rpg', to: 'role' })
    expect(v.read('Games/L5.md')).toBe(note('genre:\n  - "role"\n  - "indie"\nstatus: todo\n'))
  })

  it('lista em fluxo só de textos: reescreve inteira (só perde aspas e espaços das pontas)', async () => {
    v.write('Games/L3.md', note('genre: [rpg, " indie "]\n'))
    const s = await run(v, { kind: 'rename-option', key: 'genre', option: 'rpg', to: 'role' })
    expect(s.state).toBe('done')
    expect(fm(v, 'Games/L3.md').genre).toEqual(['role', 'indie'])
  })
})

describe('itens que não são texto contam como no build', () => {
  const withYears = (years: Record<string, unknown> | undefined) => {
    const config = structuredClone(CONFIG) as unknown as { bases: Record<string, { properties: Record<string, unknown> }> }
    if (years) config.bases[BASE].properties.years = years
    v.write('.vaultwright/properties.json', JSON.stringify(config, null, 2))
  }

  it('excluir e renomear um item número', async () => {
    withYears({ format: 'multi-select', options: [{ name: '2019' }, { name: '2020' }] })
    v.write('Games/Y1.md', note('years:\n  - 2019\n  - 2020\n'))
    await run(v, { kind: 'delete-option', key: 'years', option: '2019' })
    expect(fm(v, 'Games/Y1.md').years).toEqual([2020])
    v.write('Games/Y1.md', note('years:\n  - 2019\n  - 2020\n'))
    withYears({ format: 'multi-select', options: [{ name: '2019' }, { name: '2020' }] })
    await run(v, { kind: 'rename-option', key: 'years', option: '2019', to: 'old' })
    expect(fm(v, 'Games/Y1.md').years).toEqual(['old', 2020])
  })

  it('a semente leva os itens número, booleano e data', async () => {
    withYears(undefined)
    v.write('Games/Y1.md', note('years:\n  - 2019\n  - true\n  - 2024-01-05\n  - x\n'))
    await run(v, { kind: 'rename-option', key: 'years', option: 'x', to: 'y' })
    expect(props(v).years.options.map((o: { name: string }) => o.name)).toEqual(['2019', '2024-01-05', 'true', 'y'])
  })

  it('o escalar número de uma seleção única só conta com o tipo texto declarado', async () => {
    v.write('Games/Y2.md', note('status: 2019\n'))
    expect((await previewOperation(v.vault, BASE, { kind: 'delete-option', key: 'status', option: '2019' })).refusal?.code).toBe('option')
    v.write('.obsidian/types.json', JSON.stringify({ types: { rating: 'number', status: 'text' } }))
    await run(v, { kind: 'delete-option', key: 'status', option: '2019' })
    expect(fm(v, 'Games/Y2.md').status).toBeNull()
  })
})

describe('motor e tela usam a mesma lista de opções', () => {
  const withMood = (base?: unknown) => {
    const config = structuredClone(CONFIG) as unknown as {
      properties: Record<string, unknown>
      bases: Record<string, { properties: Record<string, unknown> }>
    }
    config.properties.mood = { select: ['calm', 'angry'], colors: { angry: 'red', archived: 'blue' } }
    if (base) config.bases[BASE].properties.mood = base
    v.write('.vaultwright/properties.json', JSON.stringify(config, null, 2))
  }

  it('o valor colorido fora do select geral é opção: renomear para ele é exists, excluí-lo passa', async () => {
    withMood()
    v.write('Games/M1.md', note('mood: calm\n'))
    const to = await previewOperation(v.vault, BASE, { kind: 'rename-option', key: 'mood', option: 'calm', to: 'archived' })
    expect(to.refusal).toEqual({ code: 'exists' })
    const del = await previewOperation(v.vault, BASE, { kind: 'delete-option', key: 'mood', option: 'archived' })
    expect(del.refusal).toBeUndefined()
    await run(v, { kind: 'delete-option', key: 'mood', option: 'archived' })
    expect(props(v).mood.options).toEqual([{ name: 'calm' }, { name: 'angry', color: 'red' }])
  })

  it('a configuração que ganha o nome novo no meio da rodada não funde as duas opções', async () => {
    withMood()
    v.write('Games/M1.md', note('mood: calm\n'))
    opHooks.beforeNote = p => {
      if (p === 'Games/M1') withMood({ format: 'select', options: [{ name: 'calm' }, { name: 'serene' }] })
    }
    const s = await run(v, { kind: 'rename-option', key: 'mood', option: 'calm', to: 'serene' })
    expect(s.state).toBe('incomplete')
    expect(s.failures.map(f => f.path)).toEqual(['.vaultwright/properties.json'])
    expect(props(v).mood.options).toEqual([{ name: 'calm' }, { name: 'serene' }])
  })
})

describe('plano danificado não grava', () => {
  const TOPICS = { ...CONFIG, properties: { ...CONFIG.properties, topics: { colors: { space: 'blue' } } } }

  it('plano de opção sem seed: Abandonar não confere nem grava a configuração', async () => {
    v.write('.vaultwright/properties.json', JSON.stringify(TOPICS, null, 2))
    v.write('Games/T1.md', note('topics:\n  - space\n  - ocean\n'))
    v.write('Games/T2.md', note('topics:\n  - zoo\n'))
    await crashAfter({ kind: 'delete-option', key: 'topics', option: 'ocean' }, 'Games/G01')
    editPlan(plan => delete plan.seed)
    const config = v.read('.vaultwright/properties.json')
    const s = await abandonOperation(v.vault, { username: 'ana' })
    expect(s.failures[0]).toEqual({ path: BASE, reason: 'plan-unreadable' })
    expect(s.failures.slice(1).every(f => f.reason === 'unchecked')).toBe(true)
    expect(v.read('.vaultwright/properties.json')).toBe(config)
    expect(fm(v, 'Games/T1.md').topics).toEqual(['space', 'ocean'])
  })

  it.each([
    ['to com quebra de linha', (plan: Record<string, unknown>) => (plan.to = 'a\nb')],
    ['to vazio', (plan: Record<string, unknown>) => (plan.to = '  ')],
    ['option longa demais', (plan: Record<string, unknown>) => (plan.option = 'x'.repeat(10_001))],
    ['seed que não é lista de textos', (plan: Record<string, unknown>) => (plan.seed = ['todo', 3])],
  ])('plano de opção com %s: Continuar recusa e a nota fica', async (_, edit) => {
    const s = await run(v, { kind: 'rename-option', key: 'status', option: 'todo', to: 'pending' })
    expect(s.state).toBe('incomplete')
    v.write('Games/G06.md', note('status: todo\n'))
    forgetOpsState()
    agePending(root, 'v')
    editPlan(edit)
    await expect(continueOperation(v.vault, { confirmedLost: 1000, username: 'ana' })).rejects.toMatchObject({ status: 422 })
    expect(v.read('Games/G06.md')).toBe(note('status: todo\n'))
  })
})

describe('recusas das operações de opção seguem o spec', () => {
  const refusal = async (op: PropertyOp, vault = v.vault) => (await previewOperation(vault, BASE, op)).refusal

  it('tags e aliases aceitam renomear e excluir opção', async () => {
    v.write('Games/K1.md', note('tags:\n  - a\n  - b\naliases:\n  - c\n'))
    expect(await refusal({ kind: 'rename-option', key: 'tags', option: 'a', to: 'z' })).toBeUndefined()
    expect(await refusal({ kind: 'delete-option', key: 'aliases', option: 'c' })).toBeUndefined()
    await run(v, { kind: 'rename-option', key: 'tags', option: 'a', to: 'z' })
    expect(fm(v, 'Games/K1.md').tags).toEqual(['z', 'b'])
  })

  it('as propriedades de título e de capa aceitam; as outras operações seguem recusando', async () => {
    const vault = { ...v.vault, titleProperty: 'status', coverProperty: 'genre' }
    expect(await refusal({ kind: 'rename-option', key: 'status', option: 'todo', to: 'pending' }, vault)).toBeUndefined()
    expect(await refusal({ kind: 'delete-option', key: 'genre', option: 'fps' }, vault)).toBeUndefined()
    expect(await refusal({ kind: 'rename', key: 'status', to: 'state' }, vault)).toEqual({ code: 'title-property' })
  })

  it('chave escondida continua recusada', async () => {
    v.write('Games/K2.md', note('cssclasses:\n  - wide\n'))
    expect(await refusal({ kind: 'delete-option', key: 'cssclasses', option: 'wide' })).toEqual({ code: 'reserved' })
  })
})

describe('semente ao Continuar e ao Abandonar', () => {
  const TOPICS = { ...CONFIG, properties: { ...CONFIG.properties, topics: { colors: { space: 'blue' } } } }
  beforeEach(() => {
    v.write('.vaultwright/properties.json', JSON.stringify(TOPICS, null, 2))
    v.write('Games/T1.md', note('topics:\n  - space\n  - ocean\n'))
    v.write('Games/T2.md', note('topics:\n  - zoo\n'))
  })
  const names = () => props(v).topics.options.map((o: { name: string }) => o.name)

  it('Abandonar: a seed do plano mais os valores usados agora, sem repetir', async () => {
    await crashAfter({ kind: 'delete-option', key: 'topics', option: 'ocean' }, 'Games/T1')
    v.write('Games/T3.md', note('topics:\n  - kelp\n  - zoo\n'))
    await abandonOperation(v.vault, { username: 'ana' })
    expect(names()).toEqual(['kelp', 'space', 'zoo'])
  })

  it('Continuar: renomear não repete o nome novo que as notas já usam', async () => {
    await crashAfter({ kind: 'rename-option', key: 'topics', option: 'ocean', to: 'sea' }, 'Games/T1')
    expect(fm(v, 'Games/T1.md').topics).toEqual(['space', 'sea'])
    v.write('Games/T3.md', note('topics:\n  - kelp\n'))
    await continueOperation(v.vault, { confirmedLost: 0, username: 'ana' })
    expect(await operationDone('v')).toMatchObject({ state: 'done' })
    expect(names()).toEqual(['kelp', 'sea', 'space', 'zoo'])
  })
})

describe('Continuar renomear quando o nome novo virou opção', () => {
  // A rodada cai depois da primeira nota; enquanto a operação está parada, alguém declara o nome
  // novo como opção da base. Continuar gravaria as notas e travaria no `.vaultwright` (as duas
  // opções nunca se fundem): recusa antes de gravar nota, e a pendência fica para o Abandonar.
  beforeEach(async () => {
    await crashAfter({ kind: 'rename-option', key: 'status', option: 'todo', to: 'pending' }, 'Games/G01')
    const cfg = JSON.parse(v.read('.vaultwright/properties.json'))
    cfg.bases[BASE].properties.status.options.push({ name: 'pending', color: 'blue' })
    v.write('.vaultwright/properties.json', `${JSON.stringify(cfg, null, 2)}\n`)
  })

  it('a prévia do que falta já traz a recusa exists, com o texto da opção', async () => {
    const p = await previewContinue(v.vault)
    expect(p?.refusal).toEqual({ code: 'exists' })
    expect(refusalMessage('exists', { kind: 'rename-option' })).toBe('Já existe uma opção com esse nome nesta propriedade')
  })

  it('Continuar recusa exists sem gravar nota, e Abandonar resolve sem fundir as opções', async () => {
    const before = v.read('Games/G03.md')
    const err = await continueOperation(v.vault, { confirmedLost: 1000, username: 'bia' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(OperationRefused)
    expect(err).toMatchObject({ code: 'exists', message: 'Já existe uma opção com esse nome nesta propriedade' })
    expect(v.read('Games/G03.md')).toBe(before)
    expect(fs.existsSync(pendingFile())).toBe(true)
    const s = await abandonOperation(v.vault, { username: 'bia' })
    expect(s.state).toBe('done')
    expect(fs.existsSync(pendingFile())).toBe(false)
    expect(props(v).status.options.map((o: { name: string }) => o.name)).toEqual(['todo', 'done', 'pending'])
  })
})

describe('Continuar renomear quando a queda veio logo depois da configuração', () => {
  // A configuração já tem o nome novo e a pendência ainda diz `configDone: false`: o nome é da própria
  // operação.
  const stop = async (key: string, option: string, to: string) => {
    const file = pendingFile()
    let saved = ''
    // A última gravação da pendência antes da configuração, com todas as notas tratadas.
    vaultwrightHooks.beforeCommit = () => { saved ||= fs.readFileSync(file, 'utf8') }
    await run(v, { kind: 'rename-option', key, option, to })
    expect(JSON.parse(saved)).toMatchObject({ configDone: false, configStarted: true })
    fs.writeFileSync(file, saved)
    forgetOpsState()
    agePending(root, 'v')
  }
  afterEach(() => {
    vaultwrightHooks.beforeCommit = () => {}
  })

  it.each([
    ['com cor e custom, na mesma posição', 'genre', 'fps', 'shooter'],
    ['com o nome novo em NFD', 'genre', 'rpg', NFD('ação 2')],
  ])('%s: a configuração não muda e a operação termina', async (_, key, option, to) => {
    await stop(key, option, to)
    const config = v.read('.vaultwright/properties.json')
    expect(props(v)[key].options.map((o: { name: string }) => o.name)).toContain(to.normalize('NFC'))
    expect((await previewContinue(v.vault))?.refusal).toBeUndefined()
    await continueOperation(v.vault, { confirmedLost: 0, username: 'ana' })
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('.vaultwright/properties.json')).toBe(config)
    expect(fs.existsSync(pendingFile())).toBe(false)
    // O registro da operação guarda a configuração de antes da queda: desfazer a traz de volta.
    await startUndo(v.vault, undoableOperation(v.vault, BASE)!.id, { username: 'ana' })
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(props(v)).toEqual(CONFIG.bases[BASE].properties)
  })

  it('com nota que falhou: o Continuar a faz e as outras ficam como estão', async () => {
    await stop('status', 'todo', 'pending')
    const config = v.read('.vaultwright/properties.json')
    v.write('Games/G06.md', note('status: todo\n'))
    await continueOperation(v.vault, { confirmedLost: 0, username: 'ana' })
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(['G01', 'G03', 'G04', 'G06'].map(n => fm(v, `Games/${n}.md`).status)).toEqual(['pending', 'pending', 'done', 'pending'])
    expect(v.read('.vaultwright/properties.json')).toBe(config)
  })

  it('sem options declaradas, o nome novo colorido à mão não é da operação: recusa', async () => {
    const cfg = JSON.parse(v.read('.vaultwright/properties.json'))
    cfg.properties.topics = { colors: { space: 'blue' } }
    v.write('.vaultwright/properties.json', JSON.stringify(cfg))
    v.write('Games/T1.md', note('topics:\n  - space\n  - ocean\n'))
    v.write('Games/T2.md', note('topics:\n  - ocean\n'))
    await crashAfter({ kind: 'rename-option', key: 'topics', option: 'ocean', to: 'sea' }, 'Games/T1')
    cfg.properties.topics.colors.sea = 'red'
    v.write('.vaultwright/properties.json', JSON.stringify(cfg))
    await expect(continueOperation(v.vault, { confirmedLost: 0, username: 'ana' })).rejects.toMatchObject({ code: 'exists' })
    expect(fm(v, 'Games/T2.md').topics).toEqual(['ocean'])
  })

  // Uma opção que só as notas usam nunca esteve na lista: a falta do nome velho nela não prova nada. Quem
  // prova é a marca `configStarted`, gravada na pendência logo antes da configuração.
  const declare = (name: string) => {
    const cfg = JSON.parse(v.read('.vaultwright/properties.json'))
    cfg.bases[BASE].properties.status.options.push({ name, color: 'blue' })
    v.write('.vaultwright/properties.json', `${JSON.stringify(cfg, null, 2)}\n`)
  }
  const optionNames = () => props(v).status.options.map((o: { name: string }) => o.name)
  const pendingJson = () => JSON.parse(fs.readFileSync(pendingFile(), 'utf8'))
  const refusesExists = async (untouched: string) => {
    const before = v.read(untouched)
    const config = v.read('.vaultwright/properties.json')
    expect((await previewContinue(v.vault))?.refusal).toEqual({ code: 'exists' })
    await expect(continueOperation(v.vault, { confirmedLost: 1000, username: 'ana' })).rejects.toMatchObject({ code: 'exists' })
    expect(v.read(untouched)).toBe(before)
    expect((await abandonOperation(v.vault, { username: 'ana' })).state).toBe('done')
    expect(v.read(untouched)).toBe(before)
    expect(v.read('.vaultwright/properties.json')).toBe(config)
  }

  it('opção não declarada, queda antes da marca: o nome novo é de outra pessoa, e recusa', async () => {
    await crashAfter({ kind: 'rename-option', key: 'status', option: 'doing', to: 'active' }, 'Games/G01')
    expect(pendingJson()).not.toHaveProperty('configStarted')
    declare('active')
    await refusesExists('Games/G02.md')
  })

  it('opção não declarada, queda depois da configuração: Continuar termina sem mudá-la', async () => {
    await stop('status', 'doing', 'active')
    const config = v.read('.vaultwright/properties.json')
    expect(optionNames()).toEqual(['todo', 'done', 'active'])
    expect((await previewContinue(v.vault))?.refusal).toBeUndefined()
    await continueOperation(v.vault, { confirmedLost: 0, username: 'ana' })
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('.vaultwright/properties.json')).toBe(config)
  })

  it('opção não declarada, queda entre a marca e a configuração: Continuar a grava', async () => {
    const config = v.read('.vaultwright/properties.json')
    await stop('status', 'doing', 'active')
    v.write('.vaultwright/properties.json', config)
    await continueOperation(v.vault, { confirmedLost: 0, username: 'ana' })
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(optionNames()).toEqual(['todo', 'done', 'active'])
  })

  // Não se distingue da configuração gravada pela operação: aceita, com a opção como a pessoa a deixou.
  it('nome novo declarado por outra pessoa entre a marca e a configuração: conta como da operação', async () => {
    const config = v.read('.vaultwright/properties.json')
    await stop('status', 'doing', 'active')
    v.write('.vaultwright/properties.json', config)
    declare('active')
    await continueOperation(v.vault, { confirmedLost: 0, username: 'ana' })
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(props(v).status.options.at(-1)).toEqual({ name: 'active', color: 'blue' })
    expect(optionNames()).toEqual(['todo', 'done', 'active'])
  })

  it('pendência sem a marca (gravada antes dela existir): recusa', async () => {
    await stop('status', 'todo', 'pending')
    const old = pendingJson()
    delete old.configStarted
    fs.writeFileSync(pendingFile(), JSON.stringify(old))
    v.write('Games/G06.md', note('status: todo\n'))
    await refusesExists('Games/G06.md')
  })

  it.each([['declarada', 'todo'], ['não declarada', 'doing']])(
    'nome novo criado durante a própria rodada (opção %s): a configuração falha, e a marca não fica', async (_, option) => {
      opHooks.afterNote = p => {
        if (p === 'Games/G01') declare('active')
      }
      const s = await run(v, { kind: 'rename-option', key: 'status', option, to: 'active' })
      opHooks.afterNote = () => {}
      expect(s.state).toBe('incomplete')
      expect(s.failures).toContainEqual({ path: '.vaultwright/properties.json', reason: 'option-exists' })
      expect(pendingJson()).not.toHaveProperty('configStarted')
      v.write('Games/G06.md', note(`status: ${option}\n`))
      await refusesExists('Games/G06.md')
    })

  it('a troca do .vaultwright vale e devolve EBUSY: a repetição reconhece o que gravou', async () => {
    const rename = fsp.rename.bind(fsp)
    let failed = false
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to)
      if (failed || !String(to).endsWith('properties.json')) return
      failed = true
      throw Object.assign(new Error('rede'), { code: 'EBUSY' })
    })
    const s = await run(v, { kind: 'rename-option', key: 'status', option: 'doing', to: 'active' })
    expect(failed).toBe(true)
    expect(s).toMatchObject({ state: 'done', failures: [] })
    expect(optionNames()).toEqual(['todo', 'done', 'active'])
  })

  it('Abandonar também marca antes da configuração, e uma queda depois dela não trava', async () => {
    await crashAfter({ kind: 'rename-option', key: 'status', option: 'doing', to: 'active' }, 'Games/G02')
    let saved = ''
    vaultwrightHooks.beforeCommit = () => { saved ||= fs.readFileSync(pendingFile(), 'utf8') }
    await abandonOperation(v.vault, { username: 'ana' })
    const config = v.read('.vaultwright/properties.json')
    expect(optionNames()).toEqual(['todo', 'done', 'active'])
    expect(JSON.parse(saved)).toMatchObject({ configDone: false, configStarted: true })
    fs.writeFileSync(pendingFile(), saved)
    forgetOpsState()
    agePending(root, 'v')
    expect((await previewContinue(v.vault))?.refusal).toBeUndefined()
    expect(await abandonOperation(v.vault, { username: 'ana' })).toMatchObject({ state: 'done', failures: [] })
    expect(v.read('.vaultwright/properties.json')).toBe(config)
  })
})
