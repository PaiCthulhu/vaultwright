// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }))
vi.mock('@/components/i18n/I18nProvider', async () => {
  const { getDict, translate } = await import('@/lib/i18n')
  const dict = getDict('pt-BR')
  return {
    useI18n: () => ({
      t: (k: string, vars?: Record<string, string | number>) => translate(dict, k, vars),
    }),
  }
})

import { ContentPanel } from '@/components/viewer/ContentPanel'
import type { HtmlSegment } from '@/lib/parse-html-segments'

const SEGMENTS = [{ type: 'html', html: '<p>texto</p>' } as HtmlSegment]

describe('ContentPanel: layout', () => {
  afterEach(() => cleanup())

  // Um elemento com `position: absolute` sem ancestral posicionado dentro do painel (o texto só
  // para leitor de tela do fim das propriedades, por exemplo) tinha a página como bloco de
  // contenção: escapava do recorte do painel, esticava o documento e criava uma segunda rolagem.
  // O contêiner que rola é o bloco de contenção de tudo o que o painel desenha.
  it('o contêiner que rola é posicionado, para conter os elementos absolutos do painel', () => {
    const { container } = render(
      <ContentPanel segments={SEGMENTS} css="" articleClass="vault-article" slug="v" pagePath="Nota" />,
    )
    const scroller = container.firstElementChild as HTMLElement
    expect(scroller.classList.contains('overflow-y-auto')).toBe(true)
    expect(scroller.classList.contains('relative')).toBe(true)
  })
})
