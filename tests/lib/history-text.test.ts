import { describe, expect, it } from 'vitest'
import { getDict, translate } from '@/lib/i18n'
import { en } from '@/lib/i18n/en'
import { ptBR } from '@/lib/i18n/pt-BR'
import { CHANGE_CLIP, dayLabel, differingKeys, groupByDay, originText, pickVersion, summaryText, timeLabel } from '@/lib/history-text'
import type { VersionItem } from '@/lib/history-api'

const t = (k: string, vars?: Record<string, string | number>) => translate(getDict('pt-BR'), k, vars)
const item = (over: Partial<VersionItem> = {}): VersionItem => ({
  id: 1, at: 0, source: 'app', username: null, displayName: null, operationId: null, changes: [], ...over,
})
const summary = (over: Partial<VersionItem>, oldest = false) => summaryText(t, item(over), oldest)
const now = new Date(2026, 11, 23, 9, 0).getTime()

describe('datas', () => {
  it('hoje, ontem, dia do ano e outro ano, no fuso local', () => {
    expect(dayLabel(t, 'pt-BR', new Date(2026, 11, 23, 0, 0).getTime(), now)).toBe('Hoje')
    expect(dayLabel(t, 'pt-BR', new Date(2026, 11, 22, 23, 59).getTime(), now)).toBe('Ontem')
    expect(dayLabel(t, 'pt-BR', new Date(2026, 11, 12, 9).getTime(), now)).toBe('12 de dezembro')
    expect(dayLabel(t, 'pt-BR', new Date(2025, 11, 12, 9).getTime(), now)).toBe('12 de dezembro de 2025')
    expect(dayLabel(t, 'en', new Date(2026, 11, 12, 9).getTime(), now)).toBe('December 12')
    expect(timeLabel('pt-BR', new Date(2026, 11, 12, 9, 5).getTime())).toBe('09:05')
  })

  it('agrupa por dia, na ordem, sem juntar dias iguais de anos diferentes', () => {
    const at = (y: number, d: number, h: number) => ({ at: new Date(y, 11, d, h).getTime() })
    const items = [at(2026, 12, 10), at(2026, 12, 8), at(2026, 11, 8), at(2025, 11, 8)]
    expect(groupByDay(items).map(g => g.items.length)).toEqual([2, 1, 1])
  })
})

describe('origem', () => {
  it.each([
    [{ source: 'app', username: 'ana', displayName: 'Ana' }, 'Ana (@ana)'],
    [{ source: 'restore', username: 'ana', displayName: 'Ana' }, 'restauração · Ana (@ana)'],
    [{ source: 'app', username: 'ana' }, 'ana'],
    [{ source: 'app' }, 'pelo app'],
    [{ source: 'external' }, 'fora do app'],
    [{ source: 'operation', username: 'ana' }, 'operação em massa · ana'],
    [{ source: 'undo', username: 'ana' }, 'operação em massa desfeita · ana'],
    [{ source: 'restore', username: 'ana' }, 'restauração · ana'],
    [{ source: 'baseline' }, 'início do histórico'],
    [{ source: 'outra' as VersionItem['source'] }, 'outra origem'],
  ] as [Partial<VersionItem>, string][])('%o', (over, text) => {
    expect(originText(t, item(over))).toBe(text)
  })
})

