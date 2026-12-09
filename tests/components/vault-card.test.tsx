// @vitest-environment jsdom
// O card da lista: a capa vem da rota de imagem, com cada segmento do caminho codificado.
import React from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'

vi.mock('@/components/i18n/I18nProvider', async () => {
  const { getDict, translate } = await import('@/lib/i18n')
  const dict = getDict('pt-BR')
  return {
    useI18n: () => ({
      t: (k: string, vars?: Record<string, string | number>) => translate(dict, k, vars),
      locale: 'pt-BR',
    }),
  }
})
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}))

import { VaultCard } from '@/components/vault-list/VaultCard'

afterEach(cleanup)

const base = { slug: 'my-vault', name: 'My Vault', description: 'd', pageCount: 1, folderCount: 1, lastBuilt: null }

describe('VaultCard', () => {
  it('codifica cada segmento do caminho da capa', () => {
    const { container } = render(<VaultCard {...base} coverImage="Imagens/capa #1 ação.png" />)
    const img = container.querySelector('img')
    expect(img?.getAttribute('src')).toBe('/vault-assets/my-vault/Imagens/capa%20%231%20a%C3%A7%C3%A3o.png')
  })

  it('codifica ? e % uma vez só', () => {
    const { container } = render(<VaultCard {...base} coverImage="Imagens/100% a?b.png" />)
    expect(container.querySelector('img')?.getAttribute('src')).toBe('/vault-assets/my-vault/Imagens/100%25%20a%3Fb.png')
  })

  it.each(['../../api/x.png', 'Imagens/../../x.png', './a.png'])(
    'capa com segmento de ponto (%s) não gera img',
    cover => {
      const { container } = render(<VaultCard {...base} coverImage={cover} />)
      expect(container.querySelector('img')).toBeNull()
    },
  )

  it('sem capa, não há img', () => {
    const { container } = render(<VaultCard {...base} coverImage={null} />)
    expect(container.querySelector('img')).toBeNull()
  })
})
