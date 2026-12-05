// @vitest-environment jsdom
// O modal "Build all": o foco nunca cai no body. Abre no Cancelar; durante o build fica no
// diálogo (o botão Build sai da tela); ao terminar, vai ao Fechar; fechar o devolve a quem abriu.
import React from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup, screen, fireEvent, act } from '@testing-library/react'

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
vi.mock('next/navigation', () => ({ usePathname: () => '/admin/vaults' }))
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}))
vi.mock('@/components/shared/Topbar', () => ({ Topbar: () => null }))

import { VaultsPageClient } from '@/components/admin/VaultsPageClient'
import type { VaultRow } from '@/lib/vault-admin'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const rows = [
  { slug: 'my-vault', name: 'my-vault', path: 'vault-a', pageCount: 1, builtAt: null },
  { slug: 'test-vault', name: 'test-vault', path: 'vault-b', pageCount: 1, builtAt: null },
] as VaultRow[]

// Como no navegador: o clique foca o botão antes de agir.
const press = async (b: HTMLElement) => {
  b.focus()
  await act(async () => { fireEvent.click(b) })
}
const button = (name: string) => screen.getByRole('button', { name })
const dialog = () => screen.queryByRole('dialog')

// O rebuild de cada vault espera a vez do teste; a lista de vaults responde na hora.
function stubApi() {
  const pending: Array<() => void> = []
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url.endsWith('/rebuild')) {
      return new Promise(resolve => {
        pending.push(() => resolve({ ok: true, status: 200, json: async () => ({ ok: true, output: '' }) }))
      })
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ vaults: rows }) })
  }))
  return {
    async next() {
      await act(async () => { pending.shift()?.() })
    },
  }
}

describe('Build all: o foco', () => {
  it('abre no Cancelar; Cancelar devolve o foco ao "Gerar build de todos"', async () => {
    render(<VaultsPageClient initialVaults={rows} currentUsername="admin" isAdmin />)
    const opener = button('Gerar build de todos')
    await press(opener)
    expect(dialog()).not.toBeNull()
    expect(document.activeElement).toBe(button('Cancelar'))
    await press(button('Cancelar'))
    expect(dialog()).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('durante o build, no diálogo; ao terminar, no Fechar; Fechar devolve ao "Gerar build de todos"', async () => {
    const api = stubApi()
    render(<VaultsPageClient initialVaults={rows} currentUsername="admin" isAdmin />)
    const opener = button('Gerar build de todos')
    await press(opener)
    await press(button('Confirmar'))
    expect(document.activeElement).toBe(dialog())
    await api.next()
    expect(document.activeElement).toBe(dialog())
    await api.next()
    expect(document.activeElement).toBe(button('Fechar'))
    await press(button('Fechar'))
    expect(dialog()).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('o ✕ do topo, depois do build, também devolve o foco', async () => {
    const api = stubApi()
    render(<VaultsPageClient initialVaults={rows} currentUsername="admin" isAdmin />)
    const opener = button('Gerar build de todos')
    await press(opener)
    await press(button('Confirmar'))
    await api.next()
    await api.next()
    await press(screen.getByRole('button', { name: '✕' }))
    expect(dialog()).toBeNull()
    expect(document.activeElement).toBe(opener)
  })
})
