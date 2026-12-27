import { describe, it, expect, vi } from 'vitest'
import { propertyReasons } from '@/components/viewer/property-reasons'
import type { BaseOps } from '@/components/viewer/PropertyOperation'
import type { PageProperty } from '@/builder/types'
import type { BaseConfigState } from '@/lib/property-config'
import type { OpStatus } from '@/lib/property-ops'
import { ptBR } from '@/lib/i18n/pt-BR'
import { translate } from '@/lib/i18n'

const t = (key: string, vars?: Record<string, string>) => translate(ptBR, key, vars)
const BASE = 'Notes/My Base.base'
const ROW: PageProperty = { key: 'status', type: 'text', value: 'todo', html: 'todo', select: true }
const CONFIG = {
  version: 'v1', base: { order: [], properties: {} }, uses: {}, locks: {}, otherBase: {}, orphan: false, options: {},
} as unknown as BaseConfigState

function opsWith(config: BaseConfigState | null, status: OpStatus | null = null): BaseOps {
  return {
    slug: 'my-vault', base: BASE, status, shown: null, watchError: null, config,
    started: vi.fn(), refresh: vi.fn(), dismiss: vi.fn(),
    loadConfig: vi.fn(async () => null), changeConfig: vi.fn(async () => null),
    waiting: false, retry: () => ({ signal: new AbortController().signal, onWait: () => {} }),
  }
}

describe('propertyReasons', () => {
  it('sem trava nem operação, nenhum motivo', () => {
    expect(propertyReasons(ROW, opsWith(CONFIG), t)).toEqual({
      lockReason: null, opReason: null, renameReason: null, optionReason: null, retypeReason: null,
      visibilityReason: null, duplicateReason: null, optionConfigReason: null, relationReason: null,
    })
  })

  it('a chave protegida trava renomear e tipo, mas não as opções nem a cor delas', () => {
    const r = propertyReasons(ROW, opsWith({ ...CONFIG, locks: { status: 'protected' } }), t)
    expect(r.lockReason).toBe('Protegida nesta base')
    expect(r.renameReason).toBe('Protegida nesta base')
    expect(r.retypeReason).toBe('Protegida nesta base')
    // Sem `optionLocks` (servidor de antes), as opções seguem a trava da chave; com elas, valem as delas.
    expect(r.optionReason).toBe('Protegida nesta base')
    expect(propertyReasons(ROW, opsWith({ ...CONFIG, locks: { status: 'protected' }, optionLocks: {} }), t).optionReason).toBeNull()
    expect(r.optionConfigReason).toBeNull()
    expect(r.visibilityReason).toBeNull()
  })

  it('uma operação rodando no vault trava tudo; parada noutra base, só as operações', () => {
    const running: OpStatus = {
      state: 'running', base: 'Other.base', op: { kind: 'delete', key: 'x' }, done: 0, written: 0, total: 1, failures: [],
    }
    const r = propertyReasons(ROW, opsWith(CONFIG, running), t)
    expect(r.opReason).toBe('Há uma operação em andamento neste vault')
    expect(r.optionReason).toBe(r.opReason)
    expect(r.optionConfigReason).toBe('Há uma operação em andamento neste vault')
    expect(r.visibilityReason).toBe('Há uma operação em andamento neste vault')

    const elsewhere = propertyReasons(ROW, opsWith(CONFIG, { ...running, state: 'incomplete' }), t)
    expect(elsewhere.opReason).not.toBeNull()
    expect(elsewhere.optionConfigReason).toBeNull()
    const here = propertyReasons(ROW, opsWith(CONFIG, { ...running, state: 'incomplete', base: BASE }), t)
    expect(here.optionConfigReason).toBe('Esta base tem uma operação em andamento ou parada; conclua-a antes')
  })

  it('alvo e limite da relação: a trava protegida e a somente leitura valem; a do filtro, não', () => {
    const of = (over: object) => propertyReasons(ROW, opsWith({ ...CONFIG, ...over } as BaseConfigState), t).relationReason
    expect(of({ locks: { status: 'protected' } })).toBe('Protegida nesta base')
    expect(of({ locks: { status: 'readonly' } })).toBe('Somente leitura')
    expect(of({ locks: { status: 'filter' } })).toBeNull()
    // Chave do filtro e protegida: a trava que chega é a do filtro, e a proteção está na entrada.
    const base = { order: [], properties: { Status: { protected: true } } }
    expect(of({ locks: { status: 'filter' }, base })).toBe('Protegida nesta base')
    // Do filtro e somente leitura: quem diz a segunda é a linha.
    const locked = propertyReasons({ ...ROW, locked: 'readonly' }, opsWith({ ...CONFIG, locks: { status: 'filter' } } as BaseConfigState), t)
    expect(locked.relationReason).toBe('Somente leitura')
    expect(of({ orphan: true })).toBe('A configuração tem uma entrada de base órfã; religue-a antes')
  })

  it('sem a configuração carregada, só a operação conta', () => {
    const r = propertyReasons(ROW, opsWith(null), t)
    expect(r.lockReason).toBeNull()
    expect(r.optionReason).toBeNull()
    expect(r.optionConfigReason).toBeNull()
  })
})
