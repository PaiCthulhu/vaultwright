// @vitest-environment jsdom
// O admin em tela estreita (abaixo do `md`, o mesmo ponto de quebra da Topbar). O jsdom não mede
// layout: aqui se confere a classe. Cada regra do celular tem a do desktop com `md:`, igual à de
// antes, para o desktop não mudar.
import React from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup, screen, within, fireEvent } from '@testing-library/react'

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
vi.mock('next/navigation', () => ({ usePathname: () => '/admin' }))
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}))
vi.mock('@/components/shared/Topbar', () => ({ Topbar: () => null }))

import { AdminSidebar } from '@/components/admin/AdminSidebar'
import { AdminPageClient } from '@/components/admin/AdminPageClient'
import { VaultsPageClient } from '@/components/admin/VaultsPageClient'
import { VaultDetailPanel } from '@/components/admin/VaultDetailPanel'
import { UserDetailPanel } from '@/components/admin/UserDetailPanel'
import { BuildAllModal } from '@/components/admin/BuildAllModal'
import type { VaultConfig } from '@/types'
import type { VaultRow } from '@/lib/vault-admin'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const cls = (el: Element | null) => new Set((el?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean))
const all = (root: Element) => [root, ...root.querySelectorAll('*')]
const hasAll = (el: Element | null, keys: string[]) => {
  const c = cls(el)
  for (const k of keys) expect(c.has(k), k).toBe(true)
}

// Uma resposta de erro com um texto longo sem espaço, como um caminho na última linha do build.
const LONG = 'x'.repeat(90)
const failWith = (json: unknown) =>
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => json })))

const vaults = [
  { slug: 'my-vault', name: 'my-vault' },
  { slug: 'test-vault', name: 'test-vault' },
] as VaultConfig[]

describe('admin abaixo do md', () => {
  it('a barra lateral vira uma faixa no topo; no md volta à coluna de 200px', () => {
    const { container } = render(<AdminSidebar />)
    const aside = container.querySelector('aside')!
    const c = cls(aside)
    expect(c.has('w-[200px]')).toBe(false)
    hasAll(aside, ['w-full', 'flex-row', 'flex-wrap', 'items-center', 'border-b', 'py-2', 'px-2'])
    // O desktop de antes: w-[200px] flex-col border-r px-2 py-4 gap-1.
    hasAll(aside, ['md:w-[200px]', 'md:flex-col', 'md:flex-nowrap', 'md:items-stretch', 'md:border-b-0', 'md:border-r', 'md:py-4', 'gap-1'])
    // O rótulo da seção só aparece na coluna do desktop.
    const label = screen.getByText('Administração')
    expect(cls(label).has('hidden')).toBe(true)
    expect(cls(label).has('md:block')).toBe(true)
  })

  it('as duas páginas empilham a barra e o conteúdo; no md, lado a lado', () => {
    for (const page of [
      <AdminPageClient key="u" initialUsers={[]} vaults={vaults} currentUsername="admin" isAdmin />,
      <VaultsPageClient key="v" initialVaults={[]} currentUsername="admin" isAdmin />,
    ]) {
      const { container, unmount } = render(page)
      const row = container.querySelector('aside')!.parentElement!
      expect(cls(row).has('flex-col'), 'flex-col').toBe(true)
      expect(cls(row).has('md:flex-row'), 'md:flex-row').toBe(true)
      unmount()
    }
  })

  it('a barra de ferramentas dos vaults pode quebrar linha; no md, não', () => {
    const rows = [{ slug: 'my-vault', name: 'my-vault', path: 'vault' }] as VaultRow[]
    render(<VaultsPageClient initialVaults={rows} currentUsername="admin" isAdmin />)
    const toolbar = screen.getByRole('heading', { name: 'Vaults' }).parentElement!
    hasAll(toolbar, ['flex-wrap', 'md:flex-nowrap'])
    // Numa linha só, o botão de novo vault vai para a direita; no md, a margem volta a 0.
    hasAll(screen.getByRole('button', { name: '+ Novo vault' }), ['ml-auto', 'md:ml-0'])
  })

  it('o painel do vault tem uma coluna; no md, duas', () => {
    const { container } = render(<VaultDetailPanel vault={null} onClose={() => {}} onSaved={() => {}} />)
    const grid = container.querySelector('.grid')!
    expect(cls(grid).has('grid-cols-1')).toBe(true)
    expect(cls(grid).has('md:grid-cols-2')).toBe(true)
    // Nenhum item pede duas colunas fora do md: num grid de uma, abriria uma segunda coluna.
    for (const el of all(container)) {
      expect(cls(el).has('grid-cols-2')).toBe(false)
      expect(cls(el).has('col-span-2')).toBe(false)
    }
    expect(container.querySelectorAll('[class~="md:col-span-2"]').length).toBeGreaterThan(0)
    hasAll(grid, ['px-4', 'md:px-6'])
    hasAll(screen.getByRole('heading', { level: 3 }).parentElement, ['px-4', 'md:px-6'])
    const footer = screen.getByRole('button', { name: 'Salvar' }).parentElement!
    hasAll(footer, ['flex-wrap', 'md:flex-nowrap', 'px-4', 'md:px-6'])
  })

  it('o painel do usuário empilha as colunas e deixa a linha de acesso quebrar', () => {
    render(<UserDetailPanel user={null} vaults={vaults} onClose={() => {}} onSaved={() => {}} />)
    const column = screen.getByText('Acesso aos vaults').parentElement!
    const body = column.parentElement!
    hasAll(body, ['flex-col', 'gap-6', 'px-4', 'md:flex-row', 'md:gap-10', 'md:px-6'])
    for (const group of screen.getAllByRole('radiogroup')) {
      const line = group.parentElement!
      expect(cls(line).has('flex-wrap'), group.getAttribute('aria-label') ?? '').toBe(true)
      hasAll(line, ['md:flex-nowrap', 'gap-3'])
    }
    hasAll(screen.getByRole('heading', { level: 3 }).parentElement, ['px-4', 'md:px-6'])
    const footer = screen.getByRole('button', { name: 'Salvar' }).parentElement!
    hasAll(footer, ['flex-wrap', 'md:flex-nowrap', 'px-4', 'md:px-6'])
  })

  it('no painel do usuário, os campos e a linha de acesso usam a largura toda; no md, as larguras fixas', () => {
    const { container } = render(<UserDetailPanel user={null} vaults={vaults} onClose={() => {}} onSaved={() => {}} />)
    const inputs = [...container.querySelectorAll('input')]
    expect(inputs.length).toBe(3)
    for (const el of inputs) {
      expect(cls(el).has('w-[220px]'), 'w-[220px] fora do md').toBe(false)
      hasAll(el, ['w-full', 'md:w-[220px]'])
    }
    hasAll(screen.getByText(/Aparece antes do @username/), ['w-full', 'md:w-[220px]'])
    for (const group of screen.getAllByRole('radiogroup')) {
      const name = group.getAttribute('aria-label') ?? ''
      hasAll(group.previousElementSibling, ['w-full', 'md:w-[140px]'])
      hasAll(group, ['flex', 'w-full', 'md:inline-flex', 'md:w-auto'])
      for (const option of group.querySelectorAll('button')) {
        expect(cls(option).has('flex-1'), name).toBe(true)
        expect(cls(option).has('md:flex-none'), name).toBe(true)
      }
    }
  })

  it('o rodapé do build de todos quebra linha', () => {
    render(<BuildAllModal vaults={vaults} onClose={() => {}} onFinished={() => {}} />)
    const footer = within(document.body).getByRole('button', { name: 'Confirmar' }).parentElement!
    expect(cls(footer).has('flex-wrap')).toBe(true)
    expect(cls(footer).has('md:flex-nowrap')).toBe(true)
  })
})

