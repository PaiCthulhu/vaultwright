// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup, fireEvent } from '@testing-library/react'

vi.mock('@/components/i18n/I18nProvider', async () => {
  const { getDict, translate } = await import('@/lib/i18n')
  const dict = getDict('pt-BR')
  return {
    useI18n: () => ({
      t: (k: string, vars?: Record<string, string | number>) => translate(dict, k, vars),
    }),
  }
})

import { DataviewTable } from '@/components/viewer/DataviewTable'
import { DataviewList } from '@/components/viewer/DataviewList'

afterEach(cleanup)

const HTMLS = ['<a href="/vault/v/Tom">Tom &#x26; Jerry</a>', '<a href="/vault/v/Ana">Ana</a>']
const rows = HTMLS.map(h => [h])

function digitar(c: HTMLElement, v: string) {
  fireEvent.change(c.querySelector('input.dv-search')!, { target: { value: v } })
}

describe('filtro do Dataview por texto visível', () => {
  it('tabela: "&" acha Tom & Jerry', () => {
    const { container } = render(<DataviewTable columns={['A']} rows={rows} vault="v" />)
    digitar(container, '&')
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1)
  })
  it('tabela: "href" e "vault" não acham nada', () => {
    const { container } = render(<DataviewTable columns={['A']} rows={rows} vault="v" />)
    for (const q of ['href', 'vault']) {
      digitar(container, q)
      expect(container.querySelectorAll('tbody tr')).toHaveLength(0)
    }
  })
  it('lista: "&" acha o item', () => {
    const { container } = render(<DataviewList items={HTMLS} vault="v" />)
    digitar(container, '&')
    expect(container.querySelectorAll('li')).toHaveLength(1)
  })
  it('tabela: ">" em atributo não vira texto filtrável', () => {
    const r = [['<a href="/x" title="x > y">Tom</a>']]
    const { container } = render(<DataviewTable columns={['A']} rows={r} vault="v" />)
    digitar(container, 'y')
    expect(container.querySelectorAll('tbody tr')).toHaveLength(0)
    digitar(container, 'Tom')
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1)
  })
})
