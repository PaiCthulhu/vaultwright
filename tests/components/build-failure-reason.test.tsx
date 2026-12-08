// @vitest-environment jsdom
// O motivo de um build que falhou, no admin, nos dois idiomas: a linha de resumo do CLI começa com
// um prefixo em português, e o admin mostra o motivo com um rótulo seu, traduzido. Sem a linha de
// resumo (um builder antigo), mostra a última linha não vazia, como antes.
import React from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup, screen, fireEvent, act } from '@testing-library/react'

const i18n = vi.hoisted(() => ({ locale: 'pt-BR' }))

vi.mock('@/components/i18n/I18nProvider', async () => {
  const { getDict, translate } = await import('@/lib/i18n')
  return {
    useI18n: () => ({
      t: (k: string, vars?: Record<string, string | number>) => translate(getDict(i18n.locale), k, vars),
      locale: i18n.locale,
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

import { getDict, translate } from '@/lib/i18n'
import { VaultsPageClient } from '@/components/admin/VaultsPageClient'
import { VaultDetailPanel } from '@/components/admin/VaultDetailPanel'
import type { VaultRow } from '@/lib/vault-admin'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  i18n.locale = 'pt-BR'
})

const NL = String.fromCharCode(10)
const vault = { slug: 'test-vault', name: 'Test Vault', path: 'vault-b', pageCount: 1, builtAt: null } as VaultRow
const label = (key: string) => translate(getDict(i18n.locale), key)

// O que o CLI escreve quando o build falha: o erro inteiro e, por último, a linha de resumo.
const WITH_SUMMARY = [
  "Build falhou: Error: EBUSY: resource busy or locked, open 'Notes/My Note.md'",
  '    at open (node:fs:1:1) {',
  "  code: 'EBUSY'",
  '}',
  "Build falhou: EBUSY: resource busy or locked, open 'Notes/My Note.md'",
  '',
].join(NL)
// Um builder antigo, sem a linha de resumo.
const WITHOUT_SUMMARY = ['Error: something else', '    at x (a.ts:1:1)', 'último motivo', '', ''].join(NL)

function stubRebuild(output: string) {
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url.endsWith('/rebuild')) {
      return Promise.resolve({ ok: false, status: 500, json: async () => ({ ok: false, output }) })
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ vaults: [vault] }) })
  }))
}

const click = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })) })
}

async function buildAllDetail(): Promise<string | null> {
  render(<VaultsPageClient initialVaults={[vault]} currentUsername="admin" isAdmin />)
  await click(label('admin.vaults.buildAll'))
  await click(label('admin.buildAll.confirm'))
  const items = screen.getByRole('dialog').querySelectorAll('li.admin-error-text')
  return items.length ? items[0].textContent : null
}

async function panelMessage(): Promise<string | null> {
  render(<VaultDetailPanel vault={vault} onClose={() => {}} onSaved={() => {}} />)
  await click(label('admin.vaultDetail.rebuild'))
  return document.querySelector('p.admin-error-text')?.textContent ?? null
}

describe('Build all: o motivo da falha', () => {
  it('em inglês, com a linha de resumo: o rótulo em inglês e o motivo como vem', async () => {
    i18n.locale = 'en'
    stubRebuild(WITH_SUMMARY)
    expect(await buildAllDetail()).toBe("Test Vault: Build failed: EBUSY: resource busy or locked, open 'Notes/My Note.md'")
  })

  it('em português, com a linha de resumo: o rótulo em português', async () => {
    stubRebuild(WITH_SUMMARY)
    expect(await buildAllDetail()).toBe("Test Vault: Falha no build: EBUSY: resource busy or locked, open 'Notes/My Note.md'")
  })

  it.each(['en', 'pt-BR'])('sem a linha de resumo (%s): a última linha não vazia, como antes', async (locale) => {
    i18n.locale = locale
    stubRebuild(WITHOUT_SUMMARY)
    expect(await buildAllDetail()).toBe('Test Vault: último motivo')
  })
})

