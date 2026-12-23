import matter from 'gray-matter'
import { describe, it, expect } from 'vitest'
import { planNote, type OpPlan } from '@/lib/property-ops'
import { readKeyBlock } from '@/lib/frontmatter-structure'
import { addsNothing, undoNote, type NoteUndo } from '@/lib/undo-note'

const BOM = String.fromCharCode(0xfeff)
const NFD = 'ação' // "ação" com o cedilha e o til decompostos
const b = (s: string): Buffer => Buffer.from(s, 'utf8')

// A nota como a operação de verdade a deixa.
function run(before: string, plan: OpPlan): string {
  const r = planNote(before, plan)
  if (r.kind !== 'write') throw new Error(`a operação não gravou: ${JSON.stringify(r)}`)
  return r.text
}

const undo = (before: string, after: string, current: string, plan: OpPlan): NoteUndo =>
  undoNote(b(before), b(after), b(current), plan)

function textOf(r: NoteUndo, kind: 'whole' | 'keys' = 'keys'): string {
  if (r.kind !== kind) throw new Error(`esperava ${kind}: ${JSON.stringify(r)}`)
  return r.bytes.toString('utf8')
}

function swap(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`não achei ${JSON.stringify(from)} em ${JSON.stringify(text)}`)
  return text.replace(from, () => to)
}

const EDITED = { kind: 'kept', reason: 'key-edited' }
const UNSAFE = { kind: 'kept', reason: 'unsafe' }
const UNREADABLE = { kind: 'kept', reason: 'unreadable' }

const NOTE = `---
title: Um
# sobre o estado
status: 'aberto' # nota

tags:
  - "um"
  - dois # par
nota: |
  linha 1

  linha 2
fim: 9
---
# Corpo

texto
`

interface Case {
  name: string
  plan: OpPlan
  /** [trecho em `after`, trecho com a própria chave editada] */
  own: [string, string]
  /** O que a chave editada dá: o motivo, ou [trecho no resultado do desfazer igual a `before`, trecho esperado]. */
  ownResult: 'kept' | [string, string]
}

const CASES: Case[] = [
  { name: 'criar', plan: { kind: 'create', key: 'novo', toType: 'text' }, own: ['novo:', 'novo: x'], ownResult: 'kept' },
  {
    name: 'renomear',
    plan: { kind: 'rename', key: 'status', to: 'Estado' },
    own: ["Estado: 'aberto'", 'Estado: fechado'],
    ownResult: ["status: 'aberto'", 'status: fechado'],
  },
  { name: 'duplicar', plan: { kind: 'duplicate', key: 'status', copy: 'status 2' }, own: ["status 2: 'aberto'", 'status 2: x'], ownResult: 'kept' },
  {
    name: 'trocar o formato',
    plan: { kind: 'retype', key: 'status', format: 'multi-select', toType: 'multitext' },
    own: ['  - "aberto"', '  - "aberto"\n  - "x"'],
    ownResult: 'kept',
  },
  { name: 'excluir', plan: { kind: 'delete', key: 'status' }, own: ['fim: 9', 'fim: 9\nstatus: outro'], ownResult: 'kept' },
  {
    name: 'renomear opção',
    plan: { kind: 'rename-option', key: 'tags', option: 'dois', to: 'três' },
    own: ['  - "três"', '  - "três"\n  - quatro'],
    ownResult: ['  - dois # par', '  - "dois"\n  - quatro'],
  },
  { name: 'excluir opção', plan: { kind: 'delete-option', key: 'tags', option: 'dois' }, own: ['  - "um"', '  - "um"\n  - x'], ownResult: 'kept' },
]

