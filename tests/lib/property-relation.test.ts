import { describe, it, expect } from 'vitest'
import type { RelationEntry } from '../../builder/types'
import { menuEntries } from '../../lib/property-edit'
import { IMAGE_PATH_RE } from '../../builder/plugins/properties'
import {
  IMAGE_EXT, MAX_NEW_NOTES, candidateOf, choiceKey, isValidNoteName, relationCreate, relationCreates, relationEnterPick,
  relationExclude, relationOutside, removeHints, resumeDraft, type CreateChoice, type RelationDraft,
} from '../../lib/property-relation'
import { MAX_CREATE } from '../../lib/note-create'

const rel: RelationEntry = {
  candidates: [
    { link: '[[Alpha]]', label: 'Alpha', path: 'Games/Alpha' },
    { link: '[[Games/Sub/Delta]]', label: 'Delta', path: 'Games/Sub/Delta' },
    { link: '[[Ação]]', label: 'Ação', path: 'Games/Ação' },
  ],
  resolved: { '[[alpha|A]]': 'Games/Alpha' },
}

describe('candidateOf', () => {
  it('usa resolved, depois o link do candidato, senão null', () => {
    expect(candidateOf('[[alpha|A]]', rel)).toBe('Games/Alpha')
    expect(candidateOf(' [[Alpha]] ', rel)).toBe('Games/Alpha')
    expect(candidateOf('[[Fora]]', rel)).toBeNull()
  })
  it('__proto__ e constructor são chaves comuns', () => {
    expect(candidateOf('constructor', rel)).toBeNull()
    expect(candidateOf('__proto__', rel)).toBeNull()
  })
})

describe('isValidNoteName', () => {
  it.each([
    'a[b', 'a]b', 'a|b', 'a#b', 'a^b', 'a/b', 'a\\b', 'a<b', 'a:b', 'a"b', 'a?b', 'a*b',
    'a\u0001b', 'a\u2028b', '.a', 'a.', 'ç'.repeat(101), 'foto.png', '',
  ])('recusa %j', name => {
    expect(isValidNoteName(name)).toBe(false)
  })
  it('aceita nomes comuns', () => {
    expect(isValidNoteName('Nova nota')).toBe(true)
    expect(isValidNoteName('Ação 2')).toBe(true)
    expect(isValidNoteName('ç'.repeat(100))).toBe(true)
  })
})

describe('relationCreate', () => {
  it('recusa o que já existe como nota ou como item, sem caixa', () => {
    expect(relationCreate('alpha', rel, [])).toBeNull()
    expect(relationCreate('games/sub/delta', rel, [])).toBeNull()
    expect(relationCreate('delta', rel, [])).toBeNull()
    expect(relationCreate('Nova', rel, ['[[nova]]'])).toBeNull()
  })
  it('cria [[nome]] aparado, com ou sem índice', () => {
    expect(relationCreate('Nova', rel, [])).toBe('[[Nova]]')
    expect(relationCreate('  Nova ', null, [])).toBe('[[Nova]]')
  })
  it('recusa nome inválido', () => {
    expect(relationCreate('a|b', rel, [])).toBeNull()
  })
  it('grava o nome em NFC e compara em NFC', () => {
    const nfd = 'Ação' // "Ação" decomposto
    expect(relationCreate(`Nova ${nfd}`, null, [])).toBe('[[Nova Ação]]')
    expect(relationCreate(nfd, rel, [])).toBeNull() // o candidato Games/Ação está em NFC
    expect(relationCreate(`${nfd} Nova`, null, ['[[Ação Nova|X]]'])).toBeNull()
  })
})