describe('resumo', () => {
  const prop = (key: string, before: string | null, after: string | null) => ({ kind: 'property' as const, key, before, after })

  it('cada tipo de mudança', () => {
    expect(summary({ changes: [prop('Status', 'A', 'B')] }).text).toBe('Status: A → B')
    expect(summary({ changes: [prop('Status', null, 'B')] }).text).toBe('Status adicionada: B')
    expect(summary({ changes: [prop('Status', 'A', null)] }).text).toBe('Status removida')
    expect(summary({ changes: [prop('Status', '', 'B')] }).text).toBe('Status: Vazio → B')
    expect(summary({ changes: [prop('Status', 'x…', 'x…')] }).text).toBe('Status alterada')
    expect(summary({ changes: [{ kind: 'body' }] }).text).toBe('texto alterado')
    expect(summary({ changes: [{ kind: 'renamed', from: 'A/B' }] }).text).toBe('renomeada de A/B')
    expect(summary({ changes: [{ kind: 'deleted' }] }).text).toBe('nota apagada')
    expect(summary({ changes: [] }).text).toBe('sem mudança visível')
    expect(summary({ changes: [], damaged: true }).text).toBe('conteúdo danificado')
    expect(summary({ changes: [{ kind: 'novo' } as never] }).text).toBe('alterada')
  })

  it('"primeira versão guardada" só na mais antiga', () => {
    expect(summary({ changes: [{ kind: 'created' }] }, true).text).toBe('primeira versão guardada')
    expect(summary({ changes: [{ kind: 'created' }] }, false).text).toBe('a nota voltou')
  })

  it('a primeira mudança e quantas mais, somando as que a rota deixou de fora', () => {
    const s = summary({ changes: [{ kind: 'body' }, prop('a', '1', '2')], moreChanges: 3 })
    expect(s).toEqual({ text: 'texto alterado', more: 4, full: 'texto alterado; a: 1 → 2; e mais 3' })
  })

  it('nos dois dicionários, o rótulo curto do celular é o começo do inteiro', () => {
    for (const dict of [en, ptBR]) {
      expect(dict['history.restore'].startsWith(dict['history.confirmYes'])).toBe(true)
      expect(dict['history.recover'].startsWith(dict['history.recoverShort'])).toBe(true)
      expect(dict['history.dataviewOff']).not.toMatch(/antig|old/) // aparece também na metade atual
    }
  })

  it('corta valor e nome compridos, sem partir um caractere', () => {
    const { text, full } = summary({ changes: [prop('k', 'x'.repeat(200), '😀'.repeat(200))] })
    expect(text).toContain('x'.repeat(CHANGE_CLIP) + '…')
    expect(full).toBe(`k: ${'x'.repeat(200)} → ${'😀'.repeat(200)}`) // inteiro no `title`
    expect(text.length).toBeLessThan(CHANGE_CLIP * 3)
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
  })

  it('a operação diz o que fez e em quantas notas', () => {
    const op = (o: unknown, notes = 3) => summary({
      source: 'operation', changes: [prop('b', null, '1')],
      operation: { id: 'x', op: o as never, notes, undoable: false },
    }).text
    expect(op({ kind: 'rename', key: 'a', to: 'b' })).toBe('"a" renomeada para "b", em 3 notas')
    expect(op({ kind: 'delete-option', key: 'a', option: 'x' }, 1)).toBe('opção "x" de "a" excluída, em 1 nota')
    expect(op(null)).toBe('propriedades alteradas, em 3 notas')
    expect(op({ kind: 'constructor', key: 'a' })).toBe('propriedades alteradas, em 3 notas')
    expect(summary({ source: 'operation', changes: [prop('b', null, '1')] }).text).toBe('b adicionada: 1')
  })
})

describe('a versão escolhida ao abrir', () => {
  const list = (current: 'saved' | 'unsaved' | 'deleted', versions: VersionItem[]) => ({ current, versions, next: null })
  const v = (id: number, over: Partial<VersionItem> = {}) => item({ id, changes: [{ kind: 'body' }], ...over })
  it('a anterior à atual', () => {
    expect(pickVersion(list('saved', [v(3), v(2), v(1)]))).toBe(2)
    expect(pickVersion(list('unsaved', [v(3), v(2)]))).toBe(3)
    expect(pickVersion(list('saved', [v(3)]))).toBeNull()
    expect(pickVersion(list('unsaved', []))).toBeNull()
  })
  it('pula as que não têm o que mostrar', () => {
    expect(pickVersion(list('deleted', [v(3, { changes: [{ kind: 'deleted' }] }), v(2)]))).toBe(2)
    expect(pickVersion(list('saved', [v(3), v(2, { changes: [], damaged: true }), v(1)]))).toBe(1)
  })
})

describe('propriedades que diferem', () => {
  it('valor diferente, só num lado, e acento composto ou não', () => {
    const d = differingKeys([['a', '1'], ['b', '1'], ['Região', 'x']], [['a', '1'], ['b', '2'], ['c', '1'], ['Regia\u0303o', 'x']])
    expect([...d].sort()).toEqual(['b', 'c'])
  })
  it('sem marcas de um dos lados, nada se realça', () => {
    expect(differingKeys(null, [['a', '1']]).size).toBe(0)
    // A mesma chave nas duas formas Unicode numa nota só: conta a que mudou, em qualquer ordem.
    const both = (x: string, y: string): [string, string][] => [['Região', x], ['Regia\u0303o', y]]
    expect([...differingKeys(both('1', '2'), both('3', '2'))]).toEqual(['Região'])
    expect([...differingKeys(both('1', '2'), [['Região', '2']])]).toEqual(['Região'])
    expect(differingKeys(both('1', '2'), both('2', '1')).size).toBe(0)
  })
  it('chaves com nome de membro do Object', () => {
    expect([...differingKeys([['__proto__', '1']], [['constructor', '1']])].sort()).toEqual(['__proto__', 'constructor'])
  })
})