describe.each(CASES)('desfazer $name', ({ plan, own, ownResult }) => {
  const after = run(NOTE, plan)

  it('igual a como a operação deixou: voltam os bytes de antes', () => {
    expect(textOf(undo(NOTE, after, after, plan), 'whole')).toBe(NOTE)
  })

  it('corpo editado depois: a chave volta com o texto de antes, no lugar dela', () => {
    expect(textOf(undo(NOTE, after, swap(after, 'texto', 'texto novo'), plan))).toBe(swap(NOTE, 'texto', 'texto novo'))
  })

  it('outra chave editada: ela fica como está', () => {
    expect(textOf(undo(NOTE, after, swap(after, 'title: Um', 'title: "Dois" # meu'), plan))).toBe(
      swap(NOTE, 'title: Um', 'title: "Dois" # meu'),
    )
  })

  it('a própria chave editada', () => {
    const r = undo(NOTE, after, swap(after, ...own), plan)
    if (ownResult === 'kept') expect(r).toEqual(EDITED)
    else expect(textOf(r)).toBe(swap(NOTE, ...ownResult))
  })

  it('já desfeita, inteira ou só na chave', () => {
    expect(undo(NOTE, after, NOTE, plan)).toEqual({ kind: 'same' })
    expect(undo(NOTE, after, swap(NOTE, 'texto', 'texto novo'), plan)).toEqual({ kind: 'same' })
  })

  it.each([
    ['CRLF', (s: string) => s.replace(/\n/g, '\r\n')],
    ['BOM', (s: string) => BOM + s],
  ])('com %s os bytes voltam iguais', (_name, form) => {
    const before = form(NOTE)
    const done = run(before, plan)
    expect(textOf(undo(before, done, done + 'mais', plan))).toBe(before + 'mais')
  })

  it('o editor trocou a quebra de linha do arquivo: a chave volta com a quebra atual', () => {
    const crlf = (s: string) => s.replace(/\n/g, '\r\n')
    expect(textOf(undo(NOTE, after, crlf(after), plan))).toBe(crlf(NOTE))
  })

  it('ilegível, pesado demais ou fora de UTF-8 fica como está', () => {
    expect(undo(NOTE, after, swap(after, 'title: Um', 'title: "Um'), plan)).toEqual(UNREADABLE)
    expect(undo(NOTE, after, swap(after, 'title: Um', 'title: Um\ntitle: Dois'), plan)).toEqual(UNREADABLE)
    expect(undo(NOTE, after, swap(after, 'title: Um', `title: ${'x'.repeat(70_000)}`), plan)).toEqual(UNREADABLE)
    expect(undoNote(b(NOTE), b(after), Buffer.concat([b(after), Buffer.from([0xff])]), plan)).toEqual(UNREADABLE)
  })

  it('aliases que crescem sem fim não travam a comparação', () => {
    const bomb = ['a0: &a0 [x, x, x, x, x, x, x, x, x, x]']
    for (let i = 1; i <= 9; i++) bomb.push(`a${i}: &a${i} [${Array(10).fill(`*a${i - 1}`).join(', ')}]`)
    expect(undo(NOTE, after, swap(after, 'title: Um', bomb.join('\n')), plan)).toEqual(UNREADABLE)
    expect(undo(NOTE, after, swap(after, 'title: Um', 'title: &t [*t]'), plan)).toEqual(UNREADABLE)
  })
})

// Só gravam a nota de novo quando a própria chave mudou no meio. O renomear opção também, mas ele
// devolve o nome sem mexer no resto do valor.
const REWRITES_ONLY_IF_EDITED = new Set<OpPlan['kind']>(['retype', 'delete', 'delete-option'])
// Como o renomear opção escreve a lista de NOTE ao devolver só o nome.
const byName = (text: string, plan: OpPlan) => (plan.kind === 'rename-option' ? swap(text, '  - dois # par', '  - "dois"') : text)

describe.each(CASES.filter(({ plan }) => REWRITES_ONLY_IF_EDITED.has(plan.kind)))('`mixed` ao desfazer $name', ({ plan }) => {
  const after = run(NOTE, plan)
  const mixed = (current: string) => undoNote(b(NOTE), b(after), b(current), plan, true)

  it('a chave voltaria a um valor anterior ao digitado no meio: fica', () => {
    expect(mixed(after)).toEqual(EDITED)
    expect(mixed(after + 'mais')).toEqual(EDITED)
  })

  it('a chave já está como antes', () => {
    expect(mixed(NOTE)).toEqual({ kind: 'same' })
    expect(mixed(NOTE + 'mais')).toEqual({ kind: 'same' })
  })
})

describe.each(CASES.filter(({ plan }) => !REWRITES_ONLY_IF_EDITED.has(plan.kind)))('gravada duas vezes com uma edição no meio (`mixed`): $name', ({ plan }) => {
  const mixed = (before: string, after: string, current: string) => undoNote(b(before), b(after), b(current), plan, true)
  const after = run(NOTE, plan)

  it.each([
    ['corpo editado no meio', 'texto', 'texto novo'],
    ['outra chave editada no meio', 'title: Um', 'title: "Dois" # meu'],
  ])('%s: a edição fica, mesmo com a nota igual a como a operação deixou', (_name, from, to) => {
    const left = swap(after, from, to)
    expect(textOf(mixed(NOTE, left, left))).toBe(byName(swap(NOTE, from, to), plan))
    expect(textOf(mixed(NOTE, left, left + 'mais'))).toBe(byName(swap(NOTE, from, to), plan) + 'mais')
  })

  it('nunca volta inteira, e igual a antes continua sendo `same`', () => {
    expect(textOf(mixed(NOTE, after, after))).toBe(byName(NOTE, plan))
    expect(mixed(NOTE, after, NOTE)).toEqual({ kind: 'same' })
  })
})