describe('relationCreates', () => {
  const place = (folder: string, ask: string[] = []) => ({ folder, fill: [], ask })
  const at = (...places: ReturnType<typeof place>[]): RelationEntry => ({ ...rel, outside: [], places })

  it('um lugar: uma escolha, sem nome de pasta', () => {
    expect(relationCreates(' Nova ', at(place('Games', ['Tipo'])), []))
      .toEqual([{ item: '[[Nova]]', name: 'Nova', folder: 'Games', folderLabel: null, ask: ['Tipo'] }])
  })
  it('mais de um: o último segmento, e o caminho inteiro quando dois se repetem, sem caixa', () => {
    const labels = relationCreates('Nova', at(place('A/Cidades'), place('B/cidades'), place('B/Reinos'), place('/')), [])
      .map(c => c.folderLabel)
    expect(labels).toEqual(['A/Cidades', 'B/cidades', 'Reinos', '/'])
  })
  it('sem índice, sem lugares, com motivo, nome inválido ou já usado: nada', () => {
    expect(relationCreates('Nova', null, [])).toEqual([])
    expect(relationCreates('Nova', rel, [])).toEqual([])
    expect(relationCreates('Nova', { ...at(place('Games')), problem: 'no-place' }, [])).toEqual([])
    expect(relationCreates('a|b', at(place('Games')), [])).toEqual([])
    expect(relationCreates('CON', at(place('Games')), [])).toEqual([])
    expect(relationCreates('alpha', at(place('Games')), [])).toEqual([])
    expect(relationCreates('Nova', at(place('Games')), ['[[nova]]'])).toEqual([])
  })
  it('a chave da escolha separa os lugares do mesmo nome', () => {
    const [a, b] = relationCreates('Nova', at(place('A'), place('B')), [])
    expect(choiceKey(a)).not.toBe(choiceKey(b))
  })
  it('o teto da tela é o do servidor', () => {
    expect(MAX_NEW_NOTES).toBe(MAX_CREATE)
  })
})

describe('relationOutside', () => {
  const lost = { link: '[[Ação Nova]]', label: 'Ação Nova', path: 'Games/Ação Nova', ask: ['Tipo'] }
  const twin = { link: '[[Other/Ação Nova]]', label: 'Other/Ação Nova', path: 'Other/Ação Nova', ask: ['Tipo'] }
  const out: RelationEntry = { ...rel, outside: [lost, twin], places: [{ folder: 'Games', fill: [], ask: ['Tipo'] }] }
  it('acha pelo nome do arquivo, em NFC sem caixa, e toma o lugar do Criar', () => {
    expect(relationOutside('ação nova', out, [])).toEqual(lost)
    expect(relationOutside('ação', out, [])).toBeNull()
    expect(relationOutside('ação nova', null, [])).toBeNull()
    expect(relationCreates('ação nova', out, [])).toEqual([])
    expect(relationCreate('ação nova', out, [])).toBeNull()
  })
  it('a já citada, pelo nome ou pelo caminho, não volta', () => {
    expect(relationOutside('Ação Nova', out, ['[[Ação Nova]]'])).toEqual(twin)
    expect(relationOutside('Ação Nova', out, ['[[games/ação nova|X]]', '[[Other/Ação Nova]]'])).toBeNull()
  })
  it('Enter a escolhe; já citada, só limpa', () => {
    const one = { ...out, outside: [twin] }
    expect(relationEnterPick([], 'ação nova', [], one)).toEqual({ value: '[[Other/Ação Nova]]' })
    expect(relationEnterPick([], 'ação nova', ['[[Other/Ação Nova]]'], one)).toEqual({ chosen: true })
  })
})

describe('resumeDraft', () => {
  const nova: CreateChoice = { item: '[[Nova]]', name: 'Nova', folder: 'Games', folderLabel: null, ask: [] }
  const draft: RelationDraft = { from: ['[[A]]', '[[B]]'], items: ['[[B]]', '[[Nova]]'], creates: [nova], text: '' }
  it('com o disco igual, volta como estava', () => {
    expect(resumeDraft(draft, ['[[A]]', '[[B]]'], false)).toEqual({ items: draft.items, creates: [nova] })
  })
  it('com o disco mudado, junta: o que a pessoa tirou sai, o que ela pôs entra', () => {
    expect(resumeDraft(draft, ['[[A]]', '[[B]]', '[[C]]'], false))
      .toEqual({ items: ['[[B]]', '[[C]]', '[[Nova]]'], creates: [nova] })
  })
  it('a nota que o disco já cita (a resposta se perdeu) não nasce outra vez', () => {
    expect(resumeDraft(draft, ['[[B]]', '[[Nova]]'], false)).toEqual({ items: ['[[B]]', '[[Nova]]'], creates: [] })
    expect(resumeDraft(draft, ['[[B]]', '[[Games/Nova]]'], false)).toEqual({ items: ['[[B]]', '[[Games/Nova]]'], creates: [] })
  })
  it('com limite, o disco mudado vence: a escolha sai', () => {
    const one = { ...draft, from: ['[[A]]'], items: ['[[Nova]]'] }
    expect(resumeDraft(one, ['[[C]]'], true)).toEqual({ items: ['[[C]]'], creates: [] })
    expect(resumeDraft(one, ['[[A]]'], true)).toEqual({ items: ['[[Nova]]'], creates: [nova] })
  })
})