// Um texto sem espaço (um caminho no detalhe do build) não quebra sozinho e abriria rolagem
// lateral no painel ou no modal. Abaixo do md ele quebra em qualquer ponto; no md, como antes.
describe('mensagens longas abaixo do md', () => {
  const WRAP = ['wrap-anywhere', 'md:wrap-normal']

  it('o erro do rodapé do painel do vault quebra', async () => {
    render(<VaultDetailPanel vault={null} onClose={() => {}} onSaved={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }))
    hasAll(await screen.findByText('Nome e caminho são obrigatórios'), WRAP)
  })

  it('o resultado do build no painel do vault quebra', async () => {
    failWith({ ok: false, error: LONG })
    const vault = { slug: 'my-vault', name: 'my-vault', path: 'vault' } as VaultRow
    render(<VaultDetailPanel vault={vault} onClose={() => {}} onSaved={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Regerar build' }))
    hasAll(await screen.findByText(`Falha no build: ${LONG}`), WRAP)
  })

  it('o erro do rodapé do painel do usuário quebra', async () => {
    failWith({ error: LONG })
    const { container } = render(<UserDetailPanel user={null} vaults={vaults} onClose={() => {}} onSaved={() => {}} />)
    // Inputs do painel, na ordem: usuário, nome de exibição, senha.
    const inputs = container.querySelectorAll('input')
    fireEvent.change(inputs[0], { target: { value: 'bia' } })
    fireEvent.change(inputs[2], { target: { value: 'segredo' } })
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }))
    hasAll(await screen.findByText(LONG), WRAP)
  })

  it('o detalhe do erro no build de todos quebra', async () => {
    failWith({ ok: false, error: LONG })
    render(<BuildAllModal vaults={vaults.slice(0, 1)} onClose={() => {}} onFinished={() => {}} />)
    fireEvent.click(within(document.body).getByRole('button', { name: 'Confirmar' }))
    hasAll(await screen.findByText(`my-vault: ${LONG}`), WRAP)
  })

  it('a confirmação do Excluir quebra linha, e a pergunta e o erro dela quebram', async () => {
    failWith({ error: LONG })
    const vault = { slug: LONG, name: 'my-vault', path: 'vault' } as VaultRow
    render(<VaultDetailPanel vault={vault} onClose={() => {}} onSaved={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /Excluir vault/ }))
    const dialog = screen.getByRole('alertdialog')
    hasAll(dialog, ['flex-wrap', 'md:flex-nowrap', 'min-w-0'])
    hasAll(within(dialog).getByText(new RegExp(`data/${LONG}`)), WRAP)
    fireEvent.click(within(dialog).getByRole('button', { name: /Excluir vault/ }))
    hasAll(await within(dialog).findByText(LONG), WRAP)
  })
})