describe('`mixed` com a própria opção editada no meio', () => {
  const list = (...items: string[]) => `---\nk:\n${items.map((i) => `  - ${i}\n`).join('')}---\n`

  // [caso, antes, editada no meio, depois de desfazer o renomear]
  it.each<[string, string, string, string | null]>([
    ['comentário', list('a', 'b'), list('a', 'b # importante'), list('"a"', 'b # importante')],
    ['ordem', list('a', 'b'), list('b', 'a'), list('b', '"a"')],
    ['item tirado, e a nota já tinha os dois nomes', list('a', 'q', 'b'), list('a', 'b'), null],
    ['lista que virou valor solto', list('a'), '---\nk: a\n---\n', '---\nk: "a"\n---\n'],
    ['item posto', list('a # c', 'x'), list('a', 'x', 'meu'), list('"a"', 'x', 'meu')],
  ])('%s: a edição fica', (_name, before, between, renamed) => {
    const rename: OpPlan = { kind: 'rename-option', key: 'k', option: 'a', to: 'q' }
    const left = run(between, rename)
    const r = undoNote(b(before), b(left), b(left), rename, true)
    if (renamed === null) expect(r).toEqual(EDITED)
    else expect(textOf(r)).toBe(renamed)

    const remove: OpPlan = { kind: 'delete-option', key: 'k', option: 'a' }
    const gone = run(between, remove)
    expect(undoNote(b(before), b(gone), b(gone), remove, true)).toEqual(EDITED)
    expect(undoNote(b(before), b(gone), b(before + 'x'), remove, true)).toEqual({ kind: 'same' })
  })
})

describe('nota que não é UTF-8 e não mudou', () => {
  it('volta inteira sem ler', () => {
    const before = Buffer.from([0xff, 1])
    const after = Buffer.from([0xff, 2])
    const plan: OpPlan = { kind: 'delete', key: 'k' }
    expect(undoNote(before, after, after, plan)).toEqual({ kind: 'whole', bytes: before })
    expect(undoNote(before, after, before, plan)).toEqual({ kind: 'same' })
    expect(undoNote(before, after, b('x'), plan)).toEqual(UNREADABLE)
  })
})

describe('ordem das chaves', () => {
  const plan: OpPlan = { kind: 'delete', key: 'b', order: ['d', 'c', 'a'] }
  const before = '---\na: 1\nb: 2\nc: 3\nd: 4\n---\nx\n'
  const after = run(before, plan)

  it('volta só na nota inteira; na editada, a chave entra depois da vizinha de antes', () => {
    expect(after).toBe('---\nd: 4\nc: 3\na: 1\n---\nx\n')
    expect(textOf(undo(before, after, after, plan), 'whole')).toBe(before)
    expect(textOf(undo(before, after, after + 'y', plan))).toBe('---\nd: 4\nc: 3\na: 1\nb: 2\n---\nx\ny')
  })
})

describe('excluir: onde a chave volta', () => {
  const plan: OpPlan = { kind: 'delete', key: 'b' }
  const back = (before: string, edit: (after: string) => string) => undo(before, run(before, plan), edit(run(before, plan)), plan)

  it('a vizinha de antes saiu: vale a anterior a ela, senão a seguinte', () => {
    expect(textOf(back('---\nz: 0\na: 1\nb: 2\nc: 3\n---\n', (t) => swap(t, 'a: 1\n', '')))).toBe('---\nz: 0\nb: 2\nc: 3\n---\n')
    expect(textOf(back('---\na: 1\nb: 2\nc: 3\n---\n', (t) => swap(t, 'a: 1\n', 'n: 0\n')))).toBe('---\nn: 0\nb: 2\nc: 3\n---\n')
  })

  it('a vizinha mudou só de caixa', () => {
    expect(textOf(back('---\na: 1\nb: 2\nc: 3\n---\n', (t) => swap(t, 'a: 1', 'A: 1')))).toBe('---\nA: 1\nb: 2\nc: 3\n---\n')
  })

  it.each([
    ['comentários de coluna 0 em volta', '---\n# topo\na: 1\n# de b\n\nb: 2 # x\n  # recuado\n# de c\nc: 3\n---\n'],
    ['primeira chave, com comentário em cima', '---\n# de b\nb: 2\n# de c\nc: 3\n---\n'],
    ['primeira chave, com comentário da seguinte', '---\nb: 2\n# de c\nc: 3\n---\n'],
    ['última chave, com comentário no fim', '---\na: 1\nb: 2\n# fim\n---\n'],
    ['única chave', '---\nb: 2\n---\n'],
    ['brancas em volta', '---\na: 1\n\nb: 2\n\nc: 3\n---\n'],
    ['valor em bloco que guarda as brancas do fim', '---\na: 1\nb: |+\n  x\n\n\nc: 3\n---\n'],
    ['depois de um valor em bloco que guarda as brancas', '---\na: |+\n  x\n\nb: 2\nc: 3\n---\n'],
    ['chaves que parecem número', '---\nz: 1\nb: 2\n"10": 3\n---\n'],
  ])('%s: volta igual', (_name, before) => {
    expect(textOf(back(before, (t) => t + 'mais'))).toBe(before + 'mais')
  })

  it('o comentário que estava em cima da chave mudou: na dúvida, fica', () => {
    expect(back('---\na: 1\n# de b\nb: 2\nc: 3\n---\n', (t) => swap(t, '# de b', '# outro'))).toEqual(UNSAFE)
  })

  it('o frontmatter inteiro saiu depois: volta com a chave', () => {
    expect(textOf(back('---\nb: 2\n---\ncorpo\n', () => 'corpo 2\n'))).toBe('---\nb: 2\n---\ncorpo 2\n')
  })

  it('a chave voltou com outra grafia', () => {
    expect(back('---\na: 1\nb: 2\n---\n', (t) => swap(t, 'a: 1', 'a: 1\nB: 2'))).toEqual(EDITED)
  })
})