describe('relationExclude', () => {
  it('lista os links dos candidatos já citados, por qualquer grafia', () => {
    expect(relationExclude(rel, ['[[alpha|A]]', '[[Games/Sub/Delta]]', '[[Fora]]']))
      .toEqual(['[[Alpha]]', '[[Games/Sub/Delta]]'])
    expect(relationExclude(null, ['[[Alpha]]'])).toEqual([])
  })
})

describe('relationEnterPick', () => {
  const entries = menuEntries(rel.candidates.map(c => c.link))
  it('candidato já citado por outra grafia não entra', () => {
    expect(relationEnterPick(entries, 'Alpha', ['[[alpha|A]]'], rel)).toEqual({ chosen: true })
  })
  it('acha o candidato sem acento nem caixa', () => {
    expect(relationEnterPick(entries, 'acao', [], rel)).toEqual({ value: '[[Ação]]' })
  })
  it('texto novo vira [[texto]]; inválido não entra', () => {
    expect(relationEnterPick(entries, 'Nova', [], rel)).toEqual({ value: '[[Nova]]' })
    expect(relationEnterPick(entries, 'a#b', [], rel)).toBeNull()
  })
  it('nome de nota já escolhida (item cru) conta como escolhido', () => {
    expect(relationEnterPick(entries, 'nova', ['[[Nova]]'], rel)).toEqual({ chosen: true })
  })
  it('escolhido que só difere no acento: o texto que ainda se pode criar fica', () => {
    expect(relationEnterPick(entries, 'São', ['[[Sao]]'], rel)).toBeNull()
    expect(relationEnterPick(entries, 'são', ['[[X|São]]'], rel)).toEqual({ chosen: true })
  })
  it('o alvo do item escolhido compara em NFC com o texto digitado', () => {
    expect(relationEnterPick(entries, 'ação nova', ['[[Ação Nova|X]]'], rel)).toEqual({ chosen: true })
  })
})

describe('IMAGE_EXT × IMAGE_PATH_RE', () => {
  it('as duas regras de imagem concordam', () => {
    const names = ['a.png', 'a.PNG', 'a.jpg', 'a.jpeg', 'a.gif', 'a.webp', 'a.svg', 'a.avif',
      'a.bmp', 'a.tiff', 'a.md', 'a.png.txt', 'png']
    for (const n of names) expect(IMAGE_EXT.test(n), n).toBe(IMAGE_PATH_RE.test(n))
  })
})

describe('removeHints', () => {
  const hintOf = (i: string) => (i === '[[Alpha]]' ? 'Games/Alpha' : i === '[[Games/Alpha|Alpha]]' ? 'Games/Alpha' : i)
  it('null para nome único; dica para repetido', () => {
    const out = removeHints(['[[Alpha]]', '[[Games/Alpha|Alpha]]', 'RPG'], i => (i === '[[Alpha]]' ? 'Games/Alpha' : 'Other/Alpha'))
    expect(out).toEqual(['Games/Alpha', 'Other/Alpha', null])
  })
  it('dicas iguais caem no item cru', () => {
    expect(removeHints(['[[Alpha]]', '[[Games/Alpha|Alpha]]', 'RPG'], hintOf))
      .toEqual(['[[Alpha]]', '[[Games/Alpha|Alpha]]', null])
  })
})

describe('isValidNoteName × safePagePath', () => {
  // A regra do nome é mais estrita que a do caminho: todo nome aceito é um caminho seguro.
  it('nome aceito nunca é caminho que o safePagePath recusa', async () => {
    const { safePagePath } = await import('../../lib/pending-page')
    const sample = ['Nova nota', 'Ação 2', 'a<b', 'a>b', 'a:b', 'a"b', 'a|b', 'a?b', 'a*b', 'a\\b',
      'a\u0000b', 'a\u001fb', '.a', 'a.', 'a b', 'x'.repeat(255), '_comments', 'a/b', '..']
    for (const s of sample) if (isValidNoteName(s)) expect(safePagePath(s)).toBe(true)
  })
})
