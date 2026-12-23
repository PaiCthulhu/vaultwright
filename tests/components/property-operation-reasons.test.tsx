// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))

import { I18nProvider } from '@/components/i18n/I18nProvider'
import { PropertyOperation, reasonText, type BaseOps } from '@/components/viewer/PropertyOperation'
import { FAILURE_MESSAGES, type OpFailure, type OpStatus } from '@/lib/property-ops'
import { en } from '@/lib/i18n/en'
import { ptBR } from '@/lib/i18n/pt-BR'
import { translate } from '@/lib/i18n'

afterEach(cleanup)

const tEn = (key: string, vars?: Record<string, string | number>) => translate(en, key, vars)

function opsWith(failures: OpFailure[]): BaseOps {
  const shown: OpStatus = {
    state: 'incomplete', id: 'op-1', base: 'Notes/My Base.base', op: { kind: 'delete', key: 'x' },
    done: 2, written: 1, total: 3, failures,
  }
  return {
    slug: 'my-vault', base: 'Notes/My Base.base', status: shown, shown, watchError: null,
    started: vi.fn(), refresh: vi.fn(), dismiss: vi.fn(), config: null,
    loadConfig: vi.fn(async () => null), changeConfig: vi.fn(async () => null),
    waiting: false, retry: () => ({ signal: new AbortController().signal, onWait: () => {} }),
  }
}

const items = (locale: string, failures: OpFailure[]) => {
  const { container } = render(
    <I18nProvider locale={locale}><PropertyOperation ops={opsWith(failures)} /></I18nProvider>,
  )
  return [...container.querySelectorAll('.vault-prop-op-failures li')].map(li => li.textContent)
}

describe('o motivo de falha na faixa', () => {
  it('cada código tem texto nos dois dicionários, e o pt-BR é o do script', () => {
    for (const code of Object.keys(FAILURE_MESSAGES) as (keyof typeof FAILURE_MESSAGES)[]) {
      const key = 'propertyOps.failure.' + code
      expect(en[key], code).toBeTruthy()
      expect(ptBR[key], code).toBe(FAILURE_MESSAGES[code])
      expect(reasonText(tEn, { reason: code }), code).toBe(en[key])
    }
  })

  it('a faixa mostra o motivo em inglês e em português', () => {
    const failures = [
      { path: 'Games/N1', reason: 'note-changed' },
      { path: 'Games/N2', reason: 'write-error', detail: 'EBUSY' },
    ]
    expect(items('en', failures)).toEqual([
      `Games/N1: ${en['propertyOps.failure.note-changed']}`,
      `Games/N2: ${en['propertyOps.failure.write-error']} (EBUSY)`,
    ])
    cleanup()
    expect(items('pt-BR', failures)).toEqual([
      'Games/N1: A nota mudou enquanto era gravada',
      'Games/N2: Erro ao gravar (EBUSY)',
    ])
  })

  it('o motivo de uma pendência antiga, em texto, aparece como está', () => {
    expect(items('en', [
      { path: 'Games/N1', reason: 'A nota mudou enquanto era gravada' },
      { path: 'Games/N2', reason: '__proto__' },
      { path: 'Games/N3', reason: 'Texto antigo', detail: 'EIO' },
    ])).toEqual([
      'Games/N1: A nota mudou enquanto era gravada',
      'Games/N2: __proto__',
      'Games/N3: Texto antigo (EIO)',
    ])
  })
})