describe('criar', () => {
  const plan: OpPlan = { kind: 'create', key: 'k', toType: 'text' }

  it('nota sem frontmatter: o bloco que a operação criou sai junto', () => {
    const after = run('corpo\n', plan)
    expect(textOf(undo('corpo\n', after, after + 'mais\n', plan))).toBe('corpo\nmais\n')
    expect(undo('corpo\n', after, 'corpo\nmais\n', plan)).toEqual({ kind: 'same' })
  })

  it('o bloco fica quando já tem outra coisa, ou quando o corpo viraria frontmatter', () => {
    const after = run('corpo\n', plan)
    expect(textOf(undo('corpo\n', after, swap(after, 'k:', 'x: 1\nk:'), plan))).toBe('---\nx: 1\n---\ncorpo\n')
    expect(textOf(undo('corpo\n', after, swap(after, 'k:', '# c\n\nz: 1\nk:'), plan))).toBe('---\n# c\n\nz: 1\n---\ncorpo\n')
    expect(textOf(undo('corpo\n', after, swap(after, 'corpo', '---\na: 1\n---'), plan))).toBe('---\n---\n---\na: 1\n---\n')
  })

  it('comentário novo em cima da chave criada: fica', () => {
    const before = '---\na: 1\n---\n'
    const after = run(before, plan)
    expect(undo(before, after, swap(after, 'k:', '# para que serve\nk:'), plan)).toEqual(EDITED)
  })

  it('a chave criada já foi apagada à mão', () => {
    const before = '---\na: 1\n---\n'
    expect(undo(before, run(before, plan), '---\na: 2\n---\n', plan)).toEqual({ kind: 'same' })
  })
})