describe('Painel do vault: o motivo do rebuild que falhou', () => {
  it('em inglês, com a linha de resumo: o motivo sem o prefixo do CLI', async () => {
    i18n.locale = 'en'
    stubRebuild(WITH_SUMMARY)
    expect(await panelMessage()).toBe("Build failed: EBUSY: resource busy or locked, open 'Notes/My Note.md'")
  })

  it('em português, com a linha de resumo', async () => {
    stubRebuild(WITH_SUMMARY)
    expect(await panelMessage()).toBe("Falha no build: EBUSY: resource busy or locked, open 'Notes/My Note.md'")
  })

  it.each([
    ['en', 'Build failed: último motivo'],
    ['pt-BR', 'Falha no build: último motivo'],
  ])('sem a linha de resumo (%s): a última linha não vazia, como antes', async (locale, expected) => {
    i18n.locale = locale
    stubRebuild(WITHOUT_SUMMARY)
    expect(await panelMessage()).toBe(expected)
  })
})

// Um 429 não é um build que falhou: nenhum build rodou. Mostra o aviso de "muitos pedidos".
function stubTooMany(body: unknown, retryAfter: string | null = null) {
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url.endsWith('/rebuild')) {
      return Promise.resolve({
        ok: false,
        status: 429,
        headers: { get: (h: string) => (h.toLowerCase() === 'retry-after' ? retryAfter : null) },
        json: async () => { if (body === undefined) throw new Error('sem corpo'); return body },
      })
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ vaults: [vault] }) })
  }))
}

describe('Um 429 no rebuild do admin', () => {
  it.each([
    ['en', 'Too many requests. Try again in 3 s.'],
    ['pt-BR', 'Muitos pedidos. Tente de novo em 3 s.'],
  ])('painel (%s): mensagem própria com os segundos, sem "build falhou"', async (locale, expected) => {
    i18n.locale = locale
    stubTooMany({ error: 'Muitas requisições. Tente de novo em instantes.', retryAfterMs: 2100 })
    expect(await panelMessage()).toBe(expected)
  })

  it.each([
    ['en', 'Test Vault: Too many requests. Try again in 3 s.'],
    ['pt-BR', 'Test Vault: Muitos pedidos. Tente de novo em 3 s.'],
  ])('build-all (%s): o vault fica com a mensagem própria, sem "build falhou"', async (locale, expected) => {
    i18n.locale = locale
    stubTooMany({ error: 'x', retryAfterMs: 2100 })
    expect(await buildAllDetail()).toBe(expected)
  })

  it('sem corpo legível, usa o Retry-After; sem nada, 1', async () => {
    stubTooMany(undefined, '7')
    expect(await panelMessage()).toBe('Muitos pedidos. Tente de novo em 7 s.')
    cleanup()
    stubTooMany(undefined, null)
    expect(await panelMessage()).toBe('Muitos pedidos. Tente de novo em 1 s.')
  })

  it('build-all segue para o próximo vault depois de um 429', async () => {
    const second = { ...vault, slug: 'my-vault', name: 'My Vault' } as VaultRow
    let calls = 0
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.endsWith('/rebuild')) {
        calls++
        return Promise.resolve(calls === 1
          ? { ok: false, status: 429, headers: { get: () => null }, json: async () => ({ retryAfterMs: 1000 }) }
          : { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ok: true, output: '' }) })
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ vaults: [vault, second] }) })
    }))
    render(<VaultsPageClient initialVaults={[vault, second]} currentUsername="admin" isAdmin />)
    await click(label('admin.vaults.buildAll'))
    await click(label('admin.buildAll.confirm'))
    expect(calls).toBe(2)
    expect(screen.getByRole('dialog').textContent).toContain('Test Vault: Muitos pedidos. Tente de novo em 1 s.')
  })
})