describe('duplicar', () => {
  it('a operação repetiu um comentário junto com a cópia: fica, a não ser que volte inteira', () => {
    const plan: OpPlan = { kind: 'duplicate', key: 'k', copy: 'k2' }
    const before = '---\nk: |+\n  x\n\n# c\nz: 1\n---\n'
    const after = run(before, plan)
    expect(after.match(/# c/g)).toHaveLength(2)
    expect(undo(before, after, after + 'x', plan)).toEqual(UNSAFE)
    expect(textOf(undo(before, after, after, plan), 'whole')).toBe(before)
    expect(undo(before, after, before + 'x', plan)).toEqual({ kind: 'same' })
  })
})

describe('trocar o formato', () => {
  const plan: OpPlan = { kind: 'retype', key: 'k', format: 'multi-select', toType: 'multitext' }

  it('a chave apagada depois conta como editada', () => {
    const before = '---\na: 1\nk: 5\n---\n'
    expect(undo(before, run(before, plan), '---\na: 1\n---\n', plan)).toEqual(EDITED)
  })

  it('âncora posta depois na chave conta como edição', () => {
    const before = '---\na: 1\nk: 5\n---\n'
    const after = run(before, plan)
    expect(undo(before, after, swap(after, 'k:', 'k: &x'), plan)).toEqual(EDITED)
  })
})

describe('renomear chave', () => {
  const plan: OpPlan = { kind: 'rename', key: 'a', to: 'novo' }

  it('volta com o texto da chave de antes, aspas e espaços inclusive', () => {
    for (const line of ['"a": 1 # c', "'a'  : 1", '"\\u0061": 1']) {
      const before = `---\n${line}\nz: 1\n---\n`
      const after = run(before, plan)
      expect(textOf(undo(before, after, after + 'x', plan))).toBe(before + 'x')
    }
  })

  it('entrada com âncora usada por outra chave: só o nome muda', () => {
    const before = '---\na: &x [1]\nz: *x\n---\n'
    const after = run(before, plan)
    expect(textOf(undo(before, after, swap(after, '[1]', '[2]'), plan))).toBe('---\na: &x [2]\nz: *x\n---\n')
  })

  it('só a caixa ou a forma Unicode', () => {
    const before = `---\n${NFD}: 1\n---\n`
    const p: OpPlan = { kind: 'rename', key: 'ação', to: 'Ação' }
    const after = run(before, p)
    expect(textOf(undo(before, after, swap(after, ': 1', ': 2'), p))).toBe(`---\n${NFD}: 2\n---\n`)
    expect(undo(before, after, `---\n${NFD}: 3\n---\n`, p)).toEqual({ kind: 'same' })
  })

  it('o nome novo em outra grafia ainda é a chave', () => {
    const before = '---\na: 1\n---\n'
    expect(textOf(undo(before, run(before, plan), '---\n"NOVO": 2\n---\n', plan))).toBe('---\na: 2\n---\n')
  })

  it('as duas chaves presentes, ou nenhuma: fica', () => {
    const before = '---\na: 1\nz: 1\n---\n'
    const after = run(before, plan)
    expect(undo(before, after, swap(after, 'z: 1', 'A: 1'), plan)).toEqual(EDITED)
    expect(undo(before, after, '---\nz: 1\n---\n', plan)).toEqual(EDITED)
  })

  it('já com o nome antigo e outro valor', () => {
    const before = '---\na: 1\n---\n'
    expect(undo(before, run(before, plan), '---\na: 7\n---\n', plan)).toEqual({ kind: 'same' })
  })
})

describe('renomear opção', () => {
  const plan: OpPlan = { kind: 'rename-option', key: 'k', option: 'velho', to: 'novo' }
  const from = (before: string, current: string) => undo(before, run(before, plan), current, plan)
  const LIST = '---\nk:\n  - velho\n  - x\n---\n'

  it('valor solto com comentário novo: o comentário fica', () => {
    const before = '---\nk: velho\n---\n'
    expect(textOf(from(before, '---\nk: "novo"  # meu\n  # outro\n---\n'))).toBe('---\nk: "velho"  # meu\n  # outro\n---\n')
    expect(textOf(from(before, "---\nk: 'novo'\n---\n"))).toBe(before)
    expect(textOf(from(before, '---\nk:\n  novo\n---\n'))).toBe(before)
    expect(from(before, '---\nk:\n  novo # meu\n---\n')).toEqual(UNSAFE)
  })

  it('valor solto que virou lista, e lista que virou valor solto', () => {
    expect(textOf(from('---\nk: velho\n---\n', '---\nk:\n  - y\n  - novo # meu\n---\n'))).toBe('---\nk:\n  - y\n  - "velho" # meu\n---\n')
    expect(textOf(from(LIST, '---\nk: novo\n---\n'))).toBe('---\nk: "velho"\n---\n')
  })

  it('o antigo já está de volta na lista: não repete', () => {
    expect(textOf(from(LIST, '---\nk:\n  - "novo"\n  - x\n  - velho\n---\n'))).toBe('---\nk:\n  - x\n  - velho\n---\n')
    expect(textOf(from(LIST, '---\nk:\n  - novo\n  - y\n  - novo\n---\n'))).toBe('---\nk:\n  - "velho"\n  - y\n---\n')
    expect(from(LIST, '---\nk:\n  - novo # meu\n  - velho\n---\n')).toEqual(UNSAFE)
  })

  it('lista em flow: regravada em bloco, e recusada quando perderia um comentário', () => {
    expect(textOf(from(LIST, '---\nk: [novo, " y "]\n---\n'))).toBe('---\nk:\n  - "velho"\n  - " y "\n---\n')
    expect(from(LIST, '---\nk: [novo, y] # meu\n---\n')).toEqual(UNSAFE)
    expect(from(LIST, '---\nk: [novo, 3]\n---\n')).toEqual(UNSAFE)
  })

  it('o atual não tem o nome novo', () => {
    expect(from(LIST, '---\nk:\n  - y\n---\n')).toEqual(EDITED)
    expect(from(LIST, '---\nk:\n  - y\n  - velho\n---\n')).toEqual({ kind: 'same' })
    expect(from(LIST, '---\nz: 1\n---\n')).toEqual(EDITED)
  })

  it('a nota já tinha os dois nomes: não dá para saber qual é qual, fica', () => {
    const before = '---\nk:\n  - velho\n  - novo\n---\n'
    expect(from(before, '---\nk:\n  - novo\n  - y\n---\n')).toEqual(EDITED)
    expect(textOf(from(before, run(before, plan) + 'x'))).toBe(before + 'x')
  })

  it('o nome antigo volta na grafia que a nota tinha', () => {
    const p: OpPlan = { kind: 'rename-option', key: 'k', option: 'ação', to: 'novo' }
    const before = `---\nk:\n  - ${NFD}\n---\n`
    expect(textOf(undo(before, run(before, p), '---\nk:\n  - novo\n  - y\n---\n', p))).toBe(`---\nk:\n  - "${NFD}"\n  - y\n---\n`)
  })

  it('a volta não monta um embed de imagem com o que foi editado', () => {
    const p: OpPlan = { kind: 'rename-option', key: 'k', option: '![[a', to: 'novo' }
    const before = '---\nk:\n  - "![[a"\n---\n'
    expect(undo(before, run(before, p), '---\nk:\n  - novo\n  - ".png]]"\n---\n', p)).toEqual(UNSAFE)
  })
})

describe('renomear opção que não era texto', () => {
  const p = (option: string): OpPlan => ({ kind: 'rename-option', key: 'k', option, to: 'novo', fromType: 'text' })

  it.each([
    ['2024', '2024'],
    ['true', 'true'],
    ['2024-01-05', '2024-01-05'],
    ['0x10', '16'],
  ])('%s volta com o texto e o tipo de antes', (written, option) => {
    const list = `---\nk:\n  - x\n  - ${written} # c\n---\n`
    const now = swap(run(list, p(option)), '  - x\n', '  - y\n')
    expect(textOf(undo(list, run(list, p(option)), now, p(option)))).toBe(`---\nk:\n  - y\n  - ${written}\n---\n`)
    const solo = `---\nk: ${written}\n---\n`
    expect(textOf(undo(solo, run(solo, p(option)), '---\nk: novo # meu\n---\n', p(option)))).toBe(`---\nk: ${written} # meu\n---\n`)
  })

  it('sem o texto do item para reusar, fica', () => {
    const before = '---\nk: [2024, x]\n---\n'
    expect(undo(before, run(before, p('2024')), '---\nk:\n  - novo\n  - y\n---\n', p('2024'))).toEqual(UNSAFE)
    const list = '---\nk:\n  - 2024\n---\n'
    expect(undo(list, run(list, p('2024')), '---\nk: [novo, y]\n---\n', p('2024'))).toEqual(UNSAFE)
  })
})

// Como o painel de propriedades do Obsidian: o frontmatter inteiro escrito de novo a partir dos
// valores. A data ele guarda como estava; o `dump` a escreveria com a hora.
const redump = (text: string, edit: Record<string, unknown> = {}): string => {
  const { data, content } = matter(text, {})
  return matter.stringify(content, { ...data, ...edit }).replace(/T00:00:00\.000Z/g, '')
}

describe('frontmatter regravado inteiro com os mesmos valores', () => {
  const PLAIN = NOTE.replace(/ +# (nota|par)$/gm, '')

  it.each(CASES)('$name: a chave volta com o texto exato de antes', ({ plan }) => {
    const after = run(PLAIN, plan)
    const now = redump(after, { title: 'Dois' })
    expect(now).not.toContain('"um"')
    const r = textOf(undo(PLAIN, after, now, plan))
    const key = plan.kind.endsWith('option') ? 'tags' : 'status'
    if (plan.kind === 'retype' || plan.kind === 'delete' || plan.kind.endsWith('option')) {
      expect(readKeyBlock(r, key)).toBe(readKeyBlock(PLAIN, key))
    }
    expect(matter(r, {}).data).toEqual({ ...matter(PLAIN, {}).data, title: 'Dois' })
    expect(undo(PLAIN, after, r, plan)).toEqual({ kind: 'same' })
    // Desfeita e depois regravada: já está como antes.
    expect(undo(PLAIN, after, redump(PLAIN, { title: 'Dois' }), plan)).toEqual({ kind: 'same' })
  })

  const plan: OpPlan = { kind: 'retype', key: 'k', format: 'multi-select', toType: 'multitext' }
  const before = '---\nk: a\n---\n'
  const after = run(before, plan)

  it('NFC: a mesma lista em outra forma Unicode', () => {
    const nfd = `---\nk: ${NFD}\n---\n`
    expect(textOf(undo(nfd, run(nfd, plan), '---\nk: [ação]\n---\n', plan))).toBe(nfd)
  })

  it.each([
    ['comentário', 'k: [a] # meu'],
    ['comentário em linha própria', 'k:\n  # meu\n  - a'],
    ['comentário no cabeçalho de um bloco', 'k:\n  - |- # meu\n    a'],
    ['etiqueta', 'k: !!seq [a]'],
    ['âncora', 'k: &x [a]'],
    ['outro valor', 'k: [b]'],
    ['valor solto', 'k: a b'],
    ['a chave em outra caixa', 'K: [a]'],
  ])('%s é edição', (_name, line) => {
    expect(undo(before, after, `---\n${line}\n---\n`, plan)).toEqual(EDITED)
  })

  it('um `#` dentro de um texto não é comentário', () => {
    const hash = '---\nk: "a #1"\n---\n'
    expect(textOf(undo(hash, run(hash, plan), "---\nk: ['a #1']\n---\n", plan))).toBe(hash)
  })

  it('outro tipo, data que ganhou hora e inteiro que o número não guarda são edição', () => {
    const copy: OpPlan = { kind: 'duplicate', key: 'k', copy: 'c' }
    for (const [value, now] of [
      ['1', '"1"'],
      ['2024-01-05', '2024-01-05T00:00:00Z'],
      ['12345678901234567890', '12345678901234567891'],
    ]) {
      const solo = `---\nk: ${value}\n---\n`
      const left = run(solo, copy)
      expect(undo(solo, left, swap(left, `c: ${value}`, `c: ${now}`), copy), value).toEqual(EDITED)
    }
  })
})

describe('excluir: o comentário de cima da chave saiu', () => {
  it('sem comentário nenhum ali, a chave volta', () => {
    const plan: OpPlan = { kind: 'delete', key: 'b' }
    const before = '---\na: 1\n# de b\nb: 2\nc: 3\n---\n'
    expect(textOf(undo(before, run(before, plan), '---\na: 1\nc: 4\n---\n', plan))).toBe('---\na: 1\nb: 2\nc: 4\n---\n')
  })
})

describe('excluir: o comentário de cima da chave está em outro lugar', () => {
  const plan: OpPlan = { kind: 'delete', key: 'b' }
  const MIDDLE = '---\na: 1\n# de b\nb: 2\nc: 3\n---\n'
  const FIRST = '---\n# de b\nb: 2\nc: 3\n---\n'

  it.each([
    ['chave nova entre a vizinha e o comentário', MIDDLE, '---\na: 1\nnova: 9\n# de b\nc: 3\n---\n'],
    ['comentário levado para cima da vizinha', MIDDLE, '---\n# de b\nc: 3\na: 1\n---\n'],
    ['CRLF e espaço no fim do comentário', MIDDLE, '---\r\na: 1\r\nnova: 9\r\n# de b \r\nc: 3\r\n---\r\n'],
    ['era a primeira chave, e o comentário desceu', FIRST, '---\nc: 3\n# de b\nnova: 9\n---\n'],
    ['comentário recuado em cima da primeira chave', '---\n  # de b\nb: 2\nc: 3\n---\n', '---\n  # de b\nnova: 9\nc: 3\n---\n'],
    ['comentário recuado, com a chave nova por cima', '---\n  # de b\nb: 2\nc: 3\n---\n', '---\nnova: 9\n  # de b\nc: 3\n---\n'],
    ['só um dos dois comentários ficou', '---\na: 1\n# um\n# dois\nb: 2\nc: 3\n---\n', '---\na: 1\nc: 3\n# dois\n---\n'],
  ])('%s: fica', (_name, before, now) => {
    expect(undo(before, run(before, plan), now, plan)).toEqual(UNSAFE)
  })

  it('era a primeira chave, com uma chave nova em cima do comentário: volta logo abaixo dele', () => {
    expect(textOf(undo(FIRST, run(FIRST, plan), '---\nnova: 9\n# de b\nc: 3\n---\n', plan))).toBe(
      '---\nnova: 9\n# de b\nb: 2\nc: 3\n---\n',
    )
  })

  it('a regravação tirou todos os comentários: volta, também quando era a primeira', () => {
    for (const before of [MIDDLE + 'x\n', FIRST + 'x\n']) {
      const now = redump(run(before, plan), { c: 4 })
      expect(textOf(undo(before, run(before, plan), now, plan))).toBe(before.replace('# de b\n', '').replace('c: 3', 'c: 4'))
    }
  })
})

describe('chaves difíceis', () => {
  it.each([
    ['__proto__', '__proto__'],
    ['constructor', 'constructor'],
    [NFD, 'ação'],
    ['"com: dois"', 'com: dois'],
    ["'aspas'", 'aspas'],
    ['Caixa', 'caixa'],
  ])('%s', (written, key) => {
    const before = `---\na: 1\n${written}: 2\nz: 3\n---\n`
    for (const plan of [
      { kind: 'delete', key },
      { kind: 'rename', key, to: 'outro' },
      { kind: 'duplicate', key, copy: 'cópia' },
      { kind: 'retype', key, format: 'multi-select', toType: 'multitext' },
    ] as OpPlan[]) {
      const after = run(before, plan)
      expect(textOf(undo(before, after, after + 'x', plan)), plan.kind).toBe(before + 'x')
    }
  })
})

describe('fuzz', () => {
  it('corpo editado: a nota volta ou fica, e as outras chaves não mudam', () => {
    let seed = 7
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n
    const values = [' 1', '', ' "x" # c', ' |\n  l1\n\n  l2', ' |+\n  l1\n\n', '\n  - a\n  - b # c', ' [a, b]', "\n- a\n- 'b'", ' >-\n  a\n  b', ' a\n  # rec']
    const gaps = ['', '', '', '\n', '# c\n', '\n# c\n\n']
    let exact = 0
    const dumped = new Map<string, { back: number; kept: number }>()
    for (let n = 0; n < 1500; n++) {
      const eol = rnd(3) === 0 ? '\r\n' : '\n'
      const keys = ['a', 'k', '"m n"', 'z'].filter((k) => k === 'k' || rnd(4) > 0)
      if (rnd(2)) keys.reverse()
      const before = ('---\n' + keys.map((k) => gaps[rnd(gaps.length)] + k + ':' + values[rnd(values.length)] + '\n').join('') + gaps[rnd(gaps.length)] + '---\ncorpo\n').replace(/\n/g, eol)
      const plans: OpPlan[] = [
        { kind: 'create', key: 'novo', toType: 'multitext' },
        { kind: 'rename', key: 'k', to: 'K2' },
        { kind: 'duplicate', key: 'k', copy: 'k2' },
        { kind: 'retype', key: 'k', format: 'multi-select', toType: 'multitext' },
        { kind: 'delete', key: 'k' },
        { kind: 'rename-option', key: 'k', option: 'a', to: 'q' },
        { kind: 'delete-option', key: 'k', option: 'b' },
      ]
      const plan = plans[rnd(plans.length)]
      const r = planNote(before, plan)
      if (r.kind !== 'write') continue
      const out = undo(before, r.text, r.text + 'mais', plan)
      const where = `${plan.kind} em ${JSON.stringify(before)}`
      if (plan.kind === 'duplicate' && /\|\+[^#]*\n#/.test(before) && out.kind === 'kept') {
        expect(out, where).toEqual(UNSAFE)
        continue
      }
      expect(out.kind, where).toBe('keys')
      const text = textOf(out)
      // As brancas à volta de um `|+` podem não voltar todas; o resto é igual.
      const solid = (s: string) => s.split(/\r?\n/).filter((l) => l.trim() !== '')
      expect(solid(text), where).toEqual(solid(before + 'mais'))
      if (text === before + 'mais') exact++
      else expect(before, where).toContain('|+')
      expect(undoNote(b(before), b(r.text), b(text), plan), where).toEqual({ kind: 'same' })

      // A mesma nota com outra propriedade editada pelo painel do Obsidian.
      const again = undo(before, r.text, redump(r.text, { extra: 1 }), plan)
      const count = dumped.get(plan.kind) ?? { back: 0, kept: 0 }
      dumped.set(plan.kind, count)
      if (again.kind === 'kept') count.kept++
      else {
        count.back++
        const { extra, ...rest } = matter(textOf(again), {}).data
        expect(extra, where).toBe(1)
        const own = plan.kind === 'rename' || plan.kind === 'create' || plan.kind === 'duplicate' ? null : 'k'
        expect(Object.keys(rest).sort(), where).toEqual(Object.keys(matter(before, {}).data).sort())
        if (own !== null) expect(readKeyBlock(textOf(again), own)?.trimEnd(), where).toBe(readKeyBlock(before, own)!.replace(/\r\n/g, '\n').trimEnd())
      }
    }
    expect(exact).toBeGreaterThan(700)
    for (const [kind, { back, kept }] of dumped) expect(back, `${kind}: ${kept} ficam`).toBeGreaterThan(kept)
  })
})

describe('addsNothing: o que se grava só tem o que a nota já mostra', () => {
  const fm = (s: string) => b(`---\n${s}\n---\nCorpo.\n`)
  const retype: OpPlan = { kind: 'retype', key: 'k', format: 'multi-select' } as OpPlan

  it.each<[string, string, string, boolean]>([
    ['o mesmo item, em lista e solto', 'k:\n  - "2"', 'k: 2', true],
    ['os mesmos itens', 'k:\n  - a\n  - b', 'k: [a, b]', true],
    ['outro item', 'k:\n  - "2"', 'k: 3', false],
    ['vazia agora', 'k:', 'k: xyz', false],
    ['sem a chave agora', 'x: 1', 'k: 2', false],
    ['com um comentário a mais', 'k:\n  - "2"', 'k: 2 # dois', false],
    ['mapa', 'k:\n  a: 1', 'k:\n  a: 1', false],
    ['data sem hora', 'k: "2026-01-02"', 'k: 2026-01-02', true],
    ['data em lista de um item por linha', 'k:\n  - "2026-01-02"', 'k:\n  - 2026-01-02', true],
    ['data com segundos', 'k:\n  - "2026-01-02T10:30"', 'k: 2026-01-02T10:30:45', false],
    ['data com fração', 'k:\n  - "2026-01-02T10:30"', 'k: 2026-01-02T10:30:00.5', false],
    ['data com fuso', 'k:\n  - "2026-01-02T13:30"', 'k: 2026-01-02T10:30:00-03:00', false],
    ['meia-noite com hora escrita', 'k:\n  - "2026-01-02"', 'k: 2026-01-02T00:00:00', false],
    ['data com segundos em lista', 'k: ["2026-01-02T10:30"]', 'k: [2026-01-02T10:30:45]', false],
    ['texto com cara de data e hora', 'k:\n  - "2026-01-02T10:30:45"', 'k: "2026-01-02T10:30:45"', true],
    ['decimal', 'k:\n  - "7.5"', 'k: 7.5', true],
    ['decimal com zero no fim', 'k:\n  - "7.5"', 'k: 7.50', true],
    ['negativo', 'k:\n  - "-7"', 'k: -7', true],
    ['decimal além da precisão', 'k:\n  - "0.12345678901234568"', 'k: 0.12345678901234567890', false],
    ['decimal que se arredonda para inteiro', 'k:\n  - "1"', 'k: 1.00000000000000000001', false],
    ['expoente', 'k:\n  - "1000"', 'k: 1e3', false],
    ['sim ou não', 'k:\n  - "true"', 'k: true', true],
    ['inteiro que se arredonda', 'k: 12345678901234567890', 'k: 12345678901234567891', false],
  ])('trocar o formato: %s', (_, now, next, ok) => {
    expect(addsNothing(fm(now), fm(next), retype)).toBe(ok)
  })

  it('excluir e as opções trazem valor; criar, duplicar e renomear, não', () => {
    const say = (kind: string) => addsNothing(fm('k: 1'), fm('k: 1'), { ...retype, kind } as OpPlan)
    expect(['delete', 'rename-option', 'delete-option'].map(say)).toEqual([false, false, false])
    expect(['create', 'duplicate', 'rename'].map(say)).toEqual([true, true, true])
  })
})
